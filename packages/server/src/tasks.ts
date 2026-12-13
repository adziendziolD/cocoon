import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { GIT_CREDENTIAL_HELPER_SCRIPT } from './sandbox/git-auth.ts';
import { ATTACHMENT_TYPES, attachmentTypeOf, DEFAULT_PLAN_PROMPT, DEFAULT_REVIEW_PROMPT, isDesignFile, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, localize, parsePlan, parseReport, planInstructions, profileAdapter, reportInstructions, type Agent, type AttachmentType, type Language, type MethodParams, type ReviewResult, type Settings, type StageLoop, type Task, type TaskAttachment, type TaskStatus, type WorkflowStage, type Workspace } from '@cocoon/protocol';
import type { AgentManager } from './agents/manager.ts';
import { CocoonError, notFound } from './errors.ts';
import type { EventBus } from './events.ts';
import { currentLanguage, isMessageKey, t, type MessageKey } from './i18n.ts';
import { newId } from './ids.ts';
import type { Notifier } from './notifications.ts';
import type { SecretsService } from './secrets.ts';
import { reposOf, type SandboxManager } from './sandbox/manager.ts';
import type { WorkspaceService as FilesService } from './sandbox/workspace.ts';
import type { SettingsService } from './settings.ts';
import type { Store } from './store.ts';
import { applyPatch, withHandle, type WorkspaceService } from './workspaces.ts';

const SCHEDULE_INTERVAL_MS = 5000;
const PREVIOUS_OUTPUT_LINES = 80;
/** A requirement command that runs longer than this is stopped and counts as failed. */
const LOOP_CHECK_SECONDS = 900;
/** How much of a failed check the agent gets (lines / characters from the end) and how much goes into the task note. */
const LOOP_FEEDBACK_LINES = 80;
const LOOP_FEEDBACK_CHARS = 6000;
const LOOP_NOTE_CHARS = 400;
const PRIORITY_RANK = { high: 0, normal: 1, low: 2 } as const;

/**
 * Task orchestration: runs tasks as (multi-stage) agents, follows agent status into the task lifecycle
 * (backlog → queued → running → review → done | failed), handles review feedback and auto-runs queued tasks
 * within each workspace's parallelism limit once their dependencies are done.
 */
export class TaskService {
  private timer?: NodeJS.Timeout;
  /** Agents stopped on purpose – their exit must not mark the task as failed. */
  private readonly stopping = new Set<string>();
  /** Per task: counts starts and stops. A background start that finds a newer number after an await is outdated and gives up. */
  private readonly generations = new Map<string, number>();
  /** Per task: the background start in progress; a second start waits for it, so both end up with the same sandbox. */
  private readonly starting = new Map<string, Promise<void>>();
  /** Tasks being approved right now: publishing is slow, and a second approve must not push and delete the sandbox again. */
  private readonly approving = new Set<string>();
  private scheduling = false;
  private paused = false;

  constructor(
    private readonly store: Store,
    private readonly bus: EventBus,
    private readonly settings: SettingsService,
    private readonly workspaces: WorkspaceService,
    private readonly sandboxes: SandboxManager,
    private readonly files: FilesService,
    private readonly agents: AgentManager,
    private readonly notifier: Notifier,
    private readonly log: (msg: string, err?: unknown) => void,
    private readonly secrets?: SecretsService,
  ) {
    bus.subscribe((event) => {
      if (this.paused) return;
      if (event.type === 'agent.updated') this.background(this.onAgentUpdated(event.agent), `following agent ${event.agent.id}`);
      if (event.type === 'workspace.updated') void this.schedule();
      if (event.type === 'agent.removed') this.stopping.delete(event.agentId);
    });
  }

  // ── queries ────────────────────────────────────────────────────────────────

  /** Tasks with notes in the language of the current request. */
  list(workspaceId?: string): Task[] {
    return this.records(workspaceId).map((task) => localizeTask(task, currentLanguage()));
  }

  get(id: string): Task {
    return localizeTask(this.record(id), currentLanguage());
  }

  private records(workspaceId?: string): Task[] {
    return this.store
      .tasks()
      .filter((task) => !workspaceId || task.workspaceId === workspaceId)
      .sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * The task object the store holds, to change in place. Lifecycle steps that are waiting (publishing, a review) hold this
   * object and check that it is still the stored one: saving a copy would make them give up or write over the change.
   */
  private stored(id: string): Task {
    const task = this.store.task(id);
    if (!task) throw notFound('Task', id);
    return task;
  }

  private record(id: string): Task {
    const task = this.store.task(id);
    if (!task) throw notFound('Task', id);
    return localizeTask(task, currentLanguage());
  }

  // ── commands ───────────────────────────────────────────────────────────────

  /** `origin`: the issue the task was imported from, or the scheduled agent it is a run of. */
  create(params: MethodParams<'task.create'>, origin: Pick<Task, 'issue' | 'jira' | 'scheduleId'> = {}): Task {
    const workspace = this.workspaces.get(params.workspaceId);
    this.validate(workspace, params);
    const now = new Date().toISOString();
    const status = params.status ?? 'backlog';
    // A deleted default workflow must not break new tasks: fall back to the default agent type.
    const defaultWorkflow = workspace.defaultWorkflowId && this.settings.get().workflows[workspace.defaultWorkflowId] ? workspace.defaultWorkflowId : undefined;
    const task: Task = {
      id: newId('ts'),
      workspaceId: workspace.id,
      number: this.workspaces.allocateTaskNumber(workspace.id),
      title: params.title,
      description: params.description ?? '',
      attachments: [],
      status,
      priority: params.priority ?? 'normal',
      order: this.nextOrder(workspace.id, status),
      agentKind: params.agentKind ?? (params.workflowId || defaultWorkflow ? undefined : workspace.defaultAgentKind),
      workflowId: params.workflowId || (params.agentKind ? undefined : defaultWorkflow),
      providers: params.providers,
      model: params.model || undefined,
      dependsOn: params.dependsOn ?? [],
      sandboxId: params.sandboxId || undefined,
      stage: 0,
      runs: [],
      attention: false,
      reviews: [],
      fixRounds: 0,
      pullRequests: [],
      issue: origin.issue,
      jira: origin.jira,
      scheduleId: origin.scheduleId,
      createdAt: now,
      updatedAt: now,
    };
    this.save(task);
    if (status === 'queued') void this.schedule();
    return localizeTask(task, currentLanguage());
  }

  update({ taskId, ...patch }: MethodParams<'task.update'>): Task {
    const task = this.record(taskId);
    const workspace = this.workspaces.get(task.workspaceId);
    this.validate(workspace, { ...patch, taskId });
    const { status, ...fields } = patch;
    // Checked before anything is applied: a refused move must leave the task as it was.
    if (status && status !== task.status) {
      if (status === 'running' || status === 'review') throw new CocoonError('bad_request', t('error.taskUseStart'));
      // Work that was started goes through review and publishing (task.approve); a task that never ran can just be closed.
      if (status === 'done' && task.status !== 'backlog' && task.status !== 'queued') throw new CocoonError('bad_request', t('error.taskUseApprove', { title: task.title }));
    }
    Object.assign(task, applyPatch(task, fields));
    for (const key of ['workflowId', 'model', 'sandboxId'] as const) if (fields[key] === null || fields[key] === '') delete task[key];
    if (patch.workflowId) task.agentKind = undefined;
    else if (patch.agentKind) task.workflowId = undefined;
    if (!task.workflowId && !task.agentKind) task.agentKind = workspace.defaultAgentKind;

    if (status && status !== task.status) {
      this.stopAgent(task);
      task.status = status;
      task.attention = false;
      if (status === 'backlog' || status === 'queued') {
        // Moving back means starting over with the first stage next time.
        task.stage = 0;
        task.fixRounds = 0;
        task.autoReview = undefined;
        clearNote(task);
      }
      if (patch.order === undefined) task.order = this.nextOrder(task.workspaceId, status);
    }
    this.save(task);
    void this.schedule();
    return localizeTask(task, currentLanguage());
  }

  /** Attaches a file (image, mockup, design); agents started afterwards get it (see renderPrompt). */
  addAttachment({ taskId, name, content }: MethodParams<'task.add_attachment'>): Task {
    const task = this.stored(taskId);
    const attachments = task.attachments ?? [];
    if (attachments.length >= MAX_ATTACHMENTS) throw new CocoonError('bad_request', t('error.attachmentTooMany', { max: MAX_ATTACHMENTS }));
    const bytes = Buffer.from(content, 'base64');
    if (bytes.length > MAX_ATTACHMENT_BYTES) throw new CocoonError('bad_request', t('error.attachmentTooLarge', { mb: MAX_ATTACHMENT_BYTES / 1024 / 1024 }));
    // Raster images by their content: a file name (and with it the type a browser reports) can be wrong.
    const type = detectAttachmentType(bytes, name);
    if (!type) throw new CocoonError('bad_request', t('error.attachmentNotImage'));
    const attachment: TaskAttachment = {
      id: newId('at'),
      name: attachmentName(name, type, attachments.map((a) => a.name)),
      type,
      size: bytes.length,
      createdAt: new Date().toISOString(),
    };
    this.store.putAttachment(task.id, attachment.id, bytes);
    task.attachments = [...attachments, attachment];
    this.save(task);
    return localizeTask(task, currentLanguage());
  }

  removeAttachment(taskId: string, attachmentId: string): Task {
    const task = this.stored(taskId);
    const attachment = task.attachments?.find((a) => a.id === attachmentId);
    if (!attachment) throw notFound('Attachment', attachmentId);
    task.attachments = task.attachments!.filter((a) => a.id !== attachmentId);
    this.save(task);
    this.store.deleteAttachment(task.id, attachmentId);
    this.dropSandboxAttachments(task, attachment.name);
    return localizeTask(task, currentLanguage());
  }

  attachment(taskId: string, attachmentId: string): TaskAttachment & { content: string } {
    const task = this.record(taskId);
    const attachment = task.attachments?.find((a) => a.id === attachmentId);
    const bytes = attachment && this.store.attachment(task.id, attachment.id);
    if (!attachment || !bytes) throw notFound('Attachment', attachmentId);
    return { ...attachment, content: bytes.toString('base64') };
  }

  /**
   * Copies the task's images into the sandbox (under .cocoon/, which git ignores) and returns the note for the prompt.
   * Images whose file is missing are left out.
   */
  private async provideAttachments(task: Task, sandboxId: string): Promise<string> {
    // Read now, not from the task object of the launch: images added while the sandbox was built belong to the agent too.
    const attachments = this.store.task(task.id)?.attachments ?? [];
    if (!attachments.length) return '';
    const workdir = this.store.sandbox(sandboxId)?.workdir ?? '/workspace';
    const dir = `${workdir}/.cocoon/attachments/${task.id}`;
    await this.sandboxes.sh(sandboxId, `rm -rf "$DIR" && mkdir -p "$DIR"\n${EXCLUDE_COCOON_SCRIPT}`, { DIR: dir, WORKDIR: workdir });
    const paths: string[] = [];
    for (const attachment of attachments) {
      const bytes = this.store.attachment(task.id, attachment.id);
      if (!bytes) continue;
      const path = `${dir}/${attachment.name}`;
      await this.files.write({ sandboxId, path, content: bytes.toString('base64'), encoding: 'base64' });
      paths.push(path);
    }
    return paths.length ? attachmentInstructions(paths) : '';
  }

  /**
   * Removes the task's image copies (or the one called `name`) from its sandbox, in the background.
   * shortcut: a stopped sandbox keeps its copies, clean up on sandbox start if that matters.
   */
  private dropSandboxAttachments(task: Task, name?: string): void {
    const sandbox = task.sandboxId ? this.store.sandbox(task.sandboxId) : undefined;
    if (sandbox?.status !== 'running') return;
    const target = `${sandbox.workdir ?? '/workspace'}/.cocoon/attachments/${task.id}${name ? `/${name}` : ''}`;
    this.background(
      this.sandboxes.sh(sandbox.id, 'rm -rf "$TARGET"', { TARGET: target }).then(() => undefined),
      `removing the images of task ${task.id} from sandbox ${sandbox.id}`,
    );
  }

  /** `removeSandbox`: also delete the sandbox that was created for this task alone. */
  async delete(taskId: string, { removeSandbox = false } = {}): Promise<void> {
    const task = this.record(taskId);
    this.stopAgent(task);
    const own = task.sandboxId ? this.store.sandbox(task.sandboxId) : undefined;
    if (removeSandbox && own?.taskId === task.id) await this.sandboxes.delete(own.id).catch((err) => this.log(`removing sandbox ${own.id} failed`, err));
    else if (task.attachments?.length) this.dropSandboxAttachments(task);
    this.store.deleteTask(taskId);
    this.generations.delete(taskId);
    for (const other of this.store.tasks()) {
      if (other.dependsOn.includes(taskId)) {
        other.dependsOn = other.dependsOn.filter((id) => id !== taskId);
        this.save(other);
      }
    }
    this.bus.publish({ type: 'task.deleted', taskId, workspaceId: task.workspaceId });
  }

  start(taskId: string): Task {
    const task = this.record(taskId);
    if (task.status === 'running') throw new CocoonError('conflict', t('error.taskRunning', { title: task.title }));
    const open = task.dependsOn.map((id) => this.store.task(id)).filter((dep): dep is Task => !!dep && dep.status !== 'done');
    if (open.length) throw new CocoonError('conflict', t('error.taskDependencies', { titles: open.map((d) => `„${d.title}“`).join(', ') }));
    if (task.status === 'done' || task.status === 'failed') task.stage = 0;
    task.fixRounds = 0;
    task.autoReview = undefined;
    // A task in review or failed may still have a live agent: do not leave it running next to the new one.
    this.stopAgent(task);
    this.launch(task);
    return localizeTask(task, currentLanguage());
  }

  async approve(taskId: string): Promise<Task> {
    const task = this.record(taskId);
    if (task.status !== 'review') throw new CocoonError('conflict', t('error.taskNotInReview', { title: task.title }));
    if (this.approving.has(task.id)) throw new CocoonError('conflict', t('error.taskBusy', { title: task.title }));
    const stages = this.stages(task);
    if (task.stage < stages.length - 1) {
      task.stage += 1;
      this.launch(task);
    } else if (this.reviewConfig(task) && task.reviewStep === undefined) {
      // Code review first; pushing and the pull request follow when all review agents approve.
      task.reviewStep = 0;
      task.reviews = [];
      task.fixRounds = 0;
      task.autoReview = undefined;
      this.launchReview(task);
    } else {
      // Fails (task stays in review) if the work cannot be pushed, e.g. without a GitHub token.
      this.approving.add(task.id);
      let published: Awaited<ReturnType<typeof this.publishOwnSandbox>>;
      try {
        published = await this.publishOwnSandbox(task);
      } finally {
        this.approving.delete(task.id);
      }
      // Deleted or moved while publishing: keep what the publishing changed, but do not undo the other change.
      const current = this.store.task(task.id);
      if (!current) return localizeTask(task, currentLanguage());
      if (current.status !== 'review') {
        this.save(current);
        return localizeTask(current, currentLanguage());
      }
      this.stopTaskAgents(task);
      task.status = 'done';
      task.attention = false;
      if (published) setNote(task, published.key, published.params);
      else clearNote(task);
      task.order = this.nextOrder(task.workspaceId, 'done');
      this.save(task);
      this.notifier.notify('task.done', 'notify.taskDone', { title: task.title }, `/tasks?task=${task.id}`);
      void this.schedule();
    }
    return localizeTask(task, currentLanguage());
  }

  /**
   * A sandbox created for this task alone is done once the task is approved: commit everything, push it to a task branch
   * and remove the sandbox. Shared or hand-picked sandboxes and sandboxes without a repository stay untouched.
   */
  private async publishOwnSandbox(task: Task): Promise<{ key: MessageKey; params: Record<string, string> } | undefined> {
    const sandbox = task.sandboxId ? this.store.sandbox(task.sandboxId) : undefined;
    if (!sandbox || sandbox.taskId !== task.id || !reposOf(sandbox).length) return undefined;
    const branch = task.branch ?? `cocoon/${slug(task.title)}-${task.id.slice(-4)}`;
    if (sandbox.status !== 'running') await this.sandboxes.start(sandbox.id);
    let pushed: string[];
    try {
      ({ pushed } = await this.files.publish(sandbox.id, task.title, branch));
    } catch (err) {
      throw new CocoonError('bad_request', t('error.taskPublishFailed', { error: (err as Error).message }));
    }
    if (task.status === 'running' || task.agentId) this.stopAgent(task);
    await this.sandboxes.delete(sandbox.id);
    delete task.sandboxId;
    return pushed.length
      ? { key: 'note.published', params: { branch, repos: pushed.map((p) => p || '.').join(', ') } }
      : { key: 'note.publishedNothing', params: {} };
  }

  // ── code review ────────────────────────────────────────────────────────────

  private reviewConfig(task: Task) {
    const review = this.store.workspace(task.workspaceId)?.review;
    return review?.enabled && review.agentKinds.length ? review : undefined;
  }

  /**
   * Where review agent number `step` writes its verdict: inside the workspace folder (agents such as Claude Code may only
   * write there without asking), in .cocoon/ which is excluded from every repository, so it is never committed.
   */
  private reviewFile(task: Task, step: number): string {
    const workdir = (task.sandboxId && this.store.sandbox(task.sandboxId)?.workdir) || '/workspace';
    return `${workdir}/.cocoon/review/${task.id}-${step}.json`;
  }

  /** Starts review agent number task.reviewStep in the task's sandbox. */
  private launchReview(task: Task): void {
    const review = this.reviewConfig(task);
    const step = task.reviewStep ?? 0;
    const kind = review?.agentKinds[step];
    if (!review || !kind || !task.sandboxId) return void this.fail(task, 'note.reviewNoSandbox');
    const last = step === review.agentKinds.length - 1;
    task.status = 'running';
    task.attention = false;
    setNote(task, 'note.reviewing', { step: step + 1, total: review.agentKinds.length });
    task.order = this.nextOrder(task.workspaceId, 'running');
    this.save(task);
    const generation = this.invalidate(task.id);

    void (async () => {
      try {
        const sandboxId = task.sandboxId!;
        const sandbox = this.store.sandbox(sandboxId);
        if (sandbox?.status === 'stopped') await this.sandboxes.start(sandboxId);
        const file = this.reviewFile(task, step);
        const pushes = review.agentPushes && last;
        const token = pushes ? this.secrets?.githubToken(sandbox ?? { workspaceId: task.workspaceId }) : undefined;
        if (pushes && !token) {
          // Do not let the agent find out the hard way: it was supposed to push, but there is nothing to push with.
          const current = this.store.task(task.id);
          if (!current) return;
          current.reviewStep = undefined;
          current.stage = this.stages(current).length - 1;
          current.status = 'review';
          setNote(current, 'note.reviewNoToken');
          current.order = this.nextOrder(current.workspaceId, 'review');
          this.save(current);
          return;
        }
        // Fresh verdict file; .cocoon/ stays out of every repository (also the workspace folder's own one).
        await this.sandboxes.sh(sandboxId, `${FRESH_RESULT_FILE_SCRIPT}\n${GIT_CREDENTIAL_HELPER_SCRIPT}`, { FILE: file, WORKDIR: sandbox?.workdir ?? '/workspace' });
        const stage: WorkflowStage = {
          name: { de: 'Code-Review', en: 'Code review' },
          agentKind: kind,
          prompt: `${review.prompt?.trim() || DEFAULT_REVIEW_PROMPT}\n\n${reviewResultInstructions(file, last && Boolean(token), task, review.baseBranch)}`,
          approval: false,
        };
        const prompt = await this.renderPrompt(stage, task, sandboxId, task.agentId);
        const agent = await this.agents.spawn({
          sandboxId,
          kind,
          prompt,
          // Only the pushing reviewer gets the token; the others get it removed even if their agent type normally has it.
          env: token ? { GITHUB_TOKEN: token, GH_TOKEN: token } : { GITHUB_TOKEN: '', GH_TOKEN: '' },
        });
        const current = this.store.task(task.id);
        if (!current || current.status !== 'running' || current.reviewStep !== step || this.generations.get(task.id) !== generation) {
          this.stopping.add(agent.id);
          await this.agents.kill(agent.id).catch(() => undefined);
          return;
        }
        current.agentId = agent.id;
        current.runs.push({ stage: current.stage, stageName: localize(stage.name, currentLanguage()) ?? '', agentId: agent.id, startedAt: new Date().toISOString(), outcome: 'running' });
        this.save(current);
      } catch (err) {
        const current = this.store.task(task.id);
        if (current?.status === 'running') {
          current.reviewStep = undefined;
          this.fail(current, 'note.failed', { error: (err as Error).message });
        }
      }
    })();
  }

  /** A review agent is done: read its verdict, continue with the next reviewer, or publish. */
  private async finishReview(snapshot: Task): Promise<void> {
    const review = this.reviewConfig(snapshot);
    const step = snapshot.reviewStep ?? 0;
    const agentId = snapshot.agentId ?? '';
    const raw = snapshot.sandboxId
      ? await this.sandboxes.sh(snapshot.sandboxId, 'cat "$FILE" 2>/dev/null || true', { FILE: this.reviewFile(snapshot, step) }).catch(() => '')
      : '';
    // Stopped, rejected or deleted while the verdict was read: do not write over that (a deleted task would come back).
    const task = this.store.task(snapshot.id);
    if (!task || task.status !== 'running' || task.reviewStep !== step) return;
    const result = parseVerdict(raw, agentId, review?.agentKinds[step] ?? '');
    const { pullRequest: _pr, ...stored } = result;
    task.reviews = [...(task.reviews ?? []).filter((r) => r.agentId !== agentId), stored];
    if (result.verdict !== 'approved') {
      // Back to the user: "Request changes" sends it to the working agent, "Approve" reviews again.
      task.reviewStep = undefined;
      const stages = this.stagesOrFail(task);
      if (!stages) return;
      task.stage = stages.length - 1;
      const rounds = task.fixRounds ?? 0;
      const maxRounds = review?.maxFixRounds ?? 0;
      if (result.verdict === 'changes_requested' && rounds < maxRounds) {
        // Review-fix loop: a fresh working agent gets the findings, then the review starts again (see finishStage).
        // A missing verdict does not loop: nothing is known about what to fix.
        task.fixRounds = rounds + 1;
        task.autoReview = true;
        this.stopTaskAgents(task);
        this.launch(task, fixFeedback(result));
        return;
      }
      task.status = 'review';
      task.attention = false;
      const exhausted = result.verdict === 'changes_requested' && maxRounds > 0;
      const noteKey = result.verdict === 'missing' ? 'note.reviewNoResult' : exhausted ? 'note.reviewFixExhausted' : 'note.reviewChanges';
      setNote(task, noteKey, { summary: result.summary ?? '', rounds });
      task.order = this.nextOrder(task.workspaceId, 'review');
      this.save(task);
      this.notifier.notify('task.review', 'notify.taskReview', { title: task.title }, `/tasks?task=${task.id}`);
      return;
    }
    if (review && step < review.agentKinds.length - 1) {
      task.reviewStep = step + 1;
      this.launchReview(task);
      return;
    }
    // All reviewers approved: push, open the pull request(s), clean up.
    task.reviewStep = undefined;
    try {
      const published = await this.publishReviewed(task, result.pullRequest);
      if (this.store.task(task.id) !== task || task.status !== 'running') return;
      task.status = 'done';
      task.attention = false;
      setNote(task, published.key, published.params);
      task.order = this.nextOrder(task.workspaceId, 'done');
      this.save(task);
      this.notifier.notify('task.done', 'notify.taskDone', { title: task.title }, `/tasks?task=${task.id}`);
      void this.schedule();
    } catch (err) {
      if (this.store.task(task.id) !== task || task.status !== 'running') return;
      const stages = this.stagesOrFail(task);
      if (!stages) return;
      task.stage = stages.length - 1;
      task.status = 'review';
      setNote(task, 'note.reviewPublishFailed', { error: (err as Error).message });
      task.order = this.nextOrder(task.workspaceId, 'review');
      this.save(task);
    }
  }

  /** After an approved review: commit + push the task branch, open a pull request per pushed repository, remove an own sandbox. */
  private async publishReviewed(task: Task, agentPullRequest?: string): Promise<{ key: MessageKey; params: Record<string, string> }> {
    const sandbox = task.sandboxId ? this.store.sandbox(task.sandboxId) : undefined;
    if (!sandbox || !task.branch) return { key: 'note.publishedNothing', params: {} };
    const workspace = this.store.workspace(task.workspaceId);
    const { pushed } = await this.files.publish(sandbox.id, `${task.handle ?? ''}: ${task.title}`.replace(/^: /, ''), task.branch);
    const body = [
      task.description,
      ...(task.reviews ?? []).map((r) => `**Review (${r.agentKind}):** ${r.summary ?? r.verdict}`),
      '',
      `_Created by CoCoon for task ${task.handle ?? task.id}._`,
    ]
      .filter((line, i) => line || i > 0)
      .join('\n\n');
    const prs: { repo: string; url: string }[] = [];
    for (const repo of pushed) {
      if (agentPullRequest && pushed.length === 1) {
        prs.push({ repo, url: agentPullRequest });
        continue;
      }
      const pr = await this.files.ensurePullRequest({
        sandboxId: sandbox.id,
        branch: task.branch,
        title: `${task.handle ? `${task.handle}: ` : ''}${task.title}`,
        body,
        base: workspace?.review?.baseBranch,
        repo,
      });
      if (pr) prs.push({ repo, url: pr.url });
    }
    task.pullRequests = prs;
    const own = sandbox.taskId === task.id;
    if (own) {
      this.stopAgent(task);
      await this.sandboxes.delete(sandbox.id);
      delete task.sandboxId;
    }
    if (!pushed.length) return { key: own ? 'note.publishedNothing' : 'note.reviewApprovedNothing', params: {} };
    if (!prs.length) return { key: own ? 'note.published' : 'note.reviewPushed', params: { branch: task.branch, repos: pushed.map((p) => p || '.').join(', ') } };
    return {
      key: own ? 'note.prOpenedRemoved' : 'note.prOpened',
      params: { branch: task.branch, urls: prs.map((p) => p.url).join(', ') },
    };
  }

  async reject(taskId: string, feedback: string): Promise<Task> {
    const task = this.record(taskId);
    if (task.status !== 'review' && task.status !== 'running') {
      throw new CocoonError('conflict', t('error.taskNotInReview', { title: task.title }));
    }
    // Your feedback replaces the automatic loops: a requirement check in progress is outdated, and the task waits for you again when the agent is done.
    this.invalidate(task.id);
    task.autoReview = undefined;
    if (task.reviewStep !== undefined) {
      // Feedback during the code review goes to the working agent, not the reviewer.
      if (task.status === 'running') this.stopAgent(task);
      task.reviewStep = undefined;
      task.stage = this.stages(task).length - 1;
      this.launch(task, feedback);
      return localizeTask(task, currentLanguage());
    }
    const agent = task.agentId ? this.store.agent(task.agentId) : undefined;
    if (agent && agent.status !== 'exited') {
      // The agent is still there: continue the conversation with the feedback.
      await this.agents.sendInput({ agentId: agent.id, text: feedback, submit: true });
      if (task.loopIteration !== undefined) this.restartLoopBudget(task);
      const run = task.runs.at(-1);
      if (run) {
        run.outcome = 'running';
        run.finishedAt = undefined;
      }
      task.status = 'running';
      task.attention = false;
      clearNote(task);
      this.save(task);
    } else {
      this.launch(task, feedback);
    }
    return localizeTask(task, currentLanguage());
  }

  /**
   * A failed task whose agent did finish its work after all (e.g. it exited with an error code at the very end, or the
   * failure was a server restart): moves it to review, so it can be approved – or sent back with feedback.
   */
  markFinished(taskId: string): Task {
    const task = this.record(taskId);
    if (task.status !== 'failed') throw new CocoonError('conflict', t('error.taskNotFailed', { title: task.title }));
    const run = task.runs.at(-1);
    if (run?.outcome === 'failed') run.outcome = 'finished';
    task.status = 'review';
    task.attention = false;
    task.reviewStep = undefined;
    task.autoReview = undefined;
    setNote(task, 'note.markedFinished');
    task.order = this.nextOrder(task.workspaceId, 'review');
    this.save(task);
    void this.schedule();
    return localizeTask(task, currentLanguage());
  }

  stop(taskId: string): Task {
    const task = this.record(taskId);
    this.stopAgent(task);
    task.reviewStep = undefined;
    task.status = 'backlog';
    task.stage = 0;
    task.fixRounds = 0;
    task.autoReview = undefined;
    task.attention = false;
    clearNote(task);
    task.order = this.nextOrder(task.workspaceId, 'backlog');
    this.save(task);
    void this.schedule();
    return localizeTask(task, currentLanguage());
  }

  /** An agent was replaced (agent.switch): a running task follows the new agent. */
  adoptAgent(previousAgentId: string, next: Agent): void {
    // A switched planner keeps planning the task.
    const planning = this.store.tasks().find((candidate) => candidate.planAgentId === previousAgentId);
    if (planning) {
      planning.planAgentId = next.id;
      this.save(planning);
      return;
    }
    const task = this.store.tasks().find((candidate) => candidate.agentId === previousAgentId && candidate.status === 'running');
    if (!task) {
      // A failed task continues with the agent that takes over its work.
      const failed = this.store.tasks().find((candidate) => candidate.agentId === previousAgentId && candidate.status === 'failed');
      if (failed) this.resume(failed, next.id, next.kind);
      return;
    }
    const run = task.runs.at(-1);
    if (run?.outcome === 'running') {
      run.outcome = 'stopped';
      run.finishedAt = new Date().toISOString();
    }
    task.agentId = next.id;
    task.runs.push({ stage: task.stage, stageName: next.kind, agentId: next.id, startedAt: new Date().toISOString(), outcome: 'running' });
    task.attention = false;
    this.save(task);
  }

  /** Workspace deletion: stop all agents of its tasks (the store removes the tasks). */
  stopWorkspace(workspaceId: string): void {
    for (const task of this.records(workspaceId)) this.stopAgent(task);
  }

  // ── planning ───────────────────────────────────────────────────────────────

  /**
   * Starts an agent that plans a backlog task with you, in the task's sandbox. It is the task's planAgentId, never its
   * agentId or a run, so the lifecycle does not follow it and the branch name stays open. Its plan is read after every turn.
   */
  plan({ taskId, agentKind, model, providers, contextWindow, maxOutputTokens }: MethodParams<'task.plan'>): Task {
    const task = this.record(taskId);
    if (task.status !== 'backlog') throw new CocoonError('conflict', t('error.taskNotBacklog', { title: task.title }));
    const planner = task.planAgentId ? this.store.agent(task.planAgentId) : undefined;
    // A live planner, or one that is still starting, is not started again.
    const starting = this.starting.has(task.id) && task.noteKey === 'note.planStarting';
    if ((planner && planner.status !== 'exited') || starting) return localizeTask(task, currentLanguage());
    const { agents, workflows } = this.settings.get();
    // A removed workflow must not make planning fail: then the workspace's default agent type plans.
    const kind = agentKind || task.agentKind || (task.workflowId && workflows[task.workflowId]?.stages[0]?.agentKind) || this.workspaces.get(task.workspaceId).defaultAgentKind;
    const profile = agents[kind];
    if (!profile) throw new CocoonError('bad_request', t('error.unknownAgentKind', { kind, available: Object.keys(agents).join(', ') }));
    if (this.shellLike(kind)) throw new CocoonError('bad_request', t('error.planShellAgent', { kind }));
    setNote(task, 'note.planStarting');
    this.save(task);

    // Joins the starts of launch(): a start while this one is in progress outdates it and waits for it (one sandbox, not two).
    const generation = this.invalidate(task.id);
    const outdated = () => this.generations.get(task.id) !== generation;
    const earlier = this.starting.get(task.id);
    const run = (async () => {
      await earlier;
      if (outdated()) return;
      try {
        const sandboxId = await this.ensureSandbox(task);
        if (outdated()) return;
        const workdir = this.store.sandbox(sandboxId)?.workdir ?? '/workspace';
        const dir = planDir(workdir, task.id);
        // Only the plan file goes: design files of earlier sessions stay.
        await this.sandboxes.sh(sandboxId, FRESH_RESULT_FILE_SCRIPT, { FILE: `${dir}/plan.json`, WORKDIR: workdir });
        if (outdated()) return;
        const stage: WorkflowStage = { name: 'Plan', agentKind: kind, prompt: `${DEFAULT_PLAN_PROMPT}\n${planInstructions(dir)}`, approval: false };
        const prompt = await this.renderPrompt(stage, task, sandboxId, undefined);
        const agent = await this.agents.spawn({
          sandboxId,
          kind,
          prompt,
          providers: providers ?? task.providers,
          model: (model ?? task.model) || undefined,
          contextWindow,
          maxOutputTokens,
          // shortcut: allow rule not verified against the toolbox claude version, without it claude just asks
          args: profileAdapter(profile) === 'claude-code' ? ['--settings', JSON.stringify({ permissions: { allow: [`Edit(/${dir}/**)`, `Write(/${dir}/**)`] } })] : undefined,
          // Planning pushes nothing: no GitHub token, even if the agent type normally has it (the task may be an untrusted issue).
          env: { GITHUB_TOKEN: '', GH_TOKEN: '', COCOON_PLAN_DIR: dir },
        });
        const current = this.store.task(task.id);
        if (!current || current.status !== 'backlog' || outdated()) {
          // Started, queued, deleted or planned again while starting.
          this.stopping.add(agent.id);
          await this.agents.kill(agent.id).catch(() => undefined);
          return;
        }
        current.planAgentId = agent.id;
        // A new session starts without the proposal of an earlier one (its plan.json was removed above).
        delete current.plan;
        clearNote(current);
        this.save(current);
      } catch (err) {
        const current = this.store.task(task.id);
        if (current?.status === 'backlog' && !outdated()) {
          setNote(current, 'note.planFailed', { error: (err as Error).message });
          this.save(current);
        }
      }
    })();
    this.starting.set(task.id, run);
    void run.finally(() => {
      if (this.starting.get(task.id) === run) this.starting.delete(task.id);
    });
    return localizeTask(task, currentLanguage());
  }

  /**
   * Makes the plan of the planning agent the task description and attaches its design files. They replace the files of an
   * earlier apply with the same name; user uploads are never replaced (a design gets another name instead).
   */
  async applyPlan(taskId: string): Promise<Task> {
    // Only in the backlog: a started task's agent already has the old description and files (task.plan stays when it starts).
    const planOf = (task: Task): string => {
      if (task.status !== 'backlog') throw new CocoonError('conflict', t('error.taskNotBacklog', { title: task.title }));
      if (!task.plan?.plan) throw new CocoonError('bad_request', t('error.taskNoPlan', { title: task.title }));
      return task.plan.plan;
    };
    const before = this.record(taskId);
    planOf(before);
    const files = await this.planFiles(before);
    // Checked again: the task may have been started, or its plan or attachments changed, while the files were read.
    const task = this.record(taskId);
    const plan = planOf(task);
    const attachments = task.attachments ?? [];
    const taken = attachments.filter((a) => !a.fromPlan).map((a) => a.name);
    const createdAt = new Date().toISOString();
    const designs = files.map(({ name, type, bytes }) => {
      const attachment: TaskAttachment = { id: newId('at'), name: attachmentName(name, type, taken), type, size: bytes.length, createdAt, fromPlan: true };
      taken.push(attachment.name);
      return { attachment, bytes };
    });
    // shortcut: matched by the final name, so a design once renamed around a user upload (screen-2.png) stays when it later gets its own name; match the source name if that bites.
    const replaced = attachments.filter((a) => a.fromPlan && designs.some((d) => d.attachment.name === a.name));
    const next = [...attachments.filter((a) => !replaced.includes(a)), ...designs.map((d) => d.attachment)];
    if (next.length > MAX_ATTACHMENTS) throw new CocoonError('bad_request', t('error.attachmentTooMany', { max: MAX_ATTACHMENTS }));
    for (const { attachment, bytes } of designs) this.store.putAttachment(task.id, attachment.id, bytes);
    task.attachments = next;
    task.description = plan;
    delete task.plan;
    this.save(task);
    // Saved first, like removeAttachment: a failure leaves an unused file behind, never an attachment without its file.
    for (const attachment of replaced) this.store.deleteAttachment(task.id, attachment.id);
    return localizeTask(task, currentLanguage());
  }

  /** The design files in the planning folder (isDesignFile, in the order files.list gives, like the UI); unreadable ones are left out. */
  private async planFiles(task: Task): Promise<{ name: string; type: AttachmentType; bytes: Buffer }[]> {
    const sandbox = task.sandboxId ? this.store.sandbox(task.sandboxId) : undefined;
    // Without its sandbox only the plan text is left.
    if (!sandbox) return [];
    if (sandbox.status === 'stopped') await this.sandboxes.start(sandbox.id);
    const dir = planDir(sandbox.workdir ?? '/workspace', task.id);
    const listing = await this.files.list(sandbox.id, dir).catch(async (err: unknown) => {
      // A missing folder holds no designs. Any other failure (sandbox broken or starting) refuses the apply: designs are never dropped silently.
      if (await this.sandboxes.sh(sandbox.id, '[ ! -e "$P" ]', { P: dir }).then(() => true, () => false)) return { entries: [] };
      throw err;
    });
    // Filtered before the limit, so stray or oversized files do not push designs out.
    const names = listing.entries.filter(isDesignFile).map((e) => e.name);
    if (names.length > MAX_ATTACHMENTS) throw new CocoonError('bad_request', t('error.attachmentTooMany', { max: MAX_ATTACHMENTS }));
    const files: { name: string; type: AttachmentType; bytes: Buffer }[] = [];
    for (const name of names) {
      // Read through sandboxes.sh as the agent's user: a symlink or a spoofed listing reaches nothing the agent cannot read anyway.
      const file = await this.files.read(sandbox.id, `${dir}/${name}`, MAX_ATTACHMENT_BYTES).catch(() => undefined);
      if (!file || file.truncated) continue;
      const bytes = Buffer.from(file.content, file.encoding);
      const type = detectAttachmentType(bytes, name);
      if (type) files.push({ name, type, bytes });
    }
    return files;
  }

  /** The planning agent finished a turn or exited: take over its plan file. An unreadable file keeps the previous plan. */
  private async readPlan(taskId: string, agent: Agent): Promise<void> {
    const workdir = this.store.sandbox(agent.sandboxId)?.workdir ?? '/workspace';
    const file = await this.files.read(agent.sandboxId, `${planDir(workdir, taskId)}/plan.json`, 256 * 1024).catch(() => undefined);
    // Planning ended or the task was deleted while the file was read.
    const task = this.store.task(taskId);
    if (!task || task.planAgentId !== agent.id) return;
    const plan = parsePlan(file && !file.truncated && file.encoding === 'utf8' ? file.content : '');
    if (plan.status === 'missing' && task.plan) return;
    // An applied plan is the description already, not a new proposal (plan.json stays in the sandbox).
    if (plan.status === 'ok' && plan.plan === task.description) {
      if (!task.plan) return;
      delete task.plan;
    } else task.plan = plan;
    this.save(task);
  }

  // ── engine ─────────────────────────────────────────────────────────────────

  startEngine(): void {
    this.paused = false;
    // Catch up with agents that changed (or tasks interrupted) while the server was down.
    for (const task of this.store.tasks()) {
      if (task.noteKey === 'note.planStarting') {
        // No planner start survives a restart.
        clearNote(task);
        this.save(task);
      }
      if (task.status !== 'running') continue;
      const agent = task.agentId ? this.store.agent(task.agentId) : undefined;
      const runActive = task.runs.at(-1)?.agentId === task.agentId && task.runs.at(-1)?.outcome === 'running';
      if (!agent || !runActive) this.fail(task, 'note.interrupted');
      else this.background(this.onAgentUpdated(agent), `following agent ${agent.id}`);
    }
    this.timer = setInterval(() => void this.schedule(), SCHEDULE_INTERVAL_MS);
    void this.schedule();
  }

  stopEngine(): void {
    this.paused = true;
    for (const id of this.generations.keys()) this.invalidate(id);
    clearInterval(this.timer);
  }

  /** Follows the current agent of a running task into the task lifecycle. */
  private async onAgentUpdated(agent: Agent): Promise<void> {
    // Whoever stopped the agent expects it to exit: forget that for good once it has, whatever the task does meanwhile.
    const wasStopped = agent.status === 'exited' && this.stopping.delete(agent.id);
    const planning = this.store.tasks().find((candidate) => candidate.planAgentId === agent.id);
    if (planning) {
      if (agent.status === 'done' || agent.status === 'exited') await this.readPlan(planning.id, agent);
      return;
    }
    const task = this.store.tasks().find((candidate) => candidate.agentId === agent.id && candidate.status === 'running') ?? this.revive(agent);
    if (!task || task.runs.at(-1)?.outcome !== 'running') return;

    const attention = agent.status === 'blocked';
    if (attention !== task.attention) {
      task.attention = attention;
      this.save(task);
    }

    if (agent.status === 'done' || (agent.status === 'exited' && agent.exitCode === 0)) {
      this.finishStage(task);
    } else if (agent.status === 'exited') {
      if (wasStopped) return;
      if (agent.exitCode === null) this.fail(task, 'note.agentGone');
      else this.fail(task, 'note.exitCode', { code: agent.exitCode });
    }
  }

  /**
   * The agent of a failed task is active again or finished after all (e.g. it was declared gone during a server restart,
   * or someone continued it in the cockpit): the task follows it again instead of staying failed.
   */
  private revive(agent: Agent): Task | undefined {
    const active = agent.status === 'working' || agent.status === 'blocked' || agent.status === 'done' || (agent.status === 'exited' && agent.exitCode === 0);
    if (!active) return undefined;
    const task = this.store.tasks().find((candidate) => candidate.agentId === agent.id && candidate.status === 'failed');
    const run = task?.runs.at(-1);
    if (!task || run?.agentId !== agent.id || run.outcome !== 'failed') return undefined;
    // Running again counts against the workspace's limit like any other start; at the limit the task stays failed.
    const workspace = this.store.workspace(task.workspaceId);
    const running = this.store.tasks().filter((other) => other.workspaceId === task.workspaceId && other.status === 'running').length;
    if (workspace?.autoRun && running >= workspace.maxParallel) return undefined;
    run.outcome = 'running';
    run.finishedAt = undefined;
    task.status = 'running';
    task.attention = false;
    clearNote(task);
    task.order = this.nextOrder(task.workspaceId, 'running');
    this.save(task);
    return task;
  }

  /** A failed task continues with another agent (agent.switch): running again, with a new run for that agent. */
  private resume(task: Task, agentId: string, stageName: string): void {
    task.agentId = agentId;
    task.runs.push({ stage: task.stage, stageName, agentId, startedAt: new Date().toISOString(), outcome: 'running' });
    task.status = 'running';
    task.attention = false;
    clearNote(task);
    task.order = this.nextOrder(task.workspaceId, 'running');
    this.save(task);
  }

  private finishStage(task: Task): void {
    const run = task.runs.at(-1);
    if (run) {
      run.outcome = 'finished';
      run.finishedAt = new Date().toISOString();
    }
    if (task.reviewStep !== undefined) return this.background(this.finishReview(task), `finishing the review of task ${task.id}`);
    const stages = this.stagesOrFail(task);
    if (!stages) return;
    const loop = stages[task.stage]?.loop;
    if (loop) return this.background(this.checkLoop(task, loop), `checking the requirement of task ${task.id}`);
    this.advance(task, stages);
  }

  /** The stage is done (and its requirement met, if it has one): next stage, automatic review, or waiting for you. */
  private advance(task: Task, stages: WorkflowStage[]): void {
    const stage = stages[task.stage];
    const last = task.stage >= stages.length - 1;
    if (!last && stage && !stage.approval) {
      task.stage += 1;
      this.launch(task);
      return;
    }
    if (last && task.autoReview) {
      // Review-fix loop: the working agent fixed the findings, so the review runs again without waiting for you.
      task.autoReview = undefined;
      if (this.reviewConfig(task)) {
        task.reviewStep = 0;
        task.reviews = [];
        return this.launchReview(task);
      }
    }
    if (task.scheduleId && last) return this.background(this.finishScheduledRun(task), `finishing scheduled task ${task.id}`);
    task.status = 'review';
    task.attention = false;
    clearNote(task);
    task.order = this.nextOrder(task.workspaceId, 'review');
    this.save(task);
    this.notifier.notify('task.review', 'notify.taskReview', { title: task.title }, `/tasks?task=${task.id}`);
  }

  // ── scheduled runs ─────────────────────────────────────────────────────────

  /** Where the agent of a scheduled run writes its report (excluded from every repository, like review verdicts). */
  private reportFile(task: Task): string {
    const workdir = (task.sandboxId && this.store.sandbox(task.sandboxId)?.workdir) || '/workspace';
    return `${workdir}/.cocoon/report/${task.id}.json`;
  }

  /**
   * The last stage of a scheduled run is finished: read the report. "ok" with autoClose closes the run (no review, the
   * sandbox created for it is removed); anything else waits for your review like a normal task.
   */
  private async finishScheduledRun(task: Task): Promise<void> {
    const raw = task.sandboxId ? await this.sandboxes.sh(task.sandboxId, 'cat "$FILE" 2>/dev/null || true', { FILE: this.reportFile(task) }).catch(() => '') : '';
    const current = this.store.task(task.id);
    if (!current || current.status !== 'running') return;
    current.report = parseReport(raw);
    current.attention = false;
    const schedule = current.scheduleId ? this.store.schedule(current.scheduleId) : undefined;
    const summary = current.report.summary ?? '';
    if (schedule?.autoClose && current.report.status === 'ok') {
      this.stopTaskAgents(current);
      const sandbox = current.sandboxId ? this.store.sandbox(current.sandboxId) : undefined;
      if (sandbox?.taskId === current.id) {
        await this.sandboxes.delete(sandbox.id).catch((err) => this.log(`removing sandbox ${sandbox.id} failed`, err));
        delete current.sandboxId;
      }
      current.status = 'done';
      setNote(current, 'note.scheduledOk', { summary });
      current.order = this.nextOrder(current.workspaceId, 'done');
      this.save(current);
      this.notifier.notify('task.done', 'notify.taskDone', { title: current.title }, `/tasks?task=${current.id}`);
      void this.schedule();
      return;
    }
    current.status = 'review';
    if (current.report.status === 'missing') setNote(current, 'note.scheduledNoReport');
    else setNote(current, 'note.scheduledActionNeeded', { summary });
    current.order = this.nextOrder(current.workspaceId, 'review');
    this.save(current);
    this.notifier.notify('task.review', 'notify.scheduledReview', { title: current.title, summary }, `/tasks?task=${current.id}`);
  }

  // ── iteration loop ─────────────────────────────────────────────────────────

  /** Loop bookkeeping when a stage starts: the first iteration starts the clock, a stage without a loop carries no loop state. */
  private trackLoop(task: Task, loop: StageLoop | undefined, iteration: number): void {
    if (!loop) {
      task.loopIteration = undefined;
      task.loopStartedAt = undefined;
      task.loopLastFailure = undefined;
      return;
    }
    task.loopIteration = iteration;
    if (iteration === 1) {
      task.loopStartedAt = new Date().toISOString();
      task.loopLastFailure = undefined;
    }
  }

  /** Your feedback gives the loop a fresh budget (iterations, time, stuck detection). */
  private restartLoopBudget(task: Task): void {
    task.loopIteration = 1;
    task.loopStartedAt = new Date().toISOString();
    task.loopLastFailure = undefined;
  }

  /**
   * The agent of a looping stage says it is done: run the requirement in the sandbox. Met → the workflow goes on. Not met →
   * another iteration with the output as feedback, unless a limit is hit (iterations, time) or the check fails with exactly
   * the same output as the last time (no progress); then the task waits for you in review.
   */
  private async checkLoop(snapshot: Task, loop: StageLoop): Promise<void> {
    const generation = this.generations.get(snapshot.id);
    const agentId = snapshot.agentId;
    const iteration = snapshot.loopIteration ?? 1;
    // Stopped, rejected, deleted or taken over by another agent while the check ran: that decision wins.
    const current = (): Task | undefined => {
      const task = this.store.task(snapshot.id);
      return task && task.status === 'running' && task.agentId === agentId && task.runs.at(-1)?.outcome === 'finished' && this.generations.get(task.id) === generation ? task : undefined;
    };

    setNote(snapshot, 'note.loopChecking', { n: iteration, max: loop.maxIterations });
    this.save(snapshot);
    let result: { exitCode: number; output: string };
    try {
      if (!snapshot.sandboxId) throw new Error(t('note.loopNoSandbox'));
      if (this.store.sandbox(snapshot.sandboxId)?.status === 'stopped') await this.sandboxes.start(snapshot.sandboxId);
      result = await this.agents.runCheck(snapshot.sandboxId, loop.requirement, LOOP_CHECK_SECONDS);
    } catch (err) {
      const task = current();
      if (task) this.stopLoop(task, 'note.loopCheckError', { error: (err as Error).message });
      return;
    }
    const task = current();
    if (!task) return;

    if (result.exitCode === 0) {
      task.loopLastFailure = undefined;
      clearNote(task);
      this.save(task);
      const stages = this.stagesOrFail(task);
      if (stages) this.advance(task, stages);
      return;
    }

    const output = result.exitCode === 124 ? `${result.output}\n(stopped after ${LOOP_CHECK_SECONDS} seconds)` : result.output;
    const failure = createHash('sha1').update(output).digest('hex');
    const params = { iterations: iteration, output: summarize(output) };
    const minutes = (Date.now() - Date.parse(task.loopStartedAt ?? new Date().toISOString())) / 60_000;
    if (iteration >= loop.maxIterations) return this.stopLoop(task, 'note.loopExhausted', params);
    if (loop.maxMinutes && minutes >= loop.maxMinutes) return this.stopLoop(task, 'note.loopTimeout', { ...params, minutes: loop.maxMinutes });
    if (task.loopLastFailure === failure) return this.stopLoop(task, 'note.loopStuck', params);

    task.loopLastFailure = failure;
    const feedback = loopFeedback(loop, output, iteration + 1);
    if (loop.mode === 'continue' && (await this.continueAgent(task, feedback, iteration + 1, loop, generation))) return;
    // Fresh iteration (or the agent is gone): a new agent in the same sandbox gets the output.
    const latest = current();
    if (latest) this.launch(latest, feedback, iteration + 1);
  }

  /** "continue" mode: the finished agent gets the output and works on. False when it cannot (gone), so a new agent is started. */
  private async continueAgent(task: Task, feedback: string, iteration: number, loop: StageLoop, generation: number | undefined): Promise<boolean> {
    const agent = task.agentId ? this.store.agent(task.agentId) : undefined;
    if (!agent || agent.status === 'exited') return false;
    try {
      await this.agents.sendInput({ agentId: agent.id, text: feedback, submit: true });
    } catch {
      return false;
    }
    // Stopped or rejected while the input was sent: that decision wins, the agent is no longer ours to continue.
    const current = this.store.task(task.id);
    if (!current || current.status !== 'running' || this.generations.get(task.id) !== generation) return true;
    const run = current.runs.at(-1);
    if (run) {
      run.outcome = 'running';
      run.finishedAt = undefined;
    }
    current.loopIteration = iteration;
    current.loopLastFailure = task.loopLastFailure;
    setNote(current, 'note.loopIteration', { n: iteration, max: loop.maxIterations });
    this.save(current);
    return true;
  }

  /** The loop ends without the requirement being met: the task waits for you in review, with the last output. */
  private stopLoop(task: Task, key: MessageKey, params: Record<string, string | number>): void {
    task.status = 'review';
    task.attention = false;
    task.loopLastFailure = undefined;
    setNote(task, key, params);
    task.order = this.nextOrder(task.workspaceId, 'review');
    this.save(task);
    this.notifier.notify('task.review', 'notify.loopStopped', { title: task.title, reason: t(key, params, this.settings.get().general.language) }, `/tasks?task=${task.id}`);
    void this.schedule();
  }

  private fail(task: Task, key: MessageKey, params: Record<string, string | number> = {}): void {
    const run = task.runs.at(-1);
    if (run?.outcome === 'running') {
      run.outcome = 'failed';
      run.finishedAt = new Date().toISOString();
    }
    task.status = 'failed';
    task.attention = false;
    task.reviewStep = undefined;
    setNote(task, key, params);
    task.order = this.nextOrder(task.workspaceId, 'failed');
    this.save(task);
    const lang = this.settings.get().general.language;
    this.notifier.notify('task.failed', 'notify.taskFailed', { title: task.title, note: t(key, params, lang) }, `/tasks?task=${task.id}`);
    void this.schedule();
  }

  /** Marks the task running right away and does the slow part (sandbox, agent) in the background. */
  private launch(task: Task, feedback?: string, iteration = 1): void {
    const stage = this.stages(task)[task.stage];
    if (!stage) throw new CocoonError('bad_request', t('error.unknownWorkflow', { id: task.workflowId ?? '' }));
    this.trackLoop(task, stage.loop, iteration);
    const lang = currentLanguage();
    task.status = 'running';
    task.attention = false;
    if (task.sandboxId) setNote(task, 'note.startingStage', { stage: localize(stage.name, lang) ?? '' });
    else setNote(task, 'note.preparingSandbox');
    task.order = this.nextOrder(task.workspaceId, 'running');
    this.save(task);

    // A stop (or another start) while this one is in progress makes it outdated: after every await it checks that it is
    // still the latest. A start that follows a stop waits for the earlier one, so they share one sandbox instead of two.
    const generation = this.invalidate(task.id);
    const outdated = () => this.generations.get(task.id) !== generation;
    const earlier = this.starting.get(task.id);
    const run = (async () => {
      await earlier;
      if (outdated()) return;
      try {
        const previousAgentId = task.runs.at(-1)?.agentId;
        const sandboxId = await this.ensureSandbox(task);
        if (outdated()) return;
        let prompt = await this.renderPrompt(stage, task, sandboxId, previousAgentId, feedback);
        if (stage.loop && !this.shellLike(stage.agentKind)) prompt += `\n\n${loopInstructions(stage.loop, iteration)}`;
        let env: Record<string, string> | undefined;
        if (task.scheduleId && task.stage === this.stages(task).length - 1) {
          // The last agent of a scheduled run leaves a report (read in finishScheduledRun). Shell agents run the prompt
          // as a command, so they only get the path – a command can write the report itself.
          const file = this.reportFile({ ...task, sandboxId });
          await this.sandboxes.sh(sandboxId, FRESH_RESULT_FILE_SCRIPT, { FILE: file, WORKDIR: this.store.sandbox(sandboxId)?.workdir ?? '/workspace' });
          if (outdated()) return;
          env = { COCOON_REPORT_FILE: file };
          if (!this.shellLike(stage.agentKind)) prompt += `\n${reportInstructions(file)}`;
        }
        const agent = await this.agents.spawn({
          sandboxId,
          kind: stage.agentKind,
          prompt,
          providers: task.providers,
          model: task.model,
          env,
        });
        const current = this.store.task(task.id);
        if (!current || current.status !== 'running' || outdated()) {
          // Stopped, deleted or started again while starting.
          this.stopping.add(agent.id);
          await this.agents.kill(agent.id).catch(() => undefined);
          return;
        }
        current.agentId = agent.id;
        if (stage.loop) setNote(current, 'note.loopIteration', { n: iteration, max: stage.loop.maxIterations });
        else clearNote(current);
        current.runs.push({
          stage: current.stage,
          stageName: localize(stage.name, lang) ?? '',
          agentId: agent.id,
          startedAt: new Date().toISOString(),
          outcome: 'running',
        });
        this.save(current);
      } catch (err) {
        const current = this.store.task(task.id);
        if (current?.status === 'running' && !outdated()) this.fail(current, 'note.failed', { error: (err as Error).message });
      }
    })();
    this.starting.set(task.id, run);
    void run.finally(() => {
      if (this.starting.get(task.id) === run) this.starting.delete(task.id);
    });
  }

  /** Sandbox for the task: its own, the workspace's shared one, or a fresh one (repo/network from the workspace). */
  private async ensureSandbox(task: Task): Promise<string> {
    const workspace = this.workspaces.get(task.workspaceId);
    const usable = async (id: string | undefined) => {
      const record = id ? this.store.sandbox(id) : undefined;
      if (!record || record.status === 'error' || record.status === 'missing' || record.status === 'creating') return undefined;
      if (record.status === 'stopped') await this.sandboxes.start(record.id);
      return record.id;
    };

    const own = await usable(task.sandboxId);
    if (own) return own;
    if (workspace.sandboxMode === 'shared') {
      // The shared sandbox, else one that already exists in the workspace (running first), else a new one.
      const existing = this.store
        .sandboxes()
        .filter((s) => s.workspaceId === workspace.id && !s.taskId && (s.status === 'running' || s.status === 'stopped'))
        .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || b.createdAt.localeCompare(a.createdAt));
      const shared = (await usable(workspace.sharedSandboxId)) ?? (await usable(existing[0]?.id));
      if (shared) {
        if (shared !== workspace.sharedSandboxId) this.workspaces.update({ workspaceId: workspace.id, sharedSandboxId: shared });
        return this.assignSandbox(task, shared);
      }
      const created = await this.createSandbox(workspace, `${slug(workspace.name)}-shared`);
      this.workspaces.update({ workspaceId: workspace.id, sharedSandboxId: created });
      return this.assignSandbox(task, created);
    }
    const created = await this.createSandbox(workspace, slug(task.title), task.id);
    // A sandbox for this task alone works on the task branch from the start.
    if (task.branch) await this.files.checkoutBranch(created, task.branch).catch((err) => this.log(`checking out ${task.branch} failed`, err));
    return this.assignSandbox(task, created);
  }

  private async createSandbox(workspace: Workspace, baseName: string, taskId?: string): Promise<string> {
    const sandbox = await this.sandboxes.create(
      {
        name: `${baseName}-${Math.random().toString(16).slice(2, 6)}`,
        workspaceId: workspace.id,
        ...(workspace.repos?.length ? { repos: workspace.repos } : { repo: workspace.repo }),
        network: workspace.network,
      },
      { taskId },
    );
    return sandbox.id;
  }

  private assignSandbox(task: Task, sandboxId: string): string {
    const current = this.store.task(task.id);
    if (current) {
      current.sandboxId = sandboxId;
      // A planner start keeps its note until the planner is there (task.plan tells a start in progress by it).
      if (current.noteKey !== 'note.planStarting') clearNote(current);
      this.save(current);
    }
    task.sandboxId = sandboxId;
    return sandboxId;
  }

  private async renderPrompt(stage: WorkflowStage, task: Task, sandboxId: string, previousAgentId: string | undefined, feedback?: string): Promise<string> {
    const needs = (name: string) => stage.prompt.includes(`{{${name}}}`);
    const previous = needs('previous.output') && previousAgentId ? await this.agents.read(previousAgentId, PREVIOUS_OUTPUT_LINES).catch(() => '') : '';
    const diff = needs('diff') ? await this.files.diff(sandboxId).then((d) => d.files.join(', ') || '—').catch(() => '—') : '';
    const values: Record<string, string> = {
      'task': task.description ? `${task.title}\n\n${task.description}` : task.title,
      'task.title': task.title,
      'task.description': task.description,
      'previous.output': previous.trim(),
      'diff': diff,
      'feedback': feedback ? `\n\nReview feedback:\n${feedback}` : '',
      'task.key': task.handle ?? task.title,
      'task.branch': task.branch ?? '',
    };
    let prompt = stage.prompt.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, name: string) => values[name] ?? match);
    // Feedback must reach the agent even if the template has no {{feedback}} placeholder.
    if (feedback && !needs('feedback')) prompt += values.feedback;
    // Shell agents run the prompt as a command: no images for them.
    if (!this.shellLike(stage.agentKind)) {
      const note = await this.provideAttachments(task, sandboxId);
      if (note) prompt += `\n\n${note}`;
    }
    return prompt;
  }

  /** Starts queued tasks whose dependencies are done, up to each auto-run workspace's maxParallel. */
  private async schedule(): Promise<void> {
    // Not only for concurrent runs: fail() below asks for a new run, which must not start the tasks of this loop twice.
    if (this.paused || this.scheduling) return;
    this.scheduling = true;
    try {
      for (const workspace of this.workspaces.list()) {
        if (!workspace.autoRun) continue;
        const tasks = this.records(workspace.id);
        let capacity = workspace.maxParallel - tasks.filter((task) => task.status === 'running').length;
        const ready = tasks
          .filter((task) => task.status === 'queued')
          .filter((task) => task.dependsOn.every((id) => this.store.task(id)?.status === 'done' || !this.store.task(id)))
          .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.order - b.order);
        for (const task of ready) {
          if (capacity <= 0) break;
          try {
            this.launch(task);
            capacity -= 1;
          } catch (err) {
            this.fail(task, 'note.failed', { error: (err as Error).message });
          }
        }
      }
    } catch (err) {
      this.log('task scheduling failed', err);
    } finally {
      this.scheduling = false;
    }
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  /** The stages of a task's workflow; a task whose workflow was removed meanwhile fails (lifecycle paths must not throw). */
  private stagesOrFail(task: Task): WorkflowStage[] | undefined {
    try {
      return this.stages(task);
    } catch (err) {
      if (!(err instanceof CocoonError)) throw err;
      this.fail(task, 'note.workflowGone', { id: task.workflowId ?? '' });
      return undefined;
    }
  }

  /** Runs a lifecycle step nobody awaits: an error is logged instead of becoming an unhandled rejection that ends the process. */
  private background(work: Promise<void>, what: string): void {
    work.catch((err) => this.log(`${what} failed`, err));
  }

  /** Refuses settings that drop a workflow queued, running or review tasks, or schedules, still use. */
  assertWorkflowsUnused(workflows: Settings['workflows']): void {
    const users = new Map<string, string[]>();
    const use = (workflowId: string | undefined, label: string) => {
      if (workflowId && !workflows[workflowId]) users.set(workflowId, [...(users.get(workflowId) ?? []), label]);
    };
    for (const task of this.store.tasks()) if (task.status === 'queued' || task.status === 'running' || task.status === 'review') use(task.workflowId, task.title);
    for (const schedule of this.store.schedules()) use(schedule.workflowId, schedule.name);
    const [first] = users;
    if (first) throw new CocoonError('conflict', t('error.workflowInUse', { id: first[0], users: first[1].join(', ') }));
  }

  private stages(task: Task): WorkflowStage[] {
    if (task.workflowId) {
      const workflow = this.settings.get().workflows[task.workflowId];
      if (!workflow) throw new CocoonError('bad_request', t('error.unknownWorkflow', { id: task.workflowId }));
      return workflow.stages;
    }
    const kind = task.agentKind ?? this.workspaces.get(task.workspaceId).defaultAgentKind;
    const profile = this.settings.get().agents[kind];
    const label = localize(profile?.label, currentLanguage()) ?? kind;
    // Shell-like agents execute what they get: only send the description (the command), not the title.
    const prompt = this.shellLike(kind) ? (task.description ? '{{task.description}}' : '{{task.title}}') : '{{task}}{{feedback}}';
    return [{ name: label, agentKind: kind, prompt, approval: false }];
  }

  /** Shell-like agents execute what they get, so they get no extra instructions. */
  private shellLike(kind: string): boolean {
    const profile = this.settings.get().agents[kind];
    return profile?.promptMode === 'input' && !profile.hooks;
  }

  private validate(workspace: Workspace, params: { workflowId?: string | null; dependsOn?: string[]; taskId?: string }): void {
    if (params.workflowId && !this.settings.get().workflows[params.workflowId]) {
      throw new CocoonError('bad_request', t('error.unknownWorkflow', { id: params.workflowId }));
    }
    for (const id of params.dependsOn ?? []) {
      if (id === params.taskId || this.store.task(id)?.workspaceId !== workspace.id) {
        throw new CocoonError('bad_request', t('error.unknownDependency', { id }));
      }
    }
    // A cycle (A waits for B, B waits for A, …) would keep all its tasks queued forever.
    if (params.taskId) {
      const seen = new Set<string>();
      const pending = [...(params.dependsOn ?? [])];
      for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
        if (id === params.taskId) throw new CocoonError('bad_request', t('error.taskDependencyCycle'));
        if (seen.has(id)) continue;
        seen.add(id);
        pending.push(...(this.store.task(id)?.dependsOn ?? []));
      }
    }
  }

  private stopAgent(task: Task): void {
    this.invalidate(task.id);
    const run = task.runs.at(-1);
    if (run?.outcome === 'running') {
      run.outcome = 'stopped';
      run.finishedAt = new Date().toISOString();
    }
    // Starting, queueing, deleting or moving a task also ends its planning.
    for (const id of [task.agentId, task.planAgentId]) {
      const agent = id ? this.store.agent(id) : undefined;
      if (agent && agent.status !== 'exited') {
        this.stopping.add(agent.id);
        void this.agents.kill(agent.id).catch((err) => this.log(`stopping agent ${agent.id} failed`, err));
      }
    }
    delete task.planAgentId;
    // A planner start that is cut short leaves no "starting" note behind.
    if (task.noteKey === 'note.planStarting') clearNote(task);
  }

  /** Outdates the background starts of the task that are still in progress; returns the new generation. */
  private invalidate(taskId: string): number {
    const next = (this.generations.get(taskId) ?? 0) + 1;
    this.generations.set(taskId, next);
    return next;
  }

  /** The task is finished and confirmed: no agent of any of its stages keeps running. */
  private stopTaskAgents(task: Task): void {
    for (const id of new Set([...task.runs.map((run) => run.agentId), ...(task.agentId ? [task.agentId] : [])])) {
      const agent = this.store.agent(id);
      if (!agent || agent.status === 'exited') continue;
      this.stopping.add(id);
      void this.agents.kill(id).catch((err) => this.log(`stopping agent ${id} failed`, err));
    }
  }

  private nextOrder(workspaceId: string, status: TaskStatus): number {
    const orders = this.store.tasks().filter((task) => task.workspaceId === workspaceId && task.status === status).map((task) => task.order);
    return orders.length ? Math.max(...orders) + 1 : 0;
  }

  private save(task: Task): void {
    const named = withHandle(task, this.store.workspace(task.workspaceId)?.key);
    task.handle = named.handle;
    task.branch = named.branch;
    task.updatedAt = new Date().toISOString();
    this.store.putTask(task);
    this.bus.publish({ type: 'task.updated', task: { ...task, runs: [...task.runs] } });
    // A finished task needs its images in the sandbox no longer (a restart copies them again).
    if (task.status === 'done' && task.attachments?.length) this.dropSandboxAttachments(task);
  }
}

/** Removes an old result file and keeps .cocoon/ out of every repository of the workspace folder ($FILE, $WORKDIR). */
const EXCLUDE_COCOON_SCRIPT = `for d in "$WORKDIR" "$WORKDIR"/*/; do
  [ -d "$d/.git" ] || continue
  grep -qxF '/.cocoon/' "$d/.git/info/exclude" 2>/dev/null || echo '/.cocoon/' >> "$d/.git/info/exclude"
done`;
const FRESH_RESULT_FILE_SCRIPT = `mkdir -p "$(dirname "$FILE")" && rm -f "$FILE"
${EXCLUDE_COCOON_SCRIPT}`;

/** Where the planning agent of a task keeps its plan; .cocoon/ is excluded from every repository. */
const planDir = (workdir: string, taskId: string) => `${workdir}/.cocoon/plan/${taskId}`;

/** Image type by its first bytes (never by name or declared type, so the agent gets what the extension says). */
export function detectImageType(bytes: Buffer): keyof typeof ATTACHMENT_TYPES | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const head = bytes.subarray(0, 12).toString('latin1');
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

/** SVG, HTML and Markdown come as text; the name says which. */
const TEXT_TYPES = new Set<AttachmentType>(['image/svg+xml', 'text/html', 'text/markdown']);

/** Raster images by their first bytes (whatever the name says), SVG, HTML and Markdown by the name if the content is UTF-8. */
export function detectAttachmentType(bytes: Buffer, name: string): AttachmentType | undefined {
  const named = attachmentTypeOf(name);
  return detectImageType(bytes) ?? (named && TEXT_TYPES.has(named) && isUtf8(bytes) ? named : undefined);
}

/** Safe, unique file name with the extension of the type, e.g. "Bildschirmfoto 2026-11-13.PNG" → "Bildschirmfoto-2026-11-13.png". */
export function attachmentName(name: string, type: keyof typeof ATTACHMENT_TYPES, taken: string[]): string {
  const ext = ATTACHMENT_TYPES[type];
  const base =
    (name.split(/[/\\]/).pop() ?? '')
      .replace(/\.[a-z0-9]{1,5}$/i, '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\w.-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 80) || 'image';
  let candidate = `${base}.${ext}`;
  for (let n = 2; taken.includes(candidate); n++) candidate = `${base}-${n}.${ext}`;
  return candidate;
}

function attachmentInstructions(paths: string[]): string {
  return `Files attached to this task: images, UI mockups (.html), technical designs (.md). Read each before you start, e.g. with your tool for reading files or viewing images:\n${paths.map((p) => `- ${p}`).join('\n')}`;
}

/** Sandbox-name-safe slug, e.g. "Fix login bug!" → "fix-login-bug". */
function slug(text: string): string {
  const base = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);
  return base || 'task';
}

function setNote(task: Task, key: MessageKey, params: Record<string, string | number> = {}): void {
  task.noteKey = key;
  task.noteParams = params;
  task.note = t(key, params);
}

function clearNote(task: Task): void {
  task.note = undefined;
  task.noteKey = undefined;
  task.noteParams = undefined;
}

/** Renders the task note in the given language. */
export function localizeTask(task: Task, lang: Language): Task {
  const note = task.noteKey && isMessageKey(task.noteKey) ? t(task.noteKey, task.noteParams, lang) : task.note;
  // Tasks saved before attachments/reviews/pull requests existed have no such fields.
  return { ...task, runs: [...task.runs], attachments: task.attachments ?? [], reviews: task.reviews ?? [], fixRounds: task.fixRounds ?? 0, pullRequests: task.pullRequests ?? [], note };
}


/** The last lines of a command's output, capped, for the agent. */
function tail(output: string): string {
  const lines = output.trimEnd().split('\n').slice(-LOOP_FEEDBACK_LINES).join('\n');
  return lines.length > LOOP_FEEDBACK_CHARS ? lines.slice(-LOOP_FEEDBACK_CHARS) : lines;
}

/** One short line for the task note and notifications. */
function summarize(output: string): string {
  const flat = output.trim().split('\n').slice(-6).join(' ⏎ ');
  return flat.length > LOOP_NOTE_CHARS ? `…${flat.slice(-LOOP_NOTE_CHARS)}` : flat;
}

/** What the agent of a looping stage is told up front: how it is judged and how many tries there are. */
function loopInstructions(loop: StageLoop, iteration: number): string {
  return [
    `Done criterion: when you finish, CoCoon runs \`${loop.requirement}\` in the workspace folder. Exit code 0 means you are done.`,
    `Run it yourself before you finish. If it fails, you get another iteration with its output (this is iteration ${iteration} of at most ${loop.maxIterations}).`,
  ].join('\n');
}

/** What the agent gets after a failed check. */
function loopFeedback(loop: StageLoop, output: string, nextIteration: number): string {
  return [
    `The requirement is not met yet: \`${loop.requirement}\` failed (next iteration: ${nextIteration} of at most ${loop.maxIterations}). Its output (last lines):`,
    '```',
    tail(output) || '(no output)',
    '```',
    `Fix the cause and run \`${loop.requirement}\` again yourself before you finish.`,
  ].join('\n');
}

/** What the working agent gets when the review-fix loop sends the review findings back to it. */
function fixFeedback(result: ReviewResult): string {
  return [
    `The code review (${result.agentKind}) requested changes:`,
    result.summary?.trim() || '(no details given – check the changes with `git diff cocoon-baseline`)',
    '',
    'Fix these findings and commit your changes. When you are done, the review runs again automatically.',
  ].join('\n');
}

/** What a review agent has to do at the end: the verdict file, and pushing + the pull request when it may. */
function reviewResultInstructions(file: string, publish: boolean, task: Task, baseBranch: string | undefined): string {
  const base = baseBranch || "the repository's default branch";
  const lines = [
    'Commit the fixes you make yourself: `git add -A && git commit -m "Review fixes: <short summary>"` (in each repository folder you changed).',
    'When you are done, write your result as JSON to ' + file + ' (create the folder if needed; it is excluded from git):',
    '{"verdict": "approved" or "changes_requested", "summary": "a few sentences: what you checked, what you fixed, what still needs to change"}',
    'Use "changes_requested" if anything important is still wrong that you did not fix yourself.',
  ];
  if (publish) {
    lines.push(
      `If your verdict is "approved": commit all changes, push them with \`git push origin HEAD:${task.branch}\` and open a pull request from ${task.branch} into ${base}. ` +
        'Use the GitHub API with the token in $GITHUB_TOKEN (or `gh` if it is installed). Title: "' + `${task.handle ?? ''}: ${task.title}`.replace(/^: /, '') + '". ' +
        'Add the URL of the pull request to the JSON as "pullRequest". With several repositories, do it for each one that changed.',
    );
  } else {
    lines.push('Do not push and do not open a pull request – CoCoon does that after the review.');
  }
  return lines.join('\n');
}

/** Verdict JSON of a review agent; anything unreadable counts as "missing". */
export function parseVerdict(raw: string, agentId: string, agentKind: string): ReviewResult & { pullRequest?: string } {
  const at = new Date().toISOString();
  try {
    const json = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) as { verdict?: unknown; summary?: unknown; pullRequest?: unknown };
    const verdict = json.verdict === 'approved' || json.verdict === 'changes_requested' ? json.verdict : 'missing';
    const summary = typeof json.summary === 'string' ? json.summary.slice(0, 4000) : undefined;
    const pullRequest = typeof json.pullRequest === 'string' && /^https:\/\//.test(json.pullRequest) ? json.pullRequest : undefined;
    return { agentId, agentKind, verdict, summary, at, ...(pullRequest ? { pullRequest } : {}) };
  } catch {
    return { agentId, agentKind, verdict: 'missing', at };
  }
}
