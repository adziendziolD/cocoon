import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { Transform } from 'node:stream';
import type { MountSettings } from 'dockerode';
import { STAGING_DIR } from '../agents/tmux.ts';
import { t } from '../i18n.ts';
import { INSTANCE, scoped } from '../instance.ts';
import { parseListening } from '../ports.ts';
import { ignoreStatus, statusOf, type DockerDriver } from '../sandbox/docker.ts';
import type { SandboxManager } from '../sandbox/manager.ts';
import type { ServiceRecord } from '../store.ts';
import { ENGINES } from './engines.ts';

export const CONTAINER_PREFIX = scoped('cocoon-svc') + '-';
/** Marks per-sandbox service containers with their sandbox id ("cocoon.sandbox" marks the sandbox containers themselves). */
export const SIDECAR_LABEL = 'cocoon.service-sandbox';
const INSTANCE_LABEL = 'cocoon.instance';
const CONFIG_LABEL = 'cocoon.config';
export const READY_TIMEOUT_MS = 120_000;
export const COPY_LIMIT_KB = 100 * 1024;
const COPY_TIMEOUT_MS = 60_000;
/** Cap of the tar stream: tar adds at least 512 bytes per entry, so there is room for many small files. */
const COPY_STREAM_LIMIT = 2 * COPY_LIMIT_KB * 1024;

/**
 * Create options of every custom container (both scopes). Images keep their user; the caps are the few that entrypoints
 * dropping privileges (gosu, su-exec, setpriv) and chowning their data folder need.
 */
export const CONTAINER_HARDENING = {
  CapDrop: ['ALL'],
  CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETUID', 'SETGID', 'KILL', 'NET_BIND_SERVICE'],
  SecurityOpt: ['no-new-privileges'],
  PidsLimit: 1024,
};

const message = (err: unknown) => (err as Error)?.message || String(err);
/** Docker reports nanoseconds; Date.parse wants at most milliseconds. */
export const startedMs = (s: string) => Date.parse(s.replace(/(\.\d{3})\d+/, '$1'));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Identifies what a sidecar was created from: a different hash means it has to be recreated. */
export const configHash = (record: ServiceRecord) =>
  createHash('sha256').update(`${record.image}\0${JSON.stringify(record.container)}\0${record.memoryMb ?? ''}`).digest('hex').slice(0, 16);

/** Runs argv in a container; true on exit 0 (a timeout of 10 s counts as false). */
export async function commandReady(docker: DockerDriver, container: string, argv: string[]): Promise<boolean> {
  const res = await docker.exec(container, argv, { timeoutMs: 10_000 }).catch(() => undefined);
  return res?.exitCode === 0;
}

/** Output of a non-TTY container log: frames of an 8-byte header (stream, 0, 0, 0, size) and the payload. */
function demux(buf: Buffer): string {
  let out = '';
  for (let i = 0; i + 8 <= buf.length; ) {
    const size = buf.readUInt32BE(i + 4);
    out += buf.subarray(i + 8, i + 8 + size).toString('utf8');
    i += 8 + size;
  }
  return out;
}

/** The last lines of a container's output, for error texts (members see those too: capped, `env` values masked). */
export async function containerLogs(docker: DockerDriver, name: string, env: Record<string, string> = {}): Promise<string> {
  const buf = await docker.docker
    .getContainer(name)
    .logs({ stdout: true, stderr: true, tail: 20, follow: false })
    .catch(() => undefined);
  if (!buf) return '';
  let text = demux(buf);
  // shortcut: masks only verbatim values of 4 or more characters; encoded or derived forms still show.
  for (const value of Object.values(env)) if (value.length >= 4) text = text.replaceAll(value, '***');
  return text.trim().slice(-2000);
}

/**
 * Custom containers with scope "sandbox": one container per (service, sandbox) in the sandbox's network namespace
 * (`NetworkMode container:<sandbox>`), so the sandbox reaches it on localhost. It knows nothing about records beyond what
 * it is given; the ServiceManager decides when a sidecar is wanted. All work on one sidecar runs one at a time.
 */
export class Sidecars {
  private readonly ops = new Map<string, Promise<void>>();

  constructor(private readonly deps: { docker: DockerDriver; sandboxes: SandboxManager; log: (msg: string, err?: unknown) => void }) {}

  private get instance(): string {
    const owner = this.deps.docker.userId;
    return owner ? `${INSTANCE}-${owner}` : INSTANCE;
  }

  /** Sandbox ids contain "_", service ids never do: names cannot clash. */
  name(serviceId: string, sandboxId: string): string {
    return `${CONTAINER_PREFIX}${serviceId}-${sandboxId}`;
  }

  volume(serviceId: string, sandboxId: string): string {
    return `${this.name(serviceId, sandboxId)}-data`;
  }

  /** Runs fn after everything queued for the same sidecar. */
  private run(serviceId: string, sandboxId: string, fn: () => Promise<void>): Promise<void> {
    const key = `${serviceId}/${sandboxId}`;
    const next = (this.ops.get(key) ?? Promise.resolve()).then(fn);
    const tail = next.catch(() => undefined).finally(() => {
      if (this.ops.get(key) === tail) this.ops.delete(key);
    });
    this.ops.set(key, tail);
    return next;
  }

  /**
   * Unwanted → stopped; healthy (running, started after the sandbox, same config) → left alone; otherwise recreated, files
   * copied, started and waited for. Throws on failure (the container is removed then, its data volume kept). `force`
   * recreates a healthy one too (re-copies the files). The image must exist.
   */
  ensure(live: ServiceRecord, sandboxId: string, wanted: () => boolean, opts: { force?: boolean } = {}): Promise<void> {
    return this.run(live.id, sandboxId, async () => {
      // One snapshot: settings, image and config label always describe the same config (an update meanwhile shows as a
      // hash mismatch next time).
      const record = structuredClone(live);
      const name = this.name(record.id, sandboxId);
      if (!wanted()) return this.stopNow(name);
      const raw = this.deps.docker.docker;
      const sandbox = this.deps.sandboxes.record(sandboxId);
      const handle = sandbox.handle!;
      const sb = await raw.getContainer(handle).inspect();
      // Docker is still (re)starting the sandbox: the started hook or the next tick comes back.
      if (!sb.State.Running) return;
      const cur = await raw
        .getContainer(name)
        .inspect()
        .catch((err) => {
          if (statusOf(err) !== 404) throw err;
          return undefined;
        });
      const healthy = cur?.State.Running && startedMs(cur.State.StartedAt) >= startedMs(sb.State.StartedAt) && cur.Config.Labels?.[CONFIG_LABEL] === configHash(record);
      if (healthy && !opts.force) return;
      // A fresh container on every start (data lives in the volume): no stale network namespace, freshly copied files.
      await ignoreStatus(404, () => raw.getContainer(name).remove({ force: true, v: true }));

      const c = record.container!;
      const ports = [c.port, ...(c.extraPorts ?? [])];
      const busy = (await this.listening(sandboxId)).find((p) => ports.includes(p));
      if (busy) throw new Error(t('error.servicePortInSandbox', { port: busy }));

      const spec = ENGINES.container.container('', c);
      const container = await raw.createContainer({
        name,
        Image: record.image,
        Env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
        Entrypoint: spec.entrypoint,
        Cmd: spec.cmd,
        Labels: { 'cocoon.managed': 'true', 'cocoon.service': record.id, [SIDECAR_LABEL]: sandboxId, [INSTANCE_LABEL]: this.instance, [CONFIG_LABEL]: configHash(record) },
        HostConfig: {
          // Ports, hostname, DNS and extra hosts come from the sandbox (Docker rejects them in this mode).
          NetworkMode: `container:${handle}`,
          // Labelled so that sweep() finds a volume whose container is gone (dockerode's type wants every option).
          Mounts: spec.dataPath
            ? [{ Type: 'volume', Source: this.volume(record.id, sandboxId), Target: spec.dataPath, VolumeOptions: { Labels: { 'cocoon.service': record.id, [SIDECAR_LABEL]: sandboxId, [INSTANCE_LABEL]: this.instance } } as unknown as MountSettings['VolumeOptions'] }]
            : [],
          Memory: (record.memoryMb ?? 1024) * 1024 * 1024,
          ...CONTAINER_HARDENING,
          // cocoond restarts it after the sandbox: it needs the sandbox's current network namespace.
          RestartPolicy: { Name: 'no' },
        },
      });
      try {
        for (const file of c.files ?? []) await this.copy(sandboxId, handle, name, file);
        // Podman would start a stopped sandbox as a dependency.
        if (!wanted() || !(await raw.getContainer(handle).inspect()).State.Running) return;
        await container.start();
        await this.waitReady(record, sandboxId, name, wanted);
      } catch (err) {
        // Nothing half-copied stays behind, and the next ensure must not take a running container for healthy.
        await ignoreStatus(404, () => raw.getContainer(name).remove({ force: true, v: true })).catch(() => undefined);
        throw err;
      }
    });
  }

  stop(serviceId: string, sandboxId: string): Promise<void> {
    return this.run(serviceId, sandboxId, () => this.stopNow(this.name(serviceId, sandboxId)));
  }

  /** Removes the container and its data volume. */
  remove(serviceId: string, sandboxId: string): Promise<void> {
    return this.run(serviceId, sandboxId, async () => {
      const raw = this.deps.docker.docker;
      await ignoreStatus(404, () => raw.getContainer(this.name(serviceId, sandboxId)).remove({ force: true, v: true }));
      await ignoreStatus(404, () => raw.getVolume(this.volume(serviceId, sandboxId)).remove());
    });
  }

  /** Removes every sidecar of a sandbox, also ones it is no longer attached to (Podman refuses to remove a sandbox with dependents). */
  async removeAll(sandboxId: string, serviceIds: string[]): Promise<void> {
    const labelled = (await this.list()).filter((c) => c.sandboxId === sandboxId).map((c) => c.serviceId);
    for (const serviceId of new Set([...serviceIds, ...labelled])) {
      await this.remove(serviceId, sandboxId).catch((err) => this.deps.log(`service ${serviceId}: removing the container of ${sandboxId} failed`, err));
    }
  }

  /** Removes sidecars of this instance that `keep` does not know (left by a crash during delete or detach). */
  async sweep(keep: (serviceId: string, sandboxId: string) => boolean): Promise<void> {
    for (const { serviceId, sandboxId } of await this.list()) {
      if (keep(serviceId, sandboxId)) continue;
      this.deps.log(`service ${serviceId}: removing the orphaned container of ${sandboxId}`);
      await this.remove(serviceId, sandboxId).catch((err) => this.deps.log(`service ${serviceId}: removing the container of ${sandboxId} failed`, err));
    }
  }

  /** Sidecars of this instance, by their containers and by their data volumes (one may outlive the other). */
  private async list(): Promise<{ serviceId: string; sandboxId: string }[]> {
    const raw = this.deps.docker.docker;
    const containers = await raw.listContainers({ all: true, filters: { label: [SIDECAR_LABEL] } });
    const { Volumes: volumes } = await raw.listVolumes({ filters: { label: [SIDECAR_LABEL] } });
    // The label, not the name: the default instance's prefix "cocoon-svc-" is a prefix of every other instance's names.
    const pairs = [...containers, ...(volumes ?? [])]
      .map((c) => c.Labels ?? {})
      .filter((l) => (l[INSTANCE_LABEL] ?? '') === this.instance && l['cocoon.service'])
      .map((l) => ({ serviceId: l['cocoon.service']!, sandboxId: l[SIDECAR_LABEL]! }));
    return [...new Map(pairs.map((p) => [`${p.serviceId}/${p.sandboxId}`, p])).values()];
  }

  private async stopNow(name: string): Promise<void> {
    await ignoreStatus(304, () => this.deps.docker.docker.getContainer(name).stop({ t: 10 })).catch((err) => {
      if (statusOf(err) !== 404) throw err;
    });
  }

  /** Listening ports in the sandbox's network namespace, read in the sandbox (the sidecar needs no tools for it). */
  private async listening(sandboxId: string): Promise<number[]> {
    const res = await this.deps.sandboxes.exec(sandboxId, ['sh', '-c', 'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null'], { timeoutMs: 10_000 });
    return parseListening(res.stdout).map((p) => p.port);
  }

  /** Until the ready command succeeds or the main port listens. Gives up silently once the sidecar is no longer wanted. */
  private async waitReady(record: ServiceRecord, sandboxId: string, name: string, wanted: () => boolean): Promise<void> {
    const c = record.container!;
    const raw = this.deps.docker.docker;
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let last = '';
    while (Date.now() < deadline) {
      if (!wanted()) return;
      const state = (await raw.getContainer(name).inspect()).State;
      // Restart policy "no": an exited sidecar does not come back by itself.
      if (!state.Running) throw new Error(t('error.serviceContainerExited', { name, code: state.ExitCode, logs: await containerLogs(this.deps.docker, name, c.env) }));
      try {
        if (c.readyCommand) {
          if (await commandReady(this.deps.docker, name, c.readyCommand)) return;
          last = t('error.serviceReadyCommandFailed');
        } else {
          if ((await this.listening(sandboxId)).includes(c.port)) return;
          last = t('error.serviceNotListening', { port: c.port });
        }
      } catch (err) {
        last = message(err);
      }
      await sleep(1000);
    }
    throw new Error(t('error.serviceNotReady', { error: last }));
  }

  /**
   * Copies a file or folder from the sandbox into the (created, not started) sidecar, extracted into the parent of `to`,
   * which must exist in the image. Staged and packed by `tar` as the sandbox user inside the sandbox and streamed in, so
   * only what that user may read gets copied; the daemon never resolves a path the sandbox user controls. The stream is
   * capped (sparse files or a file grown after the size check cannot get past it).
   */
  private async copy(sandboxId: string, handle: string, container: string, file: { from: string; to: string }): Promise<void> {
    const nameInTar = posix.basename(file.to);
    let staged: string | undefined;
    let tar: Awaited<ReturnType<DockerDriver['execStream']>> | undefined;
    let timer: NodeJS.Timeout | undefined;
    let tooLarge = false;
    try {
      // Apparent size, checked before anything is copied (busybox du lacks --apparent-size: blocks then; the stream cap
      // holds either way). cp -H follows a symlinked source like a bind mount does; links inside stay links.
      const script = `set -e
        find ${STAGING_DIR} -maxdepth 1 -name 'svc.*' -mmin +10 -exec rm -rf {} + 2>/dev/null || true
        [ -e "$FROM" ] || { echo "$FROM: not found" >&2; exit 2; }
        size=$({ du -skH --apparent-size "$FROM" 2>/dev/null || du -skH "$FROM"; } | cut -f1)
        [ "$size" -le ${COPY_LIMIT_KB} ] || { echo "$TOO_LARGE" >&2; exit 3; }
        S=$(mktemp -d ${STAGING_DIR}/svc.XXXXXX)
        cp -aH "$FROM" "$S/$NAME"
        printf %s "$S"`;
      const tooLargeText = t('error.serviceCopyTooLarge', { path: file.from });
      staged = (await this.deps.sandboxes.sh(sandboxId, script, { FROM: file.from, NAME: nameInTar, TOO_LARGE: tooLargeText })).trim();
      const run = (tar = await this.deps.docker.execStream(handle, ['tar', '-C', staged, '-cf', '-', nameInTar]));
      let bytes = 0;
      const capped = new Transform({
        transform(chunk: Buffer, _enc, done) {
          bytes += chunk.length;
          if (bytes <= COPY_STREAM_LIMIT) return done(null, chunk);
          // Cut off: the archive ends here, the request completes and the container is removed by the caller.
          tooLarge = true;
          run.close();
          done();
        },
      });
      const put = this.deps.docker.docker.getContainer(container).putArchive(run.stdout.pipe(capped), { path: posix.dirname(file.to) });
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => (run.close(), reject(new Error(t('error.timeout', { ms: COPY_TIMEOUT_MS })))), COPY_TIMEOUT_MS);
      });
      put.catch(() => undefined);
      try {
        await Promise.race([put, timeout]);
      } catch (err) {
        if (!tooLarge) throw err;
      }
      if (tooLarge) throw new Error(tooLargeText);
      const res = await Promise.race([run.done, timeout]);
      if (res.exitCode !== 0) throw new Error(res.stderr.trim() || t('error.exitCode', { code: res.exitCode }));
    } catch (err) {
      throw new Error(t('error.serviceCopyFailed', { path: file.from, error: message(err) }));
    } finally {
      clearTimeout(timer);
      tar?.close();
      if (staged) await this.deps.sandboxes.exec(sandboxId, ['rm', '-rf', staged]).catch(() => undefined);
    }
  }
}
