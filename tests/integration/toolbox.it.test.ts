import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AGENT_TOOLS, AgentTool } from '../../packages/protocol/src/index.ts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { available, createSandbox, rpc, sh, waitFor } from './harness.ts';

/** Fake chat model server on the host: records requests and answers OpenCode's streaming and non-streaming calls. */
function fakeModelServer() {
  const requests: { path: string; body: any }[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      requests.push({ path: req.url, body });
      const text = 'hi from local';
      const model = body?.model ?? 'opencode-smoke-model';
      if (body?.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const id = 'chatcmpl-1';
        const created = Math.floor(Date.now() / 1000);
        const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
          `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
        res.write(chunk({ role: 'assistant', content: '' }));
        res.write(chunk({ content: text }));
        res.write(chunk({}, 'stop'));
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
        }),
      );
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'opencode-smoke-model', context_length: 32768 }] }));
      return;
    }
    res.writeHead(404).end();
  });
  return { server, requests };
}

/** The slim image has no Node.js: agent CLIs must run with the toolbox's own (installed by the global setup). */
describe.runIf(available)('slim image + agent toolbox', () => {
  let id: string;
  let previousProviders: Record<string, unknown> | undefined;
  let fake: ReturnType<typeof fakeModelServer>;

  beforeAll(async () => {
    id = (await createSandbox({ name: 'toolbox' })).id;
    fake = fakeModelServer();
    await new Promise<void>((resolve) => fake.server.listen(0, '0.0.0.0', resolve));
    const port = (fake.server.address() as AddressInfo).port;
    const settings = await rpc('settings.get');
    previousProviders = settings.providers;
    await rpc('settings.update', {
      providers: {
        ...settings.providers,
        'opencode-smoke': {
          label: 'OpenCode start smoke test',
          kind: 'openai',
          baseUrl: `http://localhost:${port}/v1`,
          auth: 'none',
          apis: ['chat'],
          models: ['opencode-smoke-model'],
          defaultModel: 'opencode-smoke-model',
        },
      },
    });
  });
  afterAll(async () => {
    if (previousProviders) await rpc('settings.update', { providers: previousProviders }).catch(() => undefined);
    if (id) await rpc('sandbox.delete', { sandboxId: id }).catch(() => undefined);
    fake?.server.close();
  });

  it('builds a slim image under 260 MB without Node.js, and a toolbox with Node.js', async () => {
    const images = await rpc('image.status');
    const sandbox = images.find((i: { kind: string }) => i.kind === 'sandbox');
    console.log(`[integration] ${sandbox.ref}: ${sandbox.sizeMb} MB (${sandbox.variant})`);
    expect(sandbox.variant).toBe('slim');
    expect(sandbox.sizeMb).toBeLessThan(260);
    const toolbox = images.find((i: { kind: string }) => i.kind === 'agents');
    expect(toolbox.runtime).toMatch(/^\d+\.\d+\.\d+/);
    expect(toolbox.tools.sort()).toEqual([...AgentTool.options].sort());
    expect(toolbox.versions).toMatchObject({ '@opencode/cli': expect.stringMatching(/^2\./) });
    expect(toolbox.versions).not.toHaveProperty('opencode-ai');
  });

  it('finds Node.js and npm in the toolbox, also in login shells', async () => {
    const res = await sh(id, 'command -v node; node --version; npm --version; ls /usr/local/bin /usr/bin | grep -cx node || true');
    expect(res.exitCode).toBe(0);
    const [nodePath, nodeVersion, npmVersion, imageNodes] = res.stdout.trim().split('\n');
    expect(nodePath).toBe('/opt/agents/bin/node');
    expect(nodeVersion).toMatch(/^v\d+\./);
    expect(npmVersion).toMatch(/^\d+\./);
    expect(imageNodes).toBe('0');
  });

  it.each(AgentTool.options)('%s runs from the toolbox', async (tool) => {
    const { bin } = AGENT_TOOLS[tool];
    const res = await sh(id, `command -v ${bin} && timeout 60 ${bin} --version </dev/null 2>&1`);
    expect(res.exitCode, `${bin} --version:\n${res.stdout}${res.stderr}`).toBe(0);
    expect(res.stdout).toContain(`/opt/agents/bin/${bin}`);
    expect(res.stdout).toMatch(/\d+\.\d+/);
  });

  it('runs OpenCode 2', async () => {
    const res = await sh(id, 'opencode --version </dev/null 2>&1');
    expect(res.exitCode, res.stdout + res.stderr).toBe(0);
    expect(res.stdout.trim()).toMatch(/^2\./);
  });

  it.each(['claude-code', 'codex', 'opencode', 'pi', 'qwen-code', 'gemini', 'shell'])('agent type %s starts', async (kind) => {
    const agent = await rpc('agent.spawn', { sandboxId: id, kind });
    try {
      // Without credentials the CLIs show their login screen – but they must start (no "node: not found" or libc errors).
      const screen = await waitFor(`${kind} output`, async () => (await rpc('agent.read', { agentId: agent.id, lines: 80 })).text.trim(), 60_000);
      await new Promise((r) => setTimeout(r, 5000));
      const after = await rpc('agent.get', { agentId: agent.id });
      const text = (await rpc('agent.read', { agentId: agent.id, lines: 80 })).text || screen;
      expect(text).not.toMatch(/node: not found|: No such file or directory|error while loading shared libraries|GLIBC_\d|Error relocating/);
      if (after.status === 'exited') expect(after.exitCode, `${kind} exited:\n${text}`).toBe(0);
    } finally {
      await rpc('agent.kill', { agentId: agent.id }).catch(() => undefined);
    }
  });

  it('starts OpenCode standalone with a custom provider and no model flag', async () => {
    const agent = await rpc('agent.spawn', { sandboxId: id, kind: 'opencode', providers: ['opencode-smoke'] });
    try {
      expect(agent.command).toEqual(['opencode', '--standalone']);
      expect(agent.command).not.toContain('-m');
      expect(agent.model).toBe('opencode-smoke-model');
      const screen = await waitFor('OpenCode custom-provider output', async () => (await rpc('agent.read', { agentId: agent.id, lines: 80 })).text.trim(), 60_000);
      await new Promise((r) => setTimeout(r, 5000));
      const after = await rpc('agent.get', { agentId: agent.id });
      const text = (await rpc('agent.read', { agentId: agent.id, lines: 80 })).text || screen;
      expect(after.status, `OpenCode custom-provider start exited:\n${text}`).not.toBe('exited');
      expect(text).not.toMatch(/unknown option|ConfigInvalidError|node: not found|error while loading shared libraries/i);
    } finally {
      await rpc('agent.kill', { agentId: agent.id }).catch(() => undefined);
    }
  });

  it('sends the startup prompt to the configured provider instead of OpenCode Cloud', async () => {
    fake.requests.length = 0;
    const agent = await rpc('agent.spawn', { sandboxId: id, kind: 'opencode', providers: ['opencode-smoke'], prompt: 'say hi' });
    try {
      expect(agent.command).toEqual(['opencode', '--standalone']);
      const request = await waitFor(
        'OpenCode prompt request at the configured provider',
        async () => fake.requests.find((r) => JSON.stringify(r.body?.messages ?? '').includes('say hi')),
        120_000,
      );
      expect(request.path).toBe('/v1/chat/completions');
      expect(request.body.model).toBe('opencode-smoke-model');
      expect(fake.requests.every((r) => r.body.model === 'opencode-smoke-model')).toBe(true);
    } finally {
      await rpc('agent.kill', { agentId: agent.id }).catch(() => undefined);
    }
  });
});
