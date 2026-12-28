import { AgentProfile, DEFAULT_PROFILES } from '@cocoon/protocol';
import { describe, expect, it } from 'vitest';
import { AgentManager, agentEnvLayers } from './manager.ts';

describe('agentEnvLayers', () => {
  it('lets service env override project variables, but not the agent type, its credentials or explicit env', () => {
    const env = agentEnvLayers({
      variables: { AWS_ACCESS_KEY_ID: 'from-.env', DATABASE_URL: 'from-.env', A: 'variables' },
      services: { AWS_ACCESS_KEY_ID: 'moto', DATABASE_URL: 'postgresql://sb', B: 'services' },
      profile: { C: 'profile' },
      credentials: { AWS_ACCESS_KEY_ID: 'bedrock' },
      ids: { COCOON_AGENT_ID: 'ag_1' },
      explicit: { C: 'explicit' },
    });
    expect(env).toEqual({ AWS_ACCESS_KEY_ID: 'bedrock', DATABASE_URL: 'postgresql://sb', A: 'variables', B: 'services', C: 'explicit', COCOON_AGENT_ID: 'ag_1' });
  });
});

async function spawnOpenCode(profile: AgentProfile, providers: string[] = []) {
  const sandbox = { id: 'sb_1', name: 'dev', network: 'egress', workdir: '/workspace', proxyToken: 'tok' };
  const settings = { get: () => ({ agents: { opencode: profile }, egress: { credentialProxy: false }, status: { idleAfterMs: 1000 } }) };
  const provider = {
    get: () => ({ kind: 'openai', label: 'Local', baseUrl: 'http://llm.local/v1', auth: 'none', models: ['test-model'], defaultModel: 'test-model' }),
    key: () => undefined,
    apisOf: async () => ['chat'],
  };
  const driver = {
    exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    putArchive: async () => undefined,
  };
  const manager = new AgentManager(
    settings as never,
    { resolve: () => undefined, githubToken: () => undefined } as never,
    provider as never,
    driver as never,
    { runningHandle: () => 'h1', record: () => sandbox } as never,
    { putAgent: () => undefined } as never,
    { publish: () => undefined } as never,
    {} as never,
    { agentEnv: async () => ({}) } as never,
    { prepare: async () => undefined, injectedEnv: () => ({}) } as never,
    {} as never,
    () => undefined,
  );
  return manager.spawn({ sandboxId: sandbox.id, kind: 'opencode', providers });
}

describe('OpenCode 2 launching', () => {
  const persisted = AgentProfile.parse({
    label: 'Persisted OpenCode',
    command: ['opencode'],
    promptMode: 'arg',
    promptFlag: '--prompt',
    adapter: 'opencode',
    tool: 'opencode',
    secrets: [],
  });

  it.each([
    { name: 'default', profile: DEFAULT_PROFILES.opencode! },
    { name: 'already-persisted', profile: persisted },
  ])('$name profile gets a private server with and without a custom provider', async ({ profile }) => {
    for (const providers of [[], ['local']]) {
      const agent = await spawnOpenCode(profile, providers);
      expect(agent.command).toEqual(['opencode', '--standalone']);
      expect(agent.command).not.toContain('-m');
      expect(agent.model).toBe(providers.length ? 'test-model' : undefined);
    }
  });

  it('leaves an explicitly configured shared server alone', async () => {
    const profile = { ...persisted, command: ['opencode', '--server', 'http://127.0.0.1:4096'] };
    const agent = await spawnOpenCode(profile, ['local']);
    expect(agent.command).toEqual(profile.command);
  });

  it('adds --standalone for an absolute opencode path', async () => {
    const profile = { ...persisted, command: ['/opt/agents/bin/opencode'] };
    const agent = await spawnOpenCode(profile, ['local']);
    expect(agent.command).toEqual(['/opt/agents/bin/opencode', '--standalone']);
  });

  it('leaves wrapper commands alone instead of inserting --standalone after the wrapper', async () => {
    for (const command of [['bash', '-lc', 'opencode'], ['env', 'FOO=bar', 'opencode']]) {
      const agent = await spawnOpenCode({ ...persisted, command }, ['local']);
      expect(agent.command).toEqual(command);
    }
  });
});
