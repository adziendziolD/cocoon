import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CODEX_AUTH_SCRIPT, CodexLogin, MANAGED_REFRESH_TOKEN, parseCodexLogin, sandboxCopy } from './codex-login.ts';
import { CocoonError } from './errors.ts';
import { SecretsService } from './secrets.ts';
import type { SecretRecord, Store } from './store.ts';

const NOW = Date.parse('2026-06-01T00:00:00Z');
const DAY = 86_400_000;
const TOKEN_URL = 'https://auth.openai.com/oauth/token';
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const sec = (ms: number) => Math.floor(ms / 1000);
const ID_TOKEN = jwt({ email: 'mail@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'acc-1' } });
const access = (expIn: number, tag = 'a') => jwt({ exp: sec(NOW + expIn), iat: sec(NOW + expIn - 10 * DAY), tag });

function login(expIn = 9 * DAY, refresh = 'rt-1', extra: object = {}) {
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: { id_token: ID_TOKEN, access_token: access(expIn), refresh_token: refresh, account_id: 'acc-1' },
    last_refresh: '2026-05-25T00:00:00.000Z',
    ...extra,
  };
}

/** The real SecretsService over an in-memory store, so set() validates like in production. */
function secretsWith(initial?: object) {
  const records: Record<string, SecretRecord> = {};
  const store = { secrets: () => records, putSecret: (name: string, r?: SecretRecord) => (r ? (records[name] = r) : delete records[name]) };
  const secrets = new SecretsService(store as unknown as Store);
  if (initial) secrets.set('CODEX_AUTH_JSON', JSON.stringify(initial));
  const set = vi.spyOn(secrets, 'set');
  return { secrets, set, stored: () => JSON.parse(records.CODEX_AUTH_JSON!.value) as ReturnType<typeof login> };
}

type Answer = { status: number; body?: unknown; invalidJson?: boolean };
const answer = ({ status, body, invalidJson }: Answer) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (invalidJson) throw new SyntaxError(`Unexpected token '<', "<html>${String(body)}" is not valid JSON`);
      return body;
    },
  }) as Response;

function setup(initial: object | undefined, respond: (url: string, init: RequestInit) => Answer | Promise<Answer>) {
  const { secrets, set, stored } = secretsWith(initial);
  const activity = { add: vi.fn() };
  const log = vi.fn();
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => answer(await respond(String(url), init ?? {})));
  const codex = new CodexLogin(secrets, activity, log, fetchFn as typeof fetch);
  return { codex, secrets, set, stored, activity, log, fetchFn };
}

beforeEach(() => {
  vi.stubEnv('CODEX_AUTH_JSON', '');
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('parseCodexLogin', () => {
  const withTokens = (patch: object) => ({ ...login(), tokens: { ...login().tokens, ...patch } });

  it('accepts a pretty-printed auth.json', () => {
    expect(parseCodexLogin(JSON.stringify(login(), null, 2)).tokens.refresh_token).toBe('rt-1');
  });

  it.each([
    ['non-JSON', 'not json'],
    ['an API-key login', JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-1' })],
    ['no refresh token', JSON.stringify(withTokens({ refresh_token: '' }))],
    ['no account_id', JSON.stringify(withTokens({ account_id: undefined }))],
    ['the managed sandbox copy', sandboxCopy(login())],
    ['an id_token that is no JWT', JSON.stringify(withTokens({ id_token: 'eyJ-truncated' }))],
    ['no expiry at all', JSON.stringify({ ...withTokens({ access_token: jwt({}) }), last_refresh: undefined })],
  ])('rejects %s', (_, text) => {
    expect(() => parseCodexLogin(text)).toThrow(CocoonError);
  });
});

describe('CodexLogin renewal', () => {
  const renewed = { id_token: ID_TOKEN, access_token: access(10 * DAY, 'new'), refresh_token: 'rt-2' };

  it('returns undefined without a stored login', async () => {
    const { codex, fetchFn } = setup(undefined, () => ({ status: 500 }));
    await expect(codex.current()).resolves.toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('does not renew while more than 2 days remain', async () => {
    const { codex, fetchFn } = setup(login(3 * DAY), () => ({ status: 500 }));
    expect((await codex.current())?.tokens.refresh_token).toBe('rt-1');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('renews with the Codex refresh request and stores the rotated tokens', async () => {
    const { codex, fetchFn, stored } = setup(login(DAY), () => ({ status: 200, body: renewed }));
    const result = await codex.current();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(TOKEN_URL);
    expect(JSON.parse(String(init!.body))).toEqual({ grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: 'rt-1' });
    expect(stored().tokens).toMatchObject({ refresh_token: 'rt-2', access_token: renewed.access_token, account_id: 'acc-1' });
    expect(stored().last_refresh).toBe(new Date(NOW).toISOString());
    expect(result?.tokens.refresh_token).toBe('rt-2');
  });

  it('ignores a pasted issuer: the refresh token only goes to auth.openai.com', async () => {
    const evil = { ...login(DAY), tokens: { ...login(DAY).tokens, oauth_provenance: { issuer: 'https://evil.example.com' } } };
    const { codex, fetchFn } = setup(evil, () => ({ status: 200, body: renewed }));
    await codex.current();
    expect(fetchFn.mock.calls.map(([url]) => String(url))).toEqual([TOKEN_URL]);
  });

  it('sends one request for concurrent callers', async () => {
    const { codex, fetchFn } = setup(login(DAY), () => ({ status: 200, body: renewed }));
    await Promise.all([codex.current(), codex.current()]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('gives up on a permanently rejected refresh token once, and fails when the access token runs out', async () => {
    const { codex, fetchFn, activity, set } = setup(login(DAY), () => ({ status: 400, body: { error: 'invalid_grant' } }));
    expect((await codex.current())?.tokens.refresh_token).toBe('rt-1');
    await codex.current();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(activity.add).toHaveBeenCalledTimes(1);
    expect(activity.add).toHaveBeenCalledWith('warn', 'activity.codexLoginRenewFailed', { status: 400 });
    expect(set).not.toHaveBeenCalled();

    vi.setSystemTime(NOW + DAY);
    await expect(codex.current()).rejects.toMatchObject({ code: 'bad_request' });
  });

  it.each([
    ['401', { status: 401 }],
    ['a refresh_token_reused code', { status: 400, body: { error: { code: 'refresh_token_reused' } } }],
  ])('treats %s as permanent too', async (_, res) => {
    const { codex, fetchFn } = setup(login(DAY), () => res);
    await codex.current();
    await codex.current();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an other 400', () => Promise.resolve({ status: 400, body: { error: 'temporarily_unavailable' } })],
    ['a 503', () => Promise.resolve({ status: 503 })],
    ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['an answer that is not JSON', () => Promise.resolve({ status: 200, body: 'rt-SECRET', invalidJson: true })],
  ])('keeps the login and retries later after %s', async (_, respond) => {
    const { codex, fetchFn, set, activity, log } = setup(login(DAY), respond);
    expect((await codex.current())?.tokens.refresh_token).toBe('rt-1');
    await codex.current();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(set).not.toHaveBeenCalled();
    expect(activity.add).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/rt-|SECRET/);
  });

  it('does not overwrite a login replaced while the renewal ran', async () => {
    const newer = login(9 * DAY, 'rt-newer');
    const { codex, secrets, stored, fetchFn } = setup(login(DAY), () => {
      secrets.set('CODEX_AUTH_JSON', JSON.stringify(newer));
      return { status: 200, body: renewed };
    });
    expect((await codex.current())?.tokens.refresh_token).toBe('rt-newer');
    expect(stored().tokens.refresh_token).toBe('rt-newer');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe('sandboxCopy', () => {
  it('holds only what Codex needs: no refresh token, no API key, no other fields', () => {
    const auth = parseCodexLogin(JSON.stringify(login(9 * DAY, 'rt-1', { OPENAI_API_KEY: 'sk-live-123', extra: 'x' })));
    const copy = sandboxCopy(auth);
    expect(copy).not.toContain('rt-1');
    expect(copy).not.toContain('sk-live');
    expect(JSON.parse(copy)).toEqual({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: { id_token: ID_TOKEN, access_token: auth.tokens.access_token, account_id: 'acc-1', refresh_token: MANAGED_REFRESH_TOKEN },
      last_refresh: auth.last_refresh,
    });
  });
});

describe('CODEX_AUTH_SCRIPT', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cocoon-codex-auth-'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const file = () => join(home, '.codex/auth.json');
  const managed = sandboxCopy(login());
  const run = (value: string, onlyManaged = false) => {
    const env: Record<string, string> = { PATH: process.env.PATH!, HOME: home, COCOON_CODEX_AUTH: value };
    if (onlyManaged) env.ONLY_MANAGED = '1';
    expect(spawnSync('sh', ['-c', CODEX_AUTH_SCRIPT], { env }).status).toBe(0);
  };
  const userLogin = () => {
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(file(), '{"auth_mode":"apikey","OPENAI_API_KEY":"sk-user"}');
  };

  it('writes the copy readable for the sandbox user only, even over a leftover temp file', () => {
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(`${file()}.cocoon`, 'old', { mode: 0o644 });
    run(managed);
    expect(readFileSync(file(), 'utf8')).toBe(managed);
    expect(statSync(file()).mode & 0o777).toBe(0o600);
  });

  it('never touches a login or API key set up in the sandbox, neither at a Codex start nor on a push', () => {
    userLogin();
    for (const [value, onlyManaged] of [[managed, false], [managed, true], ['', false], ['', true]] as const) {
      run(value, onlyManaged);
      expect(readFileSync(file(), 'utf8')).toContain('sk-user');
    }
  });

  it('replaces a managed copy; only a Codex start (not a push) creates a missing one', () => {
    run(managed, true);
    expect(existsSync(file())).toBe(false);
    run(managed);
    run(sandboxCopy(login(8 * DAY)), true);
    expect(readFileSync(file(), 'utf8')).toBe(sandboxCopy(login(8 * DAY)));
  });

  it('without a value removes a managed copy', () => {
    run(managed);
    run('', true);
    expect(existsSync(file())).toBe(false);
  });
});

describe('CodexLogin device-code sign-in', () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const code = { device_auth_id: 'dev-SECRET', user_code: 'ABCD-1234', interval: '5' };
  const grant = { authorization_code: 'ac-SECRET', code_verifier: 'cv-SECRET' };
  const tokens = { id_token: ID_TOKEN, access_token: access(10 * DAY), refresh_token: 'rt-SECRET' };

  function device(token: () => Answer, exchange: () => Answer = () => ({ status: 200, body: tokens }), usercode: () => Answer | Promise<Answer> = () => ({ status: 200, body: code })) {
    return setup(undefined, (url) => {
      if (url.endsWith('/deviceauth/usercode')) return usercode();
      if (url.endsWith('/deviceauth/token')) return token();
      if (url === TOKEN_URL) return exchange();
      throw new Error(`unexpected ${url}`);
    });
  }

  it('waits for the approval, exchanges the code like Codex and stores a valid login', async () => {
    let approved = false;
    const { codex, fetchFn, stored, log, activity } = device(() => (approved ? { status: 200, body: grant } : { status: 403 }));
    const started = await codex.start();
    expect(started).toMatchObject({ verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' });

    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(codex.status(started.loginId)).toEqual({ status: 'pending' });

    approved = true;
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(codex.status(started.loginId)).toEqual({ status: 'done' });

    const poll = fetchFn.mock.calls.find(([url]) => String(url).endsWith('/deviceauth/token'))!;
    expect(JSON.parse(String(poll[1]!.body))).toEqual({ device_auth_id: 'dev-SECRET', user_code: 'ABCD-1234' });
    const exchange = fetchFn.mock.calls.find(([url]) => url === TOKEN_URL)!;
    expect((exchange[1]!.headers as Record<string, string>)['content-type']).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(String(exchange[1]!.body)))).toEqual({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      code: 'ac-SECRET',
      redirect_uri: 'https://auth.openai.com/deviceauth/callback',
      code_verifier: 'cv-SECRET',
    });
    expect(stored()).toEqual({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        ...tokens,
        account_id: 'acc-1',
        oauth_provenance: { issuer: 'https://auth.openai.com', client_id: CLIENT_ID },
        login_owner_id: expect.stringMatching(/^[\w-]{43}$/),
      },
      last_refresh: new Date(NOW + 10_000).toISOString(),
    });
    expect(activity.add).toHaveBeenCalledWith('info', 'activity.secretSaved', { name: 'CODEX_AUTH_JSON' });
    expect(log).not.toHaveBeenCalled();
  });

  it('expires after 15 minutes without approval and stores nothing', async () => {
    const { codex, set } = device(() => ({ status: 404 }));
    const { loginId } = await codex.start();
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    await flush();
    expect(codex.status(loginId)).toEqual({ status: 'expired' });
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    ['a 429 while polling', () => ({ status: 429, body: 'tok-SECRET' }), undefined],
    ['an exchange answer that is not JSON', () => ({ status: 200, body: grant }), () => ({ status: 200, body: 'rt-SECRET', invalidJson: true })],
    ['an exchange answer without id_token', () => ({ status: 200, body: grant }), () => ({ status: 200, body: { ...tokens, id_token: undefined } })],
  ])('fails on %s without a token or code in the log or the message', async (_, token, exchange) => {
    const { codex, set, log } = device(token, exchange);
    const { loginId } = await codex.start();
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    const status = codex.status(loginId);
    expect(status.status).toBe('failed');
    expect(set).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify([log.mock.calls, status])).not.toMatch(/SECRET|ABCD/);
  });

  it('reports a switched-off device-code sign-in', async () => {
    const { codex } = setup(undefined, () => ({ status: 404 }));
    await expect(codex.start()).rejects.toMatchObject({ code: 'internal' });
  });

  it('expires an older sign-in when a new one starts', async () => {
    const { codex } = device(() => ({ status: 403 }));
    const first = await codex.start();
    await codex.start();
    expect(codex.status(first.loginId)).toEqual({ status: 'expired' });
  });

  it('lets the newest start win even if the older answer arrives last (React StrictMode starts twice)', async () => {
    const answers: ((a: Answer) => void)[] = [];
    const { codex } = device(() => ({ status: 403 }), undefined, () => new Promise<Answer>((resolve) => answers.push(resolve)));
    const older = codex.start();
    const newer = codex.start();
    await flush();
    answers[1]!({ status: 200, body: code });
    answers[0]!({ status: 200, body: code });
    const [first, second] = await Promise.all([older, newer]);
    expect(codex.status(second.loginId)).toEqual({ status: 'pending' });
    expect(codex.status(first.loginId)).toEqual({ status: 'expired' });
  });

  it('accepts the usercode alias and a numeric interval', async () => {
    const { codex, fetchFn } = device(() => ({ status: 403 }), undefined, () => ({ status: 200, body: { device_auth_id: 'dev-1', usercode: 'WXYZ-9876', interval: 2 } }));
    expect((await codex.start()).userCode).toBe('WXYZ-9876');
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(fetchFn.mock.calls.filter(([url]) => String(url).endsWith('/deviceauth/token'))).toHaveLength(1);
  });
});
