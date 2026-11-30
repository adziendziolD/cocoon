import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_IMAGE } from './global-setup.ts';
import { available, createSandbox, docker, instance, rpc, sh, waitFor } from './harness.ts';

// Custom containers with the catalog's Redis image: one shared by all sandboxes, and one per sandbox in its network.
const REDIS = 'docker.io/library/redis:7-alpine';
const status = async (id: string) => (await rpc('services.list')).find((s: { id: string }) => s.id === id)?.status;
const sidecar = (serviceId: string, sandboxId: string) => `cocoon-svc-${instance}-${serviceId}-${sandboxId}`;
const ping = async (sandboxId: string, args: string) => (await sh(sandboxId, `redis-cli ${args} ping 2>&1`)).stdout.trim() === 'PONG';

describe.runIf(available)('custom containers', () => {
  let sandboxId = '';

  beforeAll(async () => {
    // redis-cli comes with the "db" image variant (built by the global setup).
    sandboxId = (await createSandbox({ name: 'ctr', image: DB_IMAGE })).id;
  });
  afterAll(async () => {
    if (sandboxId) await rpc('sandbox.delete', { sandboxId }).catch(() => undefined);
    for (const serviceId of ['kv', 'rds', 'big']) await rpc('services.remove', { serviceId, deleteData: true }).catch(() => undefined);
  });

  it('scope server: one container, reached by its id', async () => {
    await rpc('services.add', { kind: 'container', id: 'kv', image: REDIS, attach: 'manual', container: { scope: 'server', port: 6379, readyCommand: ['redis-cli', 'ping'] } });
    await waitFor('kv running', async () => (await status('kv')) === 'running', 600_000, 2000);
    const conn = await rpc('services.attach', { sandboxId, serviceId: 'kv' });
    expect(conn).toMatchObject({ host: 'kv', port: 6379, url: 'kv:6379' });
    expect(await ping(sandboxId, '-h kv')).toBe(true);
    await expect(rpc('services.reset', { sandboxId, serviceId: 'kv' })).rejects.toThrow(/cannot be reset/);
  });

  describe('scope sandbox', () => {
    let name = '';

    it('runs in the sandbox network, with files copied from the sandbox', async () => {
      await sh(sandboxId, 'mkdir -p /workspace/cfg && printf "port 6380\\ndir /data\\n" > /workspace/cfg/redis.conf');
      await rpc('services.add', {
        kind: 'container',
        id: 'rds',
        image: REDIS,
        attach: 'manual',
        container: { scope: 'sandbox', port: 6380, command: ['redis-server', '/etc/cocoon-it/redis.conf'], dataPath: '/data', files: [{ from: '/workspace/cfg', to: '/etc/cocoon-it' }] },
      });
      const conn = await rpc('services.attach', { sandboxId, serviceId: 'rds' });
      expect(conn).toMatchObject({ host: 'localhost', port: 6380, url: 'localhost:6380' });
      expect(conn.error).toBeUndefined();
      expect(await ping(sandboxId, '-h localhost -p 6380')).toBe(true);
      name = sidecar('rds', sandboxId);
      const sandboxContainer = docker('inspect', '-f', '{{.Id}}', `cocoon-${sandboxId}`).trim();
      expect(docker('inspect', '-f', '{{.HostConfig.NetworkMode}}', name).trim()).toBe(`container:${sandboxContainer}`);
      // Packed by tar in the sandbox and streamed in: owned by the sandbox user's uid.
      const uid = (await sh(sandboxId, 'id -u')).stdout.trim();
      expect(docker('exec', name, 'stat', '-c', '%u %n', '/etc/cocoon-it/redis.conf').trim()).toBe(`${uid} /etc/cocoon-it/redis.conf`);
      expect((await rpc('services.connections', { sandboxId })).find((c: { serviceId: string }) => c.serviceId === 'rds').env.COCOON_RDS_URL).toBe('localhost:6380');
    });

    it('reset starts over with an empty data volume', async () => {
      docker('exec', name, 'touch', '/data/marker');
      await rpc('services.reset', { sandboxId, serviceId: 'rds' });
      expect(docker('exec', name, 'sh', '-c', 'test -e /data/marker && echo kept || echo gone').trim()).toBe('gone');
      expect(await ping(sandboxId, '-h localhost -p 6380')).toBe(true);
    });

    it('stops and starts with the sandbox', async () => {
      await rpc('sandbox.stop', { sandboxId });
      expect(docker('inspect', '-f', '{{.State.Running}}', name).trim()).toBe('false');
      await rpc('sandbox.start', { sandboxId });
      // The sidecar starts in the background after the sandbox.
      await waitFor('sidecar after start', () => ping(sandboxId, '-h localhost -p 6380'), 60_000, 1000);
    });

    it('heals when Docker restarts the sandbox (stale network namespace)', async () => {
      docker('restart', `cocoon-${sandboxId}`);
      // COCOON_SERVICE_IDLE_MINUTES=0.1 in the test server: the reconcile tick runs every 5 s.
      await waitFor('sidecar after restart', () => ping(sandboxId, '-h localhost -p 6380'), 60_000, 1000);
    });

    it('refuses a copy over 100 MB (a sparse file counts in full) and leaves no container behind', async () => {
      await sh(sandboxId, 'mkdir -p /workspace/big && truncate -s 1G /workspace/big/blob');
      await rpc('services.add', { kind: 'container', id: 'big', image: REDIS, attach: 'manual', container: { scope: 'sandbox', port: 6390, files: [{ from: '/workspace/big', to: '/etc/big' }] } });
      await expect(rpc('services.attach', { sandboxId, serviceId: 'big' })).rejects.toThrow(/larger than 100 MB/);
      expect(docker('ps', '-aq', '--filter', `name=${sidecar('big', sandboxId)}`).trim()).toBe('');
      await rpc('services.remove', { serviceId: 'big', deleteData: true });
    });

    it('goes with the sandbox, data volume included', async () => {
      await rpc('sandbox.delete', { sandboxId });
      sandboxId = '';
      const prefix = `cocoon-svc-${instance}-rds-`;
      expect(docker('ps', '-aq', '--filter', `name=${prefix}`).trim()).toBe('');
      expect(docker('volume', 'ls', '-q', '--filter', `name=${prefix}`).trim()).toBe('');
    });
  });
});
