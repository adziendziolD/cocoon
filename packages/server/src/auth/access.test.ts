import { afterEach, describe, expect, it, vi } from 'vitest';
import { methods, PROVIDER_PRESETS, Settings, type CocoonEvent, type SecretInfo, type ServiceInfo } from '@cocoon/protocol';
import { eventFor, mayCall, mayUseParams, memberProviderAllowed, METHOD_ACCESS, redactResult } from './access.ts';
import type { Principal } from './principal.ts';

const admin: Principal = { kind: 'token', role: 'admin', credentialId: 'token:t', name: 't' };
const member: Principal = { kind: 'user', role: 'member', credentialId: 'session:s', userId: 'us_1', username: 'alice' };
const adminUser: Principal = { kind: 'user', role: 'admin', credentialId: 'session:a', userId: 'us_2', username: 'root' };

/** Reviewed by hand: changing this list means changing what members may do. */
const ADMIN_ONLY = [
  'egress.denied',
  'image.build',
  'services.add',
  'services.credentials',
  'services.remove',
  'services.start',
  'services.stop',
  'services.test',
  'services.update',
  'system.restart',
  'update.apply',
  'update.status',
  'users.create',
  'users.delete',
  'users.list',
  'users.reset_password',
  'users.update',
];

describe('method access', () => {
  it('has a rule for every method and for nothing else', () => {
    expect(Object.keys(METHOD_ACCESS).sort()).toEqual(Object.keys(methods).sort());
  });

  it('keeps administration with admins', () => {
    const adminOnly = Object.entries(METHOD_ACCESS)
      .filter(([, access]) => access === 'admin')
      .map(([method]) => method)
      .sort();
    expect(adminOnly).toEqual(ADMIN_ONLY);
  });

  it('never lets members touch users or updates', () => {
    for (const method of Object.keys(METHOD_ACCESS) as Array<keyof typeof METHOD_ACCESS>) {
      if (/^(users|update)\./.test(method)) {
        expect(mayCall('member', method), method).toBe(false);
      }
    }
  });

  it('lets admins call everything and members the working methods', () => {
    for (const method of Object.keys(METHOD_ACCESS) as Array<keyof typeof METHOD_ACCESS>) expect(mayCall('admin', method), method).toBe(true);
    for (const method of ['sandbox.create', 'sandbox.exec', 'agent.spawn', 'task.create', 'git.push', 'files.write', 'auth.me', 'auth.logout', 'auth.change_password'] as const) {
      expect(mayCall('member', method), method).toBe(true);
    }
  });
});

describe('member provider URLs', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('only enables explicitly reviewed public presets by default', () => {
    vi.stubEnv('COCOON_MEMBER_PROVIDER_URLS', undefined);
    const enabled = Object.entries(PROVIDER_PRESETS)
      .filter(([, { provider }]) => memberProviderAllowed(provider))
      .map(([id]) => id);
    expect(enabled.sort()).toEqual(['deepseek', 'groq', 'mistral', 'openrouter']);
  });

  it('requires an exact base URL for presets and operator-approved endpoints', () => {
    vi.stubEnv('COCOON_MEMBER_PROVIDER_URLS', 'https://gateway.test/api, http://localhost:11434/v1 ');
    const allowed = (baseUrl: string) => memberProviderAllowed({ ...PROVIDER_PRESETS.openrouter!.provider, baseUrl });
    expect(allowed('http://localhost:11434/v1')).toBe(true);
    expect(allowed('https://gateway.test/api')).toBe(true);
    expect(allowed('https://gateway.test/api/other')).toBe(false);
    expect(allowed('https://gateway.test.evil.test/api')).toBe(false);
    expect(allowed('https://otheropenrouter.ai/api/v1')).toBe(false);
    expect(allowed('https://openrouter.ai/api/v1?redirect=1')).toBe(false);
  });
});

describe('what members get to see', () => {
  const secrets: SecretInfo[] = [
    { name: 'ANTHROPIC_API_KEY', set: true, preview: 'sk-ant-…a1b2', source: 'store', updatedAt: '2026-01-01T00:00:00Z' },
    { name: 'OPENAI_API_KEY', set: false },
  ];

  it('shows members their own masked credentials and personal settings', () => {
    expect(redactResult('secrets.list', secrets, member)).toBe(secrets);
    expect(redactResult('secrets.list', secrets, adminUser)).toBe(secrets);
    const settings = Settings.parse({ notifications: { webhookUrl: 'https://hooks.example.com/secret' } });
    expect(redactResult('settings.get', settings, member)).toBe(settings);
  });

  it('gives members the names of a custom container\'s env, not its values (admins get everything)', () => {
    const service = {
      id: 'moto',
      kind: 'container',
      container: { scope: 'sandbox', port: 5000, env: { MOTO_KEY: 'secret-1' }, sandboxEnv: { AWS_ENDPOINT: 'http://localhost:5000' } },
    } as unknown as ServiceInfo;
    const plain = { id: 'postgres', kind: 'postgres' } as unknown as ServiceInfo;
    const [seen, other] = redactResult('services.list', [service, plain], member) as ServiceInfo[];
    expect(seen!.container).toEqual({ scope: 'sandbox', port: 5000, env: { MOTO_KEY: '' }, sandboxEnv: { AWS_ENDPOINT: 'http://localhost:5000' } });
    expect(other).toBe(plain);
    expect(redactResult('services.list', [service], admin)).toEqual([service]);
    const event = eventFor({ type: 'service.updated', service }, member);
    expect(event?.type === 'service.updated' && event.service.container?.env).toEqual({ MOTO_KEY: '' });
    expect(eventFor({ type: 'service.updated', service }, admin)).toEqual({ type: 'service.updated', service });
    expect(service.container?.env?.MOTO_KEY).toBe('secret-1');
  });

  it('leaves the results of other methods alone', () => {
    const list = [{ id: 'sb_1' }];
    expect(redactResult('sandbox.list', list, member)).toBe(list);
  });

  it('hides events about administration and only forwards settings from the personal bus', () => {
    const settings = Settings.parse({ notifications: { webhookUrl: 'https://hooks.example.com/services/secret' } });
    const hidden: CocoonEvent[] = [
      { type: 'update.progress', buildId: 'b', status: 'running', line: 'git pull' },
      { type: 'image.build', buildId: 'b', kind: 'sandbox', status: 'running' },
    ];
    for (const event of hidden) {
      expect(eventFor(event, member), event.type).toBeUndefined();
      expect(eventFor(event, admin), event.type).toBe(event);
    }
    const shown = eventFor({ type: 'settings.updated', settings }, member);
    expect(shown?.type === 'settings.updated' && shown.settings).toBe(settings);
    const task: CocoonEvent = { type: 'task.deleted', taskId: 't', workspaceId: 'w' };
    expect(eventFor(task, member)).toBe(task);
  });
});

describe('parameters only admins may set', () => {
  it('lets members choose among their own GitHub tokens', () => {
    for (const method of ['sandbox.create', 'sandbox.update', 'workspace.create', 'workspace.update'] as const) {
      expect(mayUseParams('member', method, { githubToken: 'GITHUB_TOKEN_COMPANY' }), method).toBe(true);
      expect(mayUseParams('member', method, { githubToken: 'GITHUB_TOKEN' }), method).toBe(true);
      expect(mayUseParams('member', method, { githubToken: null }), method).toBe(true);
      expect(mayUseParams('member', method, {}), method).toBe(true);
      expect(mayUseParams('admin', method, { githubToken: 'GITHUB_TOKEN_COMPANY' }), method).toBe(true);
    }
    expect(mayUseParams('member', 'sandbox.list', { githubToken: 'GITHUB_TOKEN_COMPANY' })).toBe(true);
  });

  it('keeps the runtime and the image of a sandbox with the admins', () => {
    for (const params of [{ runtime: null }, { runtime: 'runc' }, { runtime: 'runsc' }, { image: 'alpine' }]) {
      expect(mayUseParams('member', 'sandbox.create', params), JSON.stringify(params)).toBe(false);
      expect(mayUseParams('admin', 'sandbox.create', params), JSON.stringify(params)).toBe(true);
    }
    expect(mayUseParams('member', 'sandbox.create', { name: 'a', network: 'egress' })).toBe(true);
  });
});
