import { describe, expect, it } from 'vitest';
import { DEFAULT_PROFILES, type AgentProfile } from '@cocoon/protocol';
import { CODEX_AUTH_SCRIPT, sandboxCopy, type CodexAuthFile } from '../codex-login.ts';
import type { SandboxHooks } from '../sandbox/manager.ts';
import type { SandboxRecord } from '../store.ts';
import { codexOpenAiKeyArgs } from './adapters.ts';
import { AgentManager } from './manager.ts';

/** What reaches an agent's environment: who can open a shell in the sandbox (sandbox.exec) can read all of it. */
type Internals = {
  secretEnv(profile: AgentProfile, sandbox: SandboxRecord, kinds: Set<string>, grants: Set<string>): Record<string, string>;
  wireProviders(profile: AgentProfile, ids: string[], model: string | undefined, sandbox: SandboxRecord): Promise<{ env: Record<string, string> }>;
};

const REAL: Record<string, string> = {
  ANTHROPIC_API_KEY: 'sk-ant-REAL-anthropic-key',
  CLAUDE_CODE_OAUTH_TOKEN: 'oauth-REAL-subscription-token',
  GITHUB_TOKEN: 'ghp_REAL_github_token',
  MOCK_API_KEY: 'REAL-provider-key',
  OPENAI_API_KEY: 'sk-REAL-openai-key',
  CODEX_AUTH_JSON: '{"tokens":{"refresh_token":"rt-REAL-chatgpt"}}',
};
const { CODEX_AUTH_JSON: _, ...NO_LOGIN } = REAL;

function manager(credentialProxy = true, stored = REAL): Internals {
  const settings = { get: () => ({ egress: { credentialProxy } }) };
  const secrets = { resolve: (name: string) => stored[name], githubToken: () => stored.GITHUB_TOKEN };
  const providers = {
    get: () => ({ kind: 'http', label: 'Mock', baseUrl: 'http://mock.example.com/v1', secret: 'MOCK_API_KEY', auth: 'bearer', models: [] }),
    key: () => REAL.MOCK_API_KEY,
  };
  const egress = { credentialUrl: (_sandbox: unknown, route: string) => `http://cocoon-proxy:8080/${route}` };
  return new AgentManager(settings as never, secrets as never, providers as never, {} as never, {} as never, {} as never, {} as never, egress as never, {} as never, {} as never, {} as never, () => undefined) as unknown as Internals;
}

const sandbox = (network: SandboxRecord['network']) => ({ id: 'sb_1', name: 'dev', network, proxyToken: 'tok123' }) as SandboxRecord;
const claude = DEFAULT_PROFILES['claude-code']!;
const everything = (env: Record<string, string>) => JSON.stringify(env);

describe('credentials in the environment of an agent', () => {
  it('replaces the model keys by placeholders when the sandbox has a network (credential proxy)', () => {
    const env = manager().secretEnv(claude, sandbox('egress'), new Set(), new Set());
    expect(env.ANTHROPIC_API_KEY).toBe('cocoon_tok123_ANTHROPIC_API_KEY');
    expect(everything(env)).not.toContain('sk-ant-REAL');
    // Documented limit: the GitHub token cannot be proxied and is in the environment.
    expect(env.GITHUB_TOKEN).toBe(REAL.GITHUB_TOKEN);
  });

  it('points Codex at the proxy for the OpenAI key, with the real key in neither its arguments nor its environment', () => {
    const grants = new Set<string>();
    const env = manager(true, NO_LOGIN).secretEnv(DEFAULT_PROFILES.codex!, sandbox('egress'), new Set(), grants);
    const args = codexOpenAiKeyArgs('codex', false, DEFAULT_PROFILES.codex!.command, env);
    expect(env.OPENAI_API_KEY).toBe('cocoon_tok123_OPENAI_API_KEY');
    expect(args[3]).toContain('base_url = "http://cocoon-proxy:8080/openai/v1"');
    expect(grants.has('openai')).toBe(true);
    expect(JSON.stringify([args, env])).not.toContain('sk-REAL');
  });

  it('puts no credential at all into a sandbox without a network: it would be of no use and readable by anyone with a shell there', () => {
    const env = manager().secretEnv(claude, sandbox('none'), new Set(), new Set());
    expect(env).toEqual({});
  });

  it('leaves the choice to the admin when the credential proxy is switched off', () => {
    const env = manager(false).secretEnv(claude, sandbox('egress'), new Set(), new Set());
    expect(env.ANTHROPIC_API_KEY).toBe(REAL.ANTHROPIC_API_KEY);
  });

  it('never puts the ChatGPT login (with its refresh token) into the environment, even if a profile lists it', () => {
    const profile = { ...DEFAULT_PROFILES.codex!, secrets: ['CODEX_AUTH_JSON'] };
    for (const proxy of [true, false]) expect(everything(manager(proxy).secretEnv(profile, sandbox('egress'), new Set(), new Set()))).not.toContain('rt-REAL');
  });

  it('gives Codex no OPENAI_API_KEY (nor an OpenAI proxy route) while a ChatGPT login is stored: the login wins', () => {
    const codex = DEFAULT_PROFILES.codex!;
    for (const proxy of [true, false]) {
      const grants = new Set<string>();
      const env = manager(proxy).secretEnv(codex, sandbox('egress'), new Set(), grants);
      expect(Object.keys(env)).toEqual(['GITHUB_TOKEN']);
      expect(grants.size).toBe(0);
    }
    const grants = new Set<string>();
    expect(manager(true, NO_LOGIN).secretEnv(codex, sandbox('egress'), new Set(), grants).OPENAI_API_KEY).toBe('cocoon_tok123_OPENAI_API_KEY');
    expect(grants).toEqual(new Set(['openai']));
    // Other agents keep the key.
    expect(manager(false).secretEnv(DEFAULT_PROFILES.opencode!, sandbox('egress'), new Set(), new Set()).OPENAI_API_KEY).toBe(REAL.OPENAI_API_KEY);
  });

  it('gives the key of an HTTP provider as a placeholder, and none without a network', async () => {
    const withNetwork = await manager().wireProviders(claude, ['mock'], undefined, sandbox('egress'));
    expect(Object.values(withNetwork.env)).toContain('cocoon_tok123_MOCK_API_KEY');
    expect(everything(withNetwork.env)).not.toContain('REAL-provider-key');

    const offline = await manager().wireProviders(claude, ['mock'], undefined, sandbox('none'));
    expect(everything(offline.env)).not.toContain('REAL-provider-key');
    expect(everything(offline.env)).not.toContain('MOCK_API_KEY');
  });
});

describe('pushing the ChatGPT login into sandboxes', () => {
  it('pushes after a restart, retries a failed push, reaches a sandbox started again and keeps the copies when a renewal fails', async () => {
    let current = (): Promise<unknown> => Promise.resolve(undefined); // login deleted while cocoond was down
    const running = { id: 'sb_1', status: 'running', handle: 'h1', network: 'egress' } as SandboxRecord;
    const pushed: string[] = [];
    let fail = true;
    const driver = {
      exec: async (_handle: string, _cmd: string[], opts: { env: Record<string, string> }) => {
        pushed.push(`${opts.env.COCOON_CODEX_AUTH}|${opts.env.ONLY_MANAGED}`);
        if (fail) throw new Error('timeout');
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };
    const hooks: SandboxHooks[] = [];
    const settings = { get: () => ({ status: { idleAfterMs: 1000, pollIntervalMs: 60_000 } }) };
    const m = new AgentManager(
      settings as never,
      { onChange: () => undefined } as never,
      {} as never,
      driver as never,
      { addHooks: (h: SandboxHooks) => hooks.push(h) } as never,
      { agents: () => [], sandboxes: () => [running] } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { current: () => current() } as never,
      () => undefined,
    );
    const internals = m as unknown as { loginSync: Promise<void>; syncCodexLogin(): Promise<void> };
    m.start();
    await internals.loginSync; // the first push fails
    fail = false;
    await internals.syncCodexLogin(); // so this one tries again
    await internals.syncCodexLogin(); // now nothing changed
    m.stop();
    expect(pushed).toEqual(['|1', '|1']);
    await hooks[0]!.started!(running);
    await internals.loginSync;
    expect(pushed).toEqual(['|1', '|1', '|1']);
    // Renewal failed (offline, or expired): that is not a deleted login, so nothing is removed.
    current = () => Promise.reject(new Error('offline'));
    await hooks[0]!.started!(running);
    await internals.loginSync;
    expect(pushed).toHaveLength(3);
  });
});

describe('the ChatGPT login at a Codex start', () => {
  const login = { auth_mode: 'chatgpt', tokens: { id_token: 'i', access_token: 'a', refresh_token: 'rt-REAL', account_id: 'acc' } } as CodexAuthFile;

  function spawn(network: SandboxRecord['network'], current: () => Promise<unknown>, providers: string[] = []) {
    const execs: { script?: string; env?: Record<string, string> }[] = [];
    const driver = {
      exec: async (_handle: string, cmd: string[], opts?: { env?: Record<string, string> }) => (execs.push({ script: cmd[2], env: opts?.env }), { exitCode: 0, stdout: '', stderr: '' }),
      putArchive: async () => undefined,
    };
    const sb = { id: 'sb_1', name: 'dev', network, workdir: '/workspace', proxyToken: 'tok' } as SandboxRecord;
    const settings = { get: () => ({ agents: { codex: DEFAULT_PROFILES.codex }, egress: { credentialProxy: false }, status: { idleAfterMs: 1000 } }) };
    const own = { get: () => ({ kind: 'openai', label: 'Own', baseUrl: 'http://llm.example.com/v1', auth: 'none', models: ['m1'] }), key: () => undefined, apisOf: async () => ['responses'] };
    const m = new AgentManager(
      settings as never,
      { resolve: () => undefined, githubToken: () => undefined } as never,
      own as never,
      driver as never,
      { runningHandle: () => 'h1', record: () => sb } as never,
      { putAgent: () => undefined } as never,
      { publish: () => undefined } as never,
      {} as never,
      { agentEnv: async () => ({}) } as never,
      { prepare: async () => undefined, injectedEnv: () => ({}) } as never,
      { current } as never,
      () => undefined,
    );
    const result = m.spawn({ sandboxId: 'sb_1', kind: 'codex', providers });
    return { result, auth: () => execs.filter((e) => e.script === CODEX_AUTH_SCRIPT).map((e) => e.env) };
  }

  it('writes the copy without its refresh token (no ONLY_MANAGED), or an empty value without a stored login', async () => {
    const withLogin = spawn('egress', async () => login);
    await withLogin.result;
    expect(withLogin.auth()).toEqual([{ COCOON_CODEX_AUTH: sandboxCopy(login) }]);
    expect(JSON.stringify(withLogin.auth())).not.toContain('rt-REAL');
    const without = spawn('egress', async () => undefined);
    await without.result;
    expect(without.auth()).toEqual([{ COCOON_CODEX_AUTH: '' }]);
  });

  it('writes nothing without a network or with a custom provider', async () => {
    for (const run of [spawn('none', async () => login), spawn('egress', async () => login, ['own'])]) {
      await run.result;
      expect(run.auth()).toEqual([]);
    }
  });

  it('fails the start when the login has expired', async () => {
    const expired = new Error('expired');
    const run = spawn('egress', () => Promise.reject(expired));
    await expect(run.result).rejects.toBe(expired);
    expect(run.auth()).toEqual([]);
  });
});
