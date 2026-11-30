import { describe, expect, it } from 'vitest';
import { methods } from '@cocoon/protocol';
import { containerParams, parseCopy } from './services.ts';

describe('containerParams', () => {
  it('overrides a preset with flags', () => {
    const { image, container } = containerParams('container', {
      preset: 'gremlin',
      entrypoint: 'bin/gremlin-server.sh "/opt/app/gremlin server.yaml"',
      data: '/opt/gremlin-server/data',
      copy: ['/workspace/x:/opt/app'],
      env: ['A=1=2'],
      sandboxEnv: ['DB_URL=ws://localhost:8182/gremlin'],
    });
    expect(image).toBe('docker.io/tinkerpop/gremlin-server:3.7.7');
    expect(container).toEqual({
      scope: 'sandbox',
      port: 8182,
      entrypoint: ['bin/gremlin-server.sh', '/opt/app/gremlin server.yaml'],
      env: { JAVA_OPTIONS: '-Xms256m -Xmx768m', A: '1=2' },
      dataPath: '/opt/gremlin-server/data',
      files: [{ from: '/workspace/x', to: '/opt/app' }],
      sandboxEnv: { DB_URL: 'ws://localhost:8182/gremlin' },
    });
    expect(methods['services.add'].params.safeParse({ kind: 'container', image, container }).success).toBe(true);
  });

  it('builds a config from flags alone', () => {
    expect(containerParams('container', { port: 6379, extraPort: [6380], cmd: 'redis-server --save 60 1', readyCmd: 'redis-cli ping' }).container).toEqual({
      port: 6379,
      extraPorts: [6380],
      command: ['redis-server', '--save', '60', '1'],
      readyCommand: ['redis-cli', 'ping'],
    });
    expect(() => containerParams('container', { scope: 'server' })).toThrow(/--port/);
    expect(() => containerParams('container', { preset: 'nope' })).toThrow(/unknown preset/);
  });

  it('updates the current settings: env adds, lists replace, "" unsets', () => {
    const base = { scope: 'server' as const, port: 1, env: { A: '1' }, extraPorts: [2], entrypoint: ['x'], dataPath: '/d' };
    expect(containerParams('container', { env: ['B=2'], extraPort: [3], entrypoint: '', data: '' }, base).container).toEqual({
      scope: 'server',
      port: 1,
      env: { A: '1', B: '2' },
      extraPorts: [3],
      entrypoint: undefined,
      dataPath: undefined,
    });
  });

  it('sends nothing without container flags and rejects them for other kinds', () => {
    expect(containerParams('container', {})).toEqual({});
    expect(containerParams('postgres', {})).toEqual({});
    expect(() => containerParams('postgres', { port: 5432, sandboxEnv: ['A=1'] })).toThrow('--port, --sandbox-env: only for kind container');
    expect(() => containerParams('container', { port: 1, env: ['nope'] })).toThrow(/NAME=value, got "nope"$/);
  });
});

describe('parseCopy', () => {
  it('splits at the first colon', () => {
    expect(parseCopy('/workspace/a:/opt/b')).toEqual({ from: '/workspace/a', to: '/opt/b' });
    expect(parseCopy('/a:/b:c')).toEqual({ from: '/a', to: '/b:c' });
    expect(() => parseCopy('/a')).toThrow(/FROM:TO/);
    expect(() => parseCopy(':/b')).toThrow(/FROM:TO/);
    expect(() => parseCopy('/a:')).toThrow(/FROM:TO/);
  });
});
