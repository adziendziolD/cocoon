import { randomBytes } from 'node:crypto';
import net from 'node:net';
import {
  ContainerConfig,
  SERVICE_IDLE_MINUTES,
  SERVICE_KINDS,
  type MethodParams,
  type ServiceAdminCredentials,
  type ServiceConnection,
  type ServiceInfo,
  type ServiceKind,
  type ServiceStatus,
} from '@cocoon/protocol';
import { agentNotesScript } from '../agents/notes.ts';
import { COCOON_DIR } from '../agents/tmux.ts';
import { PROXY_HOST, type EgressManager, type Relay } from '../egress.ts';
import { CocoonError, notFound } from '../errors.ts';
import type { EventBus } from '../events.ts';
import { t } from '../i18n.ts';
import { qualifyImage } from '../images.ts';
import { DockerDriver, ignoreStatus, statusOf } from '../sandbox/docker.ts';
import type { SandboxDriver } from '../sandbox/driver.ts';
import type { SandboxManager } from '../sandbox/manager.ts';
import type { SandboxRecord, SandboxServiceDb, ServiceRecord, Store } from '../store.ts';
import { ENGINES, type AdminConn, type SandboxConn } from './engines.ts';
import { commandReady, configHash, CONTAINER_HARDENING, CONTAINER_PREFIX, containerLogs, Sidecars } from './sidecars.ts';

const RELAY_BASE_PORT = 20000;
const READY_TIMEOUT_MS = 120_000;
/** Idle time before a managed service is paused (COCOON_SERVICE_IDLE_MINUTES overrides the default). */
const IDLE_MS = (Number(process.env.COCOON_SERVICE_IDLE_MINUTES) || SERVICE_IDLE_MINUTES) * 60_000;
const IDLE_CHECK_MS = Math.min(60_000, Math.max(5_000, IDLE_MS / 4));
export const SERVICES_ENV_FILE = `${COCOON_DIR}/services.env`;


interface Runtime {
  status: ServiceStatus;
  error?: string;
  version?: string;
  hostPorts: Record<string, number>;
}

/** Readable message; connection errors to "localhost" arrive as AggregateError (one error per IPv4/IPv6 address). */
const errorText = (err: unknown): string => {
  if (err instanceof AggregateError && err.errors.length) return [...new Set(err.errors.map((e) => errorText(e)))].join('; ');
  const e = err as { message?: string; code?: string };
  return e?.message || e?.code || String(err);
};

/** Identifier-safe per-sandbox name for databases, users and prefixes. */
export const sandboxDbName = (sandboxId: string) => sandboxId.toLowerCase().replace(/[^a-z0-9_]/g, '_');

/** Custom containers that run once per sandbox, in its network namespace (see sidecars.ts). */
const sandboxScoped = (r: ServiceRecord | undefined) => r?.kind === 'container' && r.container?.scope === 'sandbox';
/** Sidecars that start or recover in the background at the same time (each may pull, copy and wait for readiness). */
const SIDECAR_CONCURRENCY = 3;

/**
 * Whether something accepts a connection on 127.0.0.1:port and keeps it open for a moment. Docker's port proxy accepts
 * first and closes when nothing listens in the container, so a mere connect would not do.
 */
export function holdsConnection(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, host);
    let timer: NodeJS.Timeout | undefined;
    const done = (ok: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => (timer = setTimeout(() => done(true), 300)));
    socket.once('error', () => done(false));
    socket.once('close', () => done(false));
    socket.setTimeout(5000, () => done(false));
  });
}

const envKey = (serviceId: string) => serviceId.toUpperCase().replace(/[^A-Z0-9]/g, '_');
const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Shared services (databases, mocks, custom containers): runs managed containers or connects to external servers, gives
 * every attached sandbox its own database/user (or its own container) and hands the connection to agents (env vars +
 * instruction files).
 */
export class ServiceManager {
  private readonly runtime = new Map<string, Runtime>();
  private readonly starting = new Map<string, Promise<void>>();
  /** Since when a running managed service has had no running sandbox using it. */
  private readonly idleSince = new Map<string, number>();
  private idleTimer?: NodeJS.Timeout;
  private readonly docker?: DockerDriver;
  private readonly sidecars?: Sidecars;
  /** Sandboxes being stopped or deleted: their sidecars are no longer wanted. */
  private readonly closing = new Set<string>();
  /** Background sidecar syncs, queued or running ("service/sandbox"), and the queue of the concurrency limit. */
  private readonly syncing = new Set<string>();
  /** Pairs asked for again while their background sync ran (e.g. the config changed): synced once more afterwards. */
  private readonly rerun = new Set<string>();
  private readonly waiting: (() => void)[] = [];
  private active = 0;

  constructor(
    driver: SandboxDriver,
    private readonly store: Store,
    private readonly bus: EventBus,
    private readonly sandboxes: SandboxManager,
    private readonly egress: EgressManager,
    private readonly log: (msg: string, err?: unknown) => void,
  ) {
    this.docker = driver instanceof DockerDriver ? driver : undefined;
    this.sidecars = this.docker && new Sidecars({ docker: this.docker, sandboxes, log });
    egress.setRelaySource(() => this.relays());
    sandboxes.addHooks({
      created: (record, requested) => this.onSandboxCreated(record, requested),
      started: (record) => this.wake(record),
      stopping: (record) => this.onSandboxStopping(record),
      deleting: (record) => this.onSandboxDeleting(record),
      moved: (record) => this.onSandboxMoved(record),
    });
  }

  stop(): void {
    clearInterval(this.idleTimer);
  }

  private get prefix(): string {
    return this.store.userId ? `${CONTAINER_PREFIX}${this.store.userId}-` : CONTAINER_PREFIX;
  }

  /** Brings managed services up after a server start. */
  async start(): Promise<void> {
    for (const record of this.store.services()) {
      if (record.mode === 'external') void this.check(record.id);
      // Per-sandbox containers: only the image is the service's own (pulled here); the sidecars are synced below.
      else if (sandboxScoped(record)) {
        if (record.desired !== 'stopped') void this.ensureRunning(record.id).catch(() => undefined);
        else this.setRuntime(record, { status: 'stopped' });
      }
      // Paused services stay paused until a sandbox needs them.
      else if (record.desired !== 'stopped' && (!this.autoStops(record) || this.inUse(record.id))) void this.ensureRunning(record.id).catch(() => undefined);
      else void this.refreshContainerState(record).catch((err) => this.log('services: refresh failed', err));
    }
    this.idleTimer = setInterval(() => void this.checkIdle().catch((err) => this.log('services: idle check failed', err)), IDLE_CHECK_MS);
    this.idleTimer.unref();
    // After a restart every sidecar gets another chance, also the failed ones.
    this.syncAllSidecars(true);
    void this.sweepSidecars();
  }

  /**
   * Pauses managed services no running sandbox has used for SERVICE_IDLE_MINUTES, and wakes paused services
   * that a running sandbox needs (e.g. a sandbox started from the terminal).
   */
  private async checkIdle(): Promise<void> {
    for (const record of this.store.services()) {
      if (record.mode !== 'managed' || record.desired === 'stopped' || sandboxScoped(record)) continue;
      const status = this.runtime.get(record.id)?.status;
      if (this.inUse(record.id)) {
        this.idleSince.delete(record.id);
        if (status === 'idle') void this.ensureRunning(record.id).catch((err) => this.log(`service ${record.id}: wake failed`, err));
        continue;
      }
      if (status !== 'running' || !this.autoStops(record) || this.starting.has(record.id)) continue;
      const since = this.idleSince.get(record.id) ?? Date.now();
      this.idleSince.set(record.id, since);
      if (Date.now() - since < IDLE_MS) continue;
      await this.pause(record).catch((err) => this.log(`service ${record.id}: pause failed`, err));
    }
    // Heals sidecars that crashed or sit in a stale network namespace (Docker restarted the sandbox); failed ones wait
    // for an explicit retry, a sandbox start or a server restart.
    this.syncAllSidecars(false);
    await this.sweepSidecars();
  }

  private async pause(record: ServiceRecord): Promise<void> {
    if (!this.docker) return;
    await ignoreStatus(304, () => this.docker!.docker.getContainer(this.containerName(record.id)).stop({ t: 10 })).catch((err) => {
      if (statusOf(err) !== 404) throw err;
    });
    this.idleSince.delete(record.id);
    this.setRuntime(record, { status: 'idle', hostPorts: {}, error: undefined });
  }

  /** Starts the paused services of a sandbox that was started again (in the background). */
  private async wake(sandbox: SandboxRecord): Promise<void> {
    this.closing.delete(sandbox.id);
    for (const serviceId of sandbox.services ?? []) {
      const record = this.store.service(serviceId);
      if (sandboxScoped(record)) {
        this.syncInBackground(serviceId, sandbox.id);
        continue;
      }
      if (record) await this.link(record, sandbox).catch((err) => this.log(`service ${serviceId}: connecting ${sandbox.id} failed`, err));
      if (record?.mode === 'managed' && record.desired !== 'stopped') void this.ensureRunning(serviceId).catch((err) => this.log(`service ${serviceId}: wake failed`, err));
    }
  }

  private autoStops(record: ServiceRecord): boolean {
    return record.mode === 'managed' && record.autoStop !== false && !sandboxScoped(record);
  }

  /** Whether a running (or starting) sandbox has this service attached. */
  private inUse(serviceId: string): boolean {
    return this.store.sandboxes().some((s) => (s.status === 'running' || s.status === 'creating') && s.services?.includes(serviceId));
  }

  list(): ServiceInfo[] {
    return this.store.services().map((r) => this.info(r));
  }

  async add(input: MethodParams<'services.add'>): Promise<ServiceInfo> {
    if (this.store.userId && this.docker) await this.egress.ensure();
    // Parsed again for direct callers: the defaults (scope) apply.
    const container = input.container && ContainerConfig.parse(input.container);
    const perSandbox = input.kind === 'container' && container?.scope === 'sandbox';
    // One container per sandbox for every sandbox of every workspace is rarely meant: those are attached by hand.
    const params = { ...input, container, mode: input.mode ?? 'managed', attach: input.attach ?? (perSandbox ? 'manual' : 'all'), attachExisting: input.attachExisting ?? true };
    const kind = SERVICE_KINDS[params.kind];
    if (params.mode === 'managed' && !this.docker) throw new CocoonError('bad_request', t('error.serviceNeedsContainers'));
    if (params.mode === 'external' && kind.category !== 'database') throw new CocoonError('bad_request', t('error.serviceMockManagedOnly'));
    if (params.mode === 'external' && !params.host) throw new CocoonError('bad_request', t('error.serviceHostRequired'));
    if (params.workspaceId) {
      if (kind.category === 'database') throw new CocoonError('bad_request', t('error.serviceWorkspaceMockOnly'));
      if (!this.store.workspace(params.workspaceId)) throw notFound('Workspace', params.workspaceId);
    }
    const id = params.id ?? this.freeId(params.kind);
    if (this.store.service(id)) throw new CocoonError('conflict', t('error.serviceIdTaken', { id }));
    if (params.kind === 'container') this.validateContainer(params.container, params.image);
    else if (params.container) throw new CocoonError('bad_request', t('error.serviceContainerOnly'));
    const image = this.imageRef(params.kind, params.image);
    // A kept data volume was initialised with the old admin password and only accepts that one.
    const retained = params.mode === 'managed' ? this.store.retainedService(id) : undefined;
    if (retained?.kind === params.kind && retained.image && qualifyImage(retained.image) !== image) {
      throw new CocoonError('bad_request', t('error.serviceRetainedImage', { service: id, image: retained.image }));
    }
    const adminPassword = params.kind === 'container' ? undefined : retained?.kind === params.kind && retained.adminPassword ? retained.adminPassword : randomBytes(18).toString('hex');
    const record: ServiceRecord = {
      id,
      kind: params.kind,
      label: params.label,
      mode: params.mode,
      attach: params.attach,
      // Per-sandbox containers start and stop with their sandboxes.
      autoStop: params.mode === 'managed' && !perSandbox ? (params.autoStop ?? true) : undefined,
      // Only an explicit workspace binds a service (see servesSandbox()).
      workspaceId: params.workspaceId,
      container: params.container,
      createdAt: new Date().toISOString(),
      ...(params.mode === 'managed'
        ? { image, memoryMb: params.memoryMb, adminPassword, desired: 'running' as const }
        : {
            host: params.host,
            port: params.port ?? kind.port,
            adminUser: params.adminUser ?? kind.defaultAdminUser,
            adminPassword: params.adminPassword,
            tls: params.tls,
            relayPort: this.freeRelayPort(),
          }),
    };
    this.store.putService(record);
    if (retained?.kind === params.kind) this.store.deleteRetainedService(id);
    this.egress.writePolicy();
    this.publish(record);

    if (record.mode === 'external') {
      const result = await this.check(id);
      if (!result.ok) {
        this.store.deleteService(id);
        this.runtime.delete(id);
        this.egress.writePolicy();
        this.bus.publish({ type: 'service.removed', serviceId: id });
        throw new CocoonError('bad_request', t('error.serviceConnectFailed', { error: result.error ?? '' }));
      }
    }
    // Managed: pull + start in the background (progress via service.updated), then attach to existing sandboxes.
    void (async () => {
      try {
        await this.ensureRunning(id);
        if (record.attach === 'all' && params.attachExisting) await this.attachToAll(id);
      } catch (err) {
        this.log(`service ${id}: ${(err as Error).message}`);
      }
    })();
    return this.info(record);
  }

  async update(params: MethodParams<'services.update'>): Promise<ServiceInfo> {
    const record = this.record(params.serviceId);
    const containerChange = params.image !== undefined || params.memoryMb !== undefined || params.container !== undefined;
    const container = params.container ? ContainerConfig.parse(params.container) : record.container;
    // Everything is checked before the first field changes: the record is live.
    let image = record.image;
    if (containerChange) {
      if (record.kind !== 'container') throw new CocoonError('bad_request', t('error.serviceContainerOnly'));
      if ((container?.scope ?? 'server') !== (record.container?.scope ?? 'server')) throw new CocoonError('bad_request', t('error.serviceScopeFixed'));
      if (params.image !== undefined) image = this.imageRef('container', params.image);
      this.validateContainer(container, image);
    }
    const hashBefore = configHash(record);
    if (params.label !== undefined) record.label = params.label ?? undefined;
    if (params.attach) record.attach = params.attach;
    if (params.autoStop !== undefined && record.mode === 'managed' && !sandboxScoped(record)) record.autoStop = params.autoStop;
    if (containerChange) {
      record.image = image;
      // null: back to the default.
      if (params.memoryMb !== undefined) record.memoryMb = params.memoryMb ?? undefined;
      record.container = container;
    }
    if (record.mode === 'external') {
      if (params.host !== undefined) record.host = params.host;
      if (params.port !== undefined) record.port = params.port;
      if (params.adminUser !== undefined) record.adminUser = params.adminUser || undefined;
      if (params.adminPassword !== undefined) record.adminPassword = params.adminPassword || undefined;
      if (params.tls !== undefined) record.tls = params.tls;
    }
    this.store.putService(record);
    this.egress.writePolicy();
    if (record.mode === 'external') await this.check(record.id);
    // The edit dialog always sends the whole config: only a real change recreates the container.
    const recreated = containerChange && configHash(record) !== hashBefore;
    if (recreated) await this.recreate(record);
    this.publish(record);
    // Port, label and sandbox env end up in services.env and the agent notes (a failing new sidecar rewrites them again).
    if (recreated || params.label !== undefined || record.mode === 'external') {
      for (const s of this.attachedSandboxes(record.id)) void this.writeSandboxFiles(s.id).catch((err) => this.log(`services: writing env into ${s.id} failed`, err));
    }
    return this.info(record);
  }

  /** Applies a changed container config: sidecars are recreated (their config hash differs), a shared container too. */
  private async recreate(record: ServiceRecord): Promise<void> {
    if (sandboxScoped(record)) {
      if (record.desired !== 'stopped') void this.ensureRunning(record.id).then(() => this.syncAllSidecars(true), (err) => this.log(`service ${record.id}: ${errorText(err)}`));
      return;
    }
    if (!this.docker) return;
    await this.starting.get(record.id)?.catch(() => undefined);
    // The data volume stays.
    await ignoreStatus(404, () => this.docker!.docker.getContainer(this.containerName(record.id)).remove({ force: true, v: true }));
    this.setRuntime(record, { status: record.desired === 'stopped' ? 'stopped' : 'starting', hostPorts: {}, error: undefined, version: undefined });
    if (record.desired !== 'stopped') void this.ensureRunning(record.id).catch((err) => this.log(`service ${record.id}: ${errorText(err)}`));
  }

  /** Cross-field rules of a custom container (the schema checks each field). */
  private validateContainer(c: ContainerConfig | undefined, image: string | undefined): void {
    if (!c || !image) throw new CocoonError('bad_request', t('error.serviceContainerConfig'));
    if (c.files?.length && c.scope !== 'sandbox') throw new CocoonError('bad_request', t('error.serviceFilesSandboxOnly'));
    const ports = [c.port, ...(c.extraPorts ?? [])];
    const port = ports.find((p, i) => ports.indexOf(p) !== i);
    if (port) throw new CocoonError('bad_request', t('error.servicePortsDuplicate', { port }));
    const targets = (c.files ?? []).map((f) => f.to);
    const path = targets.find((p, i) => targets.indexOf(p) !== i);
    if (path) throw new CocoonError('bad_request', t('error.serviceFilesDuplicate', { path }));
  }

  /** The image to store: a catalog ref as it is, anything else checked and with its registry spelled out. */
  private imageRef(kind: ServiceKind, image: string | undefined): string | undefined {
    const catalog = SERVICE_KINDS[kind].images;
    if (!image) return catalog[0]?.ref;
    if (catalog.some((i) => i.ref === image)) return image;
    if (!/^[\w./:@-]+$/.test(image)) throw new CocoonError('bad_request', t('error.invalidImage', { image }));
    return qualifyImage(image);
  }

  async remove(serviceId: string, deleteData: boolean): Promise<void> {
    const record = this.record(serviceId);
    // Best effort: drop the sandbox databases first (needs the service to be reachable).
    for (const sandbox of this.attachedSandboxes(serviceId)) {
      await this.detach(sandbox.id, serviceId).catch((err) => this.log(`service ${serviceId}: detach ${sandbox.id} failed`, err));
    }
    if (record.mode === 'managed' && this.docker) {
      // v: anonymous volumes of the image (VOLUME), not the named data volume.
      await ignoreStatus(404, () => this.docker!.docker.getContainer(this.containerName(serviceId)).remove({ force: true, v: true }));
      if (deleteData) await ignoreStatus(404, () => this.docker!.docker.getVolume(this.volumeName(serviceId)).remove());
      await this.docker.removeNetwork(this.networkName(serviceId)).catch((err) => this.log(`service ${serviceId}: removing its network failed`, err));
    }
    if (record.mode === 'managed') {
      // Keeping the data only makes sense if the password it was created with is kept as well (see add()). Per-sandbox
      // containers keep nothing on the server: their volumes went with the detach above.
      if (deleteData || sandboxScoped(record) || (!record.adminPassword && record.kind !== 'container')) this.store.deleteRetainedService(serviceId);
      else this.store.putRetainedService({ id: serviceId, kind: record.kind, adminPassword: record.adminPassword, image: record.image, removedAt: new Date().toISOString() });
    }
    this.store.deleteService(serviceId);
    this.runtime.delete(serviceId);
    this.egress.writePolicy();
    this.bus.publish({ type: 'service.removed', serviceId });
  }

  async startService(serviceId: string): Promise<ServiceInfo> {
    const record = this.record(serviceId);
    if (record.mode === 'managed') {
      record.desired = 'running';
      this.store.putService(record);
      await this.ensureRunning(serviceId);
      if (sandboxScoped(record)) for (const sandbox of this.attachedSandboxes(serviceId)) this.syncInBackground(serviceId, sandbox.id);
    } else await this.check(serviceId);
    return this.info(this.record(serviceId));
  }

  async stopService(serviceId: string): Promise<ServiceInfo> {
    const record = this.record(serviceId);
    if (record.mode !== 'managed' || !this.docker) throw new CocoonError('bad_request', t('error.serviceNotManaged'));
    record.desired = 'stopped';
    this.store.putService(record);
    if (sandboxScoped(record)) {
      for (const sandbox of this.attachedSandboxes(serviceId)) await this.sidecars?.stop(serviceId, sandbox.id).catch((err) => this.log(`service ${serviceId}: stopping the container of ${sandbox.id} failed`, err));
    } else {
      await ignoreStatus(304, () => this.docker!.docker.getContainer(this.containerName(serviceId)).stop({ t: 10 })).catch((err) => {
        if (statusOf(err) !== 404) throw err;
      });
    }
    this.setRuntime(record, { status: 'stopped', error: undefined });
    return this.info(record);
  }

  /** Checks the admin connection and updates the status. */
  async check(serviceId: string): Promise<{ ok: boolean; version?: string; error?: string }> {
    const record = this.record(serviceId);
    if (sandboxScoped(record)) throw new CocoonError('bad_request', t('error.serviceSandboxScoped', { service: this.label(record) }));
    try {
      const version = record.kind === 'container' ? await this.containerReady(record) : await ENGINES[record.kind].test(this.adminConn(record));
      this.setRuntime(record, { status: 'running', version, error: undefined });
      return { ok: true, version };
    } catch (err) {
      const error = errorText(err);
      this.setRuntime(record, { status: record.mode === 'managed' && this.runtime.get(serviceId)?.status === 'stopped' ? 'stopped' : 'error', error });
      return { ok: false, error };
    }
  }

  credentials(serviceId: string): ServiceAdminCredentials {
    const record = this.record(serviceId);
    const admin = this.adminConn(record);
    const kind = SERVICE_KINDS[record.kind];
    const auth = admin.user || admin.password ? `${encodeURIComponent(admin.user ?? '')}:${encodeURIComponent(admin.password ?? '')}@` : '';
    const scheme = { postgres: 'postgresql', mysql: 'mysql', mongodb: 'mongodb', redis: 'redis', wiremock: 'http', mailpit: 'smtp', container: 'tcp' }[record.kind];
    const suffix = record.kind === 'mongodb' ? '/?authSource=admin' : record.kind === 'wiremock' ? '/__admin' : '';
    return {
      host: admin.host,
      port: admin.port,
      user: kind.externalAuth ? admin.user : undefined,
      password: kind.externalAuth ? admin.password : undefined,
      url: `${scheme}://${kind.externalAuth ? auth : ''}${admin.host}:${admin.port}${suffix}`,
    };
  }

  // ── per sandbox ──────────────────────────────────────────────────────────────

  connections(sandboxId: string): ServiceConnection[] {
    const sandbox = this.sandboxes.record(sandboxId);
    return (sandbox.services ?? []).flatMap((serviceId) => {
      const record = this.store.service(serviceId);
      const db = sandbox.serviceDbs?.[serviceId];
      if (!record || !db) return [];
      return [this.connection(record, sandbox, db)];
    });
  }

  async attach(sandboxId: string, serviceId: string): Promise<ServiceConnection> {
    const record = this.record(serviceId);
    if (sandboxScoped(record)) return this.attachSidecar(sandboxId, record);
    let sandbox = this.sandboxes.record(sandboxId);
    if (sandbox.network === 'none') throw new CocoonError('bad_request', t('error.serviceNoNetwork'));
    this.requireWorkspace(record, sandbox);
    await this.ensureRunning(serviceId);
    if (this.docker && sandbox.handle && sandbox.network === 'open') await this.docker.connectInternal(sandbox.handle);

    const db: SandboxServiceDb = sandbox.serviceDbs?.[serviceId] ?? { name: sandboxDbName(sandbox.id), password: randomBytes(16).toString('hex') };
    try {
      await this.link(record, sandbox);
      await ENGINES[record.kind].provision(this.adminConn(record), db.name, db.password);
      delete db.error;
    } catch (err) {
      db.error = errorText(err);
    }
    sandbox = this.sandboxes.record(sandboxId);
    // The awaits above leave room for the sandbox to move to another workspace: check again before recording anything.
    if (!this.servesSandbox(record, sandbox)) {
      await this.unlink(record, sandbox);
      this.requireWorkspace(record, sandbox);
    }
    this.sandboxes.update(sandboxId, {
      services: [...new Set([...(sandbox.services ?? []), serviceId])],
      serviceDbs: { ...sandbox.serviceDbs, [serviceId]: db },
    });
    this.publish(record);
    if (db.error) throw new CocoonError('internal', t('error.serviceProvisionFailed', { service: this.label(record), error: db.error }));
    await this.writeSandboxFiles(sandboxId).catch((err) => this.log(`services: writing env into ${sandboxId} failed`, err));
    return this.connection(record, this.sandboxes.record(sandboxId), db);
  }

  async detach(sandboxId: string, serviceId: string): Promise<void> {
    const sandbox = this.sandboxes.record(sandboxId);
    const record = this.store.service(serviceId);
    const db = sandbox.serviceDbs?.[serviceId];
    // Containers own nothing inside a shared service: nothing to clean up, no need to wake a paused one.
    if (record && db && record.kind !== 'container') {
      if (record.desired !== 'stopped') await this.ensureRunning(serviceId).catch(() => undefined); // a paused service is woken for the cleanup
      await Promise.resolve().then(() => ENGINES[record.kind].deprovision(this.adminConn(record), db.name)).catch((err) => this.log(`service ${serviceId}: cleanup for ${sandboxId} failed`, err));
    }
    const { [serviceId]: _removed, ...rest } = sandbox.serviceDbs ?? {};
    // Membership goes first: a sync queued meanwhile must not create the sidecar again.
    this.sandboxes.update(sandboxId, { services: (sandbox.services ?? []).filter((id) => id !== serviceId), serviceDbs: rest });
    if (sandboxScoped(record)) await this.sidecars?.remove(serviceId, sandboxId).catch((err) => this.log(`service ${serviceId}: removing the container of ${sandboxId} failed`, err));
    if (record) await this.unlink(record, sandbox);
    if (record) this.publish(record);
    await this.writeSandboxFiles(sandboxId).catch(() => undefined);
  }

  async reset(sandboxId: string, serviceId: string): Promise<ServiceConnection> {
    const record = this.record(serviceId);
    const sandbox = this.sandboxes.record(sandboxId);
    const db = sandbox.serviceDbs?.[serviceId];
    if (!db) throw new CocoonError('bad_request', t('error.serviceNotAttached', { service: this.label(record) }));
    if (record.kind === 'container') {
      if (!sandboxScoped(record)) throw new CocoonError('bad_request', t('error.serviceNoReset', { service: this.label(record) }));
      // Container and data volume go; the sync creates both again.
      await this.sidecars?.remove(serviceId, sandboxId);
      await this.syncSidecar(serviceId, sandboxId);
      return this.connection(record, this.sandboxes.record(sandboxId), db);
    }
    await this.ensureRunning(serviceId);
    await ENGINES[record.kind].reset(this.adminConn(record), db.name, db.password);
    return this.connection(record, sandbox, db);
  }

  /**
   * Env vars for an agent. Retries provisioning for services that failed earlier (e.g. the service was still
   * starting when the sandbox was created) and refreshes the env file + agent instructions in the sandbox.
   */
  async agentEnv(sandboxId: string): Promise<Record<string, string>> {
    const sandbox = this.sandboxes.record(sandboxId);
    if (!sandbox.services?.length) return {};
    for (const serviceId of sandbox.services) {
      const record = this.store.service(serviceId);
      if (!record) continue;
      const db = sandbox.serviceDbs?.[serviceId];
      // A healthy sidecar costs two inspects; a failed one waits for an explicit retry (it could block for minutes).
      if (sandboxScoped(record)) {
        if (db && !db.error) await this.syncSidecar(serviceId, sandboxId).catch((err) => this.log(`service ${serviceId}: starting it for ${sandboxId} failed`, err));
        continue;
      }
      // Paused services are started before the agent so it finds them ready.
      if (db && !db.error) {
        const started = await this.ensureRunning(serviceId).then(() => true, (err) => (this.log(`service ${serviceId}: start failed`, err), false));
        // A service that restarted by itself (Docker restart policy) is still "running" for us but lost its users.
        // Starting can take minutes, so the service may have been removed meanwhile: read the record again.
        const current = this.store.service(serviceId);
        if (started && current) await this.restoreUsers(current, sandboxId);
      } else await this.attach(sandboxId, serviceId).catch((err) => this.log(`services: attach ${serviceId} to ${sandboxId} failed`, err));
    }
    await this.writeSandboxFiles(sandboxId).catch((err) => this.log(`services: writing env into ${sandboxId} failed`, err));
    return this.envFor(this.sandboxes.record(sandboxId));
  }

  // ── per-sandbox containers (sidecars) ─────────────────────────────────────────

  /** Explicit attach: records the membership first (the stopping/deleting hooks rely on it), then waits for the sidecar. */
  private async attachSidecar(sandboxId: string, record: ServiceRecord): Promise<ServiceConnection> {
    const sandbox = this.sandboxes.record(sandboxId);
    if (sandbox.network === 'none') throw new CocoonError('bad_request', t('error.serviceNoNetwork'));
    this.requireWorkspace(record, sandbox);
    // Attaching again = retry: recreate the sidecar (copies the files again), keep its data.
    const again = Boolean(sandbox.serviceDbs?.[record.id]);
    this.recordSidecar(sandboxId, record);
    try {
      await this.syncSidecar(record.id, sandboxId, again);
    } finally {
      await this.writeSandboxFiles(sandboxId).catch((err) => this.log(`services: writing env into ${sandboxId} failed`, err));
    }
    const current = this.sandboxes.record(sandboxId);
    const db = current.serviceDbs?.[record.id];
    // Detached, deleted or moved while the sidecar was starting.
    if (!db) throw new CocoonError('conflict', t('error.serviceNotAttached', { service: this.label(record) }));
    return this.connection(record, current, db);
  }

  /** `serviceDbs[id]` marks the membership (connections and env need it); name and password are unused for containers. */
  private recordSidecar(sandboxId: string, record: ServiceRecord): void {
    const sandbox = this.sandboxes.record(sandboxId);
    const db: SandboxServiceDb = { ...(sandbox.serviceDbs?.[record.id] ?? { name: sandboxDbName(sandbox.id), password: randomBytes(16).toString('hex') }) };
    delete db.error;
    this.sandboxes.update(sandboxId, { services: [...new Set([...(sandbox.services ?? []), record.id])], serviceDbs: { ...sandbox.serviceDbs, [record.id]: db } });
    this.publish(record);
  }

  /**
   * Brings one sidecar to what is wanted: running while the service is on and the sandbox runs and has it, else stopped.
   * Errors are stored per sandbox (shown as the connection's error) and thrown.
   */
  private async syncSidecar(serviceId: string, sandboxId: string, force = false): Promise<void> {
    const record = this.store.service(serviceId);
    if (!sandboxScoped(record) || !this.sidecars) return;
    const wanted = () => {
      const r = this.store.service(serviceId);
      const s = this.store.sandboxes().find((x) => x.id === sandboxId);
      return sandboxScoped(r) && r!.desired !== 'stopped' && s?.status === 'running' && !!s.handle && !!s.serviceDbs?.[serviceId] && !this.closing.has(sandboxId);
    };
    if (!wanted()) return this.sidecars.stop(serviceId, sandboxId);
    try {
      const blocked = this.sidecarBlocked(record!, this.sandboxes.record(sandboxId));
      if (blocked) throw new Error(blocked);
      await this.ensureRunning(serviceId); // the image
      await this.sidecars.ensure(this.store.service(serviceId) ?? record!, sandboxId, wanted, { force });
      this.setSidecarError(serviceId, sandboxId, undefined);
    } catch (err) {
      // An unreachable daemon is no failure of the sidecar: the pair stays healthy, so the tick retries it once Docker is back.
      if (await this.docker!.check().then(() => true, () => false)) this.setSidecarError(serviceId, sandboxId, errorText(err));
      throw new CocoonError('internal', t('error.serviceUnavailable', { service: this.label(record!), error: errorText(err) }));
    }
  }

  /** Why a sandbox cannot have this sidecar (checked before every start, not only on attach). */
  private sidecarBlocked(record: ServiceRecord, sandbox: SandboxRecord): string | undefined {
    if (sandbox.network === 'none') return t('error.serviceNoNetwork');
    // Only plain runc/crun: gVisor and Kata bring their own network stack, and the sidecar runs under the default runtime
    // (another runtime's isolation, e.g. sysbox's user namespace, would not apply to it).
    if (sandbox.runtime && !/^(runc|crun|io\.containerd\.runc\..+)$/.test(sandbox.runtime)) return t('error.serviceSandboxRuntime', { runtime: sandbox.runtime });
    if (!this.servesSandbox(record, sandbox)) return t('error.serviceOtherWorkspace', { service: this.label(record) });
    const ports = (r: ServiceRecord) => [r.container!.port, ...(r.container!.extraPorts ?? [])];
    const ids = sandbox.services ?? [];
    // Only the ones attached earlier: the first one keeps its ports.
    for (const id of ids.includes(record.id) ? ids.slice(0, ids.indexOf(record.id)) : ids) {
      const other = this.store.service(id);
      if (!sandboxScoped(other) || other!.id === record.id) continue;
      const port = ports(record).find((p) => ports(other!).includes(p));
      if (port) return t('error.servicePortTaken', { port, service: this.label(other!) });
    }
    return undefined;
  }

  private setSidecarError(serviceId: string, sandboxId: string, error: string | undefined): void {
    const sandbox = this.store.sandboxes().find((s) => s.id === sandboxId);
    const db = sandbox?.serviceDbs?.[serviceId];
    if (!db || db.error === error) return;
    const next = { ...db, error };
    if (!error) delete next.error;
    this.sandboxes.update(sandboxId, { serviceDbs: { ...sandbox!.serviceDbs, [serviceId]: next } });
    const record = this.store.service(serviceId);
    if (record) this.publish(record);
    // Failed services are left out of the env.
    void this.writeSandboxFiles(sandboxId).catch(() => undefined);
  }

  /** Syncs every sidecar in the background; `includeFailed` also retries the ones that failed. */
  private syncAllSidecars(includeFailed: boolean): void {
    for (const record of this.store.services()) {
      if (!sandboxScoped(record)) continue;
      for (const sandbox of this.attachedSandboxes(record.id)) {
        // The tick does not queue a pair again that is still syncing (rerun is for changes).
        if (!includeFailed && (sandbox.serviceDbs?.[record.id]?.error || this.syncing.has(`${record.id}/${sandbox.id}`))) continue;
        this.syncInBackground(record.id, sandbox.id);
      }
    }
  }

  /** At most SIDECAR_CONCURRENCY at a time, each pair queued once. */
  private syncInBackground(serviceId: string, sandboxId: string): void {
    const key = `${serviceId}/${sandboxId}`;
    if (this.syncing.has(key)) return void this.rerun.add(key);
    this.syncing.add(key);
    void (async () => {
      if (this.active < SIDECAR_CONCURRENCY) this.active++;
      else await new Promise<void>((resolve) => this.waiting.push(resolve)); // the slot is handed over
      try {
        await this.syncSidecar(serviceId, sandboxId);
      } catch {
        // stored per sandbox
      } finally {
        this.syncing.delete(key);
        const next = this.waiting.shift();
        if (next) next();
        else this.active--;
        if (this.rerun.delete(key)) this.syncInBackground(serviceId, sandboxId);
      }
    })();
  }

  /** Removes sidecars left behind by a crash during delete or detach. */
  private async sweepSidecars(): Promise<void> {
    // Looked up live: a membership is recorded before its sidecar is created.
    await this.sidecars
      ?.sweep((serviceId, sandboxId) => !!this.store.sandboxes().find((s) => s.id === sandboxId)?.serviceDbs?.[serviceId] && sandboxScoped(this.store.service(serviceId)))
      .catch((err) => this.log('services: removing orphaned containers failed', err));
  }

  // ── internals ────────────────────────────────────────────────────────────────

  private async onSandboxCreated(record: SandboxRecord, requested: string[] | undefined): Promise<void> {
    this.closing.delete(record.id);
    if (record.network === 'none') return;
    const ids = (requested ?? this.store.services().filter((s) => s.attach === 'all').map((s) => s.id)).filter((id) => {
      const service = this.store.service(id);
      if (!service) return false;
      // A mock service bound to another workspace is skipped (see servesSandbox()).
      if (this.servesSandbox(service, record)) return true;
      this.log(`service ${id}: not attached to ${record.id}, it belongs to another workspace`);
      return false;
    });
    // Sidecars start in the background: sandbox.create must not wait for pulls and readiness checks.
    const sidecars = ids.filter((id) => sandboxScoped(this.store.service(id)));
    for (const serviceId of sidecars) this.recordSidecar(record.id, this.store.service(serviceId)!);
    if (sidecars.length) await this.writeSandboxFiles(record.id).catch((err) => this.log(`services: writing env into ${record.id} failed`, err));
    for (const serviceId of sidecars) this.syncInBackground(serviceId, record.id);
    for (const serviceId of ids.filter((id) => !sidecars.includes(id))) {
      await this.attach(record.id, serviceId).catch((err) => {
        // Remember the selection; agentEnv() retries. Not for a service that does not serve the sandbox's workspace
        // (it may have moved while attaching): it would be connected to the service's network later.
        const current = this.sandboxes.record(record.id);
        const service = this.store.service(serviceId);
        if (!service || !this.servesSandbox(service, current)) return;
        const db = current.serviceDbs?.[serviceId] ?? { name: sandboxDbName(record.id), password: randomBytes(16).toString('hex') };
        db.error = (err as Error).message;
        this.sandboxes.update(record.id, {
          services: [...new Set([...(current.services ?? []), serviceId])],
          serviceDbs: { ...current.serviceDbs, [serviceId]: db },
        });
      });
    }
  }

  /** Stops the sidecars before the sandbox, so none is left in a dead network namespace. */
  private async onSandboxStopping(sandbox: SandboxRecord): Promise<void> {
    this.closing.add(sandbox.id);
    for (const serviceId of sandbox.services ?? []) {
      if (sandboxScoped(this.store.service(serviceId))) await this.sidecars?.stop(serviceId, sandbox.id).catch((err) => this.log(`service ${serviceId}: stopping the container of ${sandbox.id} failed`, err));
    }
  }

  private async onSandboxDeleting(record: SandboxRecord): Promise<void> {
    this.closing.add(record.id);
    const sidecars = (record.services ?? []).filter((id) => sandboxScoped(this.store.service(id)));
    if (sidecars.length) {
      const current = this.sandboxes.record(record.id);
      const serviceDbs = Object.fromEntries(Object.entries(current.serviceDbs ?? {}).filter(([id]) => !sidecars.includes(id)));
      this.sandboxes.update(record.id, { services: (current.services ?? []).filter((id) => !sidecars.includes(id)), serviceDbs });
    }
    await this.sidecars?.removeAll(record.id, sidecars).catch((err) => this.log(`services: removing the containers of ${record.id} failed`, err));
    for (const serviceId of sidecars) {
      const service = this.store.service(serviceId);
      if (service) this.publish(service);
    }
    this.closing.delete(record.id);
    for (const serviceId of record.services ?? []) {
      const service = this.store.service(serviceId);
      const db = record.serviceDbs?.[serviceId];
      if (!service || !db || sidecars.includes(serviceId)) continue;
      if (service.kind === 'container') {
        this.publish(service, record.id);
        continue;
      }
      if (service.desired !== 'stopped') await this.ensureRunning(serviceId).catch(() => undefined); // a paused service is woken for the cleanup
      await Promise.resolve().then(() => ENGINES[service.kind].deprovision(this.adminConn(service), db.name)).catch((err) => this.log(`service ${serviceId}: cleanup for ${record.id} failed`, err));
      this.publish(service, record.id);
    }
  }

  private async attachToAll(serviceId: string): Promise<void> {
    for (const sandbox of this.store.sandboxes()) {
      if (sandbox.network === 'none' || sandbox.status === 'error' || sandbox.services?.includes(serviceId)) continue;
      const service = this.store.service(serviceId);
      if (service && !this.servesSandbox(service, sandbox)) continue; // bound to another workspace (see servesSandbox())
      if (sandboxScoped(service)) {
        this.recordSidecar(sandbox.id, service!);
        await this.writeSandboxFiles(sandbox.id).catch((err) => this.log(`services: writing env into ${sandbox.id} failed`, err));
        this.syncInBackground(serviceId, sandbox.id);
        continue;
      }
      await this.attach(sandbox.id, serviceId).catch((err) => this.log(`service ${serviceId}: attach to ${sandbox.id} failed`, err));
    }
  }

  /** Starts a managed service (pulling its image if needed) and waits until it accepts connections. */
  private ensureRunning(serviceId: string): Promise<void> {
    const record = this.record(serviceId);
    if (record.mode === 'external') {
      return this.check(serviceId).then((r) => {
        if (!r.ok) throw new CocoonError('internal', t('error.serviceUnavailable', { service: this.label(record), error: r.error ?? '' }));
      });
    }
    // Per-sandbox containers: "running" only means the image was there; it may have been pruned since (cheap to check).
    if (this.runtime.get(serviceId)?.status === 'running' && !sandboxScoped(record)) return Promise.resolve();
    let pending = this.starting.get(serviceId);
    if (!pending) {
      pending = this.startContainer(record).finally(() => this.starting.delete(serviceId));
      this.starting.set(serviceId, pending);
    }
    return pending;
  }

  private async startContainer(record: ServiceRecord): Promise<void> {
    if (!this.docker) {
      this.setRuntime(record, { status: 'unsupported', error: t('error.serviceNeedsContainers') });
      throw new CocoonError('bad_request', t('error.serviceNeedsContainers'));
    }
    const docker = this.docker.docker;
    const engine = ENGINES[record.kind];
    const name = this.containerName(record.id);
    try {
      if (sandboxScoped(record)) return await this.pullImage(record);
      const spec = engine.container(record.adminPassword ?? '', record.container);
      let container = docker.getContainer(name);
      let exists = true;
      try {
        await container.inspect();
      } catch (err) {
        if (statusOf(err) !== 404) throw err;
        exists = false;
      }
      if (!exists) {
        const image = record.image ?? SERVICE_KINDS[record.kind].images[0]!.ref;
        if (!(await this.docker.imageDetails(image))) {
          this.setRuntime(record, { status: 'pulling', error: undefined });
          await this.docker.pullImage(image);
        }
        this.setRuntime(record, { status: 'starting', error: undefined });
        const portKey = (p: number) => `${p}/tcp`;
        container = await docker.createContainer({
          name,
          Image: image,
          Env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
          Entrypoint: spec.entrypoint,
          Cmd: spec.cmd,
          Labels: { 'cocoon.managed': 'true', 'cocoon.service': record.id },
          ExposedPorts: Object.fromEntries(spec.ports.map((p) => [portKey(p), {}])),
          HostConfig: {
            NetworkMode: this.docker.openNetwork,
            // Only the CoCoon server (and database tools on it) reach the service from outside its networks.
            PortBindings: Object.fromEntries(spec.ports.map((p) => [portKey(p), [{ HostIp: '127.0.0.1', HostPort: '' }]])),
            Mounts: spec.dataPath ? [{ Type: 'volume', Source: this.volumeName(record.id), Target: spec.dataPath }] : [],
            Memory: (record.memoryMb ?? 1024) * 1024 * 1024,
            RestartPolicy: { Name: 'unless-stopped' },
            SecurityOpt: ['no-new-privileges'],
            // Any image: fewer capabilities than the catalog images get.
            ...(record.kind === 'container' && CONTAINER_HARDENING),
          },
        });
        // Sandboxes reach the service by its id on its own internal network, which only the sandboxes that have it join
        // (not on the shared network all sandboxes sit on: they could reach services they are not attached to).
        await this.docker.ensureInternalNetwork(this.networkName(record.id));
        await docker.getNetwork(this.networkName(record.id)).connect({ Container: container.id, EndpointConfig: { Aliases: [record.id] } });
      } else {
        this.setRuntime(record, { status: 'starting', error: undefined });
        await this.isolate(record, name);
      }
      await ignoreStatus(304, () => container.start());
      await this.linkSandboxes(record);
      await this.refreshContainerState(record);

      const deadline = Date.now() + READY_TIMEOUT_MS;
      let lastError = '';
      while (Date.now() < deadline) {
        try {
          // Docker may report the published ports only a moment after the start.
          if (!this.runtime.get(record.id)?.hostPorts[this.mainPort(record)]) await this.refreshContainerState(record);
          const version = record.kind === 'container' ? await this.containerReady(record) : await engine.test(this.adminConn(record));
          await this.restoreUsers(record);
          this.setRuntime(record, { status: 'running', version, error: undefined });
          return;
        } catch (err) {
          lastError = errorText(err);
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
      throw new Error(t('error.serviceNotReady', { error: lastError }));
    } catch (err) {
      this.setRuntime(record, { status: 'error', error: (err as Error).message });
      throw err;
    }
  }

  /** Per-sandbox containers: the service itself only makes sure the image is there. */
  private async pullImage(record: ServiceRecord): Promise<void> {
    if (!(await this.docker!.imageDetails(record.image!))) {
      this.setRuntime(record, { status: 'pulling', error: undefined });
      await this.docker!.pullImage(record.image!);
    }
    const status = record.desired === 'stopped' ? 'stopped' : 'running';
    const current = this.runtime.get(record.id);
    if (current?.status !== status || current.error) this.setRuntime(record, { status, error: undefined });
  }

  /** Readiness of a shared custom container: its ready command, else something holds connections on its published main port. */
  private async containerReady(record: ServiceRecord): Promise<string> {
    const name = this.containerName(record.id);
    const c = record.container!;
    const state = (await this.docker!.docker.getContainer(name).inspect()).State;
    if (!state.Running) throw new Error(t('error.serviceContainerExited', { name, code: state.ExitCode, logs: await containerLogs(this.docker!, name, c.env) }));
    // Throws until Docker reports the published port (credentials and attach need it).
    const { port } = this.adminConn(record);
    if (c.readyCommand) {
      if (!(await commandReady(this.docker!, name, c.readyCommand))) throw new Error(t('error.serviceReadyCommandFailed'));
    } else if (!(await holdsConnection(port))) throw new Error(t('error.serviceNotListening', { port: c.port }));
    return record.image ?? '';
  }

  /** Internal network of one managed service: the service and the sandboxes that have it. */
  private networkName(serviceId: string): string {
    return `${this.prefix}${serviceId}-net`;
  }

  /**
   * Moves a service container that was created before per-service networks off the shared network. The service joins
   * its own network and the attached sandboxes follow before it leaves, so connections only break for a moment.
   */
  private async isolate(record: ServiceRecord, container: string): Promise<void> {
    const docker = this.docker!;
    try {
      await docker.ensureInternalNetwork(this.networkName(record.id));
      await docker.connectNetwork(container, this.networkName(record.id), record.id);
      await this.linkSandboxes(record);
      await docker.disconnectNetwork(container, docker.internalNetwork);
    } catch (err) {
      this.log(`service ${record.id}: moving to its own network failed`, err);
    }
  }

  /** Puts one sandbox on the network of a managed service, unless the service is bound to another workspace. */
  private async link(record: ServiceRecord, sandbox: SandboxRecord): Promise<void> {
    if (!this.docker || record.mode !== 'managed' || !sandbox.handle || sandbox.network === 'none' || sandboxScoped(record)) return;
    if (!this.servesSandbox(record, sandbox)) return;
    await this.docker.ensureInternalNetwork(this.networkName(record.id));
    await this.docker.connectNetwork(sandbox.handle, this.networkName(record.id));
  }

  private async unlink(record: ServiceRecord, sandbox: SandboxRecord): Promise<void> {
    if (!this.docker || record.mode !== 'managed' || !sandbox.handle || sandboxScoped(record)) return;
    await this.docker.disconnectNetwork(sandbox.handle, this.networkName(record.id)).catch((err) => this.log(`service ${record.id}: disconnecting ${sandbox.id} failed`, err));
  }

  private async linkSandboxes(record: ServiceRecord): Promise<void> {
    for (const sandbox of this.attachedSandboxes(record.id)) {
      await this.link(record, sandbox).catch((err) => this.log(`service ${record.id}: connecting ${sandbox.id} failed`, err));
    }
  }

  /**
   * The workspace a mock service (WireMock, Mailpit) or custom container is bound to. Those have no per-sandbox isolation
   * (whoever reaches them sees everything), so `services.add` can bind them to one workspace; without one they serve every
   * sandbox. A binding to a workspace that no longer exists counts as none.
   */
  private boundWorkspace(record: ServiceRecord): string | undefined {
    if (SERVICE_KINDS[record.kind].category === 'database' || !record.workspaceId) return undefined;
    return this.store.workspace(record.workspaceId) ? record.workspaceId : undefined;
  }

  private servesSandbox(record: ServiceRecord, sandbox: SandboxRecord): boolean {
    const bound = this.boundWorkspace(record);
    return bound === undefined || sandbox.workspaceId === bound;
  }

  private requireWorkspace(record: ServiceRecord, sandbox: SandboxRecord): void {
    if (!this.servesSandbox(record, sandbox)) throw new CocoonError('conflict', t('error.serviceOtherWorkspace', { service: this.label(record) }));
  }

  /** A sandbox moved to another workspace loses the services that are bound to the workspace it left. */
  private async onSandboxMoved(sandbox: SandboxRecord): Promise<void> {
    for (const serviceId of [...(sandbox.services ?? [])]) {
      const record = this.store.service(serviceId);
      if (record && !this.servesSandbox(record, sandbox)) await this.detach(sandbox.id, serviceId).catch((err) => this.log(`service ${serviceId}: detaching ${sandbox.id} failed`, err));
    }
  }

  /**
   * Services whose sandbox users do not survive a restart (Redis): creates them again for the sandboxes the service is
   * attached to (or just one). Provisioning is idempotent; a failure is logged and retried when an agent starts.
   */
  private async restoreUsers(record: ServiceRecord, onlySandboxId?: string): Promise<void> {
    const engine = ENGINES[record.kind];
    if (!engine.volatileUsers) return;
    for (const sandbox of this.attachedSandboxes(record.id)) {
      const db = sandbox.serviceDbs?.[record.id];
      if (!db || db.error || (onlySandboxId && sandbox.id !== onlySandboxId)) continue;
      await Promise.resolve()
        .then(() => engine.provision(this.adminConn(record), db.name, db.password))
        .catch((err) => this.log(`service ${record.id}: restoring the user of ${sandbox.id} failed`, err));
    }
  }

  private async refreshContainerState(record: ServiceRecord): Promise<void> {
    if (!this.docker) return void this.setRuntime(record, { status: 'unsupported' });
    try {
      const info = await this.docker.docker.getContainer(this.containerName(record.id)).inspect();
      const hostPorts: Record<string, number> = {};
      for (const [key, bindings] of Object.entries(info.NetworkSettings.Ports ?? {})) {
        const hostPort = Number(bindings?.[0]?.HostPort);
        if (hostPort) hostPorts[key.split('/')[0]!] = hostPort;
      }
      const current = this.runtime.get(record.id);
      const stoppedStatus = record.desired !== 'stopped' && this.autoStops(record) ? 'idle' : 'stopped';
      this.setRuntime(record, { hostPorts, status: info.State.Running ? (current?.status === 'running' ? 'running' : 'starting') : stoppedStatus });
    } catch (err) {
      if (statusOf(err) !== 404) throw err;
      this.setRuntime(record, { status: record.desired !== 'stopped' && this.autoStops(record) ? 'idle' : 'stopped', hostPorts: {} });
    }
  }

  private adminConn(record: ServiceRecord): AdminConn {
    if (sandboxScoped(record)) throw new CocoonError('bad_request', t('error.serviceSandboxScoped', { service: this.label(record) }));
    const kind = SERVICE_KINDS[record.kind];
    if (record.mode === 'external') {
      return { host: record.host ?? 'localhost', port: record.port ?? kind.port, user: record.adminUser, password: record.adminPassword, tls: record.tls };
    }
    const hostPorts = this.runtime.get(record.id)?.hostPorts ?? {};
    const port = hostPorts[this.mainPort(record)];
    // Never fall back to the default port: that could hit an unrelated server on the host.
    if (!port) throw new CocoonError('conflict', t('error.serviceUnavailable', { service: this.label(record), error: 'no published port' }));
    const ports = Object.fromEntries(Object.entries(hostPorts).map(([k, v]) => [Number(k), v]));
    return { host: '127.0.0.1', port, user: kind.defaultAdminUser, password: record.adminPassword, ports };
  }

  /** Address of a service as seen from inside a sandbox. */
  private sandboxAddress(record: ServiceRecord): { host: string; port: number; ports?: Record<number, number> } {
    if (record.kind === 'container' && record.container) return { host: sandboxScoped(record) ? 'localhost' : record.id, port: record.container.port };
    const kind = SERVICE_KINDS[record.kind];
    if (record.mode === 'managed') return { host: record.id, port: kind.port };
    // bubblewrap shares the host network; container sandboxes go through the proxy relay.
    if (!this.docker || !record.relayPort) return { host: record.host ?? 'localhost', port: record.port ?? kind.port };
    return { host: PROXY_HOST, port: record.relayPort };
  }

  private connection(record: ServiceRecord, sandbox: SandboxRecord, db: SandboxServiceDb): ServiceConnection {
    const conn = this.sandboxConn(record, db);
    const built = ENGINES[record.kind].connection(conn);
    return {
      serviceId: record.id,
      kind: record.kind,
      label: this.label(record),
      host: conn.host,
      port: conn.port,
      database: built.database,
      user: built.user,
      password: SERVICE_KINDS[record.kind].isolation === 'database' ? db.password : undefined,
      url: built.url,
      env: this.envFor(sandbox, record.id),
      error: db.error,
    };
  }

  private sandboxConn(record: ServiceRecord, db: SandboxServiceDb): SandboxConn {
    const address = this.sandboxAddress(record);
    const container = record.kind === 'container' && record.container ? { label: this.label(record), image: record.image ?? '', config: record.container } : undefined;
    return { ...address, name: db.name, password: db.password, tls: record.tls, container };
  }

  /**
   * Env vars of all (or one) attached services. The first service of each kind gets the standard names
   * (DATABASE_URL, MONGODB_URI, …); every service also gets COCOON_<ID>_URL. The sandbox env of every custom container
   * applies (on a clash the later one wins).
   */
  private envFor(sandbox: SandboxRecord, only?: string): Record<string, string> {
    const env: Record<string, string> = {};
    const seenKinds = new Set<ServiceKind>();
    let databaseUrlTaken = false;
    const hosts = new Set<string>();
    const ids = sandbox.services ?? [];
    const ordered = [...ids].sort((a, b) => Number(this.store.service(b)?.kind === 'postgres') - Number(this.store.service(a)?.kind === 'postgres'));
    for (const serviceId of ordered) {
      const record = this.store.service(serviceId);
      const db = sandbox.serviceDbs?.[serviceId];
      if (!record || !db || db.error) continue;
      const built = ENGINES[record.kind].connection(this.sandboxConn(record, db));
      const first = !seenKinds.has(record.kind);
      seenKinds.add(record.kind);
      const claimsDatabaseUrl = !databaseUrlTaken && (record.kind === 'postgres' || record.kind === 'mysql');
      if (claimsDatabaseUrl) databaseUrlTaken = true;
      if (only && only !== serviceId) continue;
      if (first || record.kind === 'container') Object.assign(env, built.env);
      env[`COCOON_${envKey(serviceId)}_URL`] = built.url;
      if (claimsDatabaseUrl) env.DATABASE_URL = built.url;
      // localhost is in NO_PROXY anyway.
      const host = this.sandboxAddress(record).host;
      if (host !== 'localhost') hosts.add(host);
    }
    // "Restricted" sandboxes send HTTP through the egress proxy, which would block the service hosts.
    if (!only && hosts.size && sandbox.network === 'egress') env.NO_PROXY = env.no_proxy = this.egress.noProxy(sandbox, [...hosts]);
    return env;
  }

  /** Writes /opt/cocoon/services.env (sourced by shells) and the agent instruction files into a running sandbox. */
  private async writeSandboxFiles(sandboxId: string): Promise<void> {
    const sandbox = this.sandboxes.record(sandboxId);
    if (sandbox.status !== 'running') return;
    const env = this.envFor(sandbox);
    const envFile = Object.entries(env).map(([k, v]) => `export ${k}=${shellQuote(v)}\n`).join('');
    // /opt/cocoon belongs to root; the file only holds this sandbox's own throwaway credentials.
    const res = await this.sandboxes.exec(sandboxId, ['sh', '-c', `printf '%s' "$CONTENT" > ${SERVICES_ENV_FILE} && chmod 644 ${SERVICES_ENV_FILE}`], {
      env: { CONTENT: envFile },
      user: 'root',
    });
    if (res.exitCode !== 0) throw new Error(res.stderr.trim());

    const notes = this.instructions(sandbox);
    const script = `
      line='[ -f ${SERVICES_ENV_FILE} ] && . ${SERVICES_ENV_FILE}'
      for rc in "$HOME/.bashrc" "$HOME/.profile"; do grep -qF "$line" "$rc" 2>/dev/null || printf '\\n%s\\n' "$line" >> "$rc"; done
      ${agentNotesScript('services')}`;
    await this.sandboxes.sh(sandboxId, script, { NOTES: notes });
  }

  private instructions(sandbox: SandboxRecord): string {
    const lines: string[] = [];
    const seenKinds = new Set<ServiceKind>();
    for (const serviceId of sandbox.services ?? []) {
      const record = this.store.service(serviceId);
      const db = sandbox.serviceDbs?.[serviceId];
      if (!record || !db || db.error) continue;
      const first = !seenKinds.has(record.kind);
      seenKinds.add(record.kind);
      const mainEnv = (first && SERVICE_KINDS[record.kind].env[0]) || `COCOON_${envKey(serviceId)}_URL`;
      lines.push(ENGINES[record.kind].instructions(this.sandboxConn(record, db), mainEnv));
    }
    if (!lines.length) return '';
    return [
      '## Shared test services (provided by CoCoon)',
      '',
      `These services run in their own containers, not in this sandbox, and are meant for development and tests. Credentials and addresses are in the environment (also in \`${SERVICES_ENV_FILE}\`).`,
      '',
      ...lines,
      ...(['postgres', 'mysql', 'redis'] as const).some((kind) => seenKinds.has(kind))
        ? ['', 'If `psql`, `mysql` or `redis-cli` are missing, the sandbox runs the slim image (database clients come with the `db` and `full` variants): connect with a client library of the project’s language instead.']
        : [],
      '',
      'Never print or commit these credentials. To start over with an empty database, drop your own objects (or ask the user to reset it in CoCoon).',
    ].join('\n');
  }

  private relays(): Relay[] {
    if (!this.docker) return [];
    return this.store
      .services()
      .filter((r) => r.mode === 'external' && r.relayPort)
      .map((r) => ({ listen: r.relayPort!, host: this.egress.reachableHost(r.host ?? 'localhost'), port: r.port ?? SERVICE_KINDS[r.kind].port }));
  }

  private info(record: ServiceRecord): ServiceInfo {
    const rt = this.runtime.get(record.id);
    const { adminPassword, desired: _d, relayPort: _r, ...service } = record;
    const webPort = record.kind === 'mailpit' ? rt?.hostPorts['8025'] : undefined;
    const attached = this.attachedSandboxes(record.id);
    // Per-sandbox containers run while a sandbox uses them, like a paused service that starts again on demand.
    const status = sandboxScoped(record) && rt?.status === 'running' && !this.inUse(record.id) ? 'idle' : rt?.status;
    return {
      ...service,
      status: status ?? (record.mode === 'managed' && !this.docker ? 'unsupported' : 'starting'),
      error: rt?.error,
      version: rt?.version,
      hasAdminPassword: Boolean(adminPassword),
      workspaceId: this.boundWorkspace(record),
      hostPorts: rt?.hostPorts ?? {},
      webUrl: webPort ? `http://127.0.0.1:${webPort}` : undefined,
      sandboxes: attached.map((s) => s.id),
      failing: attached.filter((s) => s.serviceDbs?.[record.id]?.error).map((s) => s.id),
    };
  }

  private attachedSandboxes(serviceId: string): SandboxRecord[] {
    return this.store.sandboxes().filter((s) => s.services?.includes(serviceId));
  }

  private setRuntime(record: ServiceRecord, patch: Partial<Runtime>): void {
    const current = this.runtime.get(record.id) ?? { status: 'starting' as ServiceStatus, hostPorts: {} };
    const next = { ...current, ...patch };
    for (const key of Object.keys(patch) as (keyof Runtime)[]) if (patch[key] === undefined) delete next[key];
    next.hostPorts ??= {};
    this.runtime.set(record.id, next);
    if (this.store.service(record.id)) this.publish(record);
  }

  private publish(record: ServiceRecord, excludeSandbox?: string): void {
    const info = this.info(record);
    if (excludeSandbox) info.sandboxes = info.sandboxes.filter((id) => id !== excludeSandbox);
    this.bus.publish({ type: 'service.updated', service: info });
  }

  private record(id: string): ServiceRecord {
    const record = this.store.service(id);
    if (!record) throw notFound('Service', id);
    return record;
  }

  private label(record: ServiceRecord): string {
    return record.label || (record.kind === 'container' ? record.id : SERVICE_KINDS[record.kind].label);
  }

  private mainPort(record: ServiceRecord): number {
    return record.container?.port ?? SERVICE_KINDS[record.kind].port;
  }

  private freeId(kind: ServiceKind): string {
    if (!this.store.service(kind)) return kind;
    for (let n = 2; ; n++) if (!this.store.service(`${kind}-${n}`)) return `${kind}-${n}`;
  }

  private freeRelayPort(): number {
    const used = new Set(this.store.services().map((s) => s.relayPort));
    let port = RELAY_BASE_PORT;
    while (used.has(port)) port++;
    return port;
  }

  private containerName(id: string): string {
    return `${this.prefix}${id}`;
  }

  private volumeName(id: string): string {
    return `${this.prefix}${id}-data`;
  }
}
