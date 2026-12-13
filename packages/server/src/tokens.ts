import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TokenInfo } from '@cocoon/protocol';
import { notFound } from './errors.ts';
import { newId } from './ids.ts';
import type { Store, TokenRecord } from './store.ts';

const sha256 = (value: string) => createHash('sha256').update(value).digest();
const LAST_USED_RESOLUTION_MS = 60_000;
const ENV_TOKEN_ID = 'env';

/** API tokens. Only hashes are stored; an optional COCOON_TOKEN from the environment is always accepted too. */
export class TokenService {
  private readonly envHash?: Buffer;
  private readonly revokedListeners = new Set<(id: string) => void>();

  constructor(
    private readonly store: Store,
    envToken?: string,
  ) {
    if (envToken) this.envHash = sha256(envToken);
  }

  verify(provided: string | undefined): boolean {
    return this.identify(provided) !== undefined;
  }

  /** Which token this is (id and name), or undefined if the value is no token. The token from COCOON_TOKEN has the id "env". */
  identify(provided: string | undefined): { id: string; name: string; userId?: string } | undefined {
    if (!provided) return undefined;
    const hash = sha256(provided);
    if (this.envHash && timingSafeEqual(hash, this.envHash)) return { id: ENV_TOKEN_ID, name: 'COCOON_TOKEN' };
    const record = this.store.tokens().find((t) => timingSafeEqual(Buffer.from(t.hash, 'hex'), hash));
    if (!record) return undefined;
    const now = Date.now();
    if (!record.lastUsedAt || now - Date.parse(record.lastUsedAt) > LAST_USED_RESOLUTION_MS) {
      record.lastUsedAt = new Date(now).toISOString();
      this.store.putToken(record);
    }
    return { id: record.id, name: record.name, ...(record.userId && { userId: record.userId }) };
  }

  /** Whether the token with this id (see identify) still works: sockets opened with it check this. */
  isActive(id: string): boolean {
    return id === ENV_TOKEN_ID ? this.envHash !== undefined : this.store.tokens().some((t) => t.id === id);
  }

  /** Called with the id of every token that gets revoked, so open connections made with it can be closed. */
  onRevoked(listener: (id: string) => void): void {
    this.revokedListeners.add(listener);
  }

  list(userId?: string): TokenInfo[] {
    return this.store.tokens().filter((t) => t.userId === userId).map(({ hash: _hash, userId: _owner, ...info }) => info);
  }

  create(name: string, userId?: string): { token: string; info: TokenInfo } {
    const token = `cct_${randomBytes(24).toString('base64url')}`;
    const record: TokenRecord = {
      id: newId('tk'),
      userId,
      name,
      hash: sha256(token).toString('hex'),
      preview: `${token.slice(0, 8)}…${token.slice(-4)}`,
      createdAt: new Date().toISOString(),
    };
    this.store.putToken(record);
    const { hash: _hash, userId: _owner, ...info } = record;
    return { token, info };
  }

  revoke(id: string, userId?: string): void {
    if (!this.store.tokens().some((t) => t.id === id && t.userId === userId)) throw notFound('token', id);
    this.store.putToken({ id, delete: true });
    for (const listener of this.revokedListeners) listener(id);
  }

  revokeAll(userId: string): void {
    for (const token of this.list(userId)) this.revoke(token.id, userId);
  }

  /**
   * First start without COCOON_TOKEN: create an admin token and keep it in <dataDir>/admin-token.txt
   * so beginners can always find their login. Returns the token if one is available on disk.
   */
  ensureAdminToken(): string | undefined {
    const file = join(this.store.dataDir, 'admin-token.txt');
    if (!this.envHash && this.list().length === 0) {
      const { token } = this.create('Admin');
      writeFileSync(file, `${token}\n`, { mode: 0o600 });
      return token;
    }
    if (!existsSync(file)) return undefined;
    const token = readFileSync(file, 'utf8').trim();
    return this.verify(token) ? token : undefined;
  }
}
