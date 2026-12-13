import { CODEX_LOGIN_SECRET, KNOWN_SECRETS, type SecretInfo } from '@cocoon/protocol';
import { loginSummary, parseCodexLogin } from './codex-login.ts';
import type { Store } from './store.ts';

/** API keys and tokens never contain whitespace; copies from a wrapped terminal line often do. The ChatGPT login is JSON. */
const isCredential = (name: string) => name !== CODEX_LOGIN_SECRET && (name in KNOWN_SECRETS || /(_KEY|_TOKEN)$/.test(name));
const normalize = (name: string, value: string) => (isCredential(name) ? value.replace(/\s+/g, '') : value.trim());

export const mask = (value: string) =>
  value.length <= 12 ? '••••' : `${value.slice(0, Math.min(7, value.length - 8))}…${value.slice(-4)}`;

/** Secrets (API keys, tokens) stored server-side; only the installation space inherits process credentials. */
export class SecretsService {
  private readonly listeners = new Set<() => void>();

  constructor(private readonly store: Store) {}

  resolve(name: string): string | undefined {
    const value = this.store.secrets()[name]?.value ?? (this.store.userId ? undefined : process.env[name] || undefined);
    return value === undefined ? undefined : normalize(name, value);
  }

  /**
   * The GitHub token a sandbox uses: its own choice, else its workspace's, else the default GITHUB_TOKEN.
   * A chosen token that no longer exists yields nothing (never silently another account's token).
   */
  githubToken(sandbox: { githubToken?: string; workspaceId?: string }): string | undefined {
    const workspace = sandbox.workspaceId ? this.store.workspace(sandbox.workspaceId) : undefined;
    return this.resolve(sandbox.githubToken ?? workspace?.githubToken ?? 'GITHUB_TOKEN');
  }

  /** True if the secret was stored through the API within the last `ms` (a caller that just supplied the value). */
  storedWithin(name: string, ms: number): boolean {
    const stored = this.store.secrets()[name];
    return Boolean(stored) && Date.now() - Date.parse(stored!.updatedAt) <= ms;
  }

  list(): SecretInfo[] {
    const stored = this.store.secrets();
    const names = new Set([...Object.keys(KNOWN_SECRETS), ...Object.keys(stored)]);
    return [...names].map((name) => this.info(name));
  }

  set(name: string, value: string): SecretInfo {
    // Validated at the trust boundary; a multi-line paste becomes compact JSON.
    const clean = name === CODEX_LOGIN_SECRET ? JSON.stringify(parseCodexLogin(value.trim())) : value;
    this.store.putSecret(name, { value: normalize(name, clean), updatedAt: new Date().toISOString() });
    this.changed();
    return this.info(name);
  }

  delete(name: string): void {
    this.store.putSecret(name, undefined);
    this.changed();
  }

  onChange(listener: () => void): void {
    this.listeners.add(listener);
  }

  private info(name: string): SecretInfo {
    const preview = (value: string) => (name === CODEX_LOGIN_SECRET ? (loginSummary(value) ?? mask(value)) : mask(value));
    const stored = this.store.secrets()[name];
    if (stored) return { name, set: true, preview: preview(stored.value), source: 'store', updatedAt: stored.updatedAt };
    const env = this.store.userId ? undefined : process.env[name];
    if (env) return { name, set: true, preview: preview(env), source: 'env' };
    return { name, set: false };
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}
