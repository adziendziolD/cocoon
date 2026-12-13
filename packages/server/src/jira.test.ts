import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JIRA_DEFAULT_JQL, JIRA_PAGE_SIZE, JiraSite, jiraLink, methods } from '@cocoon/protocol';
import { loadConfig } from './config.ts';
import { JiraService, jiraText } from './jira.ts';
import type { SandboxDriver } from './sandbox/driver.ts';
import { createSpaces } from './spaces.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cocoon-jira-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const cloudId = 'c033cbd9-5b3e-454d-8212-aaf0fba75d20';
const credentials = { site: 'https://acme.atlassian.net', email: 'alice@example.com', scoped: false, token: 'personal-test-token', previousId: null };
const issue = (id: string, priority = 'High', key = 'APP-' + id) => ({
  id, key,
  fields: {
    summary: 'Improve imports ' + id, priority: { name: priority }, issuetype: { name: 'Story' }, status: { name: 'To Do' },
    description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Read this first' }] }] },
  },
});
const reply = (data: unknown, status = 200) => Response.json(data, { status });

function setup() {
  const config = loadConfig({ COCOON_DATA_DIR: dir });
  const { installation: space } = createSpaces(config, {} as SandboxDriver, vi.fn(), vi.fn());
  const { store, bus, tasks, workspaces } = space;
  const workspaceId = store.workspaces()[0]?.id ?? workspaces.create({ name: 'My project' }).id;
  const fetchFn = vi.fn<typeof fetch>(async () => reply({ issues: [], isLast: true }));
  const jira = new JiraService(store, bus, workspaces, tasks, fetchFn);
  return { fetchFn, workspaceId, bus, tasks, secrets: space.secrets, workspaces, client: jira };
}

describe('Jira Cloud connections', () => {
  it.each([
    'http://acme.atlassian.net', 'https://acme.atlassian.net.evil.example', 'https://user@acme.atlassian.net',
    'https://acme.atlassian.net:4443', 'https://localhost', 'https://acme.atlassian.net/rest', 'https://a.b.atlassian.net',
    'https://a.atlassian.net?site=other', 'https://a.atlassian.net#fragment', 'https://a.atlassian.net\\@example.org',
  ])('refuses non-site targets including %s', (site) => {
    expect(JiraSite.safeParse(site).success).toBe(false);
  });

  it('only accepts numeric issue IDs, limits batch size and keeps connection methods out of MCP', () => {
    const params = { workspaceId: 'ws', connectionId: cloudId };
    for (const issueIds of [[], ['1) OR project = X'], ['-1'], ['APP-42'], Array(JIRA_PAGE_SIZE + 1).fill('1')]) {
      expect(methods['jira.import_issues'].params.safeParse({ ...params, issueIds }).success).toBe(false);
    }
    for (const [name, method] of Object.entries(methods)) if (name.startsWith('jira.')) expect('mcp' in method).toBe(false);
  });

  it('verifies a scoped token at the gateway and persists only ciphertext outside agent secrets', async () => {
    const { client, fetchFn, secrets, bus } = setup();
    const events: unknown[] = [];
    bus.subscribe((event) => events.push(event));
    fetchFn.mockResolvedValueOnce(reply({ cloudId }));
    const connection = await client.configure({ ...credentials, site: 'https://ACME.atlassian.net/', scoped: true });
    expect(connection).toEqual({ site: credentials.site, id: expect.any(String), email: credentials.email, scoped: true });
    expect(events).toEqual([{ type: 'jira.changed' }]);
    const [lookup, search] = fetchFn.mock.calls;
    expect(lookup![0]).toBe(credentials.site + '/_edge/tenant_info');
    expect(lookup![1]?.headers).toBeUndefined();
    expect(search![0]).toBe('https://api.atlassian.com/ex/jira/' + cloudId + '/rest/api/3/search/jql');
    expect(search![1]).toMatchObject({
      method: 'POST', redirect: 'error',
      headers: { authorization: 'Basic ' + Buffer.from(credentials.email + ':' + credentials.token).toString('base64') },
    });
    const state = readFileSync(join(dir, 'state.json'), 'utf8');
    for (const secret of [credentials.site, credentials.email, credentials.token]) {
      expect(state).not.toContain(secret);
      expect(JSON.stringify(secrets.list())).not.toContain(secret);
    }
    const restarted = setup().client;
    expect(restarted.status()).toEqual(connection);
    restarted.disconnect(connection.id);
    expect(setup().client.status()).toBeNull();
  });

  it.each([400, 401, 403, 404, 429, 500])('retains the previous connection and hides remote error text on HTTP %i', async (status) => {
    const { client, fetchFn } = setup();
    const original = await client.configure(credentials);
    fetchFn.mockResolvedValueOnce(reply({ errorMessages: [credentials.token] }, status));
    const request = client.configure({ ...credentials, previousId: original.id });
    await expect(request).rejects.toMatchObject({ code: status === 429 ? 'rate_limited' : 'bad_request' });
    await expect(request).rejects.not.toThrow(credentials.token);
    expect(client.status()).toEqual(original);
  });

  it('refuses invalid cloud IDs before sending credentials and rejects malformed issue responses', async () => {
    const { client, fetchFn } = setup();
    fetchFn.mockResolvedValueOnce(reply({ cloudId: '../private' }));
    await expect(client.configure({ ...credentials, scoped: true })).rejects.toThrow();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    fetchFn.mockResolvedValueOnce(reply({ issues: [issue('1', 'High', 'APP-1/../secret')] }));
    await expect(client.configure(credentials)).rejects.toThrow();
    expect(client.status()).toBeNull();
  });
});

describe('Jira issue import', () => {
  it('searches with JQL or a key, pages by cursor and reads status and priority', async () => {
    const { client, fetchFn, workspaceId } = setup();
    const { id: connectionId } = await client.configure(credentials);
    const params = { workspaceId, connectionId };
    fetchFn.mockResolvedValueOnce(reply({ issues: [issue('10'), issue('11', 'Lowest'), issue('12', 'Custom')], nextPageToken: 'next' }));
    const first = await client.list(params);
    expect(first.nextPageToken).toBe('next');
    expect(first.issues.map((i) => i.priority)).toEqual(['high', 'low', 'normal']);
    expect(first.issues[0]).toMatchObject({ title: 'Improve imports 10', description: 'Read this first', status: 'To Do', type: 'Story' });
    expect(jiraLink(first.issues[0]!)).toBe(credentials.site + '/browse/APP-10');
    await client.list({ ...params, nextPageToken: first.nextPageToken });
    await client.list({ ...params, jql: 'app-42' });
    const calls = fetchFn.mock.calls.slice(1);
    expect(calls[0]![0]).toBe(credentials.site + '/rest/api/3/search/jql');
    const bodies = calls.map(([, options]) => JSON.parse(String(options?.body)));
    expect(bodies[0]).toMatchObject({ jql: JIRA_DEFAULT_JQL, maxResults: JIRA_PAGE_SIZE });
    expect(bodies[1]).toMatchObject({ jql: JIRA_DEFAULT_JQL, nextPageToken: 'next' });
    expect(bodies[2].jql).toBe('key = APP-42');
  });

  it('re-reads selected issues across pages before creating independent tasks and deduplicates by site, workspace and stable Jira ID', async () => {
    const { client, fetchFn, workspaceId, tasks, workspaces } = setup();
    const { id: connectionId } = await client.configure(credentials);
    const params = { workspaceId, connectionId };
    fetchFn.mockResolvedValueOnce(reply({ issues: [issue('8')], nextPageToken: 'cursor' }))
      .mockResolvedValueOnce(reply({ issues: [issue('9', 'Low')], isLast: true }));
    const created = await client.import({ ...params, issueIds: ['9', '8', '9'] });
    expect(created.skipped).toBe(1);
    expect(created.tasks.map((task) => task.jira?.id)).toEqual(['9', '8']);
    expect(created.tasks[0]).toMatchObject({ title: 'Improve imports 9', description: 'Read this first', status: 'backlog', priority: 'low', runs: [] });
    expect(JSON.parse(String(fetchFn.mock.calls[1]![1]?.body)).jql).toBe('id in (9,8)');
    fetchFn.mockImplementation(async () => reply({ issues: [issue('8', 'Normal', 'MOVED-1')] }));
    expect((await client.list(params)).issues[0]?.taskId).toBe(created.tasks[1]?.id);
    expect(await client.import({ ...params, issueIds: ['8'] })).toEqual({ tasks: [], skipped: 1 });
    const other = workspaces.create({ name: 'Other' });
    const queued = await client.import({ ...params, workspaceId: other.id, issueIds: ['8'], status: 'queued' });
    expect(queued.tasks[0]?.status).toBe('queued');
    const switched = await client.configure({ ...credentials, previousId: connectionId, site: 'https://other.atlassian.net' });
    expect((await client.import({ workspaceId, connectionId: switched.id, issueIds: ['8'] })).tasks).toHaveLength(1);
    expect(tasks.list(workspaceId)).toHaveLength(3);
  });

  it('keeps the complete summary when it exceeds the task title limit or the description is missing', async () => {
    const { client, fetchFn, workspaceId } = setup();
    const { id: connectionId } = await client.configure(credentials);
    const summary = 'Long title '.repeat(30).trim();
    fetchFn.mockResolvedValueOnce(reply({ issues: [{ id: '98', key: 'LONG-98', fields: { summary } }] }));
    const result = await client.import({ workspaceId, connectionId, issueIds: ['98'] });
    expect(result.tasks[0]?.title).toHaveLength(200);
    expect(result.tasks[0]?.description).toBe(summary);
  });

  it('deduplicates concurrent requests and never partially imports an unavailable selection', async () => {
    const { client, fetchFn, workspaceId, tasks } = setup();
    const { id: connectionId } = await client.configure(credentials);
    const params = { workspaceId, connectionId };
    fetchFn.mockImplementation(async () => reply({ issues: [issue('11')] }));
    await expect(client.import({ ...params, issueIds: ['11', '12'] })).rejects.toMatchObject({ code: 'conflict' });
    expect(tasks.list(workspaceId)).toEqual([]);
    const run = () => client.import({ ...params, issueIds: ['11'] });
    const results = await Promise.all([run(), run()]);
    expect(results.map((result) => result.tasks.length).sort()).toEqual([0, 1]);
    expect(tasks.list(workspaceId)).toHaveLength(1);
  });

  it('never sends a request for a foreign workspace and detects a disconnect during import', async () => {
    const { client, fetchFn, workspaceId, tasks } = setup();
    const { id: connectionId } = await client.configure(credentials);
    fetchFn.mockClear();
    await expect(client.list({ workspaceId: 'another', connectionId })).rejects.toMatchObject({ code: 'not_found' });
    expect(fetchFn).not.toHaveBeenCalled();
    fetchFn.mockImplementationOnce(async () => {
      client.disconnect(connectionId);
      return reply({ issues: [issue('42')] });
    });
    await expect(client.import({ workspaceId, connectionId, issueIds: ['42'] })).rejects.toMatchObject({ code: 'conflict' });
    expect(tasks.list(workspaceId)).toEqual([]);
  });
});

it('flattens rich descriptions without fetching resources or interpreting markup', () => {
  const text = (value: string) => ({ type: 'text', text: value });
  const paragraph = (...content: object[]) => ({ type: 'paragraph', content });
  const item = (value: string) => ({ type: 'listItem', content: [paragraph(text(value))] });
  expect(jiraText({ type: 'doc', content: [
    paragraph(text('Ask '), { type: 'mention', attrs: { text: '@Alex' } }, { type: 'hardBreak' },
      { ...text('Spec'), marks: [{ type: 'link', attrs: { href: 'https://example.org/doc' } }] }),
    { type: 'orderedList', content: [item('First'), item('Second')] },
    { type: 'codeBlock', content: [text('<script>plain text</script>')] },
  ] })).toBe('Ask @Alex\nSpec (https://example.org/doc)\n1. First\n2. Second\n<script>plain text</script>');
  expect(jiraText(null)).toBe('');
  expect(jiraText(' Plain ')).toBe('Plain');
});
