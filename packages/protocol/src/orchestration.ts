import { z } from 'zod';
import { GITHUB_TOKEN_NAME, NetworkMode, RepoSource, type FileEntry } from './models.ts';

/** Short workspace key for task handles and branch names, e.g. "FD" → task FD-12, branch FD-12-add-apple-pay. */
export const WORKSPACE_KEY = /^[A-Z][A-Z0-9]{1,5}$/;

/** Upper limit for the review-fix loop: every round costs a working agent and the review agents. */
export const MAX_FIX_ROUNDS = 10;

/** Code review that runs when a finished task is approved (review agents in the same sandbox, then push + pull request). */
export const WorkspaceReview = z.object({
  enabled: z.boolean().default(false),
  /** Agent types (keys of settings.agents) that review one after another. */
  agentKinds: z.array(z.string()).min(1).default(['claude-code']),
  /** Own review instructions (replace the default ones; the result format is always added). */
  prompt: z.string().max(20_000).optional(),
  /** The last review agent gets the GitHub token and pushes / opens the pull request itself. */
  agentPushes: z.boolean().default(false),
  /** Target branch of the pull request (default: the repository's default branch). */
  baseBranch: z.string().max(200).optional(),
  /**
   * Review-fix loop: how often "changes requested" goes back to the working agent automatically, which then gets the
   * review again, before the task waits for you. 0 = off (you decide every time).
   */
  maxFixRounds: z.number().int().min(0).max(MAX_FIX_ROUNDS).default(0),
});
export type WorkspaceReview = z.infer<typeof WorkspaceReview>;

/** Default review instructions ({{…}} placeholders like in workflow prompts). */
export const DEFAULT_REVIEW_PROMPT = `You are a code reviewer. Review the changes that were made in this sandbox for task {{task.key}}.

Task:
{{task}}

Changed files: {{diff}}
Show all changes with \`git diff cocoon-baseline\` (with several repositories, run it in each repository folder).

Check correctness, edge cases, tests, security and readability. Run the tests if there are any. Fix small problems directly, but do not rewrite the solution. Do not ask questions – decide yourself.`;

/** What the planning agent of a backlog task is told (task.plan; {{…}} placeholders like in workflow prompts). */
export const DEFAULT_PLAN_PROMPT = `You plan task {{task.key}} together with the user before an agent implements it. This is a conversation: the user reads what you write and answers you.

Task:
{{task}}

Read the project first (README, the code and the tests the task touches). Then discuss the task with the user: ask about everything that is unclear or could be done in several ways, a few questions at a time, and wait for the answers. Suggest what you would do and why.

Work out a concrete plan that an agent can implement without this conversation:
- Goal
- Acceptance criteria (a checklist)
- Implementation steps (with the files to change)
- Risks and open questions

The plan replaces the task description when the user applies it, so keep every requirement of the original task in it.`;

/** A workspace groups sandboxes, agents and tasks (e.g. one per project or customer). */
export const Workspace = z.object({
  id: z.string(),
  name: z.string().min(1).max(80),
  /** Key for task handles (FD-12) and branch names. Set by the server for every workspace. */
  key: z.string().regex(WORKSPACE_KEY).optional(),
  /** Number the next task gets. */
  nextTaskNumber: z.number().int().min(1).default(1),
  review: WorkspaceReview.optional(),
  description: z.string().optional(),
  /** Accent color for the UI, e.g. "#6366f1". */
  color: z.string().optional(),
  /** Repository cloned into sandboxes created for this workspace's tasks (older field; see repos). */
  repo: RepoSource.optional(),
  /** Repositories cloned into sandboxes of this workspace (e.g. several services of one platform). */
  repos: z.array(RepoSource).optional(),
  network: NetworkMode.optional(),
  /** GitHub token (secret name) for this workspace's sandboxes; default: GITHUB_TOKEN. */
  githubToken: z.string().regex(GITHUB_TOKEN_NAME).optional(),
  /** "per-task": every task gets its own sandbox (parallel, isolated); "shared": all tasks use one sandbox. */
  sandboxMode: z.enum(['per-task', 'shared']).default('per-task'),
  sharedSandboxId: z.string().optional(),
  /** Default agent type / workflow for new tasks. */
  defaultAgentKind: z.string().default('claude-code'),
  defaultWorkflowId: z.string().optional(),
  /** Start queued tasks automatically (respecting dependencies and maxParallel). */
  autoRun: z.boolean().default(false),
  maxParallel: z.number().int().min(1).max(20).default(2),
  createdAt: z.string(),
});
export type Workspace = z.infer<typeof Workspace>;

/**
 * Task lifecycle: backlog → queued (ready, auto-run picks it up) → running → review (agent finished, waiting for you)
 * → done; or failed. Approving a review continues with the next workflow stage or marks the task done.
 */
export const TaskStatus = z.enum(['backlog', 'queued', 'running', 'review', 'done', 'failed']);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const TaskPriority = z.enum(['low', 'normal', 'high']);
export type TaskPriority = z.infer<typeof TaskPriority>;

export const TaskRun = z.object({
  stage: z.number().int(),
  stageName: z.string(),
  agentId: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  outcome: z.enum(['running', 'finished', 'failed', 'stopped']).default('running'),
});
export type TaskRun = z.infer<typeof TaskRun>;

export const ReviewResult = z.object({
  agentId: z.string(),
  agentKind: z.string(),
  verdict: z.enum(['approved', 'changes_requested', 'missing']),
  summary: z.string().optional(),
  at: z.string(),
});
export type ReviewResult = z.infer<typeof ReviewResult>;

/** The GitHub issue a task was imported from. */
export const TaskIssue = z.object({
  /** "owner/name" */
  repo: z.string(),
  number: z.number().int(),
  url: z.string(),
});
export type TaskIssue = z.infer<typeof TaskIssue>;

// Numeric IDs survive Jira issue moves. The site disambiguates different Jira Cloud instances.
export const JiraSite = z.string().trim().toLowerCase().max(100)
  .regex(/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net\/?$/)
  .transform((site) => site.endsWith('/') ? site.slice(0, -1) : site);
export const JiraId = z.string().regex(/^[1-9][0-9]{0,19}$/);
export const JiraSource = z.object({
  site: JiraSite,
  id: JiraId,
  key: z.string().regex(/^[A-Z][A-Z0-9_]{0,126}-[0-9]{1,20}$/),
});
export type JiraSource = z.infer<typeof JiraSource>;
export const jiraLink = ({ site, key }: JiraSource) => site + '/browse/' + key;

export const JiraConnection = z.object({
  id: z.uuid(),
  site: JiraSite,
  email: z.email().max(254),
  scoped: z.boolean(),
});
export type JiraConnection = z.infer<typeof JiraConnection>;
export const JiraIssue = JiraSource.extend({
  title: z.string(),
  description: z.string(),
  status: z.string(),
  type: z.string(),
  priority: TaskPriority,
  taskId: z.string().optional(),
});
export type JiraIssue = z.infer<typeof JiraIssue>;
export const JIRA_DEFAULT_JQL = 'assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC';
export const JIRA_PAGE_SIZE = 25;

/** Open GitHub issue of a workspace repository, sorted into bugs and features. */
export const GithubIssue = z.object({
  repo: z.string(),
  number: z.number().int(),
  title: z.string(),
  body: z.string().default(''),
  url: z.string(),
  kind: z.enum(['bug', 'feature']),
  labels: z.array(z.string()).default([]),
  author: z.string().optional(),
  createdAt: z.string(),
  comments: z.number().int().default(0),
  /** Task this issue was already imported as. */
  taskId: z.string().optional(),
});
export type GithubIssue = z.infer<typeof GithubIssue>;

export const GithubIssues = z.object({
  /** GitHub repositories of the workspace ("owner/name"). */
  repos: z.array(z.string()),
  issues: z.array(GithubIssue),
  /** Repositories whose issues could not be loaded (no access, rate limit, …). */
  errors: z.array(z.object({ repo: z.string(), message: z.string() })),
});
export type GithubIssues = z.infer<typeof GithubIssues>;

/** Result file of a scheduled run, written by its agent (see reportInstructions). */
export const TaskReport = z.object({
  /** ok: everything passed, nothing to do; action_needed: failures, findings or changes; missing: no readable report. */
  status: z.enum(['ok', 'action_needed', 'missing']),
  summary: z.string().optional(),
  /** Full report (Markdown). */
  details: z.string().optional(),
  at: z.string(),
});
export type TaskReport = z.infer<typeof TaskReport>;

/** Plan file of a backlog task's planning agent (see planInstructions). */
export const TaskPlan = z.object({
  /** ok: a readable plan; missing: no readable plan file (yet). */
  status: z.enum(['ok', 'missing']),
  summary: z.string().optional(),
  /** The plan (Markdown); task.apply_plan makes it the task description. */
  plan: z.string().optional(),
  at: z.string(),
});
export type TaskPlan = z.infer<typeof TaskPlan>;

/** File types a task can carry (what the agent CLIs can read): images, UI mockups (HTML) and technical designs (Markdown). */
export const ATTACHMENT_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'text/html': 'html',
  'text/markdown': 'md',
} as const;
export const AttachmentType = z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'text/html', 'text/markdown']);
export type AttachmentType = z.infer<typeof AttachmentType>;
/** Per file and per task. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 20;

const TYPES_BY_EXTENSION = new Map<string, AttachmentType>([
  ...Object.entries(ATTACHMENT_TYPES).map(([type, ext]) => [ext, type as AttachmentType] as const),
  ['jpeg', 'image/jpeg'],
  ['htm', 'text/html'],
]);
/** The type a file name stands for; the server checks the content (raster images by their bytes, text must be UTF-8). */
export const attachmentTypeOf = (name: string): AttachmentType | undefined => TYPES_BY_EXTENSION.get(/\.(\w+)$/.exec(name)?.[1]?.toLowerCase() ?? '');
/** A design in the planning folder that task.apply_plan takes (the UI shows the same ones): a file of a known type, at most 10 MB. */
export const isDesignFile = (e: FileEntry): boolean => e.type === 'file' && e.size <= MAX_ATTACHMENT_BYTES && !!attachmentTypeOf(e.name);

/** A file attached to a task (screenshot, mockup, design, …). The file itself is kept by the server and copied into the sandbox when an agent starts. */
export const TaskAttachment = z.object({
  id: z.string(),
  /** File name the agent sees (made unique within the task). */
  name: z.string().min(1).max(120),
  type: AttachmentType,
  size: z.number().int().min(0),
  createdAt: z.string(),
  /** Taken over from the planning agent's folder (task.apply_plan); the next apply replaces it by name, user uploads never. */
  fromPlan: z.boolean().optional(),
});
export type TaskAttachment = z.infer<typeof TaskAttachment>;

export const Task = z.object({
  id: z.string(),
  workspaceId: z.string(),
  /** Number within the workspace: handle = <workspace key>-<number>, e.g. FD-12. */
  number: z.number().int().optional(),
  /** FD-12 (set by the server). */
  handle: z.string().optional(),
  /** Git branch for the task's work, e.g. FD-12-add-apple-pay. */
  branch: z.string().optional(),
  title: z.string().min(1).max(200),
  description: z.string().default(''),
  /** Files (images, mockups, designs) that go to the agent with the task. */
  attachments: z.array(TaskAttachment).default([]),
  status: TaskStatus,
  priority: TaskPriority.default('normal'),
  /** Position within its column (lower = higher up). */
  order: z.number(),
  /** Single-agent task: agent type. Ignored when workflowId is set. */
  agentKind: z.string().optional(),
  workflowId: z.string().optional(),
  providers: z.array(z.string()).optional(),
  model: z.string().optional(),
  /** Tasks that must be done before this one may start. */
  dependsOn: z.array(z.string()).default([]),
  sandboxId: z.string().optional(),
  /** Agent of the current/last stage. */
  agentId: z.string().optional(),
  stage: z.number().int().default(0),
  runs: z.array(TaskRun).default([]),
  /** The current agent is waiting for a human decision. */
  attention: z.boolean().default(false),
  /** Code review after approval: index of the running review agent (undefined = not reviewing). */
  reviewStep: z.number().int().optional(),
  reviews: z.array(ReviewResult).default([]),
  /** Review-fix loop: rounds the working agent was sent back automatically since the last manual approval or start. */
  fixRounds: z.number().int().min(0).default(0),
  /** Review-fix loop: the working agent is fixing review findings; when it finishes, the review starts again by itself. */
  autoReview: z.boolean().optional(),
  /** Iteration loop of the current stage: number of the running iteration (1 = first run); unset when the stage has no loop. */
  loopIteration: z.number().int().min(1).optional(),
  /** When the first iteration of the current loop started (for the time limit). */
  loopStartedAt: z.string().optional(),
  /** Hash of the output of the last failed requirement check: the same failure twice in a row means no progress. */
  loopLastFailure: z.string().optional(),
  /** Pull requests opened for the task (one per repository). */
  pullRequests: z.array(z.object({ repo: z.string(), url: z.string() })).default([]),
  /** Set when the task was imported from a GitHub issue. */
  issue: TaskIssue.optional(),
  jira: JiraSource.optional(),
  /** Set when the task is a run of a scheduled agent. */
  scheduleId: z.string().optional(),
  /** Report the agent of a scheduled run left behind. */
  report: TaskReport.optional(),
  /** Agent planning the backlog task with you (task.plan). Not a run: the task does not follow it. */
  planAgentId: z.string().optional(),
  /** Latest plan of that agent, a proposal until task.apply_plan makes it the description. */
  plan: TaskPlan.optional(),
  /** Human-readable progress or error note (rendered in the client's language). */
  note: z.string().optional(),
  /** Message key + parameters behind `note`. */
  noteKey: z.string().optional(),
  noteParams: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Task = z.infer<typeof Task>;

/** Only the fields the owner explicitly shares. Never extend this with execution or repository data. */
export const SharedTask = Task.pick({ id: true, title: true, description: true, status: true, priority: true, updatedAt: true })
  .extend({ owner: z.string().nullable() });
export type SharedTask = z.infer<typeof SharedTask>;

/** Cockpit layout: a tree of splits whose leaves are panes showing an agent terminal or a tool view. */
export type LayoutNode =
  | { type: 'split'; direction: 'row' | 'column'; sizes: number[]; children: LayoutNode[] }
  | { type: 'pane'; id: string; view: 'agent' | 'board' | 'attention' | 'empty'; agentId?: string };

export const LayoutNode: z.ZodType<LayoutNode> = z.lazy(() =>
  z.union([
    z.object({
      type: z.literal('split'),
      direction: z.enum(['row', 'column']),
      sizes: z.array(z.number().positive()),
      children: z.array(LayoutNode).min(1).max(12),
    }),
    z.object({
      type: z.literal('pane'),
      id: z.string(),
      view: z.enum(['agent', 'board', 'attention', 'empty']),
      agentId: z.string().optional(),
    }),
  ]),
);

export const CockpitLayout = z.object({
  root: LayoutNode,
  updatedAt: z.string().optional(),
});
export type CockpitLayout = z.infer<typeof CockpitLayout>;
