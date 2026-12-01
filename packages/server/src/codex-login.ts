import { randomBytes, randomUUID } from 'node:crypto';
import { CODEX_LOGIN_SECRET, type MethodResult } from '@cocoon/protocol';
import type { ActivityLog } from './activity.ts';
import { CocoonError } from './errors.ts';
import { t } from './i18n.ts';
import type { SecretsService } from './secrets.ts';

// Same requests as the Codex CLI (openai/codex rust-v0.172.0), minus the optional refresh_reason diagnostics on the refresh:
// refresh = login/src/auth/manager.rs:241,1808-1897 (JSON body),
// device code = login/src/device_code_auth.rs:62-227, code exchange = server.rs:714-830 + oauth/client.rs:79-135 (form body).
// Always the fixed issuer, never tokens.oauth_provenance.issuer: a pasted file cannot redirect the refresh token.
const ISSUER = 'https://auth.openai.com';
const TOKEN_URL = 'https://auth.openai.com/oauth/token';
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Refresh errors Codex treats as permanent besides any 401 (manager.rs request_chatgpt_token_refresh, oauth/error.rs). */
const DEAD_TOKEN_CODES = ['refresh_token_expired', 'refresh_token_reused', 'refresh_token_invalidated'];

/** Refresh token handed to sandboxes. It is never valid, so Codex there never rotates the login and `codex logout` revokes nothing. */
export const MANAGED_REFRESH_TOKEN = 'cocoon-managed';

/** auth.json as Codex writes it for a ChatGPT sign-in (codex-rs/login/src/auth/storage.rs AuthDotJson). Unknown fields are kept. */
export interface CodexAuthFile {
  auth_mode?: string;
  tokens: { id_token: string; access_token: string; refresh_token: string; account_id: string; [key: string]: unknown };
  last_refresh?: string;
  [key: string]: unknown;
}

type Claims = Record<string, unknown> & {
  exp?: unknown;
  iat?: unknown;
  email?: unknown;
  'https://api.openai.com/auth'?: Record<string, unknown>;
  'https://api.openai.com/profile'?: Record<string, unknown>;
};

/** The payload of a JWT; undefined unless it has the three non-empty parts Codex needs (token_data.rs parse_chatgpt_jwt_claims). */
function claims(jwt: string): Claims | undefined {
  const [header, payload, signature] = jwt.split('.');
  if (!header || !payload || !signature) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return value && typeof value === 'object' ? (value as Claims) : undefined;
  } catch {
    return undefined;
  }
}

const filled = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** A JSON body; a parse error must not quote the body (it may hold a token or code) into logs or the UI. */
const json = (res: Response) =>
  (res.json() as Promise<Record<string, unknown>>).catch(() => {
    throw new Error('invalid response');
  });

/** Validates a pasted (or self-built) auth.json; throws bad_request for anything that is not a renewable ChatGPT sign-in. */
export function parseCodexLogin(text: string): CodexAuthFile {
  let auth: CodexAuthFile | undefined;
  try {
    auth = JSON.parse(text) as CodexAuthFile;
  } catch {
    // reported below
  }
  const tokens = auth?.tokens;
  // account_id is required: Codex' guarded reload skips files without it (manager.rs get_account_id).
  // A broken id_token would stop Codex from loading auth.json at all (token_data.rs deserialize_id_token).
  const valid =
    !!auth &&
    (auth.auth_mode ?? 'chatgpt') === 'chatgpt' &&
    filled(tokens?.id_token) &&
    !!claims(tokens.id_token) &&
    filled(tokens.access_token) &&
    filled(tokens.account_id) &&
    filled(tokens.refresh_token) &&
    tokens.refresh_token !== MANAGED_REFRESH_TOKEN &&
    !!claims(tokens.access_token) &&
    Number.isFinite(expiresAt(auth));
  if (!valid) throw new CocoonError('bad_request', t('error.codexLoginInvalid'));
  return auth!;
}

/** When the access token expires (ms). Without `exp`: last_refresh + 8 days, Codex' own fallback. */
export function expiresAt(auth: CodexAuthFile): number {
  const exp = claims(auth.tokens.access_token)?.exp;
  return typeof exp === 'number' ? exp * 1000 : Date.parse(auth.last_refresh ?? '') + 8 * DAY;
}

/** "email · plan" from the id_token – the only thing the UI shows of a stored login. */
export function loginSummary(text: string): string | undefined {
  try {
    const c = claims((JSON.parse(text) as CodexAuthFile).tokens.id_token);
    const email = c?.email ?? c?.['https://api.openai.com/profile']?.email; // Codex' fallback too (token_data.rs)
    return filled(email) ? `${email} · ${String(c?.['https://api.openai.com/auth']?.chatgpt_plan_type ?? '?')}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The auth.json a sandbox gets: only what Codex needs for ChatGPT access. An allowlist, because a stored file may carry more
 * (a browser `codex login` also stores an OPENAI_API_KEY, server.rs obtain_api_key), and the refresh token stays here.
 */
export const sandboxCopy = (auth: CodexAuthFile) =>
  JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: { id_token: auth.tokens.id_token, access_token: auth.tokens.access_token, account_id: auth.tokens.account_id, refresh_token: MANAGED_REFRESH_TOKEN },
    last_refresh: auth.last_refresh,
  });

/**
 * Writes $COCOON_CODEX_AUTH to ~/.codex/auth.json atomically (Codex may be reading it), mode 0600 (a leftover temp file is
 * removed first: a redirect keeps its mode); empty removes a managed copy.
 * An auth.json that is not a managed copy (a login or API key set up inside the sandbox) is never touched.
 * ONLY_MANAGED=1 (pushes) also never creates a missing file.
 */
export const CODEX_AUTH_SCRIPT = `f="$HOME/.codex/auth.json"
if [ -e "$f" ] || [ -n "$ONLY_MANAGED" ]; then grep -qs '"${MANAGED_REFRESH_TOKEN}"' "$f" || exit 0; fi
if [ -z "$COCOON_CODEX_AUTH" ]; then rm -f "$f"; exit 0; fi
umask 077; mkdir -p "$HOME/.codex" && rm -f "$f.cocoon" && printf '%s' "$COCOON_CODEX_AUTH" > "$f.cocoon" && mv -f "$f.cocoon" "$f"`;

type DeviceStatus = MethodResult<'codex_login.status'>['status'];
interface DeviceLogin {
  id: string;
  expiresAt: number;
  status: DeviceStatus;
  error?: string;
}

/**
 * The ChatGPT sign-in for Codex: only cocoond holds the refresh token and renews it; sandboxes get copies without it.
 * shortcut: assumes access tokens live for days (240 h observed); lifetimes of a few hours would need a shorter timer than hourly.
 */
export class CodexLogin {
  private pending?: Promise<CodexAuthFile | undefined>;
  /** A refresh token auth.openai.com rejected permanently: never sent again. */
  private deadToken?: string;
  /** At most one device-code sign-in at a time; a new start replaces it (the older dialog then reports "expired"). */
  private device?: DeviceLogin;

  constructor(
    private readonly secrets: Pick<SecretsService, 'resolve' | 'set'>,
    private readonly activity: Pick<ActivityLog, 'add'>,
    private readonly log: (msg: string, err?: unknown) => void,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  /** The stored login, renewed first if it runs out within 2 days. Undefined without one; throws if it has expired. */
  current(): Promise<CodexAuthFile | undefined> {
    return (this.pending ??= this.load().finally(() => (this.pending = undefined)));
  }

  private async load(): Promise<CodexAuthFile | undefined> {
    const raw = this.secrets.resolve(CODEX_LOGIN_SECRET);
    if (!raw) return undefined;
    const auth = parseCodexLogin(raw);
    const exp = expiresAt(auth);
    const iat = Number(claims(auth.tokens.access_token)?.iat) || 0;
    const refreshToken = auth.tokens.refresh_token;
    if (exp - Date.now() > Math.min(2 * DAY, (exp - iat * 1000) / 2) || refreshToken === this.deadToken) return this.usable(auth);

    let body: Record<string, unknown>;
    try {
      const res = await this.post(TOKEN_URL, 'application/json', JSON.stringify({ grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: refreshToken }));
      if (!res.ok) {
        // Permanent as in Codex: any 401, a 400 invalid_grant or a refresh_token_* code. Anything else may pass, so retry later.
        const err = (await json(res).catch(() => undefined)) ?? {};
        const nested = err.error as { code?: unknown } | undefined;
        const code = String((filled(err.error) ? err.error : nested?.code) ?? err.code ?? '').toLowerCase();
        if (res.status === 401 || DEAD_TOKEN_CODES.includes(code) || (res.status === 400 && code === 'invalid_grant')) {
          this.deadToken = refreshToken;
          this.activity.add('warn', 'activity.codexLoginRenewFailed', { status: res.status });
          return this.usable(auth);
        }
        throw new Error(`HTTP ${res.status}`);
      }
      body = (await json(res)) ?? {};
    } catch (err) {
      this.log('codex login renewal failed', (err as Error).message);
      return this.usable(auth);
    }
    // The old refresh token is used up now. Store only if nobody replaced the login meanwhile (Codex: compare_and_save).
    if (this.storedRefreshToken() !== refreshToken) return this.load();
    const tokens = { ...auth.tokens };
    for (const key of ['id_token', 'access_token', 'refresh_token'] as const) if (filled(body[key])) tokens[key] = body[key];
    const next: CodexAuthFile = { ...auth, tokens, last_refresh: new Date().toISOString() };
    try {
      this.secrets.set(CODEX_LOGIN_SECRET, JSON.stringify(next));
    } catch (err) {
      this.log('codex login renewal could not be stored', (err as Error).message);
    }
    return next;
  }

  private storedRefreshToken(): string | undefined {
    try {
      return parseCodexLogin(this.secrets.resolve(CODEX_LOGIN_SECRET) ?? '').tokens.refresh_token;
    } catch {
      return undefined;
    }
  }

  private usable(auth: CodexAuthFile): CodexAuthFile {
    if (expiresAt(auth) <= Date.now() + 5 * MINUTE) throw new CocoonError('bad_request', t('error.codexLoginExpired'));
    return auth;
  }

  /** Starts a device-code sign-in; the server finishes it in the background and stores the login. */
  async start(): Promise<MethodResult<'codex_login.start'>> {
    // Claimed before the request, so the newest start wins even if an older answer arrives later (the older poll then stops).
    const login: DeviceLogin = { id: randomUUID(), expiresAt: Infinity, status: 'pending' };
    this.device = login;
    let code: Record<string, unknown>;
    try {
      const res = await this.post(`${ISSUER}/api/accounts/deviceauth/usercode`, 'application/json', JSON.stringify({ client_id: CLIENT_ID }));
      // 404: device-code sign-in is switched off (device_code_auth.rs says so too).
      if (res.status === 404) throw new CocoonError('internal', t('error.codexDeviceDisabled'));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      code = await json(res);
    } catch (err) {
      if (err instanceof CocoonError) throw err;
      throw new CocoonError('internal', t('error.codexDeviceFailed', { error: (err as Error).message }));
    }
    const userCode = code.user_code ?? code.usercode;
    if (!filled(code.device_auth_id) || !filled(userCode)) throw new CocoonError('internal', t('error.codexDeviceFailed', { error: 'no code' }));
    login.expiresAt = Date.now() + 15 * MINUTE;
    void this.poll(login, code.device_auth_id, userCode, (Number(code.interval) || 5) * 1000);
    return { loginId: login.id, verificationUrl: `${ISSUER}/codex/device`, userCode, expiresAt: new Date(login.expiresAt).toISOString() };
  }

  status(loginId: string): MethodResult<'codex_login.status'> {
    const login = this.device?.id === loginId ? this.device : undefined;
    // Unknown id: replaced by a newer sign-in or lost in a restart – either way the code is no use any more.
    if (!login || (login.status === 'pending' && Date.now() >= login.expiresAt)) return { status: 'expired' };
    if (login.status === 'failed') return { status: 'failed', message: t('error.codexDeviceFailed', { error: login.error ?? '' }) };
    return { status: login.status };
  }

  private async poll(login: DeviceLogin, deviceAuthId: string, userCode: string, intervalMs: number): Promise<void> {
    try {
      while (this.device === login) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        if (this.device !== login) return;
        if (Date.now() >= login.expiresAt) {
          login.status = 'expired';
          return;
        }
        const res = await this.post(`${ISSUER}/api/accounts/deviceauth/token`, 'application/json', JSON.stringify({ device_auth_id: deviceAuthId, user_code: userCode }));
        if (res.status === 403 || res.status === 404) continue; // not approved yet
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const grant = await json(res);
        if (!filled(grant.authorization_code) || !filled(grant.code_verifier)) throw new Error('no authorization code');
        const form = new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: CLIENT_ID,
          code: grant.authorization_code,
          redirect_uri: `${ISSUER}/deviceauth/callback`,
          code_verifier: grant.code_verifier,
        });
        const tokenRes = await this.post(TOKEN_URL, 'application/x-www-form-urlencoded', form.toString());
        if (!tokenRes.ok) throw new Error(`HTTP ${tokenRes.status}`);
        const tokens = await json(tokenRes);
        if (!filled(tokens.id_token)) throw new Error('no id_token');
        const idToken = tokens.id_token;
        // What Codex' persist_tokens_async writes (server.rs:835-880); secrets.set validates it like a paste.
        const auth = {
          auth_mode: 'chatgpt',
          OPENAI_API_KEY: null,
          tokens: {
            id_token: idToken,
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token,
            account_id: claims(idToken)?.['https://api.openai.com/auth']?.chatgpt_account_id,
            oauth_provenance: { issuer: ISSUER, client_id: CLIENT_ID },
            login_owner_id: randomBytes(32).toString('base64url'),
          },
          last_refresh: new Date().toISOString(),
        };
        if (this.device !== login) return;
        this.secrets.set(CODEX_LOGIN_SECRET, JSON.stringify(auth));
        this.activity.add('info', 'activity.secretSaved', { name: CODEX_LOGIN_SECRET });
        login.status = 'done';
        return;
      }
    } catch (err) {
      // Messages are "HTTP <status>", "invalid response" or fetch/validation errors – never a response body, so no token or code.
      login.status = 'failed';
      login.error = (err as Error).message;
      this.log('codex device login failed', login.error);
    }
  }

  private post(url: string, contentType: string, body: string): Promise<Response> {
    return this.fetchFn(url, { method: 'POST', headers: { 'content-type': contentType }, body, signal: AbortSignal.timeout(45_000) });
  }
}
