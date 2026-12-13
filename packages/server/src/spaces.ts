import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ActivityLog } from './activity.ts';
import { AgentManager } from './agents/manager.ts';
import type { Principal } from './auth/principal.ts';
import { AuthService, type AuthDeps } from './auth/users.ts';
import { CodexLogin } from './codex-login.ts';
import type { Config } from './config.ts';
import { EgressManager } from './egress.ts';
import { EnvService } from './env.ts';
import { CocoonError } from './errors.ts';
import { EventBus } from './events.ts';
import { JiraService } from './jira.ts';
import { IssueService } from './github-issues.ts';
import { t } from './i18n.ts';
import { ImageService } from './images.ts';
import { Notifier } from './notifications.ts';
import { PortService } from './ports.ts';
import { ProviderService } from './providers.ts';
import { createRpc, type Rpc, type RpcContext } from './rpc.ts';
import { DockerDriver } from './sandbox/docker.ts';
import type { SandboxDriver } from './sandbox/driver.ts';
import { SandboxManager } from './sandbox/manager.ts';
import { WorkspaceService } from './sandbox/workspace.ts';
import { ScheduleService } from './schedules.ts';
import { SecretsService } from './secrets.ts';
import { ServiceManager } from './services/manager.ts';
import { SettingsService } from './settings.ts';
import { Store } from './store.ts';
import { TaskSharing } from './task-sharing.ts';
import { TaskService } from './tasks.ts';
import { TokenService } from './tokens.ts';
import { UpdateService } from './updates.ts';
import { WorkspaceService as WorkspacesService } from './workspaces.ts';

type Space = RpcContext & { bus: EventBus; rpc: Rpc };
type Log = (msg: string, err?: unknown) => void;

/**
 * The installation owns authentication, updates, the toolbox and machine policy.
 * Everything that executes work, holds credentials or publishes user events is constructed
 * once per account. Background jobs keep the same dependencies as their initiating request.
 */
export function createSpaces(config: Config, backend: SandboxDriver, restart: () => void, log: Log, deps: AuthDeps = {}) {
  const members = new Map<string, Space>();
  const accounts = new Store(config.dataDir);
  const events = new EventBus();
  const audit = new ActivityLog(events);
  const policy = new SettingsService(accounts, events, config.seedSettings);
  const images = new ImageService(backend, config, policy, accounts, events);
  const updates = new UpdateService(config, backend, images, accounts, events, audit, restart, log);
  const tokens = new TokenService(accounts, config.token);
  const sharing = new TaskSharing(accounts);
  const auth = new AuthService(accounts, tokens, audit, config.auth, { log, ...deps, onAccountChange: accountChanged });
  const installation = build(accounts, events, audit, policy);
  let live = false;

  function build(store: Store, bus: EventBus, activity: ActivityLog, settings: SettingsService): Space {
    const parent = store.userId ? installation : undefined;
    const driver = store.userId && backend instanceof DockerDriver ? new DockerDriver(backend.kind, backend.socketPath, store.userId) : backend;
    const secrets = new SecretsService(store);
    const codexLogin = new CodexLogin(secrets, activity, log);
    const providers = new ProviderService(settings, secrets);
    const egress = new EgressManager(driver, store, settings, secrets, providers, images, bus, {
      proxyScript: join(config.imagesDir, 'egress-proxy', 'proxy.mjs'),
      processPort: config.proxyPort,
      sharedProcess: driver instanceof DockerDriver ? undefined : parent?.egress,
    }, log);
    const sandboxes = new SandboxManager(settings, secrets, driver, store, bus, egress);
    const workspace = new WorkspaceService(sandboxes, driver, secrets);
    const services = new ServiceManager(driver, store, bus, sandboxes, egress, log);
    const envs = new EnvService(store, settings, sandboxes, driver, egress, activity, log);
    sandboxes.addHooks(envs);
    const agents = new AgentManager(settings, secrets, providers, driver, sandboxes, store, bus, egress, services, envs, codexLogin, log);
    const ports = new PortService(config, driver, store, sandboxes, bus, activity, log, parent?.ports);
    const notifier = new Notifier(settings, store, bus, config.publicUrl, log);
    const workspaces = new WorkspacesService(store, bus, activity);
    const tasks = new TaskService(store, bus, settings, workspaces, sandboxes, workspace, agents, notifier, log, secrets);
    settings.addGuard((next) => tasks.assertWorkflowsUnused(next.workflows));
    const jira = new JiraService(store, bus, workspaces, tasks);
    const issues = new IssueService(workspaces, tasks, secrets);
    const schedules = new ScheduleService(store, bus, settings, workspaces, tasks, activity, log);
    const ctx = { driver, store, settings, secrets, providers, tokens, auth, images, egress, activity, sandboxes, workspace, agents, workspaces, tasks, notifier, services, updates, ports, envs, issues, jira, schedules, codexLogin, sharing, installationEgress: parent?.egress };
    sharing.register({ store, bus });
    return { ...ctx, bus, rpc: createRpc(ctx) };
  }

  // Never reuse an account name as a path or a grant. A recreated username gets a new id.
  function directory(id: string): string {
    if (!/^us_[a-f0-9]{12}$/.test(id)) throw new Error('Invalid account id');
    return join(config.dataDir, 'spaces', id);
  }

  function open(id: string): Space {
    const store = new Store(directory(id), id);
    const bus = new EventBus();
    const space = build(store, bus, new ActivityLog(bus), new SettingsService(store, bus, undefined, policy));
    members.set(id, space);
    if (live) activate(space);
    return space;
  }

  function spaceFor(caller: Principal): Space {
    if (caller.userId === undefined) return installation;
    const user = accounts.user(caller.userId);
    if (!user || user.disabled) throw new CocoonError('unauthorized', t('error.unauthorized'));
    return members.get(user.id) ?? open(user.id);
  }

  // Relay only installation events. In particular never forward the installation's
  // settings object, activity, sandbox ids or task payloads to personal buses.
  const policySnapshot = () => {
    const { sandbox, egress, status } = policy.get();
    return JSON.stringify({ sandbox, egress, status });
  };
  let previousPolicy = policySnapshot();
  events.subscribe((event) => {
    if (event.type === 'settings.updated') {
      const current = policySnapshot();
      if (current === previousPolicy) return;
      previousPolicy = current;
    } else if (event.type !== 'image.build' && event.type !== 'update.progress' && event.type !== 'update.status') return;
    for (const space of members.values()) {
      if (event.type === 'settings.updated') space.settings.publish();
      else if (accounts.user(space.store.userId!)?.role === 'admin') space.bus.publish(event);
    }
  });

  function activate(space: Space): void {
    space.agents.start();
    space.tasks.startEngine();
    space.schedules.start();
    if (space !== installation) {
      void space.ports.start().catch((err) => log('starting personal ports failed', err));
      const ready = space.driver instanceof DockerDriver && (space.store.sandboxes().length || space.store.services().length)
        ? space.egress.ensure().catch((err) => log('starting personal proxy failed', err))
        : Promise.resolve();
      void ready.then(() => {
        if (members.has(space.store.userId!) && !accounts.user(space.store.userId!)?.disabled) return space.services.start();
      }).catch((err) => log('starting personal services failed', err));
    }
  }

  function pause(space: Space): void {
    space.agents.stop();
    space.tasks.stopEngine();
    space.schedules.stop();
    space.services.stop();
    space.ports.stop();
  }

  function accountChanged(id: string): void {
    const user = accounts.user(id);
    sharing.accountChanged(id);
    const space = members.get(id);
    if (!space) return;
    const active = Boolean(user && !user.disabled);
    space.sandboxes.setActive(active);
    space.egress.setActive(active);
    space.ports.setActive(active);
    if (active) {
      if (live) activate(space);
      return;
    }
    pause(space);
    for (const sandbox of space.store.sandboxes()) {
      if (sandbox.status === 'running') void space.sandboxes.stop(sandbox.id).catch((err) => log('stopping account sandbox failed', err));
    }
    if (!user) {
      members.delete(id);
      space.ports.dispose();
      void space.egress.dispose().catch((err) => log('removing account proxy failed', err));
      for (const service of space.store.services()) {
        if (service.mode === 'managed') void space.services.stopService(service.id).catch((err) => log('stopping account service failed', err));
      }
    }
  }

  async function restore(): Promise<void> {
    for (const user of accounts.users()) {
      if (!existsSync(directory(user.id))) continue;
      const space = open(user.id);
      if (user.disabled) accountChanged(user.id);
      else await space.sandboxes.reconcile(log);
    }
    await installation.sandboxes.reconcile(log);
  }

  function start(): void {
    live = true;
    auth.start();
    activate(installation);
    for (const [id, space] of members) if (!accounts.user(id)?.disabled) activate(space);
    updates.start();
  }

  function stop(): void {
    live = false;
    auth.stop();
    updates.stop();
    for (const space of [installation, ...members.values()]) pause(space);
  }

  return { installation, spaceFor, auth, restore, start, stop };
}
