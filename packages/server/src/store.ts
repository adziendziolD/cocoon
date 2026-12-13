import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EnvVault } from './env-vault.ts';
import type { Agent, CockpitLayout, EnvTarget, Sandbox, Schedule, Settings, ServiceKind, SharedService, Task, UserRole, Workspace } from '@cocoon/protocol';

export interface SandboxRecord extends Sandbox {
  /** Driver-specific handle, e.g. Docker container id. */
  handle?: string;
  /** Address on the internal egress network (egress mode only). */
  ip?: string;
  /** Per-sandbox secret the egress proxy uses to identify credential placeholders. */
  proxyToken: string;
  /** Branch most recently pushed via git.push. */
  pushedBranch?: string;
  /** Branch most recently pushed per repository folder (several repositories). */
  pushedBranches?: Record<string, string>;
  /** Credential-proxy routes this sandbox may use (granted when an agent using them is spawned). */
  grants?: string[];
  /** Own database/user per shared service (by service id). */
  serviceDbs?: Record<string, SandboxServiceDb>;
  /** Ports opened to the outside through the port gateway. */
  ports?: OpenPort[];
}

export interface OpenPort {
  port: number;
  mode: 'preview' | 'shared';
  /** Host port the gateway publishes for it. */
  hostPort: number;
  name?: string;
  openedAt: string;
}

/** A managed service that was removed with its data volume kept: the admin password and image the volume was initialised with. */
export interface RetainedService {
  id: string;
  kind: ServiceKind;
  /** Unset for custom containers (they have none). */
  adminPassword?: string;
  /** Unset in older records. */
  image?: string;
  removedAt: string;
}

export interface SandboxServiceDb {
  name: string;
  password: string;
  /** Set when provisioning failed (retried when an agent starts). */
  error?: string;
}

export interface ServiceRecord extends SharedService {
  /** managed: generated admin password; external: admin password entered by the user. */
  adminPassword?: string;
  /** managed: whether the user wants it running. */
  desired?: 'running' | 'stopped';
  /** external with container drivers: proxy port relaying to the server. */
  relayPort?: number;
  /**
   * Mock services (WireMock, Mailpit) and custom containers only: the workspace whose sandboxes they serve, set only when
   * `services.add` got one. Unset: every sandbox. Ignored once the workspace no longer exists.
   */
  workspaceId?: string;
}

export type AgentRecord = Agent;

export interface SecretRecord {
  value: string;
  updatedAt: string;
}

/** A secret as written to state.json: encrypted (`enc`, see EnvVault). Older files hold the plaintext `value`. */
interface StoredSecret {
  enc?: string;
  value?: string;
  updatedAt: string;
}

/** AAD of an encrypted secret: a blob copied to another secret name does not decrypt. */
const secretContext = (name: string) => `secret:${name}`;

/** One environment variable: the value is encrypted (see EnvVault), the rest is plain metadata. */
export interface EnvVarRecord {
  enc: string;
  target: EnvTarget;
  secret: boolean;
  proxyHost?: string;
  baseUrlEnv?: string;
  updatedAt: string;
}

/** Variables of one level; the store key is "workspace:<id>", "repo:<normalized url>" or "sandbox:<id>". */
export interface EnvScopeRecord {
  filePath?: string;
  vars: Record<string, EnvVarRecord>;
}

export interface TokenRecord {
  /** Absent for installation tokens, including tokens created before personal spaces. */
  userId?: string;
  id: string;
  name: string;
  hash: string;
  preview: string;
  createdAt: string;
  lastUsedAt?: string;
}

/** A user who signs in with a password. API and admin tokens are separate (TokenRecord). */
export interface UserRecord {
  id: string;
  /** Lower case and unique. */
  username: string;
  displayName?: string;
  role: UserRole;
  /** scrypt hash (PHC string). Missing until the user has chosen a password, and after a reset. */
  passwordHash?: string;
  passwordSetAt?: string;
  /** Link for choosing a password: only the hash of its one-time token is stored. */
  setup?: { hash: string; expiresAt: string };
  disabled?: boolean;
  createdAt: string;
  lastLoginAt?: string;
}

export interface SessionRecord {
  /** SHA-256 of the session token (hex). The token itself is never stored, so a copy of state.json signs nobody in. */
  id: string;
  userId: string;
  createdAt: string;
  lastUsedAt: string;
  /** Absolute end of the session, however active it is. */
  expiresAt: string;
}

interface State {
  sandboxes: Record<string, SandboxRecord>;
  agents: Record<string, AgentRecord>;
  settings?: Settings;
  secrets: Record<string, SecretRecord>;
  tokens: Record<string, TokenRecord>;
  users: Record<string, UserRecord>;
  sessions: Record<string, SessionRecord>;
  workspaces: Record<string, Workspace>;
  tasks: Record<string, Task>;
  /** Task id → persistent recipient account ids. Kept out of tasks and their execution inputs. */
  shares?: Record<string, string[]>;
  /** Encrypted separately, never exposed as an agent secret. */
  jira?: string;
  /** Scheduled agents. */
  schedules: Record<string, Schedule>;
  /** Cockpit layouts by workspace id ("_global" for the overall layout). */
  layouts: Record<string, CockpitLayout>;
  /** Installed agent toolbox (agent CLIs shared by all sandboxes). */
  toolbox?: { tools: string[]; installedAt: string; versions?: Record<string, string>; /** Node.js version in the toolbox. */ runtime?: string };
  /** Shared services (databases, mocks). */
  services: Record<string, ServiceRecord>;
  /** Removed managed services whose data volume was kept, by service id. */
  retainedServices?: Record<string, RetainedService>;
  /** Environment variables (.env injection) by level. */
  envScopes: Record<string, EnvScopeRecord>;
}

/**
 * Minimal persistent state: one JSON file (mode 0600; secrets and env values are encrypted with env.key), rewritten atomically on every change.
 * Good enough for a single control-plane node; swap for SQLite/Postgres when going multi-node.
 */
/** Ids used as file names: no path separators or dots. */
const SAFE_ID = /^[\w-]{1,80}$/;

export class Store {
  private readonly file: string;
  private readonly vault: EnvVault;
  /** Secrets that could not be decrypted (key file missing or changed): kept as they are, never dropped from the file. */
  private readonly locked: Record<string, StoredSecret> = {};
  private state: State = { sandboxes: {}, agents: {}, secrets: {}, tokens: {}, users: {}, sessions: {}, workspaces: {}, tasks: {}, schedules: {}, layouts: {}, services: {}, envScopes: {} };

  constructor(readonly dataDir: string, readonly userId?: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, 'state.json');
    this.vault = EnvVault.in(dataDir);
    const loaded = this.load();
    const { secrets, migrated } = this.decodeSecrets((loaded.secrets ?? {}) as Record<string, StoredSecret>);
    this.state = { ...this.state, ...loaded, secrets };
    // Plaintext secrets of older versions: rewrite encrypted now; the second write replaces the .bak that still holds them.
    if (migrated) {
      this.flush();
      this.flush();
    }
  }

  private decodeSecrets(stored: Record<string, StoredSecret>): { secrets: Record<string, SecretRecord>; migrated: boolean } {
    const secrets: Record<string, SecretRecord> = {};
    let migrated = false;
    for (const [name, entry] of Object.entries(stored)) {
      if (typeof entry.enc === 'string') {
        const value = this.vault.decrypt(secretContext(name), entry.enc);
        if (value === undefined) {
          console.error(`cocoon: secret ${name} in state.json cannot be decrypted (env.key missing or changed); it is kept but unusable until the key is restored`);
          this.locked[name] = entry;
        } else secrets[name] = { value, updatedAt: entry.updatedAt };
      } else if (typeof entry.value === 'string') {
        secrets[name] = { value: entry.value, updatedAt: entry.updatedAt };
        migrated = true;
      }
    }
    return { secrets, migrated };
  }

  private encodeSecrets(): Record<string, StoredSecret> {
    const out: Record<string, StoredSecret> = { ...this.locked };
    for (const [name, { value, updatedAt }] of Object.entries(this.state.secrets)) out[name] = { enc: this.vault.encrypt(secretContext(name), value), updatedAt };
    return out;
  }

  /** Reads state.json; if it is unreadable (e.g. truncated by a power loss), falls back to the previous version, state.json.bak. */
  private load(): Partial<State> {
    let failure: unknown;
    for (const file of [this.file, `${this.file}.bak`]) {
      try {
        const state = JSON.parse(readFileSync(file, 'utf8')) as Partial<State>;
        if (file !== this.file) console.error(`cocoon: ${this.file} is ${failure ? `unreadable (${(failure as Error).message})` : 'missing'}, restored ${file}; changes since the last good write are lost`);
        return state;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        failure ??= err;
      }
    }
    if (failure) throw failure;
    return {};
  }

  sandboxes(): SandboxRecord[] {
    return Object.values(this.state.sandboxes);
  }

  sandbox(id: string): SandboxRecord | undefined {
    return Object.hasOwn(this.state.sandboxes, id) ? this.state.sandboxes[id] : undefined;
  }

  putSandbox(record: SandboxRecord): void {
    this.state.sandboxes[record.id] = record;
    this.flush();
  }

  deleteSandbox(id: string): void {
    delete this.state.sandboxes[id];
    for (const agent of this.agents()) if (agent.sandboxId === id) delete this.state.agents[agent.id];
    delete this.state.envScopes[`sandbox:${id}`];
    this.flush();
  }

  agents(): AgentRecord[] {
    return Object.values(this.state.agents);
  }

  agent(id: string): AgentRecord | undefined {
    return Object.hasOwn(this.state.agents, id) ? this.state.agents[id] : undefined;
  }

  putAgent(record: AgentRecord): void {
    this.state.agents[record.id] = record;
    this.flush();
  }

  settings(): Settings | undefined {
    return this.state.settings;
  }

  putSettings(settings: Settings): void {
    this.state.settings = settings;
    this.flush();
  }

  jiraConnection(): string | undefined {
    return this.state.jira ? this.vault.decrypt('integration:jira', this.state.jira) : undefined;
  }

  putJiraConnection(value: string | undefined): void {
    this.state.jira = value ? this.vault.encrypt('integration:jira', value) : undefined;
    this.flush();
  }

  secrets(): Record<string, SecretRecord> {
    return this.state.secrets;
  }

  putSecret(name: string, record: SecretRecord | undefined): void {
    delete this.locked[name];
    if (record) this.state.secrets[name] = record;
    else delete this.state.secrets[name];
    this.flush();
  }

  tokens(): TokenRecord[] {
    return Object.values(this.state.tokens);
  }

  putToken(record: TokenRecord | { id: string; delete: true }): void {
    if ('delete' in record) delete this.state.tokens[record.id];
    else this.state.tokens[record.id] = record;
    this.flush();
  }

  users(): UserRecord[] {
    return Object.values(this.state.users);
  }

  user(id: string): UserRecord | undefined {
    // Own entries only: an id such as "__proto__" or "constructor" must not reach Object.prototype.
    return Object.hasOwn(this.state.users, id) ? this.state.users[id] : undefined;
  }

  putUser(record: UserRecord): void {
    this.state.users[record.id] = record;
    this.flush();
  }

  /** Removes the user together with their sessions. */
  deleteUser(id: string): void {
    delete this.state.users[id];
    for (const session of this.sessions()) if (session.userId === id) delete this.state.sessions[session.id];
    this.flush();
  }

  sessions(): SessionRecord[] {
    return Object.values(this.state.sessions);
  }

  session(id: string): SessionRecord | undefined {
    return Object.hasOwn(this.state.sessions, id) ? this.state.sessions[id] : undefined;
  }

  putSession(record: SessionRecord): void {
    this.state.sessions[record.id] = record;
    this.flush();
  }

  /** Several sessions at once, with one write. */
  deleteSessions(ids: string[]): void {
    if (!ids.length) return;
    for (const id of ids) delete this.state.sessions[id];
    this.flush();
  }

  workspaces(): Workspace[] {
    return Object.values(this.state.workspaces);
  }

  workspace(id: string): Workspace | undefined {
    return Object.hasOwn(this.state.workspaces, id) ? this.state.workspaces[id] : undefined;
  }

  putWorkspace(workspace: Workspace): void {
    this.state.workspaces[workspace.id] = workspace;
    this.flush();
  }

  deleteWorkspace(id: string): void {
    delete this.state.workspaces[id];
    delete this.state.layouts[id];
    delete this.state.envScopes[`workspace:${id}`];
    const taskIds = this.tasks().filter((task) => task.workspaceId === id).map((task) => task.id);
    for (const taskId of taskIds) {
      delete this.state.tasks[taskId];
      delete this.state.shares?.[taskId];
    }
    for (const schedule of this.schedules()) if (schedule.workspaceId === id) delete this.state.schedules[schedule.id];
    this.flush();
    // After the flush: if writing the state fails, the tasks are still there and must keep their images.
    for (const taskId of taskIds) this.deleteAttachments(taskId);
  }

  tasks(): Task[] {
    return Object.values(this.state.tasks);
  }

  task(id: string): Task | undefined {
    return Object.hasOwn(this.state.tasks, id) ? this.state.tasks[id] : undefined;
  }

  putTask(task: Task): void {
    this.state.tasks[task.id] = task;
    this.flush();
  }

  recipients(taskId: string): string[] {
    return this.state.shares?.[taskId] ?? [];
  }

  share(taskId: string, userId: string, enabled: boolean): void {
    const ids = new Set(this.recipients(taskId));
    if (enabled) ids.add(userId);
    else ids.delete(userId);
    this.state.shares ??= {};
    if (ids.size) this.state.shares[taskId] = [...ids];
    else delete this.state.shares[taskId];
    this.flush();
  }

  sharedWith(userId: string): Task[] {
    return Object.entries(this.state.shares ?? {}).flatMap(([id, ids]) => {
      const task = ids.includes(userId) && this.task(id);
      return task ? [task] : [];
    });
  }

  deleteTask(id: string): void {
    delete this.state.shares?.[id];
    delete this.state.tasks[id];
    this.flush();
    this.deleteAttachments(id);
  }

  // ── task attachments (files next to state.json, the task only keeps their metadata) ─────────────────────────────

  private attachmentFile(taskId: string, attachmentId: string): string {
    if (!SAFE_ID.test(taskId) || !SAFE_ID.test(attachmentId)) throw new Error(`invalid attachment id ${taskId}/${attachmentId}`);
    return join(this.dataDir, 'attachments', taskId, attachmentId);
  }

  putAttachment(taskId: string, attachmentId: string, content: Buffer): void {
    const file = this.attachmentFile(taskId, attachmentId);
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(file, content, { mode: 0o600 });
  }

  /** Undefined if the file is gone. */
  attachment(taskId: string, attachmentId: string): Buffer | undefined {
    try {
      return readFileSync(this.attachmentFile(taskId, attachmentId));
    } catch {
      return undefined;
    }
  }

  /** The state no longer names these files when they are removed: a file that cannot be deleted is left over, not an error. */
  deleteAttachment(taskId: string, attachmentId: string): void {
    this.removeFiles(this.attachmentFile(taskId, attachmentId));
  }

  private deleteAttachments(taskId: string): void {
    if (SAFE_ID.test(taskId)) this.removeFiles(join(this.dataDir, 'attachments', taskId));
  }

  private removeFiles(path: string): void {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (err) {
      console.error(`cocoon: could not remove ${path} (${(err as Error).message})`);
    }
  }

  schedules(): Schedule[] {
    return Object.values(this.state.schedules);
  }

  schedule(id: string): Schedule | undefined {
    return Object.hasOwn(this.state.schedules, id) ? this.state.schedules[id] : undefined;
  }

  putSchedule(schedule: Schedule): void {
    this.state.schedules[schedule.id] = schedule;
    this.flush();
  }

  deleteSchedule(id: string): void {
    delete this.state.schedules[id];
    this.flush();
  }

  toolbox(): State['toolbox'] {
    return this.state.toolbox;
  }

  putToolbox(toolbox: NonNullable<State['toolbox']>): void {
    this.state.toolbox = toolbox;
    this.flush();
  }

  services(): ServiceRecord[] {
    return Object.values(this.state.services);
  }

  service(id: string): ServiceRecord | undefined {
    return Object.hasOwn(this.state.services, id) ? this.state.services[id] : undefined;
  }

  putService(record: ServiceRecord): void {
    this.state.services[record.id] = record;
    this.flush();
  }

  deleteService(id: string): void {
    delete this.state.services[id];
    this.flush();
  }
  retainedService(id: string): RetainedService | undefined {
    return this.state.retainedServices?.[id];
  }
  putRetainedService(record: RetainedService): void {
    this.state.retainedServices = { ...this.state.retainedServices, [record.id]: record };
    this.flush();
  }
  deleteRetainedService(id: string): void {
    if (!this.state.retainedServices?.[id]) return;
    delete this.state.retainedServices[id];
    this.flush();
  }

  envScope(key: string): EnvScopeRecord | undefined {
    return Object.hasOwn(this.state.envScopes, key) ? this.state.envScopes[key] : undefined;
  }

  putEnvScope(key: string, record: EnvScopeRecord | undefined): void {
    if (record && (Object.keys(record.vars).length || record.filePath)) this.state.envScopes[key] = record;
    else delete this.state.envScopes[key];
    this.flush();
  }

  layout(key: string): CockpitLayout | undefined {
    return Object.hasOwn(this.state.layouts, key) ? this.state.layouts[key] : undefined;
  }

  putLayout(key: string, layout: CockpitLayout): void {
    this.state.layouts[key] = layout;
    this.flush();
  }

  flush(): void {
    const tmp = `${this.file}.tmp`;
    // Data reaches the disk before the rename can, so a power loss leaves the old or the new file, never an empty one.
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ ...this.state, secrets: this.encodeSecrets() }, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, 0o600);
    try {
      renameSync(this.file, `${this.file}.bak`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    renameSync(tmp, this.file);
    syncDir(this.dataDir);
  }
}

/** Persists directory entries (the rename); not possible on every platform. */
function syncDir(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // best effort
  }
}

export const publicSandbox = ({ handle: _h, ip: _ip, proxyToken: _t, pushedBranch: _b, pushedBranches: _pb, grants: _g, serviceDbs: _s, ...sandbox }: SandboxRecord): Sandbox => ({
  ...sandbox,
  services: sandbox.services ?? [],
  repos: sandbox.repos?.length ? sandbox.repos : sandbox.repo ? [{ url: sandbox.repo.url, ref: sandbox.repo.ref, path: '' }] : [],
});
export const publicAgent = (agent: AgentRecord): Agent => ({ ...agent });
