import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EgressManager } from '../egress.ts';
import type { EventBus } from '../events.ts';
import { DockerDriver } from '../sandbox/docker.ts';
import type { SandboxManager } from '../sandbox/manager.ts';
import type { SandboxRecord, ServiceRecord, Store } from '../store.ts';
import { ENGINES } from './engines.ts';
import { ServiceManager } from './manager.ts';
import { COPY_LIMIT_KB, containerLogs, SIDECAR_LABEL, startedMs } from './sidecars.ts';

// Network isolation of managed services: every service gets its own internal network that only the sandboxes with the
// service join, and mock services (WireMock, Mailpit) serve one workspace. Docker is faked: no containers are touched.

const SHARED = 'cocoon-internal';
const notFound = () => Object.assign(new Error('not found'), { statusCode: 404 });
const T0 = '2026-01-01T00:00:00.000000000Z';

interface FakeContainer {
  running: boolean;
  startedAt?: string;
  exitCode?: number;
  labels?: Record<string, string>;
}

function fakeDocker(legacy: string[] = []) {
  /** network → attached containers */
  const networks = new Map<string, Set<string>>([[SHARED, new Set(['sb-a-container', 'sb-b-container', 'sb-c-container'])]]);
  const containers = new Map<string, FakeContainer>([
    ['sb-a-container', { running: true, startedAt: T0 }],
    ['sb-b-container', { running: true, startedAt: T0 }],
    ['sb-c-container', { running: true, startedAt: T0 }],
  ]);
  let clock = 1;
  /** A later Docker timestamp each call (nanoseconds, like Docker). */
  const now = () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString().replace('Z', '123456Z');
  /** Containers that exit right after their start. */
  const crashing = new Set<string>();
  /** Container operations (create, putArchive, start, stop, remove), in order. */
  const ops: string[] = [];
  const log: string[] = [];
  const created: any[] = [];
  const aliases = new Map<string, string[]>();
  /** Volume → labels. */
  const volumes = new Map<string, Record<string, string>>();
  /** The daemon is unreachable (Docker Desktop restarting). */
  const state = { down: false };
  const unreachable = () => Object.assign(new Error('connect ENOENT /var/run/docker.sock'), { code: 'ENOENT' });
  for (const name of legacy) {
    containers.set(name, { running: true });
    networks.get(SHARED)!.add(name);
  }
  const nets = (container: string) => Object.fromEntries([...networks].filter(([, members]) => members.has(container)).map(([n]) => [n, { IPAddress: '10.0.0.2' }]));
  const container = (name: string) => ({
    id: name,
    inspect: async () => {
      if (state.down) throw unreachable();
      const c = containers.get(name);
      if (!c) throw notFound();
      return {
        State: { Running: c.running, StartedAt: c.startedAt ?? T0, ExitCode: c.exitCode ?? 0 },
        Config: { Labels: c.labels ?? {} },
        NetworkSettings: { Networks: nets(name), Ports: { '5432/tcp': [{ HostPort: '32771' }], '6379/tcp': [{ HostPort: '32772' }], '8080/tcp': [{ HostPort: '32768' }], '1025/tcp': [{ HostPort: '32769' }], '8025/tcp': [{ HostPort: '32770' }] } },
      };
    },
    start: async () => {
      const c = containers.get(name)!;
      Object.assign(c, crashing.has(name) ? { running: false, exitCode: 1 } : { running: true, startedAt: now() });
      ops.push(`start ${name}`);
    },
    stop: async () => {
      const c = containers.get(name);
      if (!c) throw notFound();
      if (!c.running) throw Object.assign(new Error('not modified'), { statusCode: 304 });
      c.running = false;
      ops.push(`stop ${name}`);
    },
    remove: async (opts?: { v?: boolean }) => {
      if (!containers.delete(name)) throw notFound();
      ops.push(`remove ${name}${opts?.v ? ' v' : ''}`);
    },
    putArchive: async (tar: AsyncIterable<Buffer>, opts: { path: string }) => {
      ops.push(`putArchive ${name} ${opts.path}`);
      for await (const _chunk of tar); // reads the whole stream, like the daemon
    },
    logs: async () => {
      const text = Buffer.from('Error: address already in use\n');
      const header = Buffer.from([2, 0, 0, 0, 0, 0, 0, text.length]);
      return Buffer.concat([header, text]);
    },
  });
  const docker = {
    getNetwork: (name: string) => ({
      inspect: async () => {
        if (!networks.has(name)) throw notFound();
        return { Containers: Object.fromEntries([...networks.get(name)!].map((c) => [c, {}])) };
      },
      connect: async (opts: { Container: string; EndpointConfig?: { Aliases: string[] } }) => {
        networks.get(name)!.add(opts.Container);
        if (opts.EndpointConfig) aliases.set(`${name}/${opts.Container}`, opts.EndpointConfig.Aliases);
        log.push(`connect ${opts.Container} ${name}`);
      },
      disconnect: async (opts: { Container: string }) => {
        networks.get(name)!.delete(opts.Container);
        log.push(`disconnect ${opts.Container} ${name}`);
      },
      remove: async () => {
        networks.delete(name);
        log.push(`remove ${name}`);
      },
    }),
    createNetwork: async (opts: { Name: string; Internal: boolean }) => {
      expect(opts.Internal).toBe(true);
      networks.set(opts.Name, new Set());
      log.push(`create ${opts.Name}`);
    },
    getContainer: (name: string) => container(name),
    createContainer: async (opts: { name: string; Labels?: Record<string, string> }) => {
      created.push(opts);
      containers.set(opts.name, { running: false, labels: opts.Labels });
      ops.push(`create ${opts.name}`);
      return container(opts.name);
    },
    listContainers: async (opts: { filters: { label: string[] } }) => {
      expect(opts.filters.label).toEqual([SIDECAR_LABEL]);
      return [...containers].filter(([, c]) => c.labels?.[SIDECAR_LABEL]).map(([n, c]) => ({ Names: [`/${n}`], Labels: c.labels }));
    },
    getImage: () => ({ inspect: async () => (state.down ? Promise.reject(unreachable()) : { Created: '', Size: 1, Config: {}, RepoDigests: [] }) }),
    listImages: async () => [],
    pull: async () => Promise.reject(unreachable()),
    ping: async () => (state.down ? Promise.reject(unreachable()) : 'OK'),
    getVolume: (name: string) => ({ remove: async () => void (volumes.delete(name), ops.push(`remove volume ${name}`)) }),
    listVolumes: async (opts: { filters: { label: string[] } }) => {
      expect(opts.filters.label).toEqual([SIDECAR_LABEL]);
      return { Volumes: [...volumes].filter(([, labels]) => labels[SIDECAR_LABEL]).map(([Name, Labels]) => ({ Name, Labels })) };
    },
  };
  const driver = new DockerDriver('docker');
  Object.defineProperty(driver, 'docker', { value: docker });
  return { driver, networks, log, created, aliases, containers, ops, crashing, now, volumes, state };
}

const sandbox = (id: string, workspaceId?: string, extra: Partial<SandboxRecord> = {}): SandboxRecord =>
  ({ id, handle: `${id}-container`, status: 'running', network: 'egress', proxyToken: 't', workspaceId, services: [], serviceDbs: {}, ...extra }) as SandboxRecord;

const mock = (id: string, kind: 'wiremock' | 'mailpit' = 'wiremock', extra: Partial<ServiceRecord> = {}): ServiceRecord =>
  ({ id, kind, mode: 'managed', attach: 'all', createdAt: '', adminPassword: 'admin', desired: 'running', autoStop: false, ...extra }) as ServiceRecord;

/** /proc/net/tcp lines of listening sockets. */
const procNet = (ports: number[]) => ports.map((p, i) => `  ${i}: 00000000:${p.toString(16).toUpperCase().padStart(4, '0')} 00000000:0000 0A 0 0`).join('\n');

function setup(services: ServiceRecord[], sandboxes: SandboxRecord[], docker = fakeDocker(), workspaces = new Set(['ws1', 'ws2', 'ws3', 'ws9'])) {
  const svc = new Map(services.map((s) => [s.id, s]));
  const sbs = new Map(sandboxes.map((s) => [s.id, s]));
  const store = {
    services: () => [...svc.values()],
    service: (id: string) => svc.get(id),
    putService: (r: ServiceRecord) => svc.set(r.id, r),
    deleteService: (id: string) => svc.delete(id),
    retainedService: () => undefined,
    deleteRetainedService: () => undefined,
    putRetainedService: () => undefined,
    sandboxes: () => [...sbs.values()],
    workspace: (id: string) => (workspaces.has(id) ? {} : undefined),
  } as unknown as Store;
  let hooks: any;
  /** Ports a process in the sandbox listens on (by sandbox id). */
  const busy = new Map<string, number[]>();
  // In the shared network namespace the sandbox sees the ports of its running sidecars.
  const listening = (sandboxId: string) => [
    ...(busy.get(sandboxId) ?? []),
    ...[...docker.containers.values()].filter((c) => c.running && c.labels?.[SIDECAR_LABEL] === sandboxId).map((c) => svc.get(c.labels!['cocoon.service']!)?.container?.port ?? 0),
  ];
  const sandboxManager = {
    addHooks: (h: unknown) => (hooks = h),
    record: (id: string) => sbs.get(id)!,
    update: (id: string, patch: Partial<SandboxRecord>) => sbs.set(id, { ...sbs.get(id)!, ...patch }),
    exec: vi.fn(async (id: string, command: string[]) => ({ exitCode: 0, stdout: command.join(' ').includes('/proc/net/tcp') ? procNet(listening(id)) : '', stderr: '' })),
    sh: vi.fn(async () => '/opt/cocoon/tmp/svc.abc123'),
  } as unknown as SandboxManager;
  const egress = { setRelaySource: vi.fn(), writePolicy: vi.fn(), noProxy: () => '' } as unknown as EgressManager;
  const log = vi.fn();
  const manager = new ServiceManager(docker.driver, store, { publish: vi.fn() } as unknown as EventBus, sandboxManager, egress, log);
  return { manager, docker, hooks: () => hooks, svc, sbs, log, workspaces, busy, sandboxManager };
}

beforeEach(() => {
  vi.spyOn(ENGINES.wiremock, 'test').mockResolvedValue('WireMock');
  vi.spyOn(ENGINES.mailpit, 'test').mockResolvedValue('Mailpit');
});
afterEach(() => vi.restoreAllMocks());

describe('per-service networks', () => {
  it('puts a new service on its own network instead of the one all sandboxes share', async () => {
    const { manager, docker } = setup([mock('wiremock')], [sandbox('sb-a', 'ws1', { services: ['wiremock'] })]);
    await manager.startService('wiremock');
    expect(docker.log).toContain('create cocoon-svc-wiremock-net');
    expect(docker.networks.get('cocoon-svc-wiremock-net')).toContain('cocoon-svc-wiremock');
    expect(docker.networks.get(SHARED)).not.toContain('cocoon-svc-wiremock');
    expect(docker.aliases.get('cocoon-svc-wiremock-net/cocoon-svc-wiremock')).toEqual(['wiremock']);
    // Only the sandbox that has the service joins its network.
    expect([...docker.networks.get('cocoon-svc-wiremock-net')!].sort()).toEqual(['cocoon-svc-wiremock', 'sb-a-container']);
  });

  it('moves a service from before this change off the shared network, sandboxes first', async () => {
    const docker = fakeDocker(['cocoon-svc-wiremock']);
    const { manager } = setup([mock('wiremock')], [sandbox('sb-a', 'ws1', { services: ['wiremock'] })], docker);
    await manager.startService('wiremock');
    expect(docker.log).toEqual([
      'create cocoon-svc-wiremock-net',
      'connect cocoon-svc-wiremock cocoon-svc-wiremock-net',
      'connect sb-a-container cocoon-svc-wiremock-net',
      'disconnect cocoon-svc-wiremock cocoon-internal',
    ]);
    expect(docker.networks.get(SHARED)).not.toContain('cocoon-svc-wiremock');
    expect(docker.networks.get('cocoon-svc-wiremock-net')).toContain('sb-a-container');
  });

  it('connects a sandbox to the service network on attach and disconnects it on detach', async () => {
    const { manager, docker } = setup([mock('mails', 'mailpit')], [sandbox('sb-a', 'ws1'), sandbox('sb-b', 'ws1')]);
    await manager.startService('mails');
    await manager.attach('sb-a', 'mails');
    expect([...docker.networks.get('cocoon-svc-mails-net')!].sort()).toEqual(['cocoon-svc-mails', 'sb-a-container']);
    await manager.detach('sb-a', 'mails');
    expect([...docker.networks.get('cocoon-svc-mails-net')!]).toEqual(['cocoon-svc-mails']);
  });

  it('removes the network with the service', async () => {
    const { manager, docker } = setup([mock('wiremock')], [sandbox('sb-a', 'ws1')]);
    await manager.startService('wiremock');
    await manager.remove('wiremock', true);
    expect(docker.log).toContain('remove cocoon-svc-wiremock-net');
    expect(docker.networks.has('cocoon-svc-wiremock-net')).toBe(false);
  });
});

describe('mock services bound to a workspace', () => {
  it('without a binding a mock service serves every workspace and never binds itself', async () => {
    const { manager, svc, docker } = setup([mock('wiremock')], [sandbox('sb-a', 'ws1'), sandbox('sb-b', 'ws2'), sandbox('sb-c')]);
    await manager.startService('wiremock');
    for (const id of ['sb-a', 'sb-b', 'sb-c']) await manager.attach(id, 'wiremock');
    expect(svc.get('wiremock')!.workspaceId).toBeUndefined();
    expect((await manager.list()).find((s) => s.id === 'wiremock')!.workspaceId).toBeUndefined();
    expect([...docker.networks.get('cocoon-svc-wiremock-net')!].sort()).toEqual(['cocoon-svc-wiremock', 'sb-a-container', 'sb-b-container', 'sb-c-container']);
  });

  it('new sandboxes of every workspace get an unbound service automatically', async () => {
    const { manager, hooks, sbs } = setup([mock('wiremock')], [sandbox('sb-a', 'ws1'), sandbox('sb-b', 'ws2')]);
    await manager.startService('wiremock');
    await hooks().created(sbs.get('sb-a'), undefined);
    await hooks().created(sbs.get('sb-b'), undefined);
    expect(sbs.get('sb-a')!.services).toEqual(['wiremock']);
    expect(sbs.get('sb-b')!.services).toEqual(['wiremock']);
  });

  it('refuses a sandbox of another workspace when the service was bound explicitly', async () => {
    const { manager, docker } = setup([mock('wiremock', 'wiremock', { workspaceId: 'ws1' })], [sandbox('sb-a', 'ws1'), sandbox('sb-b', 'ws2'), sandbox('sb-c')]);
    await manager.startService('wiremock');
    await manager.attach('sb-a', 'wiremock');
    await expect(manager.attach('sb-b', 'wiremock')).rejects.toThrow(/anderen Workspace|another workspace/);
    await expect(manager.attach('sb-c', 'wiremock')).rejects.toThrow(/anderen Workspace|another workspace/);
    expect([...docker.networks.get('cocoon-svc-wiremock-net')!].sort()).toEqual(['cocoon-svc-wiremock', 'sb-a-container']);
  });

  it('does not attach another workspace automatically (new sandbox, or a service added later)', async () => {
    const owner = mock('wiremock', 'wiremock', { workspaceId: 'ws1' });
    const { manager, hooks, sbs } = setup([owner], [sandbox('sb-a', 'ws1'), sandbox('sb-b', 'ws2')]);
    await manager.startService('wiremock');
    await hooks().created(sbs.get('sb-b'), undefined);
    expect(sbs.get('sb-b')!.services).toEqual([]);
    await hooks().created(sbs.get('sb-a'), undefined);
    expect(sbs.get('sb-a')!.services).toEqual(['wiremock']);
  });

  it('shows the binding in the service info', async () => {
    const { manager } = setup([mock('wiremock', 'wiremock', { workspaceId: 'ws1' })], []);
    expect((await manager.list())[0]!.workspaceId).toBe('ws1');
  });

  it('keeps databases open to every workspace (they isolate per sandbox user)', async () => {
    const postgres = { id: 'postgres', kind: 'postgres', mode: 'managed', attach: 'all', createdAt: '', adminPassword: 'x', desired: 'running' } as ServiceRecord;
    const { manager, svc } = setup([postgres], [sandbox('sb-a', 'ws1'), sandbox('sb-b', 'ws2')]);
    vi.spyOn(ENGINES.postgres, 'test').mockResolvedValue('PostgreSQL');
    vi.spyOn(ENGINES.postgres, 'provision').mockResolvedValue();
    await manager.startService('postgres');
    await manager.attach('sb-a', 'postgres');
    await manager.attach('sb-b', 'postgres');
    expect(svc.get('postgres')!.workspaceId).toBeUndefined();
  });

  it('a workspace given when adding the service is kept', async () => {
    const { manager, svc } = setup([], []);
    await manager.add({ kind: 'wiremock', workspaceId: 'ws9', attach: 'manual', attachExisting: false, mode: 'managed' } as never);
    expect(svc.get('wiremock')!.workspaceId).toBe('ws9');
  });

  it('rejects an unknown workspace, and a binding for databases', async () => {
    const { manager, svc } = setup([], []);
    await expect(manager.add({ kind: 'wiremock', workspaceId: 'nope', attach: 'manual', attachExisting: false, mode: 'managed' } as never)).rejects.toThrow();
    await expect(manager.add({ kind: 'postgres', workspaceId: 'ws9', attach: 'manual', attachExisting: false, mode: 'managed' } as never)).rejects.toThrow(/mock services/i);
    expect(svc.size).toBe(0);
  });
});

describe('a binding does not outlive its workspace or the sandbox in it', () => {
  it('treats a binding to a deleted workspace as none: the service is usable by everyone again', async () => {
    const { manager, workspaces, hooks, sbs } = setup([mock('wiremock', 'wiremock', { workspaceId: 'ws1' })], [sandbox('sb-a'), sandbox('sb-b', 'ws2')]);
    await manager.startService('wiremock');
    await expect(manager.attach('sb-a', 'wiremock')).rejects.toThrow();
    workspaces.delete('ws1'); // workspace.delete: the sandboxes lose their workspace
    expect((await manager.list())[0]!.workspaceId).toBeUndefined();
    await manager.attach('sb-a', 'wiremock');
    await hooks().created(sbs.get('sb-b'), undefined);
    expect(sbs.get('sb-b')!.services).toEqual(['wiremock']);
  });

  it('a sandbox moved to another workspace loses the services bound to the one it left', async () => {
    const { manager, docker, hooks, sbs } = setup(
      [mock('wiremock', 'wiremock', { workspaceId: 'ws1' }), mock('mails', 'mailpit')],
      [sandbox('sb-a', 'ws1')],
    );
    await manager.startService('wiremock');
    await manager.startService('mails');
    await manager.attach('sb-a', 'wiremock');
    await manager.attach('sb-a', 'mails');
    sbs.set('sb-a', { ...sbs.get('sb-a')!, workspaceId: 'ws2' }); // sandbox.update
    await hooks().moved(sbs.get('sb-a'));
    expect(sbs.get('sb-a')!.services).toEqual(['mails']);
    expect(docker.networks.get('cocoon-svc-wiremock-net')).not.toContain('sb-a-container');
    expect(docker.networks.get('cocoon-svc-mails-net')).toContain('sb-a-container');
  });

  it('a sandbox moved into the workspace of a bound service keeps working with the unbound ones', async () => {
    const { manager, hooks, sbs } = setup([mock('wiremock', 'wiremock', { workspaceId: 'ws1' })], [sandbox('sb-a', 'ws1', { services: ['wiremock'] })]);
    await manager.startService('wiremock');
    await hooks().moved(sbs.get('sb-a'));
    expect(sbs.get('sb-a')!.services).toEqual(['wiremock']);
  });
});

describe('workspace isolation survives races and restarts', () => {
  it('does not record a service the sandbox may no longer use when it moved while attaching', async () => {
    const postgres = { id: 'postgres', kind: 'postgres', mode: 'managed', attach: 'all', createdAt: '', adminPassword: 'x', desired: 'running' } as ServiceRecord;
    const bound = mock('wiremock', 'wiremock', { workspaceId: 'ws1' });
    const { manager, docker, hooks, sbs } = setup([postgres, bound], [sandbox('sb-a', 'ws1')]);
    vi.spyOn(ENGINES.postgres, 'test').mockResolvedValue('PostgreSQL');
    // While the sandbox is being attached to the first service, it is moved to another workspace.
    vi.spyOn(ENGINES.postgres, 'provision').mockImplementation(async () => void sbs.set('sb-a', { ...sbs.get('sb-a')!, workspaceId: 'ws2' }));
    await manager.startService('postgres');
    await manager.startService('wiremock');
    await hooks().created(sbs.get('sb-a'), undefined);
    const record = sbs.get('sb-a')!;
    expect(record.services).toEqual(['postgres']);
    expect(record.serviceDbs).not.toHaveProperty('wiremock');
    // Neither a restart of the sandbox nor of the service connects it to the network of the foreign service.
    await hooks().started(record);
    await manager.startService('wiremock');
    expect(docker.networks.get('cocoon-svc-wiremock-net')).not.toContain('sb-a-container');
  });

  it('does not connect a sandbox to the network of a service bound to another workspace (stale selection)', async () => {
    const { manager, docker, hooks, sbs } = setup(
      [mock('wiremock', 'wiremock', { workspaceId: 'ws1' })],
      [sandbox('sb-a', 'ws1', { services: ['wiremock'] }), sandbox('sb-b', 'ws2', { services: ['wiremock'], serviceDbs: { wiremock: { name: 'x', password: 'y', error: 'conflict' } } })],
    );
    await manager.startService('wiremock');
    await hooks().started(sbs.get('sb-b'));
    expect([...docker.networks.get('cocoon-svc-wiremock-net')!].sort()).toEqual(['cocoon-svc-wiremock', 'sb-a-container']);
  });
});

// ── custom containers ─────────────────────────────────────────────────────────

const custom = (id: string, container: Partial<NonNullable<ServiceRecord['container']>>, extra: Partial<ServiceRecord> = {}): ServiceRecord =>
  ({ id, kind: 'container', mode: 'managed', attach: 'manual', createdAt: '', desired: 'running', image: 'docker.io/motoserver/moto:5.2.3', container: { scope: 'sandbox', port: 5000, ...container }, ...extra }) as ServiceRecord;
const SIDECAR = 'cocoon-svc-moto-sb-a';
const attachedTo = (extra: Partial<SandboxRecord> = {}) => sandbox('sb-a', 'ws1', { services: ['moto'], serviceDbs: { moto: { name: 'sb_a', password: 'x' } }, ...extra });

describe('custom containers shared by all sandboxes', () => {
  const kv = custom('kv', { scope: 'server', port: 6379, entrypoint: ['docker-entrypoint.sh'], command: ['redis-server', '--port', '6379'], env: { A: '1' }, readyCommand: ['redis-cli', 'ping'] }, { image: 'docker.io/library/redis:7-alpine' });

  it('runs the image with its settings, fewer capabilities and the ready command', async () => {
    const { manager, docker } = setup([kv], [sandbox('sb-a', 'ws1', { services: ['kv'], serviceDbs: { kv: { name: 'sb_a', password: 'x' } } })]);
    const exec = vi.spyOn(docker.driver, 'exec').mockResolvedValue({ exitCode: 0, stdout: 'PONG', stderr: '' });
    await manager.startService('kv');
    const opts = docker.created.find((c) => c.name === 'cocoon-svc-kv');
    expect(opts).toMatchObject({
      Image: 'docker.io/library/redis:7-alpine',
      Entrypoint: ['docker-entrypoint.sh'],
      Cmd: ['redis-server', '--port', '6379'],
      Env: ['A=1'],
      ExposedPorts: { '6379/tcp': {} },
      HostConfig: { NetworkMode: 'bridge', Mounts: [], CapDrop: ['ALL'], PidsLimit: 1024, SecurityOpt: ['no-new-privileges'] },
    });
    expect(opts.HostConfig.CapAdd).toEqual(expect.arrayContaining(['CHOWN', 'SETUID', 'SETGID']));
    expect(exec).toHaveBeenCalledWith('cocoon-svc-kv', ['redis-cli', 'ping'], expect.anything());
    expect(manager.list()[0]).toMatchObject({ status: 'running', failing: [] });
    expect(docker.networks.get('cocoon-svc-kv-net')).toContain('sb-a-container');
    await expect(manager.reset('sb-a', 'kv')).rejects.toThrow(/cannot be reset/);
  });

  it('a catalog service keeps its capabilities', async () => {
    const { manager, docker } = setup([mock('wiremock')], []);
    await manager.startService('wiremock');
    expect(docker.created[0].HostConfig.CapDrop).toBeUndefined();
  });
});

/** What `tar -cf -` in the sandbox streams: `mb` MiB (Infinity: a sparse file that never ends), then its exit code. */
function tarStream(mb: number, exitCode = 0) {
  const stdout = new PassThrough();
  let closed = false;
  void (async () => {
    const chunk = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < mb && !closed; i++) if (!stdout.write(chunk)) await once(stdout, 'drain');
    stdout.end();
  })();
  return { stdout, done: Promise.resolve({ exitCode, stdout: '', stderr: exitCode ? 'tar: cfg/secret: Permission denied' : '' }), close: () => void (closed = true) };
}

describe('custom containers per sandbox', () => {
  beforeEach(() => vi.spyOn(DockerDriver.prototype, 'execStream').mockImplementation(async () => tarStream(1)));

  it('start in the sandbox network in the background of sandbox.create, with the files copied in before', async () => {
    const moto = custom('moto', { files: [{ from: '/workspace/cfg', to: '/etc/cocoon-it' }], dataPath: '/data', command: ['redis-server'] }, { attach: 'all' });
    const { hooks, sbs, docker, sandboxManager } = setup([moto], [sandbox('sb-a', 'ws1')]);
    await hooks().created(sbs.get('sb-a'), undefined);
    expect(sbs.get('sb-a')!.services).toEqual(['moto']); // recorded before the container exists
    await vi.waitFor(() => expect(docker.ops).toContain(`start ${SIDECAR}`));
    const opts = docker.created.find((c) => c.name === SIDECAR);
    expect(opts.HostConfig).toMatchObject({
      NetworkMode: 'container:sb-a-container',
      RestartPolicy: { Name: 'no' },
      CapDrop: ['ALL'],
      PidsLimit: 1024,
      Mounts: [{ Type: 'volume', Source: `${SIDECAR}-data`, Target: '/data' }],
    });
    expect(opts.HostConfig.PortBindings).toBeUndefined();
    expect(opts.ExposedPorts).toBeUndefined();
    expect(opts.Labels).toMatchObject({ [SIDECAR_LABEL]: 'sb-a', 'cocoon.service': 'moto', 'cocoon.instance': '' });
    expect(docker.ops).toEqual([`create ${SIDECAR}`, `putArchive ${SIDECAR} /etc`, `start ${SIDECAR}`]);
    expect(docker.log).toEqual([]); // joins no network
    const script = vi.mocked(sandboxManager.sh).mock.calls.map((c) => c[1] as string).find((x) => x.includes('cp -aH'))!;
    // The size is checked on the source, before anything is copied.
    expect(script.indexOf('du -skH --apparent-size "$FROM"')).toBeLessThan(script.indexOf('cp -aH "$FROM"'));
    expect(sandboxManager.sh).toHaveBeenCalledWith('sb-a', expect.any(String), expect.objectContaining({ FROM: '/workspace/cfg', NAME: 'cocoon-it' }));
    // Packed by the sandbox user inside the sandbox; the daemon reads no sandbox path itself.
    expect(DockerDriver.prototype.execStream).toHaveBeenCalledWith('sb-a-container', ['tar', '-C', '/opt/cocoon/tmp/svc.abc123', '-cf', '-', 'cocoon-it']);
    expect(sandboxManager.exec).toHaveBeenCalledWith('sb-a', ['rm', '-rf', '/opt/cocoon/tmp/svc.abc123']);
  });

  it('waits for the ready command in the sidecar', async () => {
    const { manager, docker } = setup([custom('moto', { readyCommand: ['test', '-f', '/tmp/ready'] })], [sandbox('sb-a', 'ws1')]);
    const exec = vi.spyOn(docker.driver, 'exec').mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: '' }).mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
    const conn = await manager.attach('sb-a', 'moto');
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec).toHaveBeenCalledWith(SIDECAR, ['test', '-f', '/tmp/ready'], expect.anything());
    expect(conn).toMatchObject({ host: 'localhost', port: 5000, url: 'localhost:5000', error: undefined });
  });

  it('stores the error of a sidecar that exits, with its last output, and removes the container', async () => {
    const { manager, docker, sbs } = setup([custom('moto', {})], [sandbox('sb-a', 'ws1')]);
    docker.crashing.add(SIDECAR);
    await expect(manager.attach('sb-a', 'moto')).rejects.toThrow(/exited/);
    const error = sbs.get('sb-a')!.serviceDbs!.moto!.error!;
    expect(error).toContain(SIDECAR);
    expect(error).toContain('exit code 1');
    expect(error).toContain('address already in use');
    expect(docker.ops.at(-1)).toBe(`remove ${SIDECAR} v`);
    expect(manager.list()[0]!.failing).toEqual(['sb-a']);
    expect(manager.connections('sb-a')[0]!.error).toBe(error);
  });

  it('stop with the sandbox and start again in its new network namespace', async () => {
    const { manager, hooks, docker, sbs } = setup([custom('moto', {})], [attachedTo()]);
    await manager.attach('sb-a', 'moto');
    await hooks().stopping(sbs.get('sb-a'));
    expect(docker.ops.at(-1)).toBe(`stop ${SIDECAR}`);
    docker.containers.get('sb-a-container')!.startedAt = docker.now();
    docker.ops.length = 0;
    await hooks().started(sbs.get('sb-a'));
    await vi.waitFor(() => expect(docker.ops).toEqual([`remove ${SIDECAR} v`, `create ${SIDECAR}`, `start ${SIDECAR}`]));
  });

  it('recreate a sidecar left in a stale network namespace (Docker restarted the sandbox), and leave a healthy one alone', async () => {
    const { manager, docker } = setup([custom('moto', {})], [attachedTo()]);
    await manager.attach('sb-a', 'moto');
    docker.ops.length = 0;
    await manager.agentEnv('sb-a');
    expect(docker.ops).toEqual([]);
    docker.containers.get('sb-a-container')!.startedAt = docker.now();
    await manager.agentEnv('sb-a');
    expect(docker.ops).toEqual([`remove ${SIDECAR} v`, `create ${SIDECAR}`, `start ${SIDECAR}`]);
  });

  it('recreate when the settings changed, and on an explicit attach (retry, files copied again)', async () => {
    const { manager, docker, sandboxManager } = setup([custom('moto', {})], [attachedTo()]);
    await manager.attach('sb-a', 'moto');
    await manager.update({ serviceId: 'moto', container: { scope: 'sandbox', port: 5001, env: { X: '1' }, sandboxEnv: { K: 'v' } } });
    await vi.waitFor(() => expect(docker.created.filter((c) => c.name === SIDECAR)).toHaveLength(2));
    expect(docker.created.at(-1).Env).toEqual(['X=1']);
    // services.env in the running sandbox follows the change.
    const envFiles = () => vi.mocked(sandboxManager.exec).mock.calls.map((c) => (c[2] as { env?: Record<string, string> } | undefined)?.env?.CONTENT ?? '');
    await vi.waitFor(() => expect(envFiles().some((f) => f.includes("COCOON_MOTO_URL='localhost:5001'") && f.includes("export K='v'"))).toBe(true));
    await vi.waitFor(() => expect(docker.ops.at(-1)).toBe(`start ${SIDECAR}`));
    await manager.attach('sb-a', 'moto');
    expect(docker.created.filter((c) => c.name === SIDECAR)).toHaveLength(3);
  });

  it('an update with the same settings (the edit dialog sends all of them) does not recreate the sidecar', async () => {
    const { manager, docker } = setup([custom('moto', {})], [attachedTo()]);
    await manager.attach('sb-a', 'moto');
    const info = (await manager.list()).find((s) => s.id === 'moto')!;
    docker.ops.length = 0;
    await manager.update({ serviceId: 'moto', label: 'AWS', image: info.image, container: info.container });
    expect(docker.ops).toEqual([]);
    expect(docker.created.filter((c) => c.name === SIDECAR)).toHaveLength(1);
  });

  it('detach drops the membership first, then removes container and volume', async () => {
    const { manager, docker, sbs } = setup([custom('moto', {})], [attachedTo()]);
    await manager.attach('sb-a', 'moto');
    const servicesAtRemoval: unknown[] = [];
    const raw = docker.driver.docker as unknown as { getVolume: (name: string) => unknown };
    raw.getVolume = (name: string) => ({ remove: async () => void (servicesAtRemoval.push(sbs.get('sb-a')!.services), docker.ops.push(`remove volume ${name}`)) });
    await manager.detach('sb-a', 'moto');
    expect(docker.ops.slice(-2)).toEqual([`remove ${SIDECAR} v`, `remove volume ${SIDECAR}-data`]);
    expect(servicesAtRemoval).toEqual([[]]);
    expect(sbs.get('sb-a')!.serviceDbs).toEqual({});
  });

  it('deleting the sandbox removes all its sidecars, also leftovers it is no longer attached to', async () => {
    const { manager, hooks, docker, sbs } = setup([custom('moto', {})], [attachedTo()]);
    await manager.attach('sb-a', 'moto');
    docker.containers.set('cocoon-svc-old-sb-a', { running: true, labels: { [SIDECAR_LABEL]: 'sb-a', 'cocoon.service': 'old', 'cocoon.instance': '' } });
    await hooks().deleting(sbs.get('sb-a'));
    expect(docker.ops).toEqual(expect.arrayContaining([`remove ${SIDECAR} v`, `remove volume ${SIDECAR}-data`, 'remove cocoon-svc-old-sb-a v', 'remove volume cocoon-svc-old-sb-a-data']));
    expect(sbs.get('sb-a')!.services).toEqual([]);
  });

  it('reset recreates the sidecar with an empty volume', async () => {
    const { manager, docker } = setup([custom('moto', { dataPath: '/data' })], [attachedTo()]);
    await manager.attach('sb-a', 'moto');
    docker.ops.length = 0;
    await manager.reset('sb-a', 'moto');
    expect(docker.ops).toEqual([`remove ${SIDECAR} v`, `remove volume ${SIDECAR}-data`, `create ${SIDECAR}`, `start ${SIDECAR}`]);
  });

  it('is not paused by the idle check', async () => {
    const { manager, docker } = setup([custom('moto', {})], [attachedTo()]);
    await manager.attach('sb-a', 'moto');
    docker.ops.length = 0;
    await (manager as unknown as { checkIdle(): Promise<void> }).checkIdle();
    expect(docker.ops).toEqual([]);
    expect(manager.list()[0]!.status).toBe('running');
  });

  it('after a server restart: missing sidecars are created, orphans of this instance removed, other instances left alone', async () => {
    const { manager, docker } = setup([custom('moto', {})], [attachedTo()]);
    docker.containers.set('cocoon-svc-gone-sb-x', { running: true, labels: { [SIDECAR_LABEL]: 'sb-x', 'cocoon.service': 'gone', 'cocoon.instance': '' } });
    docker.containers.set('cocoon-svc-it1-moto-sb-y', { running: true, labels: { [SIDECAR_LABEL]: 'sb-y', 'cocoon.service': 'moto', 'cocoon.instance': 'it1' } });
    await manager.start();
    clearInterval((manager as unknown as { idleTimer: NodeJS.Timeout }).idleTimer);
    await vi.waitFor(() => expect(docker.ops).toEqual(expect.arrayContaining([`start ${SIDECAR}`, 'remove cocoon-svc-gone-sb-x v'])));
    expect(docker.containers.has('cocoon-svc-it1-moto-sb-y')).toBe(true);
  });

  it('refuse runtimes other than runc and crun, also when retried later', async () => {
    const { manager, docker, sbs } = setup(
      [custom('moto', {})],
      [sandbox('sb-a', 'ws1', { runtime: 'runsc' }), sandbox('sb-b', 'ws1', { runtime: 'runc' }), sandbox('sb-c', 'ws1', { runtime: 'crun' }), sandbox('sb-d', 'ws1', { runtime: 'sysbox-runc' })],
    );
    await expect(manager.attach('sb-a', 'moto')).rejects.toThrow(/this sandbox uses runsc/);
    expect(sbs.get('sb-a')!.serviceDbs!.moto!.error).toMatch(/uses runsc/);
    sbs.set('sb-a', { ...sbs.get('sb-a')!, serviceDbs: { moto: { name: 'sb_a', password: 'x' } } }); // as if the error were gone
    await manager.agentEnv('sb-a');
    await expect(manager.attach('sb-d', 'moto')).rejects.toThrow(/uses sysbox-runc/);
    expect(docker.created).toEqual([]);
    await manager.attach('sb-b', 'moto');
    await manager.attach('sb-c', 'moto');
    expect(docker.created.map((c) => c.name)).toEqual(['cocoon-svc-moto-sb-b', 'cocoon-svc-moto-sb-c']);
  });

  it('refuse a port another per-sandbox container of the sandbox uses (the first keeps it)', async () => {
    const { manager, docker } = setup([custom('moto', {}, { label: 'Moto' }), custom('moto2', { extraPorts: [5000] }, { image: 'other' })], [sandbox('sb-a', 'ws1')]);
    vi.spyOn(docker.driver, 'exec');
    await manager.attach('sb-a', 'moto');
    await expect(manager.attach('sb-a', 'moto2')).rejects.toThrow(/Port 5000 is already used by Moto/);
    await manager.attach('sb-a', 'moto');
    expect(docker.created.map((c) => c.name)).toEqual([SIDECAR, SIDECAR]);
  });

  it('refuse a port a process in the sandbox listens on', async () => {
    const { manager, docker, busy } = setup([custom('moto', {})], [sandbox('sb-a', 'ws1')]);
    busy.set('sb-a', [5000]);
    await expect(manager.attach('sb-a', 'moto')).rejects.toThrow(/Port 5000 is already in use in this sandbox/);
    expect(docker.created).toEqual([]);
  });

  it('a stop does not wait for a readiness check that hangs, and nothing is started again afterwards', async () => {
    const { manager, hooks, docker, sbs } = setup([custom('moto', { readyCommand: ['false'] })], [sandbox('sb-a', 'ws1')]);
    vi.spyOn(docker.driver, 'exec').mockResolvedValue({ exitCode: 1, stdout: '', stderr: '' });
    const attaching = manager.attach('sb-a', 'moto');
    await vi.waitFor(() => expect(docker.ops).toContain(`start ${SIDECAR}`));
    const started = Date.now();
    await hooks().stopping(sbs.get('sb-a'));
    expect(Date.now() - started).toBeLessThan(3000);
    await attaching;
    expect(docker.ops.at(-1)).toBe(`stop ${SIDECAR}`);
    await manager.agentEnv('sb-a');
    expect(docker.ops.filter((op) => op.startsWith('create'))).toHaveLength(1);
  });

  it('cut off a copy stream over the limit (sparse file, grown after the check) and remove the container', async () => {
    const { manager, docker, sbs, sandboxManager } = setup([custom('moto', { files: [{ from: '/workspace/cfg', to: '/opt/x' }] })], [sandbox('sb-a', 'ws1')]);
    vi.mocked(DockerDriver.prototype.execStream).mockImplementation(async () => tarStream(Infinity));
    await expect(manager.attach('sb-a', 'moto')).rejects.toThrow(/Copying \/workspace\/cfg into the container failed: \/workspace\/cfg: larger than 100 MB/);
    expect(docker.ops).toEqual([`create ${SIDECAR}`, `putArchive ${SIDECAR} /opt`, `remove ${SIDECAR} v`]);
    expect(sbs.get('sb-a')!.serviceDbs!.moto!.error).toMatch(/larger than 100 MB/);
    expect(sandboxManager.exec).toHaveBeenCalledWith('sb-a', ['rm', '-rf', '/opt/cocoon/tmp/svc.abc123']);
    // Within the limit (with room for tar's headers) it goes through.
    vi.mocked(DockerDriver.prototype.execStream).mockImplementation(async () => tarStream(COPY_LIMIT_KB / 1024 + 1));
    await manager.attach('sb-a', 'moto');
    expect(docker.ops.at(-1)).toBe(`start ${SIDECAR}`);
  });

  it('fail the copy when tar in the sandbox fails (a file the sandbox user may not read)', async () => {
    const { manager, docker } = setup([custom('moto', { files: [{ from: '/workspace/cfg', to: '/opt/x' }] })], [sandbox('sb-a', 'ws1')]);
    vi.mocked(DockerDriver.prototype.execStream).mockImplementation(async () => tarStream(1, 2));
    await expect(manager.attach('sb-a', 'moto')).rejects.toThrow(/failed: tar: cfg\/secret: Permission denied/);
    expect(docker.ops.at(-1)).toBe(`remove ${SIDECAR} v`);
  });

  it('mask the values of its env in the logs shown with an error', async () => {
    const text = Buffer.from('cannot connect to postgres://app:S3cret@db/x as app\n');
    const docker = { docker: { getContainer: () => ({ logs: async () => Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0, 0, text.length]), text]) }) } } as unknown as DockerDriver;
    expect(await containerLogs(docker, 'c', { URL: 'postgres://app:S3cret@db/x', USER: 'app' })).toBe('cannot connect to *** as app');
  });

  it('remove orphaned data volumes whose container is gone, keep the ones of current members and other instances', async () => {
    const { manager, docker } = setup([custom('moto', {})], [attachedTo()]);
    const labels = (service: string, sandboxId: string, instance = '') => ({ 'cocoon.service': service, [SIDECAR_LABEL]: sandboxId, 'cocoon.instance': instance });
    docker.volumes.set(`${SIDECAR}-data`, labels('moto', 'sb-a'));
    docker.volumes.set('cocoon-svc-gone-sb-x-data', labels('gone', 'sb-x'));
    docker.volumes.set('cocoon-svc-it1-moto-sb-y-data', labels('moto', 'sb-y', 'it1'));
    await (manager as unknown as { sweepSidecars(): Promise<void> }).sweepSidecars();
    expect([...docker.volumes.keys()]).toEqual([`${SIDECAR}-data`, 'cocoon-svc-it1-moto-sb-y-data']);
  });

  it('do not store an error while the Docker daemon is unreachable: the tick heals the pair once it is back', async () => {
    const { manager, docker, sbs } = setup([custom('moto', {})], [attachedTo()]);
    await manager.attach('sb-a', 'moto');
    const syncing = (manager as unknown as { syncing: Set<string> }).syncing;
    const tick = () => (manager as unknown as { checkIdle(): Promise<void> }).checkIdle();
    docker.state.down = true;
    await tick();
    await vi.waitFor(() => expect(syncing.size).toBe(0));
    expect(sbs.get('sb-a')!.serviceDbs!.moto!.error).toBeUndefined();
    // Docker is back and restarted the sandbox: the sidecar sits in a stale network namespace.
    docker.state.down = false;
    docker.containers.get('sb-a-container')!.startedAt = docker.now();
    docker.ops.length = 0;
    await tick();
    await vi.waitFor(() => expect(docker.ops).toEqual([`remove ${SIDECAR} v`, `create ${SIDECAR}`, `start ${SIDECAR}`]));
    expect(manager.list()[0]!.status).toBe('running');
  });

  it('a change during a running sync is applied once that sync is done, and its outdated error does not stick', async () => {
    const { manager, docker, sbs } = setup([custom('moto', { readyCommand: ['ready'] })], [attachedTo()]);
    // The old config's first readiness check hangs until released, then its container is found exited.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let checks = 0;
    vi.spyOn(docker.driver, 'exec').mockImplementation(async () => (++checks === 1 ? (await gate, { exitCode: 1, stdout: '', stderr: '' }) : { exitCode: 0, stdout: '', stderr: '' }));
    (manager as unknown as { syncAllSidecars(all: boolean): void }).syncAllSidecars(true);
    await vi.waitFor(() => expect(checks).toBe(1));
    await manager.update({ serviceId: 'moto', container: { scope: 'sandbox', port: 5000, readyCommand: ['ready'], env: { X: '1' } } });
    docker.containers.get(SIDECAR)!.running = false;
    release();
    await vi.waitFor(() => expect(docker.created.filter((c) => c.name === SIDECAR)).toHaveLength(2), { timeout: 5000 });
    expect(docker.created[0].Env).toEqual([]);
    expect(docker.created[1].Env).toEqual(['X=1']);
    expect(docker.created[1].Labels['cocoon.config']).not.toBe(docker.created[0].Labels['cocoon.config']);
    await vi.waitFor(() => expect((manager as unknown as { syncing: Set<string> }).syncing.size).toBe(0));
    expect(sbs.get('sb-a')!.serviceDbs!.moto!.error).toBeUndefined();
  });

  it('wrap copy failures', async () => {
    const { manager, sandboxManager } = setup([custom('moto', { files: [{ from: '/workspace/cfg', to: '/opt/x' }] })], [sandbox('sb-a', 'ws1')]);
    vi.mocked(sandboxManager.sh).mockRejectedValue(new Error('/workspace/cfg: not found'));
    await expect(manager.attach('sb-a', 'moto')).rejects.toThrow(/Copying \/workspace\/cfg into the container failed: \/workspace\/cfg: not found/);
  });

  it('attaching to a stopped sandbox only records it (its start brings the sidecar up)', async () => {
    const { manager, docker, sbs } = setup([custom('moto', {})], [sandbox('sb-a', 'ws1', { status: 'stopped' })]);
    await manager.attach('sb-a', 'moto');
    expect(sbs.get('sb-a')!.services).toEqual(['moto']);
    expect(docker.created).toEqual([]);
  });

  it('reads Docker and Podman start times', () => {
    expect(startedMs('2026-01-01T10:00:00.123456789Z')).toBe(Date.parse('2026-01-01T10:00:00.123Z'));
    expect(startedMs('2026-01-01T10:00:00.123456789+01:00')).toBe(Date.parse('2026-01-01T09:00:00.123Z'));
  });
});
