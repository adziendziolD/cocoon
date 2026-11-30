import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServiceKind } from '@cocoon/protocol';
import type { EgressManager } from '../egress.ts';
import type { EventBus } from '../events.ts';
import type { SandboxDriver } from '../sandbox/driver.ts';
import type { SandboxManager } from '../sandbox/manager.ts';
import type { SandboxRecord, SandboxServiceDb, ServiceRecord, Store } from '../store.ts';
import { DockerDriver } from '../sandbox/docker.ts';
import { ENGINES } from './engines.ts';
import { holdsConnection, sandboxDbName, ServiceManager, SERVICES_ENV_FILE } from './manager.ts';

describe('sandboxDbName', () => {
  it('lower-cases and replaces everything outside [a-z0-9_]', () => {
    expect(sandboxDbName('sb-AbC123')).toBe('sb_abc123');
    expect(sandboxDbName('my.sandbox/1')).toBe('my_sandbox_1');
    expect(sandboxDbName('already_ok_9')).toBe('already_ok_9');
    expect(sandboxDbName('ü-x')).toBe('__x');
  });
});

// ── ServiceManager env assembly through the public API, with fakes (no Docker, no DB, no exec) ──

const service = (id: string, kind: ServiceKind, extra: Partial<ServiceRecord> = {}): ServiceRecord => ({
  id,
  kind,
  mode: 'managed',
  attach: 'all',
  createdAt: '2026-01-01T00:00:00Z',
  adminPassword: 'admin',
  ...extra,
});

const db = (name: string, password = 'pw', error?: string): SandboxServiceDb => ({ name, password, ...(error ? { error } : {}) });

function setup(services: ServiceRecord[], sandbox: Partial<SandboxRecord> & { id: string }) {
  const sandboxes = new Map<string, SandboxRecord>([[sandbox.id, { status: 'stopped', network: 'open', proxyToken: 'tok', ...sandbox } as SandboxRecord]]);
  const byId = new Map(services.map((s) => [s.id, s]));
  const store = {
    services: () => [...byId.values()],
    service: (id: string) => byId.get(id),
    sandboxes: () => [...sandboxes.values()],
  } as unknown as Store;
  const exec = vi.fn(async (_id: string, _cmd: string[], _opts: { env: Record<string, string> }) => ({ exitCode: 0, stdout: '', stderr: '' }));
  const sh = vi.fn(async (_id: string, _script: string, _env: Record<string, string>) => ({ exitCode: 0, stdout: '', stderr: '' }));
  const sandboxManager = {
    addHooks: vi.fn(),
    record: (id: string) => {
      const record = sandboxes.get(id);
      if (!record) throw new Error(`no sandbox ${id}`);
      return record;
    },
    update: (id: string, patch: Partial<SandboxRecord>) => sandboxes.set(id, { ...sandboxes.get(id)!, ...patch }),
    exec,
    sh,
  } as unknown as SandboxManager;
  const egress = {
    setRelaySource: vi.fn(),
    writePolicy: vi.fn(),
    noProxy: (_record: unknown, extra: string[] = []) => [...new Set(['localhost', '127.0.0.1', 'cocoon-proxy', ...extra])].join(','),
  } as unknown as EgressManager;
  const bus = { publish: vi.fn() } as unknown as EventBus;
  const log = vi.fn();
  // A plain object is not a DockerDriver: managed services can't be started, nothing touches Docker.
  const manager = new ServiceManager({} as SandboxDriver, store, bus, sandboxManager, egress, log);
  return { manager, exec, sh, log, removeService: (id: string) => byId.delete(id) };
}

describe('ServiceManager env assembly', () => {
  it('gives the first service of each kind the standard names and every service COCOON_<ID>_URL', async () => {
    const { manager } = setup([service('postgres', 'postgres'), service('pg-2', 'postgres'), service('cache', 'redis')], {
      id: 'sb-1',
      services: ['postgres', 'pg-2', 'cache'],
      serviceDbs: { postgres: db('sb_1', 'a'), 'pg-2': db('sb_1', 'b'), cache: db('sb_1', 'c') },
    });
    const env = await manager.agentEnv('sb-1');
    expect(env).toEqual({
      DATABASE_URL: 'postgresql://sb_1:a@postgres:5432/sb_1',
      POSTGRES_URL: 'postgresql://sb_1:a@postgres:5432/sb_1',
      PGHOST: 'postgres',
      PGPORT: '5432',
      PGUSER: 'sb_1',
      PGPASSWORD: 'a',
      PGDATABASE: 'sb_1',
      COCOON_POSTGRES_URL: 'postgresql://sb_1:a@postgres:5432/sb_1',
      COCOON_PG_2_URL: 'postgresql://sb_1:b@pg-2:5432/sb_1',
      REDIS_URL: 'redis://sb_1:c@cache:6379',
      REDIS_KEY_PREFIX: 'sb_1:',
      COCOON_CACHE_URL: 'redis://sb_1:c@cache:6379',
    });
  });

  it('DATABASE_URL prefers postgres over mysql regardless of attach order', async () => {
    const { manager } = setup([service('mysql', 'mysql'), service('postgres', 'postgres')], {
      id: 'sb-1',
      services: ['mysql', 'postgres'],
      serviceDbs: { mysql: db('sb_1'), postgres: db('sb_1') },
    });
    const env = await manager.agentEnv('sb-1');
    expect(env.DATABASE_URL).toBe('postgresql://sb_1:pw@postgres:5432/sb_1');
    expect(env.MYSQL_URL).toBe('mysql://sb_1:pw@mysql:3306/sb_1');
    expect(env.COCOON_MYSQL_URL).toBe(env.MYSQL_URL);
  });

  it('DATABASE_URL falls back to mysql and is not set for other kinds', async () => {
    const mysqlOnly = setup([service('mysql', 'mysql')], { id: 's', services: ['mysql'], serviceDbs: { mysql: db('s') } });
    expect((await mysqlOnly.manager.agentEnv('s')).DATABASE_URL).toBe('mysql://s:pw@mysql:3306/s');
    const mongoOnly = setup([service('mongodb', 'mongodb')], { id: 's', services: ['mongodb'], serviceDbs: { mongodb: db('s') } });
    expect(await mongoOnly.manager.agentEnv('s')).not.toHaveProperty('DATABASE_URL');
  });

  it('resolves service addresses and keeps NO_PROXY out of per-service env and open sandboxes', async () => {
    const services = [service('postgres', 'postgres'), service('mocks', 'wiremock'), service('ext', 'postgres', { mode: 'external', host: 'db.corp', port: 5433 })];
    const serviceDbs = { postgres: db('s'), mocks: db('s'), ext: db('s') };
    const egress = setup(services, { id: 's', network: 'egress', services: ['postgres', 'mocks', 'ext'], serviceDbs });
    const connections = egress.manager.connections('s');
    expect(connections.map((c) => [c.serviceId, c.host, c.port])).toEqual([
      ['postgres', 'postgres', 5432],
      ['mocks', 'mocks', 8080],
      ['ext', 'db.corp', 5433], // without Docker (bubblewrap) external servers are reached directly
    ]);
    // per-service env never contains NO_PROXY
    for (const c of connections) expect(c.env).not.toHaveProperty('NO_PROXY');

    const open = setup(services, { id: 's', network: 'open', services: ['postgres', 'mocks'], serviceDbs });
    expect(await open.manager.agentEnv('s')).not.toHaveProperty('NO_PROXY');
  });

  it('agentEnv sets NO_PROXY and no_proxy with the managed service hosts on egress sandboxes', async () => {
    const { manager } = setup([service('postgres', 'postgres'), service('mail', 'mailpit')], {
      id: 's',
      network: 'egress',
      services: ['postgres', 'mail'],
      serviceDbs: { postgres: db('s'), mail: db('s') },
    });
    const env = await manager.agentEnv('s');
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,cocoon-proxy,postgres,mail');
    expect(env.no_proxy).toBe(env.NO_PROXY);
  });

  it('skips services whose provisioning failed and services that no longer exist', async () => {
    const { manager } = setup([service('postgres', 'postgres'), service('pg-2', 'postgres')], {
      id: 's',
      services: ['postgres', 'pg-2', 'gone'],
      serviceDbs: { postgres: db('s', 'pw', 'connection refused'), 'pg-2': db('s'), gone: db('s') },
    });
    const conns = manager.connections('s');
    expect(conns.map((c) => c.serviceId)).toEqual(['postgres', 'pg-2']);
    expect(conns[0]!.error).toBe('connection refused');
    expect(conns[0]!.env).toEqual({});
    // the failed service doesn't count as "first postgres": pg-2 gets the standard names
    expect(conns[1]!.env).toMatchObject({ DATABASE_URL: 'postgresql://s:pw@pg-2:5432/s', PGHOST: 'pg-2', COCOON_PG_2_URL: 'postgresql://s:pw@pg-2:5432/s' });
  });

  it('connections() report the per-service env, credentials only for database kinds', () => {
    const { manager } = setup([service('postgres', 'postgres'), service('pg-2', 'postgres'), service('mocks', 'wiremock', { label: 'API mocks' })], {
      id: 's',
      services: ['postgres', 'pg-2', 'mocks'],
      serviceDbs: { postgres: db('s', 'one'), 'pg-2': db('s', 'two'), mocks: db('s', 'three') },
    });
    const [first, second, mocks] = manager.connections('s');
    expect(first).toMatchObject({ serviceId: 'postgres', kind: 'postgres', label: 'PostgreSQL', database: 's', user: 's', password: 'one' });
    expect(first!.env).toMatchObject({ DATABASE_URL: first!.url, PGPASSWORD: 'one', COCOON_POSTGRES_URL: first!.url });
    // the second postgres only gets its own COCOON_ var
    expect(second!.env).toEqual({ COCOON_PG_2_URL: 'postgresql://s:two@pg-2:5432/s' });
    expect(mocks).toMatchObject({ label: 'API mocks', url: 'http://mocks:8080/s', password: undefined });
  });

  it('agentEnv returns {} for sandboxes without services', async () => {
    const { manager } = setup([service('postgres', 'postgres')], { id: 's' });
    expect(await manager.agentEnv('s')).toEqual({});
    expect(manager.connections('s')).toEqual([]);
  });

  it('writes services.env and agent instructions into running sandboxes', async () => {
    const { manager, exec, sh } = setup([service('postgres', 'postgres'), service('pg-2', 'postgres')], {
      id: 's',
      status: 'running',
      services: ['postgres', 'pg-2'],
      serviceDbs: { postgres: db('s', "it's"), 'pg-2': db('s') },
    });
    await manager.agentEnv('s');
    expect(exec).toHaveBeenCalledTimes(1);
    const [, cmd, opts] = exec.mock.calls[0]!;
    expect(cmd.join(' ')).toContain(SERVICES_ENV_FILE);
    const envFile = opts.env.CONTENT!;
    expect(envFile).toContain("export PGPASSWORD='it'\\''s'\n");
    expect(envFile).toContain("export COCOON_PG_2_URL='postgresql://s:pw@pg-2:5432/s'\n");

    const notes = sh.mock.calls[0]![2].NOTES!;
    expect(sh).toHaveBeenCalledTimes(1);
    expect(notes.startsWith('## Shared test services')).toBe(true);
    expect(notes).toContain('`$DATABASE_URL`'); // first postgres: standard name
    expect(notes).toContain('`$COCOON_PG_2_URL`'); // second: its own var
    expect(notes).not.toContain("it's"); // no credentials in the instructions
  });
});

describe('ServiceManager: Redis users after a restart', () => {
  afterEach(() => vi.restoreAllMocks());

  /** A running managed service (as far as the manager knows) with a published port. */
  function withRuntime(manager: ServiceManager, serviceId: string, port: number) {
    (manager as unknown as { runtime: Map<string, unknown> }).runtime.set(serviceId, { status: 'running', hostPorts: { '6379': port, '5432': port } });
  }

  it('provisions the sandbox user of a Redis service again when an agent starts', async () => {
    const provision = vi.spyOn(ENGINES.redis, 'provision').mockResolvedValue(undefined);
    const { manager } = setup([service('cache', 'redis')], { id: 'sb-1', services: ['cache'], serviceDbs: { cache: db('sb_1', 'secret') } });
    withRuntime(manager, 'cache', 40_000);
    await manager.agentEnv('sb-1');
    expect(provision).toHaveBeenCalledTimes(1);
    expect(provision).toHaveBeenCalledWith(expect.objectContaining({ host: '127.0.0.1', port: 40_000, password: 'admin' }), 'sb_1', 'secret');
  });

  it('leaves databases whose users are persisted alone', async () => {
    const redisProvision = vi.spyOn(ENGINES.redis, 'provision').mockResolvedValue(undefined);
    const pgProvision = vi.spyOn(ENGINES.postgres, 'provision').mockResolvedValue(undefined);
    const { manager } = setup([service('cache', 'redis'), service('postgres', 'postgres')], {
      id: 'sb-1',
      services: ['cache', 'postgres'],
      serviceDbs: { cache: db('sb_1', 'x'), postgres: db('sb_1', 'y') },
    });
    withRuntime(manager, 'cache', 40_000);
    withRuntime(manager, 'postgres', 40_001);
    await manager.agentEnv('sb-1');
    expect(redisProvision).toHaveBeenCalledTimes(1);
    expect(pgProvision).not.toHaveBeenCalled();
  });

  it('skips sandboxes whose provisioning failed earlier (attach retries those)', async () => {
    const provision = vi.spyOn(ENGINES.redis, 'provision').mockResolvedValue(undefined);
    const record = service('cache', 'redis');
    const { manager } = setup([record], { id: 'sb-1', services: ['cache'], serviceDbs: { cache: db('sb_1', 'x', 'earlier failure') } });
    withRuntime(manager, 'cache', 40_000);
    await (manager as unknown as { restoreUsers(r: ServiceRecord): Promise<void> }).restoreUsers(record);
    expect(provision).not.toHaveBeenCalled();
  });

  it('logs a failing restore and carries on', async () => {
    vi.spyOn(ENGINES.redis, 'provision').mockRejectedValue(new Error('WRONGPASS'));
    const { manager, log } = setup([service('cache', 'redis')], { id: 'sb-1', services: ['cache'], serviceDbs: { cache: db('sb_1') } });
    withRuntime(manager, 'cache', 40_000);
    await expect(manager.agentEnv('sb-1')).resolves.toBeDefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('restoring the user'), expect.any(Error));
  });
});

describe('ServiceManager: a service removed while the agent starts', () => {
  afterEach(() => vi.restoreAllMocks());

  it('skips it and still returns the env of the other services', async () => {
    const provision = vi.spyOn(ENGINES.redis, 'provision').mockResolvedValue(undefined);
    const { manager, removeService } = setup([service('cache', 'redis'), service('postgres', 'postgres')], {
      id: 'sb-1',
      services: ['cache', 'postgres'],
      serviceDbs: { cache: db('sb_1', 'x'), postgres: db('sb_1', 'y') },
    });
    // Starting takes a while; the service is deleted in the meantime.
    vi.spyOn(manager as unknown as { ensureRunning(id: string): Promise<void> }, 'ensureRunning').mockImplementation(async (id) => {
      if (id === 'cache') removeService('cache');
    });
    const env = await manager.agentEnv('sb-1');
    expect(provision).not.toHaveBeenCalled();
    expect(env.DATABASE_URL).toBe('postgresql://sb_1:y@postgres:5432/sb_1');
  });
});

describe('ServiceManager: removing a service but keeping its data', () => {
  /** Manager with a Docker driver that does nothing and a store that keeps services and retained volumes in memory. */
  function managed() {
    const services = new Map<string, ServiceRecord>();
    const retained = new Map<string, { id: string; kind: ServiceKind; adminPassword: string; removedAt: string }>();
    const store = {
      services: () => [...services.values()],
      service: (id: string) => services.get(id),
      putService: (record: ServiceRecord) => services.set(record.id, record),
      deleteService: (id: string) => services.delete(id),
      retainedService: (id: string) => retained.get(id),
      putRetainedService: (record: { id: string; kind: ServiceKind; adminPassword: string; removedAt: string }) => retained.set(record.id, record),
      deleteRetainedService: (id: string) => retained.delete(id),
      sandboxes: () => [],
    } as unknown as Store;
    const driver = Object.assign(Object.create(DockerDriver.prototype) as DockerDriver, {
      docker: { getContainer: () => ({ remove: async () => undefined }), getVolume: () => ({ remove: async () => undefined }) },
    });
    const sandboxManager = { addHooks: vi.fn() } as unknown as SandboxManager;
    const egress = { setRelaySource: vi.fn(), writePolicy: vi.fn() } as unknown as EgressManager;
    const manager = new ServiceManager(driver, store, { publish: vi.fn() } as unknown as EventBus, sandboxManager, egress, vi.fn());
    return { manager, services, retained };
  }

  it('reuses the admin password when the same service is added again, so the kept volume still works', async () => {
    const { manager, services, retained } = managed();
    await manager.add({ kind: 'postgres', mode: 'managed', attachExisting: false } as never);
    const first = services.get('postgres')!;
    await manager.remove('postgres', false);
    expect(services.has('postgres')).toBe(false);
    expect(retained.get('postgres')).toMatchObject({ kind: 'postgres', adminPassword: first.adminPassword });

    await manager.add({ kind: 'postgres', mode: 'managed', attachExisting: false } as never);
    expect(services.get('postgres')!.adminPassword).toBe(first.adminPassword);
    expect(retained.has('postgres')).toBe(false);
  });

  it('forgets the password together with the data, and does not reuse it for another kind', async () => {
    const { manager, services, retained } = managed();
    await manager.add({ kind: 'postgres', mode: 'managed', attachExisting: false } as never);
    const first = services.get('postgres')!.adminPassword;
    await manager.remove('postgres', true);
    expect(retained.size).toBe(0);
    await manager.add({ kind: 'postgres', mode: 'managed', attachExisting: false } as never);
    expect(services.get('postgres')!.adminPassword).not.toBe(first);

    await manager.remove('postgres', false);
    await manager.add({ kind: 'mysql', mode: 'managed', id: 'postgres', attachExisting: false } as never);
    expect(services.get('postgres')!.adminPassword).not.toBe(retained.get('postgres')!.adminPassword);
  });
});

describe('ServiceManager: custom containers', () => {
  afterEach(() => vi.restoreAllMocks());

  const container = (id: string, scope: 'server' | 'sandbox', extra: Partial<ServiceRecord['container']> = {}): ServiceRecord =>
    service(id, 'container', { adminPassword: undefined, image: `docker.io/library/${id}:1`, container: { scope, port: 5000, ...extra } });

  /** Same as managed() above, but sandboxes can be passed in. */
  function withDocker(services: ServiceRecord[] = []) {
    const byId = new Map(services.map((s) => [s.id, s]));
    const retained = new Map<string, unknown>();
    const store = {
      services: () => [...byId.values()],
      service: (id: string) => byId.get(id),
      putService: (record: ServiceRecord) => byId.set(record.id, record),
      deleteService: (id: string) => byId.delete(id),
      retainedService: (id: string) => retained.get(id),
      putRetainedService: (record: { id: string }) => retained.set(record.id, record),
      deleteRetainedService: (id: string) => retained.delete(id),
      sandboxes: () => [],
      workspace: () => ({}),
    } as unknown as Store;
    const driver = Object.assign(Object.create(DockerDriver.prototype) as DockerDriver, {
      docker: { getContainer: () => ({ remove: async () => undefined, inspect: async () => Promise.reject(Object.assign(new Error('nf'), { statusCode: 404 })) }), getVolume: () => ({ remove: async () => undefined }) },
      imageDetails: async () => ({}),
    });
    const manager = new ServiceManager(driver, store, { publish: vi.fn() } as unknown as EventBus, { addHooks: vi.fn() } as unknown as SandboxManager, { setRelaySource: vi.fn(), writePolicy: vi.fn() } as unknown as EgressManager, vi.fn());
    return { manager, services: byId, retained };
  }

  it('needs Docker or Podman', async () => {
    const { manager } = setup([], { id: 's' });
    await expect(manager.add({ kind: 'container', image: 'redis', container: { port: 6379 } } as never)).rejects.toThrow(/Docker or Podman/);
  });

  it('validates the container settings', async () => {
    const { manager, services } = withDocker();
    const add = (params: Record<string, unknown>) => manager.add({ kind: 'container', image: 'redis', ...params } as never);
    await expect(add({ container: undefined })).rejects.toThrow(/needs an image and a port/);
    await expect(add({ image: undefined, container: { port: 1 } })).rejects.toThrow(/needs an image and a port/);
    await expect(manager.add({ kind: 'postgres', container: { port: 1 } } as never)).rejects.toThrow(/only apply to custom containers/);
    await expect(add({ container: { port: 1, files: [{ from: '/a', to: '/b' }] } })).rejects.toThrow(/per sandbox/);
    await expect(add({ container: { port: 1, extraPorts: [2, 1] } })).rejects.toThrow(/Port 1 is listed twice/);
    await expect(add({ container: { scope: 'sandbox', port: 1, files: [{ from: '/a', to: '/b' }, { from: '/c', to: '/b' }] } })).rejects.toThrow(/\/b is listed twice/);
    await expect(add({ mode: 'external', host: 'x', container: { port: 1 } })).rejects.toThrow(/external servers are not supported/);
    expect(services.size).toBe(0);
  });

  it('qualifies the image, keeps no admin password and attaches per-sandbox containers by hand by default', async () => {
    const { manager, services } = withDocker();
    await manager.add({ kind: 'container', id: 'moto', image: 'motoserver/moto:5.2.3', container: { scope: 'sandbox', port: 5000 }, attachExisting: false } as never);
    await manager.add({ kind: 'container', id: 'kv', image: 'redis:7', container: { port: 6379 }, attachExisting: false } as never);
    expect(services.get('moto')).toMatchObject({ image: 'docker.io/motoserver/moto:5.2.3', attach: 'manual', autoStop: undefined, adminPassword: undefined, container: { scope: 'sandbox', port: 5000 } });
    expect(services.get('kv')).toMatchObject({ image: 'docker.io/library/redis:7', attach: 'all', autoStop: true, container: { scope: 'server' } });
    expect(manager.list().find((s) => s.id === 'moto')!.status).toBe('idle'); // the image is there, no sandbox uses it
  });

  it('refuses kept data that was created with another image', async () => {
    const { manager, retained } = withDocker();
    await manager.add({ kind: 'container', id: 'kv', image: 'redis:7', container: { port: 6379 }, attachExisting: false } as never);
    await manager.remove('kv', false);
    expect(retained.get('kv')).toMatchObject({ kind: 'container', image: 'docker.io/library/redis:7' });
    await expect(manager.add({ kind: 'container', id: 'kv', image: 'redis:8', container: { port: 6379 } } as never)).rejects.toThrow(/created with docker.io\/library\/redis:7/);
    await manager.add({ kind: 'container', id: 'kv', image: 'redis:7', container: { port: 6379 }, attachExisting: false } as never);
    // Per-sandbox containers keep nothing on the server.
    await manager.add({ kind: 'container', id: 'moto', image: 'moto', container: { scope: 'sandbox', port: 5000 } } as never);
    await manager.remove('moto', false);
    expect(retained.has('moto')).toBe(false);
  });

  it('updates image, memory and settings of containers only, and never their scope', async () => {
    const { manager, services } = withDocker([service('postgres', 'postgres'), container('moto', 'sandbox')]);
    await expect(manager.update({ serviceId: 'postgres', image: 'postgres:12' })).rejects.toThrow(/only apply to custom containers/);
    await expect(manager.update({ serviceId: 'moto', container: { scope: 'server', port: 5000 } })).rejects.toThrow(/cannot be changed/);
    await expect(manager.update({ serviceId: 'moto', container: { scope: 'sandbox', port: 5000, extraPorts: [5000] } })).rejects.toThrow(/listed twice/);
    await manager.update({ serviceId: 'moto', image: 'motoserver/moto:5.3.0', memoryMb: 512, container: { scope: 'sandbox', port: 5001 }, autoStop: true });
    expect(services.get('moto')).toMatchObject({ image: 'docker.io/motoserver/moto:5.3.0', memoryMb: 512, container: { port: 5001 } });
    expect(services.get('moto')!.autoStop).toBeUndefined();
  });

  it('changes nothing when the new image is invalid, and resets the memory limit with null', async () => {
    const { manager, services } = withDocker([container('moto', 'sandbox')]);
    await expect(manager.update({ serviceId: 'moto', label: 'AWS', attach: 'manual', image: 'bad image' })).rejects.toThrow(/Invalid image name: bad image/);
    expect(services.get('moto')).toMatchObject({ attach: 'all', image: 'docker.io/library/moto:1' });
    expect(services.get('moto')!.label).toBeUndefined();
    await manager.update({ serviceId: 'moto', memoryMb: 4096 });
    expect(services.get('moto')!.memoryMb).toBe(4096);
    await manager.update({ serviceId: 'moto', memoryMb: null });
    expect(services.get('moto')!.memoryMb).toBeUndefined();
  });

  it('accepts kept data recorded with an image ref from before refs were qualified', async () => {
    const { manager, services, retained } = withDocker();
    retained.set('pg12', { id: 'pg12', kind: 'postgres', adminPassword: 'x', image: 'postgres:12', removedAt: '' });
    await manager.add({ kind: 'postgres', id: 'pg12', image: 'postgres:12', attachExisting: false } as never);
    expect(services.get('pg12')).toMatchObject({ image: 'docker.io/library/postgres:12', adminPassword: 'x' });
  });

  it('merges the sandbox env of every container and hands out host:port without a scheme', async () => {
    const { manager } = setup([container('moto', 'sandbox', { sandboxEnv: { AWS_ENDPOINT: 'http://localhost:5000', SHARED: 'moto' } }), container('kv', 'server', { sandboxEnv: { SHARED: 'kv' } })], {
      id: 's',
      network: 'egress',
      services: ['moto', 'kv'],
      serviceDbs: { moto: db('s'), kv: db('s') },
    });
    const env = await manager.agentEnv('s');
    expect(env).toMatchObject({ AWS_ENDPOINT: 'http://localhost:5000', SHARED: 'kv', COCOON_MOTO_URL: 'localhost:5000', COCOON_KV_URL: 'kv:5000' });
    // localhost is in NO_PROXY anyway; only the shared container's alias is added.
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,cocoon-proxy,kv');
    expect(manager.connections('s').map((c) => [c.serviceId, c.label, c.host, c.port, c.url])).toEqual([
      ['moto', 'moto', 'localhost', 5000, 'localhost:5000'],
      ['kv', 'kv', 'kv', 5000, 'kv:5000'],
    ]);
  });

  it('names the env var in the instructions', async () => {
    const { manager, sh } = setup([container('moto', 'sandbox', { sandboxEnv: { AWS_ENDPOINT: 'hidden-value' } })], { id: 's', status: 'running', services: ['moto'], serviceDbs: { moto: db('s') } });
    await manager.agentEnv('s');
    const notes = sh.mock.calls[0]![2].NOTES!;
    expect(notes).toContain('`$COCOON_MOTO_URL`');
    expect(notes).toContain('`AWS_ENDPOINT`');
    expect(notes).not.toContain('hidden-value');
    expect(notes).not.toContain('$undefined');
  });

  it('has no shared connection for per-sandbox containers', async () => {
    const { manager } = setup([container('moto', 'sandbox')], { id: 's' });
    expect(() => manager.credentials('moto')).toThrow(/runs per sandbox/);
    await expect(manager.check('moto')).rejects.toThrow(/runs per sandbox/);
  });
});

describe('holdsConnection', () => {
  it('is true while something listens and false when nothing does', async () => {
    const { createServer } = await import('node:net');
    const server = createServer(() => undefined);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    expect(await holdsConnection(port)).toBe(true);
    // A proxy that accepts and closes right away (Docker's port proxy with nothing behind it).
    const closing = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => closing.listen(0, '127.0.0.1', resolve));
    expect(await holdsConnection((closing.address() as { port: number }).port)).toBe(false);
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => closing.close(resolve));
    expect(await holdsConnection(port)).toBe(false);
  });
});
