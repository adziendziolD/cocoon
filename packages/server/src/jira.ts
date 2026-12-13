import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  JIRA_DEFAULT_JQL, JIRA_PAGE_SIZE, JiraConnection, JiraId, JiraSource,
  type JiraIssue, type MethodParams, type MethodResult, type Task, type TaskPriority,
} from '@cocoon/protocol';
import { CocoonError } from './errors.ts';
import type { EventBus } from './events.ts';
import { t } from './i18n.ts';
import type { Store } from './store.ts';
import type { TaskService } from './tasks.ts';
import type { WorkspaceService } from './workspaces.ts';

const StoredConnection = JiraConnection.extend({ token: z.string().min(1), cloudId: z.uuid().optional() });
type Connection = z.infer<typeof StoredConnection>;
const Named = z.object({ name: z.string().max(512) }).nullish();
const Page = z.object({
  issues: z.array(z.object({
    id: JiraId,
    key: JiraSource.shape.key,
    fields: z.object({ summary: z.string(), description: z.unknown().optional(), priority: Named, status: Named, issuetype: Named }),
  })).max(JIRA_PAGE_SIZE),
  nextPageToken: z.string().max(8192).nullish(),
  isLast: z.boolean().optional(),
});

const asObject = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {};
const asText = (value: unknown) => typeof value === 'string' ? value : '';

/** Flatten Atlassian Document Format into plain task text. Never interpret HTML or fetch embedded resources. */
export function jiraText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  const parts: string[] = [];
  function visit(value: unknown, depth: number, prefix = ''): void {
    if (depth > 32) return;
    const node = asObject(value);
    const attrs = asObject(node.attrs);
    const children = Array.isArray(node.content) ? node.content : [];
    switch (node.type) {
      case 'text': {
        const text = asText(node.text);
        parts.push(text);
        if (Array.isArray(node.marks)) {
          for (const mark of node.marks) {
            if (asObject(mark).type !== 'link') continue;
            const url = asText(asObject(asObject(mark).attrs).href);
            if (/^https?:\/\//i.test(url) && url !== text) parts.push(' (' + url + ')');
          }
        }
        return;
      }
      case 'hardBreak': parts.push('\n'); return;
      case 'mention': parts.push(asText(attrs.text)); return;
      case 'emoji': parts.push(asText(attrs.text) || asText(attrs.shortName)); return;
      case 'inlineCard':
      case 'blockCard': parts.push(asText(attrs.url)); return;
      case 'listItem': parts.push(prefix || '- '); break;
      case 'rule': parts.push('\n---\n'); return;
    }
    const start = node.type === 'orderedList' && typeof attrs.order === 'number' ? attrs.order : 1;
    children.forEach((child, i) => visit(child, depth + 1, node.type === 'orderedList' ? String(i + start) + '. ' : ''));
    if (['paragraph', 'heading', 'codeBlock', 'tableRow'].includes(asText(node.type))) parts.push('\n');
  }
  visit(value, 0);
  return parts.join('').trim();
}

function priority(name: string | undefined): TaskPriority {
  switch (name?.toLowerCase()) {
    case 'highest': case 'high': case 'höchste': case 'hoch': case 'critical': case 'blocker': return 'high';
    case 'lowest': case 'low': case 'niedrigste': case 'niedrig': case 'trivial': return 'low';
    default: return 'normal';
  }
}

const changed = () => new CocoonError('conflict', t('error.jiraChanged'));
const unavailable = () => new CocoonError('bad_request', t('error.jiraUnavailable'));

/** The personal Jira client reads issues. All task writes go to the local workspace. */
export class JiraService {
  constructor(
    private readonly store: Store,
    private readonly bus: EventBus,
    private readonly workspaces: WorkspaceService,
    private readonly tasks: TaskService,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private current(): Connection | null {
    const raw = this.store.jiraConnection();
    return raw ? StoredConnection.parse(JSON.parse(raw)) : null;
  }

  status(): JiraConnection | null {
    const current = this.current();
    return current && JiraConnection.parse(current);
  }

  private connection(id: string): Connection {
    const current = this.current();
    if (!current || current.id !== id) throw changed();
    return current;
  }

  async configure(input: MethodParams<'jira.configure'>, signal?: AbortSignal): Promise<JiraConnection> {
    const { previousId, ...credentials } = input;
    if ((this.current()?.id ?? null) !== previousId) throw changed();
    const connection = StoredConnection.parse({ ...credentials, id: randomUUID() });
    if (connection.scoped) {
      // Resolve the site's immutable id without sending credentials. Scoped tokens go only to Atlassian's API host.
      const tenant = await this.request(connection.site + '/_edge/tenant_info', {}, signal);
      const cloudId = z.uuid().safeParse(asObject(tenant).cloudId);
      if (!cloudId.success) throw new CocoonError('bad_request', t('error.jiraSite'));
      connection.cloudId = cloudId.data;
    }
    // currentUser() requires an authenticated session. Keep the old connection if verification fails.
    await this.search(connection, 'assignee = currentUser() ORDER BY updated DESC', undefined, signal, 1);
    if ((this.current()?.id ?? null) !== previousId) throw changed();
    this.store.putJiraConnection(JSON.stringify(connection));
    this.bus.publish({ type: 'jira.changed' });
    return JiraConnection.parse(connection);
  }

  disconnect(id: string): void {
    this.connection(id);
    this.store.putJiraConnection(undefined);
    this.bus.publish({ type: 'jira.changed' });
  }

  private imported(workspaceId: string, site: string): Map<string, string> {
    const ids = new Map<string, string>();
    for (const task of this.tasks.list(workspaceId)) if (task.jira?.site === site) ids.set(task.jira.id, task.id);
    return ids;
  }

  async list({ workspaceId, connectionId, jql = JIRA_DEFAULT_JQL, nextPageToken }: MethodParams<'jira.issues'>, signal?: AbortSignal): Promise<MethodResult<'jira.issues'>> {
    this.workspaces.get(workspaceId);
    const connection = this.connection(connectionId);
    const query = /^[a-z][a-z0-9_]*-[0-9]+$/i.test(jql) ? 'key = ' + jql.toUpperCase() : jql;
    const page = await this.search(connection, query, nextPageToken, signal);
    this.connection(connectionId);
    this.workspaces.get(workspaceId);
    const imported = this.imported(workspaceId, connection.site);
    return { ...page, issues: page.issues.map((issue) => ({ ...issue, taskId: imported.get(issue.id) })) };
  }

  async import({ workspaceId, connectionId, issueIds, status = 'backlog' }: MethodParams<'jira.import_issues'>, signal?: AbortSignal): Promise<MethodResult<'jira.import_issues'>> {
    this.workspaces.get(workspaceId);
    const connection = this.connection(connectionId);
    // Re-read selected IDs under the current Jira permissions. Never accept issue text, links or JQL from a selection.
    const ids = [...new Set(issueIds.map((id) => JiraId.parse(id)))];
    const query = 'id in (' + ids.join(',') + ')';
    const selected = new Map<string, JiraIssue>();
    let cursor: string | undefined;
    do {
      this.connection(connectionId);
      const before = selected.size;
      const page = await this.search(connection, query, cursor, signal);
      for (const issue of page.issues) if (ids.includes(issue.id)) selected.set(issue.id, issue);
      if (before === selected.size) break;
      cursor = page.nextPageToken;
    } while (cursor && selected.size < ids.length);
    this.connection(connectionId);
    this.workspaces.get(workspaceId);
    if (selected.size !== ids.length) throw new CocoonError('conflict', t('error.jiraMissing'));

    // No await from duplicate check through task creation, including concurrent imports of the same selection.
    const imported = this.imported(workspaceId, connection.site);
    const tasks: Task[] = [];
    for (const id of ids) {
      if (imported.has(id)) continue;
      const { title, description, priority, key, site } = selected.get(id)!;
      tasks.push(this.tasks.create({ workspaceId, title, description, priority, status }, { jira: { site, id, key } }));
    }
    return { tasks, skipped: issueIds.length - tasks.length };
  }

  private async search(connection: Connection, jql: string, nextPageToken?: string, signal?: AbortSignal, maxResults = JIRA_PAGE_SIZE): Promise<MethodResult<'jira.issues'>> {
    const base = connection.cloudId ? 'https://api.atlassian.com/ex/jira/' + connection.cloudId : connection.site;
    const basic = Buffer.from(connection.email + ':' + connection.token).toString('base64');
    const data = await this.request(base + '/rest/api/3/search/jql', {
      method: 'POST',
      headers: { authorization: 'Basic ' + basic, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ jql, maxResults, nextPageToken, fields: ['summary', 'description', 'priority', 'status', 'issuetype'] }),
    }, signal);
    const page = Page.safeParse(data);
    if (!page.success) throw unavailable();
    const issues = page.data.issues.map(({ id, key, fields }) => ({
      id, key, site: connection.site,
      title: (fields.summary.trim() || key).slice(0, 200),
      description: [fields.summary.trim().length > 200 ? fields.summary.trim() : '', jiraText(fields.description)].filter(Boolean).join('\n\n'),
      priority: priority(fields.priority?.name),
      status: fields.status?.name ?? '',
      type: fields.issuetype?.name ?? '',
    }));
    return { issues, nextPageToken: page.data.isLast ? undefined : page.data.nextPageToken || undefined };
  }

  private async request(url: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(15_000);
    try {
      const response = await this.fetchFn(url, { ...init, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (!response.ok) {
        await response.body?.cancel();
        switch (response.status) {
          case 401: case 403: throw new CocoonError('bad_request', t('error.jiraAuth'));
          case 404: throw new CocoonError('bad_request', t('error.jiraSite'));
          case 400: throw new CocoonError('bad_request', t('error.jiraQuery'));
          case 429: throw new CocoonError('rate_limited', t('error.jiraRate'));
          default: throw unavailable();
        }
      }
      if (!response.body) throw unavailable();
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) throw unavailable();
        chunks.push(Buffer.from(chunk));
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      // Remote error bodies, headers and request details may contain credentials or private Jira data.
      if (error instanceof CocoonError) throw error;
      if (timeout.aborted) throw new CocoonError('timeout', t('error.jiraUnavailable'));
      throw unavailable();
    }
  }
}
