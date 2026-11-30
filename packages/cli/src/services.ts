import type { ServicePreset } from '@cocoon/protocol';
import { SERVICE_PRESETS, splitCommand } from '@cocoon/protocol';
import { parseAssignments } from './env.ts';

type ContainerInput = ServicePreset['container'];

/** Flags of `services add/update` that configure a custom container. */
export interface ContainerOptions {
  preset?: string;
  scope?: 'server' | 'sandbox';
  port?: number;
  extraPort?: number[];
  env?: string[];
  sandboxEnv?: string[];
  entrypoint?: string;
  cmd?: string;
  readyCmd?: string;
  data?: string;
  copy?: string[];
}

const FLAGS = ['preset', 'scope', 'port', 'extraPort', 'env', 'sandboxEnv', 'entrypoint', 'cmd', 'readyCmd', 'data', 'copy'] as const;
const flag = (key: string) => `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
const assignments = (args: string[]) => Object.fromEntries(parseAssignments(args, '').map((a) => [a.name, a.value]));
/** "" = unset (the image's own). */
const argv = (cmd: string) => {
  const args = splitCommand(cmd);
  return args.length ? args : undefined;
};

/**
 * Container settings from the flags, on top of a preset (add) or the current settings (update). Env flags add to the
 * base env; list flags replace the base list. Empty when no container flag is given.
 */
export function containerParams(kind: string, o: ContainerOptions, base?: ContainerInput): { image?: string; container?: ContainerInput } {
  const given = FLAGS.filter((k) => o[k] !== undefined);
  if (kind !== 'container') {
    if (given.length) throw new Error(`${given.map(flag).join(', ')}: only for kind container`);
    return {};
  }
  if (!given.length) return {};
  const preset = o.preset === undefined ? undefined : SERVICE_PRESETS[o.preset];
  if (o.preset !== undefined && !preset) throw new Error(`unknown preset "${o.preset}" (${Object.keys(SERVICE_PRESETS).join(' | ')})`);
  const c: Partial<ContainerInput> = { ...(preset?.container ?? base) };
  if (o.scope) c.scope = o.scope;
  if (o.port !== undefined) c.port = o.port;
  if (o.extraPort) c.extraPorts = o.extraPort;
  if (o.env) c.env = { ...c.env, ...assignments(o.env) };
  if (o.sandboxEnv) c.sandboxEnv = { ...c.sandboxEnv, ...assignments(o.sandboxEnv) };
  if (o.entrypoint !== undefined) c.entrypoint = argv(o.entrypoint);
  if (o.cmd !== undefined) c.command = argv(o.cmd);
  if (o.readyCmd !== undefined) c.readyCommand = argv(o.readyCmd);
  if (o.data !== undefined) c.dataPath = o.data || undefined;
  if (o.copy) c.files = o.copy.map(parseCopy);
  if (c.port === undefined) throw new Error('kind container needs --port (or --preset)');
  return { image: preset?.image, container: c as ContainerInput };
}

/** "--copy /workspace/x:/opt/x" (split at the first ":"; both paths absolute). */
export function parseCopy(spec: string): { from: string; to: string } {
  const colon = spec.indexOf(':');
  if (colon < 1 || colon === spec.length - 1) throw new Error(`expected FROM:TO, got "${spec}"`);
  return { from: spec.slice(0, colon), to: spec.slice(colon + 1) };
}
