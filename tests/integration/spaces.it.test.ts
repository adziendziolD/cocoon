import { afterAll, describe, expect, it } from 'vitest';
import { rpc as request } from './global-setup.ts';
import { available, docker, instance, kubernetes, rpc, serverUrl, waitFor } from './harness.ts';

describe.runIf(available)('personal spaces', () => {
  const people: Array<{ userId: string; token: string }> = [];

  async function createAccount(username: string) {
    const { user, setup } = await rpc('users.create', { username, role: 'member' });
    const res = await fetch(serverUrl + '/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: setup.token, password: 'a long enough test password' }),
    });
    const { result } = await res.json() as { result: { token: string } };
    people.push({ userId: user.id, token: result.token });
    const call = (method: string, params: unknown = {}) => request(serverUrl, result.token, method, params);
    await call('secrets.set', { name: 'GITHUB_TOKEN_WORK', value: 'test-key-' + username });
    const { agents } = await call('settings.get');
    agents.shell.secrets = ['GITHUB_TOKEN'];
    await call('settings.update', { agents });
    const workspace = await call('workspace.create', { name: 'Same workspace', githubToken: 'GITHUB_TOKEN_WORK' });
    const sb = await call('sandbox.create', { name: 'same-sandbox', workspaceId: workspace.id, network: 'egress' });
    expect(sb.status, sb.error).toBe('running');
    return { call, id: sb.id, userId: user.id };
  }

  afterAll(async () => {
    for (const { userId, token } of people) {
      for (const sb of await request(serverUrl, token, 'sandbox.list')) {
        await request(serverUrl, token, 'sandbox.delete', { sandboxId: sb.id });
      }
      await rpc('users.delete', { userId });
      if (!kubernetes) await waitFor('account networks removed', async () =>
        !docker('network', 'ls', '--format', '{{.Name}}').includes(instance + '-' + userId), 30_000);
    }
  });

  it('uses the owner’s GitHub key in a real agent and keeps sandbox access separate', async () => {
    const alice = await createAccount('alice-it');
    const bob = await createAccount('bob-it');
    const allocated = new Set<number>();
    for (const [owner, other, name] of [[alice, bob, 'alice-it'], [bob, alice, 'bob-it']] as const) {
      const agent = await owner.call('agent.spawn', { sandboxId: owner.id, kind: 'shell' });
      await owner.call('agent.send_input', { agentId: agent.id, text: 'echo "selected=$GITHUB_TOKEN"' });
      await waitFor('personal credentials', async () =>
        (await owner.call('agent.read', { agentId: agent.id, lines: 30 })).text.includes('selected=test-key-' + name), 20_000);
      await expect(other.call('agent.read', { agentId: agent.id })).rejects.toThrow();
      await expect(other.call('sandbox.get', { sandboxId: owner.id })).rejects.toThrow();
      await expect(rpc('sandbox.get', { sandboxId: owner.id })).rejects.toThrow();
      const port = await owner.call('ports.open', { sandboxId: owner.id, port: 4321 });
      expect(port.opened.mode).toBe('preview');
      allocated.add(port.opened.hostPort);
      await expect(other.call('ports.preview_link', { sandboxId: owner.id, port: 4321 })).rejects.toThrow();
      if (!kubernetes) {
        const networks = JSON.parse(docker('inspect', '--format', '{{json .NetworkSettings.Networks}}', 'cocoon-' + owner.id));
        expect(Object.keys(networks)).toEqual(['cocoon-internal-' + instance + '-' + owner.userId]);
      }
    }
    expect(allocated.size).toBe(2);
  });
});
