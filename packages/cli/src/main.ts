#!/usr/bin/env -S npx tsx
import { readFileSync, writeFileSync } from 'node:fs';
import { Command, Option } from 'commander';
import type { Agent, AgentStatus, EnvScopeInfo, Sandbox, UpdateStatus, UpdateTarget } from '@cocoon/protocol';
import { SCHEDULE_TEMPLATES, SERVICE_PRESETS, trimTrailing } from '@cocoon/protocol';
import { attach } from './attach.ts';
import { CocoonApiError, CocoonClient } from './client.ts';
import { parseAssignments, readStdin, scopeFrom } from './env.ts';
import { containerParams } from './services.ts';

const program = new Command('cocoon')
  .description('Control a CoCoon server (cocoond)')
  .option('--url <url>', 'server URL', process.env.COCOON_URL ?? 'http://127.0.0.1:7420')
  .option('--token <token>', 'API token (or COCOON_TOKEN)', process.env.COCOON_TOKEN)
  .option('--lang <lang>', 'language for server messages: de | en', process.env.COCOON_LANG)
  .option('--json', 'print raw JSON');

const client = () => {
  const { url, token, lang } = program.opts<{ url: string; token?: string; lang?: string }>();
  if (!token) throw new Error('missing token: set COCOON_TOKEN or pass --token');
  return new CocoonClient(url, token, lang);
};
const asJson = () => program.opts<{ json?: boolean }>().json;
const print = (value: unknown, pretty?: () => void) => (asJson() || !pretty ? console.log(JSON.stringify(value, null, 2)) : pretty());

const sandboxTable = (rows: Sandbox[]) =>
  console.table(rows.map((s) => ({ id: s.id, name: s.name, status: s.status, image: s.image, network: s.network, repo: s.repo?.url ?? '' })));
const agentTable = (rows: Agent[]) =>
  console.table(rows.map((a) => ({ id: a.id, sandbox: a.sandboxId, kind: a.kind, status: a.status, exit: a.exitCode ?? '', since: a.statusChangedAt })));

program.command('info').action(async () => print(await client().call('system.info')));

// ── sandboxes ────────────────────────────────────────────────────────────────
const sandbox = program.command('sandbox').alias('sb').description('manage sandboxes');

/** "--repo url[#ref][=folder]", repeatable. */
const collectRepo = (value: string, previous: string[] = []) => [...previous, value];
function parseRepos(specs: string[] | undefined, ref?: string): { url: string; ref?: string; path?: string }[] | undefined {
  if (!specs?.length) return undefined;
  return specs.map((spec) => {
    // "=folder" at the end (not part of a URL query string like "?a=b").
    const eq = spec.lastIndexOf('=');
    const hasFolder = eq > 0 && !spec.slice(0, eq).includes('?') && /^[\w.-]+(\/[\w.-]+)*$/.test(spec.slice(eq + 1));
    const [rest, path] = hasFolder ? [spec.slice(0, eq), spec.slice(eq + 1)] : [spec, undefined];
    const [url = '', specRef] = rest.split('#');
    return { url, ref: specRef ?? (specs.length === 1 ? ref : undefined), path };
  });
}

sandbox
  .command('create')
  .option('--name <name>')
  .option('--image <image>')
  .option('--repo <url[#ref][=folder]>', 'git repository to clone; repeat for several (each gets its own folder)', collectRepo)
  .option('--ref <ref>', 'branch / tag / commit to check out (single repository)')
  .option('--service <id>', 'shared service to attach (repeatable; default: services set to all sandboxes)', collectRepo)
  .addOption(new Option('--network <mode>').choices(['none', 'egress', 'open']))
  .option('--runtime <runtime>', 'OCI runtime, e.g. runsc (gVisor) or kata-fc (Firecracker)')
  .option('--cpus <n>', 'CPU limit', Number)
  .option('--memory <mb>', 'memory limit in MB', Number)
  .action(async (o) => {
    const result = await client().call('sandbox.create', {
      name: o.name,
      image: o.image,
      repos: parseRepos(o.repo, o.ref),
      services: o.service,
      network: o.network,
      runtime: o.runtime,
      resources: o.cpus || o.memory ? { cpus: o.cpus, memoryMb: o.memory } : undefined,
    });
    print(result, () => sandboxTable([result]));
  });

sandbox.command('ls').action(async () => {
  const rows = await client().call('sandbox.list');
  print(rows, () => sandboxTable(rows));
});
sandbox.command('get <sandboxId>').action(async (sandboxId) => print(await client().call('sandbox.get', { sandboxId })));
sandbox.command('start <sandboxId>').action(async (sandboxId) => print(await client().call('sandbox.start', { sandboxId })));
sandbox.command('stop <sandboxId>').action(async (sandboxId) => print(await client().call('sandbox.stop', { sandboxId })));
sandbox.command('rm <sandboxId>').action(async (sandboxId) => print(await client().call('sandbox.delete', { sandboxId })));

sandbox
  .command('exec <sandboxId> <command...>')
  .option('--timeout <ms>', 'timeout in ms', Number)
  .action(async (sandboxId, command: string[], o) => {
    const res = await client().call('sandbox.exec', { sandboxId, command, timeoutMs: o.timeout });
    if (asJson()) return print(res);
    process.stdout.write(res.stdout);
    process.stderr.write(res.stderr);
    process.exitCode = res.exitCode;
  });

sandbox
  .command('diff <sandboxId>')
  .description('export workspace changes since baseline as a git patch (apply with `git apply`)')
  .option('-o, --out <file>', 'write patch to file instead of stdout')
  .option('--repo <folder>', 'only this repository (default: all, with folder-prefixed paths)')
  .action(async (sandboxId, o) => {
    const { patch, files } = await client().call('sandbox.diff', { sandboxId, repo: o.repo });
    if (o.out) {
      writeFileSync(o.out, patch);
      console.error(`wrote ${files.length} changed file(s) to ${o.out}`);
    } else if (asJson()) print({ patch, files });
    else process.stdout.write(patch);
  });

sandbox
  .command('apply <sandboxId> <patchFile>')
  .description('apply a git patch to a repository in the sandbox')
  .option('--repo <folder>', 'repository folder (required with several repositories)')
  .action(async (sandboxId, patchFile, o) => print(await client().call('sandbox.apply_patch', { sandboxId, patch: readFileSync(patchFile, 'utf8'), repo: o.repo })));

const repo = program.command('repo').description('repositories in a sandbox');
repo.command('ls <sandboxId>').action(async (sandboxId) => {
  const rows = await client().call('git.repos', { sandboxId });
  print(rows, () => console.table(rows.map((r) => ({ folder: r.path || '.', url: r.url ?? '', branch: r.branch, head: r.head, changes: r.changes, error: r.error ?? '' }))));
});
repo
  .command('add <sandboxId> <url>')
  .option('--ref <ref>')
  .option('--folder <folder>', 'folder in the workspace (default: derived from the URL)')
  .action(async (sandboxId, url, o) => print(await client().call('sandbox.add_repo', { sandboxId, url, ref: o.ref, path: o.folder })));
repo.command('rm <sandboxId> <folder>').action(async (sandboxId, folder) => print(await client().call('sandbox.remove_repo', { sandboxId, repo: folder })));

// ── files & git ──────────────────────────────────────────────────────────────
const files = program.command('files').description('browse and edit files in a sandbox');
files.command('ls <sandboxId> [path]').action(async (sandboxId, path = '.') => {
  const res = await client().call('files.list', { sandboxId, path });
  print(res, () => res.entries.forEach((e) => console.log(`${e.type === 'dir' ? 'd' : '-'} ${String(e.size).padStart(10)}  ${e.name}`)));
});
files.command('cat <sandboxId> <path>').action(async (sandboxId, path) => {
  const res = await client().call('files.read', { sandboxId, path });
  asJson() ? print(res) : process.stdout.write(res.encoding === 'base64' ? Buffer.from(res.content, 'base64') : res.content);
});
files
  .command('put <sandboxId> <localFile> <path>')
  .action(async (sandboxId, localFile, path) =>
    print(await client().call('files.write', { sandboxId, path, content: readFileSync(localFile).toString('base64'), encoding: 'base64' })),
  );

const git = program.command('git').description('git operations in a sandbox (use --repo <folder> with several repositories)');
const repoOpt = ['--repo <folder>', 'repository folder (required with several repositories)'] as const;
git.command('status <sandboxId>').option(...repoOpt).action(async (sandboxId, o) => print(await client().call('git.status', { sandboxId, repo: o.repo })));
git
  .command('commit <sandboxId> <message>')
  .option(...repoOpt)
  .action(async (sandboxId, message, o) => print(await client().call('git.commit', { sandboxId, message, repo: o.repo })));
git
  .command('push <sandboxId> <branch>')
  .option(...repoOpt)
  .action(async (sandboxId, branch, o) => print(await client().call('git.push', { sandboxId, branch, repo: o.repo })));
git
  .command('pr <sandboxId> <branch> <title>')
  .option('--body <text>')
  .option('--base <branch>')
  .option(...repoOpt)
  .action(async (sandboxId, branch, title, o) =>
    print(await client().call('git.create_pr', { sandboxId, branch, title, body: o.body, base: o.base, repo: o.repo })),
  );

// ── admin ────────────────────────────────────────────────────────────────────
const secrets = program.command('secrets').description('API keys and other secrets stored on the server');
secrets.command('ls').action(async () => {
  const rows = await client().call('secrets.list');
  print(rows, () => console.table(rows.map((s) => ({ name: s.name, set: s.set, value: s.preview ?? '', source: s.source ?? '' }))));
});
secrets.command('set <name> <value>').action(async (name, value) => print(await client().call('secrets.set', { name, value })));
secrets.command('rm <name>').action(async (name) => print(await client().call('secrets.delete', { name })));

const tokens = program.command('tokens').description('API access tokens');
tokens.command('ls').action(async () => print(await client().call('tokens.list')));
tokens.command('create <name>').action(async (name) => print(await client().call('tokens.create', { name })));
tokens.command('revoke <id>').action(async (id) => print(await client().call('tokens.revoke', { id })));

// ── users (sign-in with username and password) ───────────────────────────────
const users = program.command('users').description('user accounts: people who sign in with a username and password (admin token needed)');
/** The link a new user opens to choose a password. The token sits in the fragment, so no server log or Referer header sees it. */
const setupLink = (token: string) => `${trimTrailing(program.opts<{ url: string }>().url, '/')}/#setup=${token}`;
const printInvite = (result: { user: { username: string }; setup: { token: string; expiresAt: string } }) =>
  print({ user: result.user, setupLink: setupLink(result.setup.token), expiresAt: result.setup.expiresAt }, () => {
    console.log(`Setup link for ${result.user.username}: it works once, until ${result.setup.expiresAt}. Send it only to that person.`);
    console.log(setupLink(result.setup.token));
    console.log('(The link uses --url / COCOON_URL; replace the address with the one people use to reach CoCoon.)');
  });
users.command('ls').action(async () => {
  const rows = await client().call('users.list');
  print(rows, () =>
    console.table(rows.map((u) => ({ id: u.id, username: u.username, name: u.displayName ?? '', role: u.role, status: u.status, sessions: u.sessions, lastLogin: u.lastLoginAt ?? '' }))),
  );
});
users
  .command('add <username>')
  .description('create a user and print a one-time setup link: the person chooses their own password with it')
  .option('--name <name>', 'display name')
  .addOption(new Option('--role <role>', 'admin: manages CoCoon. member: works with sandboxes, agents and tasks').choices(['admin', 'member']).default('member'))
  .action(async (username, opts: { name?: string; role: 'admin' | 'member' }) =>
    printInvite(await client().call('users.create', { username, displayName: opts.name, role: opts.role })),
  );
users
  .command('reset <id>')
  .description('end the password and all sessions of a user and print a new setup link')
  .action(async (id) => printInvite(await client().call('users.reset_password', { userId: id })));
users
  .command('role <id> <role>')
  .description('change the role (admin | member); the user has to sign in again')
  .action(async (id, role) => print(await client().call('users.update', { userId: id, role })));
users.command('disable <id>').description('lock the account and end its sessions').action(async (id) => print(await client().call('users.update', { userId: id, disabled: true })));
users.command('enable <id>').action(async (id) => print(await client().call('users.update', { userId: id, disabled: false })));
users.command('rm <id>').description('delete the account and end its sessions').action(async (id) => print(await client().call('users.delete', { userId: id })));

// ── environment (.env injection) ─────────────────────────────────────────────
const envCmd = program
  .command('env')
  .description('environment variables injected into sandboxes and agents (levels: workspace → repository → sandbox → agent type)');
const scopeOptions = (cmd: Command) =>
  cmd
    .option('--workspace <id>', 'variables of a workspace')
    .option('--repo <url>', 'variables of a repository (any spelling of its URL)')
    .option('--sandbox <id>', 'variables of one sandbox');
const targetOption = new Option('--target <target>', 'env: environment variables of processes · file: .env file in the repository folder · both').choices(['env', 'file', 'both']);

const printScope = (info: EnvScopeInfo) =>
  print(info, () => {
    console.log(`${info.scope} ${info.label}${info.filePath ? `  (file: ${info.filePath})` : ''}`);
    console.table(info.vars.map((v) => ({ name: v.name, value: v.secret ? '••••••••' : (v.value ?? ''), target: v.target, proxy: v.proxyHost ?? '' })));
  });

scopeOptions(
  envCmd
    .command('ls')
    .description('list variables of one level; with --sandbox and --merged the variables the sandbox gets, with their origin')
    .option('--merged', 'show the merged variables of --sandbox')
    .option('--agent <kind>', 'with --merged: include the variables of this agent type'),
).action(async (o) => {
  if (o.merged) {
    if (!o.sandbox) throw new Error('--merged needs --sandbox <id>');
    const res = await client().call('env.resolve', { sandboxId: o.sandbox, agentKind: o.agent });
    return print(res, () => {
      console.table(
        res.vars.map((v) => ({
          name: v.name,
          value: v.secret ? '••••••••' : v.value ?? '',
          from: `${v.origin.scope}:${v.origin.label}`,
          overrides: v.overrides.map((x) => x.scope).join(' < '),
          note: v.skipped ?? '',
        })),
      );
      for (const f of res.files) console.log(`file ${f.folder ? `${f.folder}/` : ''}${f.path}: ${f.status}${f.message ? ` – ${f.message}` : ''}`);
    });
  }
  printScope(await client().call('env.get', scopeFrom(o)));
});

scopeOptions(
  envCmd
    .command('set [assignments...]')
    .description('set NAME=value pairs (values are stored encrypted; use --stdin to keep a value out of the shell history)')
    .addOption(targetOption)
    .option('--stdin', 'read the value of the single NAME from standard input')
    .option('--public', 'not a secret: the value is shown in the UI/API')
    .option('--proxy-host <host>', 'API key for this host: the sandbox only gets a placeholder, the credential proxy adds the value')
    .option('--base-url-env <name>', 'with --proxy-host: variable that receives the proxy base URL (default NAME_BASE_URL)')
    .option('--file-path <path>', 'path of the .env file inside the repository folders (default .env)'),
).action(async (assignments: string[], o) => {
  const base = { target: o.target, secret: o.public ? false : undefined, proxyHost: o.proxyHost, baseUrlEnv: o.baseUrlEnv };
  let vars: { name: string; value?: string }[];
  if (o.stdin) {
    if (assignments.length !== 1 || assignments[0]!.includes('=')) throw new Error('--stdin needs exactly one NAME (without =value)');
    vars = [{ name: assignments[0]!, value: (await readStdin()).replace(/\r?\n$/, '') }];
  } else vars = assignments.length ? parseAssignments(assignments) : [];
  if (!vars.length && o.filePath === undefined) throw new Error('nothing to set: pass NAME=value pairs or --file-path');
  printScope(await client().call('env.set', { ...scopeFrom(o), vars: vars.map((v) => ({ ...v, ...base })), filePath: o.filePath }));
});

scopeOptions(envCmd.command('rm <names...>').description('remove variables')).action(async (names: string[], o) =>
  printScope(await client().call('env.unset', { ...scopeFrom(o), names })),
);

scopeOptions(
  envCmd
    .command('import <file>')
    .description('import a local .env file ("-" = standard input)')
    .addOption(targetOption)
    .option('--public', 'import as non-secret variables')
    .option('--replace', 'remove variables of this level that are not in the file'),
).action(async (file: string, o) => {
  const content = file === '-' ? await readStdin() : readFileSync(file, 'utf8');
  const res = await client().call('env.import', { ...scopeFrom(o), content, target: o.target, secret: o.public ? false : undefined, replace: Boolean(o.replace) });
  print(res, () => {
    console.log(`imported ${res.imported.length} variable(s): ${res.imported.join(', ')}`);
    for (const e of res.errors) console.error(`${file}${e.line ? `:${e.line}` : ''}: ${e.message}`);
  });
});

envCmd
  .command('apply <sandboxId>')
  .description('write the .env files of a running sandbox now (otherwise done when the next agent starts)')
  .action(async (sandboxId) => {
    const res = await client().call('env.apply', { sandboxId });
    print(res, () => res.files.forEach((f) => console.log(`${f.folder ? `${f.folder}/` : ''}${f.path}: ${f.status}${f.message ? ` – ${f.message}` : ''}`)));
  });

// ── workspaces & tasks ───────────────────────────────────────────────────────
const workspaces = program.command('workspace').alias('ws').description('workspaces group sandboxes, agents and tasks');
workspaces.command('ls').action(async () => {
  const rows = await client().call('workspace.list');
  print(rows, () => console.table(rows.map((w) => ({ id: w.id, name: w.name, repo: (w.repos?.map((r) => r.url) ?? (w.repo ? [w.repo.url] : [])).join(', '), mode: w.sandboxMode, autoRun: w.autoRun, parallel: w.maxParallel }))));
});
workspaces
  .command('create <name>')
  .option('--repo <url[#ref][=folder]>', 'repository cloned into task sandboxes; repeat for several', collectRepo)
  .option('--ref <ref>')
  .option('--shared', 'all tasks share one sandbox (default: one sandbox per task)')
  .option('--auto-run', 'start queued tasks automatically')
  .option('--parallel <n>', 'max. parallel tasks with --auto-run', Number)
  .option('--workflow <id>', 'default workflow for new tasks')
  .action(async (name, o) =>
    print(
      await client().call('workspace.create', {
        name,
        repos: parseRepos(o.repo, o.ref),
        sandboxMode: o.shared ? 'shared' : undefined,
        autoRun: o.autoRun,
        maxParallel: o.parallel,
        defaultWorkflowId: o.workflow,
      }),
    ),
  );
workspaces.command('rm <workspaceId>').option('--delete-sandboxes').action(async (workspaceId, o) =>
  print(await client().call('workspace.delete', { workspaceId, deleteSandboxes: Boolean(o.deleteSandboxes) })),
);

// Jira credentials only come from stdin. Never put API tokens in command arguments or shell history.
const jira = program.command('jira').description('personal Jira Cloud connection and issue import');
jira.command('status').action(async () => print(await client().call('jira.status')));
jira.command('connect <site> <email>')
  .description('verify and save a Jira Cloud connection, reading the API token from stdin')
  .option('--classic', 'use an API token without scopes')
  .action(async (site, email, options) => {
    if (process.stdin.isTTY) throw new Error('pipe the Jira API token to stdin');
    const c = client();
    const previous = await c.call('jira.status');
    print(await c.call('jira.configure', { site, email, scoped: !options.classic, token: (await readStdin()).trim(), previousId: previous?.id ?? null }));
  });
async function connectedJira() {
  const c = client();
  const connection = await c.call('jira.status');
  if (!connection) throw new Error('connect Jira in Settings or use jira connect first');
  return { c, connectionId: connection.id };
}
jira.command('disconnect').action(async () => {
  const { c, connectionId } = await connectedJira();
  print(await c.call('jira.disconnect', { connectionId }));
});
jira.command('search <workspaceId>')
  .option('--jql <query>', 'JQL or a single issue key')
  .option('--cursor <token>', 'nextPageToken returned by the previous search')
  .action(async (workspaceId, options) => {
    const { c, connectionId } = await connectedJira();
    print(await c.call('jira.issues', { workspaceId, connectionId, jql: options.jql, nextPageToken: options.cursor }));
  });
jira.command('import <workspaceId> <issueIds...>')
  .description('import numeric issue IDs returned by jira search')
  .option('--queue', 'put issues in the queue, where auto-run can start them')
  .action(async (workspaceId, issueIds, options) => {
    const { c, connectionId } = await connectedJira();
    print(await c.call('jira.import_issues', { workspaceId, connectionId, issueIds, status: options.queue ? 'queued' : 'backlog' }));
  });

const tasks = program.command('task').description('tasks on the board, run by agents or workflows');
tasks.command('ls').option('--workspace <id>').action(async (o) => {
  const rows = await client().call('task.list', { workspaceId: o.workspace });
  print(rows, () =>
    console.table(rows.map((t) => ({ id: t.id, task: t.handle ?? '', title: t.title, status: t.status + (t.attention ? ' ⚠' : ''), stage: t.workflowId ? `${t.stage + 1} (${t.workflowId})` : (t.agentKind ?? ''), note: t.note ?? '' }))),
  );
});
tasks
  .command('create <workspaceId> <title>')
  .option('-d, --description <text>', 'what the agent should do')
  .option('--agent <kind>', 'agent type')
  .option('--workflow <id>', 'workflow instead of a single agent')
  .option('--priority <p>', 'low | normal | high')
  .option('--after <taskIds>', 'comma-separated tasks that must be done first')
  .option('--queue', 'put it in the queue (auto-run picks it up) instead of the backlog')
  .option('--start', 'start it right away')
  .action(async (workspaceId, title, o) => {
    const c = client();
    const task = await c.call('task.create', {
      workspaceId,
      title,
      description: o.description,
      agentKind: o.agent,
      workflowId: o.workflow,
      priority: o.priority,
      dependsOn: o.after ? String(o.after).split(',') : undefined,
      status: o.queue ? 'queued' : 'backlog',
    });
    print(o.start ? await c.call('task.start', { taskId: task.id }) : task);
  });
tasks.command('get <taskId>').action(async (taskId) => print(await client().call('task.get', { taskId })));
tasks.command('share <taskId> <username>').description('share task text, status and priority').action(async (taskId, username) =>
  print(await client().call('task.share', { taskId, username })),
);
tasks.command('unshare <taskId> <username>').description('revoke access to the original').action(async (taskId, username) =>
  print(await client().call('task.unshare', { taskId, username })),
);
tasks.command('recipients <taskId>').action(async (taskId) => print(await client().call('task.recipients', { taskId })));
tasks.command('shared').description('tasks shared with me').action(async () => print(await client().call('task.shared', {})));
tasks.command('copy-shared <taskId> <workspaceId>').description('copy a shared task into my backlog').action(async (taskId, workspaceId) =>
  print(await client().call('task.copy_shared', { taskId, workspaceId })),
);
tasks.command('start <taskId>').action(async (taskId) => print(await client().call('task.start', { taskId })));
tasks.command('approve <taskId>').action(async (taskId) => print(await client().call('task.approve', { taskId })));
tasks.command('reject <taskId> <feedback>').action(async (taskId, feedback) => print(await client().call('task.reject', { taskId, feedback })));
tasks.command('finished <taskId>').description('move a failed task whose agent did finish to review').action(async (taskId) => print(await client().call('task.mark_finished', { taskId })));
tasks.command('stop <taskId>').action(async (taskId) => print(await client().call('task.stop', { taskId })));
tasks
  .command('plan <taskId>')
  .description('plan a backlog task with an agent (talk to it with `agent send <planAgentId>`)')
  .option('--agent <kind>', "agent type (default: the task's)")
  .option('--model <model>', "model (default: the task's)")
  .action(async (taskId, o) => print(await client().call('task.plan', { taskId, agentKind: o.agent, model: o.model })));
tasks.command('apply-plan <taskId>').description("make the planning agent's plan the task description and attach its designs").action(async (taskId) => print(await client().call('task.apply_plan', { taskId })));
tasks.command('rm <taskId>').action(async (taskId) => print(await client().call('task.delete', { taskId })));

const schedules = program.command('schedule').description('scheduled agents: recurring tasks such as running all checks or updating dependencies');
schedules.command('ls').option('--workspace <id>').action(async (o) => {
  const rows = await client().call('schedule.list', { workspaceId: o.workspace });
  print(rows, () =>
    console.table(
      rows.map((s) => ({ id: s.id, name: s.name, cron: s.cron, timezone: s.timezone ?? '', enabled: s.enabled, next: s.nextRunAt ?? '', last: s.lastResult ? `${s.lastResult} ${s.lastRunAt ?? ''}` : '' })),
    ),
  );
});
schedules
  .command('create <workspaceId> <name> <cron>')
  .description('cron: "minute hour day month weekday", e.g. "0 3 * * *" (daily at 03:00) or "0 4 * * 1" (Mondays at 04:00)')
  .option('-t, --template <name>', `checks | dependencies | security (prefills the prompt)`)
  .option('-p, --prompt <text>', 'what the agent should do (required without --template)')
  .option('--tz <zone>', 'IANA time zone, e.g. Europe/Berlin (default: the server\'s)')
  .option('--agent <kind>', 'agent type')
  .option('--workflow <id>', 'workflow instead of a single agent')
  .option('--always', 'start a new run even if the previous one is still open')
  .option('--no-auto-close', 'let every run wait for review, also when its report says ok')
  .option('--keep <n>', 'finished runs to keep', (v) => Number(v))
  .option('--paused', 'create it disabled')
  .action(async (workspaceId, name, cron, o) => {
    const template = o.template as keyof typeof SCHEDULE_TEMPLATES | undefined;
    if (template && !SCHEDULE_TEMPLATES[template]) throw new Error(`unknown template ${template} (checks | dependencies | security)`);
    const prompt = o.prompt ?? (template ? SCHEDULE_TEMPLATES[template].prompt : undefined);
    if (!prompt) throw new Error('--prompt or --template is required');
    print(
      await client().call('schedule.create', {
        workspaceId,
        name,
        cron,
        timezone: o.tz,
        template: template ?? 'custom',
        prompt,
        agentKind: o.agent,
        workflowId: o.workflow,
        overlap: o.always ? 'always' : 'skip',
        autoClose: o.autoClose,
        keepRuns: o.keep,
        enabled: !o.paused,
      }),
    );
  });
schedules.command('get <scheduleId>').action(async (scheduleId) => print(await client().call('schedule.get', { scheduleId })));
schedules
  .command('run <scheduleId>')
  .description('run it now, once')
  .option('--force', 'also if the previous run is still open')
  .action(async (scheduleId, o) => print(await client().call('schedule.run', { scheduleId, force: !!o.force })));
schedules.command('pause <scheduleId>').action(async (scheduleId) => print(await client().call('schedule.update', { scheduleId, enabled: false })));
schedules.command('resume <scheduleId>').action(async (scheduleId) => print(await client().call('schedule.update', { scheduleId, enabled: true })));
schedules
  .command('rm <scheduleId>')
  .option('--delete-tasks', 'also delete its runs (tasks) and their sandboxes')
  .action(async (scheduleId, o) => print(await client().call('schedule.delete', { scheduleId, deleteTasks: !!o.deleteTasks })));
schedules
  .command('preview <cron>')
  .description('check a cron expression and show the next run times')
  .option('--tz <zone>', 'IANA time zone')
  .action(async (cron, o) => print(await client().call('schedule.preview', { cron, timezone: o.tz })));

const providers = program.command('providers').description('custom API providers (own model endpoints or other HTTP APIs)');
providers.command('ls').action(async () => {
  const { providers: all } = await client().call('settings.get');
  print(all, () =>
    console.table(Object.entries(all).map(([id, p]) => ({ id, label: p.label, kind: p.kind, baseUrl: p.baseUrl, secret: p.secret ?? '', model: p.defaultModel ?? '' }))),
  );
});
providers
  .command('add <id> <kind> <baseUrl>')
  .description('add or replace a provider (kind: anthropic | openai | http)')
  .option('--label <label>')
  .option('--key <apiKey>', 'API key (stored as secret)')
  .option('--secret <name>', 'secret name for the key (default <ID>_API_KEY)')
  .option('--auth <mode>', 'bearer | x-api-key | header | none')
  .option('--header <name>', 'header name for --auth header')
  .option('--model <model>', 'default model')
  .action(async (id, kind, baseUrl, o) => {
    const c = client();
    const secret = o.secret ?? (o.key ? `${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY` : undefined);
    if (o.key && secret) await c.call('secrets.set', { name: secret, value: o.key });
    const { providers: all } = await c.call('settings.get');
    const provider = { label: o.label ?? id, kind, baseUrl, secret, auth: o.auth ?? (o.key ? 'bearer' : 'none'), authHeader: o.header, models: [], defaultModel: o.model };
    await c.call('settings.update', { providers: { ...all, [id]: provider } });
    print(await c.call('providers.test', { id }));
  });
providers.command('test <id>').action(async (id) => print(await client().call('providers.test', { id })));
providers.command('rm <id>').action(async (id) => {
  const c = client();
  const { providers: all } = await c.call('settings.get');
  delete all[id];
  print(await c.call('settings.update', { providers: all }).then(() => ({ ok: true })));
});
const services = program.command('services').description('shared services for all sandboxes (databases, mocks, custom containers)');
services.command('ls').action(async () => {
  const all = await client().call('services.list');
  print(all, () =>
    console.table(
      all.map((s) => ({
        id: s.id,
        kind: s.kind,
        mode: s.mode,
        scope: s.container?.scope ?? '',
        status: s.status,
        version: s.version ?? '',
        attach: s.attach,
        workspace: s.workspaceId ?? '',
        sandboxes: s.sandboxes.length,
        error: s.error ?? '',
      })),
    ),
  );
});
/** Flags shared by `services add` and `services update` (kind container). */
const containerOptions = (cmd: Command) =>
  cmd
    .addOption(new Option('--scope <scope>', 'container: one for all sandboxes (server) or one per sandbox, on its localhost (sandbox)').choices(['server', 'sandbox']))
    .option('--port <n>', 'container: main port', Number)
    .option('--extra-port <n>', 'container: another port (repeatable)', (v: string, p: number[] = []) => [...p, Number(v)])
    .option('--env <KEY=VALUE>', 'container: environment variable (repeatable)', collectRepo)
    .option('--sandbox-env <KEY=VALUE>', 'container: environment variable for sandboxes that use it (repeatable)', collectRepo)
    .option('--entrypoint <cmd>', 'container: entrypoint ("" = the image\'s own)')
    .option('--cmd <cmd>', 'container: command ("" = the image\'s own)')
    .option('--ready-cmd <cmd>', 'container: readiness check, exit 0 = ready (default: the main port listens)')
    .option('--data <path>', 'container: folder kept on a volume')
    .option('--copy <from:to>', 'container, scope sandbox: copy a sandbox folder into the container before every start (repeatable)', collectRepo)
    .option('--memory <mb>', 'memory limit in MB', Number)
    .option('--manual', 'only sandboxes that select the service get it (default for containers with scope sandbox)')
    .addOption(new Option('--attach-all', 'every sandbox gets the service (default for all other services)').conflicts('manual'));
const attachMode = (o: { manual?: boolean; attachAll?: boolean }) => (o.manual ? 'manual' : o.attachAll ? 'all' : undefined);
containerOptions(
  services
    .command('add <kind>')
    .description('add a service (kind: postgres | mysql | mongodb | redis | wiremock | mailpit | container); default: started by CoCoon')
    .option('--id <id>', 'service id (default: from the kind or preset)')
    .addOption(new Option('--preset <name>', 'container: prefill from a preset').choices(Object.keys(SERVICE_PRESETS)))
    .option('--image <image>', 'container image (managed)')
    .option('--external <host:port>', 'connect to an existing server instead')
    .option('--admin-user <user>')
    .option('--admin-password <password>')
    .option('--tls')
    .option('--workspace <id>', 'mock services and containers only: bind the service to this workspace (default: usable by every sandbox)'),
).action(async (kind, o) => {
  const [host, port] = o.external ? String(o.external).split(/:(?=\d+$)/) : [];
  const params = containerParams(kind, o);
  print(
    await client().call('services.add', {
      kind,
      id: o.id ?? o.preset,
      // The preset label only fits the preset's own id (as in the web UI).
      label: o.preset && (o.id ?? o.preset) === o.preset ? SERVICE_PRESETS[o.preset]?.label : undefined,
      mode: o.external ? 'external' : 'managed',
      image: o.image ?? params.image,
      memoryMb: o.memory,
      host,
      port: port ? Number(port) : undefined,
      adminUser: o.adminUser,
      adminPassword: o.adminPassword,
      tls: o.tls,
      attach: attachMode(o),
      container: params.container,
      workspaceId: o.workspace,
    }),
  );
});
containerOptions(
  services
    .command('update <id>')
    .description('change a service; image, memory and container flags: kind container only (env flags add to the current env)')
    .option('--label <label>')
    .option('--image <image>', 'container image'),
).action(async (id, o) => {
  const c = client();
  const current = (await c.call('services.list')).find((s) => s.id === id);
  if (!current) throw new Error(`unknown service "${id}"`);
  print(
    await c.call('services.update', {
      serviceId: id,
      label: o.label,
      attach: attachMode(o),
      image: o.image,
      memoryMb: o.memory,
      container: containerParams(current.kind, o, current.container).container,
    }),
  );
});
services
  .command('rm <id>')
  .option('--delete-data', 'also delete the data volume')
  .action(async (id, o) => print(await client().call('services.remove', { serviceId: id, deleteData: Boolean(o.deleteData) })));
for (const action of ['start', 'stop', 'test', 'credentials'] as const) {
  services.command(`${action} <id>`).action(async (id) => print(await client().call(`services.${action}`, { serviceId: id })));
}
services.command('connections <sandbox-id>').action(async (sandboxId) => print(await client().call('services.connections', { sandboxId })));
for (const action of ['attach', 'detach', 'reset'] as const) {
  services.command(`${action} <sandbox-id> <service-id>`).action(async (sandboxId, serviceId) => print(await client().call(`services.${action}`, { sandboxId, serviceId })));
}


program.command('settings').description('show server settings').action(async () => print(await client().call('settings.get')));
program
  .command('setup')
  .description('show the first-time setup checklist')
  .action(async () => {
    const res = await client().call('system.setup_status');
    print(res, () => res.steps.forEach((s) => console.log(`${s.done ? '✔' : '✘'} ${s.title}${s.detail ? `  (${s.detail})` : ''}`)));
  });

// ── ports ────────────────────────────────────────────────────────────────────
const ports = program.command('ports').description('servers in a sandbox: open them as a preview or share them on the network');
ports
  .command('ls <sandbox-id>')
  .description('detected and opened ports')
  .action(async (sandboxId) => {
    const list = await client().call('ports.list', { sandboxId });
    print(list, () =>
      console.table(
        list.map((p) => ({
          port: p.port,
          listening: p.listening ? (p.address === 'loopback' ? 'yes (localhost only)' : 'yes') : 'no',
          opened: p.opened?.mode ?? '',
          url: p.opened?.url ?? '',
        })),
      ),
    );
  });
ports
  .command('open <sandbox-id> <port>')
  .description('open a port as a preview (default) or share it on the network, and print the link')
  .option('--shared', 'reachable for everyone on the network, without login')
  .option('--name <name>', 'label shown in the UI')
  .action(async (sandboxId, port, o: { shared?: boolean; name?: string }) => {
    const c = client();
    const opened = await c.call('ports.open', { sandboxId, port: Number(port), mode: o.shared ? 'shared' : 'preview', name: o.name });
    const link = o.shared ? undefined : await c.call('ports.preview_link', { sandboxId, port: Number(port) });
    print({ ...opened, previewLink: link?.url }, () => console.log(opened.opened?.url ?? `Preview (one-time link, valid 2 minutes): ${link?.url}`));
  });
ports
  .command('close <sandbox-id> <port>')
  .action(async (sandboxId, port) => print(await client().call('ports.close', { sandboxId, port: Number(port) })));

// ── updates ──────────────────────────────────────────────────────────────────
const UPDATE_TARGETS: UpdateTarget[] = ['cocoon', 'tools', 'images'];
/** `update apply --wait` gives up after this long (the server may never come back after its restart). */
const UPDATE_WAIT_MS = 15 * 60_000;
const updateTable = (s: UpdateStatus) => {
  const c = s.cocoon;
  const cocoonNote = c.blocked ? `blocked: ${c.blocked}` : c.error ?? (c.behind ? `${c.behind} new commit(s)` : '');
  console.table([
    { part: 'CoCoon', installed: `${c.version} (${c.commit ?? '?'})`, latest: c.latestCommit ? `${c.latestVersion ?? '?'} (${c.latestCommit})` : '', state: c.state, note: cocoonNote },
    ...s.tools.map((tool) => ({ part: tool.label, installed: tool.installed ?? '', latest: tool.latest ?? '', state: tool.state, note: tool.error ?? '' })),
    ...s.images.map((img) => ({ part: `${img.kind} image`, installed: img.ref, latest: img.base ?? '', state: img.state, note: img.reason ?? '' })),
  ]);
  console.log(s.available.length ? `Updates available: ${s.available.join(', ')}  →  cocoon update apply` : 'Everything is up to date.');
  if (s.restartRequired) console.log(s.canRestart ? 'CoCoon restarts to finish the update.' : 'Restart CoCoon to finish the update.');
};

const update = program.command('update').description('check for and install updates of CoCoon, the agent CLIs and the images');
update
  .command('check', { isDefault: true })
  .description('check whether everything is up to date')
  .action(async () => {
    const res = await client().call('update.status', { refresh: true });
    print(res, () => updateTable(res));
  });
update
  .command('apply [targets...]')
  .description(`update ${UPDATE_TARGETS.join(' | ')} (default: everything outdated) and wait until done`)
  .option('--no-wait', 'return right away')
  .option('--commit <sha>', 'confirm the CoCoon commit to install (see "update check"); required when the server verifies signatures (COCOON_UPDATE_VERIFY)')
  .action(async (targets: string[], o: { wait: boolean; commit?: string }) => {
    const unknown = targets.filter((x) => !UPDATE_TARGETS.includes(x as UpdateTarget));
    if (unknown.length) throw new Error(`unknown update target(s): ${unknown.join(', ')} (use ${UPDATE_TARGETS.join(', ')})`);
    const c = client();
    const started = await c.call('update.apply', { targets: targets.length ? (targets as UpdateTarget[]) : undefined, commit: o.commit });
    if (!started.targets.length) return print(started, () => console.log('Everything is up to date.'));
    if (!o.wait) return print(started, () => console.log(`Updating ${started.targets.join(', ')} …`));
    if (!asJson()) console.log(`Updating ${started.targets.join(', ')} … (this can take a few minutes)`);
    // Poll until done; during a restart the server is briefly unreachable.
    const deadline = Date.now() + UPDATE_WAIT_MS;
    for (;;) {
      if (Date.now() > deadline) throw new Error(`the update did not finish within ${UPDATE_WAIT_MS / 60_000} minutes (is the server back up? check "cocoon update status")`);
      await new Promise((r) => setTimeout(r, 3000));
      const status = await c.call('update.status', {}).catch(() => undefined);
      if (status && !status.running && !status.restarting) return print(status, () => updateTable(status));
    }
  });
program
  .command('restart')
  .description('restart the server (when it runs under its supervisor, e.g. "pnpm start")')
  .action(async () => print(await client().call('system.restart'), () => console.log('CoCoon is restarting …')));

// ── agents ───────────────────────────────────────────────────────────────────
const agent = program.command('agent').alias('ag').description('manage agents running in sandboxes');

agent
  .command('spawn <sandboxId> <kind> [args...]')
  .option('-p, --prompt <text>', 'initial task for the agent')
  .option('--provider <ids>', 'comma-separated API provider ids (overrides the agent type)')
  .option('--model <model>', 'model name (overrides the agent type / provider default)')
  .action(async (sandboxId, kind, args: string[], o) => {
    const providers = o.provider ? String(o.provider).split(',') : undefined;
    const result = await client().call('agent.spawn', { sandboxId, kind, prompt: o.prompt, args, providers, model: o.model });
    print(result, () => agentTable([result]));
  });

agent
  .command('ls')
  .option('--sandbox <sandboxId>')
  .action(async (o) => {
    const rows = await client().call('agent.list', { sandboxId: o.sandbox });
    print(rows, () => agentTable(rows));
  });

agent.command('get <agentId>').action(async (agentId) => print(await client().call('agent.get', { agentId })));

agent
  .command('read <agentId>')
  .option('-n, --lines <n>', 'scrollback lines', Number, 200)
  .action(async (agentId, o) => {
    const { text } = await client().call('agent.read', { agentId, lines: o.lines });
    asJson() ? print({ text }) : process.stdout.write(text);
  });

agent
  .command('send <agentId> <text>')
  .option('--no-submit', 'do not press Enter afterwards')
  .action(async (agentId, text, o) => print(await client().call('agent.send_input', { agentId, text, submit: o.submit })));

agent
  .command('keys <agentId> <keys...>')
  .description('send tmux key names, e.g. Escape, C-c, Enter, Down')
  .action(async (agentId, keys: string[]) => print(await client().call('agent.send_keys', { agentId, keys })));

agent
  .command('wait <agentId>')
  .option('--until <statuses>', 'comma-separated statuses', 'done,blocked,exited')
  .option('--timeout <ms>', 'timeout in ms', Number, 300_000)
  .action(async (agentId, o) => {
    const until = String(o.until).split(',') as AgentStatus[];
    const res = await client().call('agent.wait', { agentId, until, timeoutMs: o.timeout });
    print(res, () => console.log(res.timedOut ? `timed out (status: ${res.agent.status})` : res.agent.status));
    if (res.timedOut) process.exitCode = 2;
  });

agent.command('kill <agentId>').action(async (agentId) => print(await client().call('agent.kill', { agentId })));

program
  .command('attach <agentId>')
  .description('open an interactive terminal to an agent (detach: Ctrl-b d)')
  .action(async (agentId) => attach(client(), agentId));

program
  .command('events')
  .description('stream live events')
  .option('--sandbox <sandboxId>')
  .option('--agent <agentId>')
  .action(
    (o) =>
      new Promise<void>((resolve) => {
        client().subscribe(
          { sandboxId: o.sandbox, agentId: o.agent },
          (event) => console.log(JSON.stringify(event)),
          (reason) => {
            if (reason) console.error(reason);
            resolve();
          },
        );
      }),
  );

program
  .command('rpc <method> [params]')
  .description('call any API method with raw JSON params')
  .action(async (method, params) => print(await client().raw(method, params ? JSON.parse(params) : {})));

program.parseAsync().catch((err: unknown) => {
  if (err instanceof CocoonApiError) {
    console.error(`error: ${err.message}`);
    if (err.error.details) console.error(JSON.stringify(err.error.details, null, 2));
  } else console.error(`error: ${(err as Error).message}`);
  process.exit(1);
});
