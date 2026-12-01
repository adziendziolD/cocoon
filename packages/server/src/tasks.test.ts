import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_ATTACHMENTS, type Agent, type AgentStatus } from '@cocoon/protocol';
import { ActivityLog } from './activity.ts';
import type { AgentManager } from './agents/manager.ts';
import { EventBus } from './events.ts';
import type { Notifier } from './notifications.ts';
import type { SandboxManager } from './sandbox/manager.ts';
import type { WorkspaceService as FilesService } from './sandbox/workspace.ts';
import { SettingsService } from './settings.ts';
import { Store, type SandboxRecord } from './store.ts';
import { attachmentName, detectAttachmentType, detectImageType, TaskService } from './tasks.ts';
import { WorkspaceService } from './workspaces.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cocoon-tasks-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** TaskService with fake sandboxes (no repository, so approving needs no push) and fake agents. */
function engine() {
  const store = new Store(dir);
  const bus = new EventBus();
  const activity = new ActivityLog(bus);
  const settings = new SettingsService(store, bus, undefined);
  const workspaces = new WorkspaceService(store, bus, activity);
  const ws = workspaces.create({ name: 'Shop' });
  let agentNo = 0;
  let sandboxNo = 0;
  const killed: string[] = [];
  // Tests can hold back spawning an agent and reading a result file to provoke the races of slow starts.
  let spawnGate: Promise<void> = Promise.resolve();
  let shGate: Promise<void> = Promise.resolve();
  let checkGate: Promise<void> = Promise.resolve();
  let createGate: Promise<void> = Promise.resolve();
  // Loop tests: results of the requirement check (first in, first out; default = met), and what the agents were sent.
  const checkResults: ({ exitCode: number; output: string } | Error)[] = [];
  const checked: string[] = [];
  const spawned: { id: string; kind: string; prompt?: string; model?: string; contextWindow?: number; args?: string[]; env?: Record<string, string> }[] = [];
  const sent: string[] = [];
  // What shell commands in the sandbox print: the verdict file of a review agent in the review tests.
  let shOutput = '';
  // The plan file of a planning agent (undefined: there is none).
  let planFile: string | undefined;
  let planRead = { truncated: false, encoding: 'utf8' };
  const writePlan = (content: string | undefined, read: { truncated?: boolean; encoding?: string } = {}) => {
    planFile = content;
    planRead = { truncated: false, encoding: 'utf8', ...read };
  };
  // Further files in the sandbox by path (the planner's designs), as files.list and files.read see them.
  const sandboxFiles = new Map<string, { content: string; encoding?: 'utf8' | 'base64'; truncated?: boolean; type?: string }>();
  // Set to make files.list or sandboxes.sh fail (a broken sandbox, a missing folder).
  const faults: { list?: Error; sh?: Error } = {};
  const hold = (which: 'spawn' | 'sh' | 'check' | 'create') => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    if (which === 'spawn') spawnGate = gate;
    else if (which === 'check') checkGate = gate;
    else if (which === 'create') createGate = gate;
    else shGate = gate;
    return release;
  };
  const sandboxes = {
    create: async (_p: unknown, opts: { taskId?: string }) => {
      await createGate;
      const record = { id: `sb_${++sandboxNo}`, name: 'x', status: 'running', workdir: '/workspace', taskId: opts.taskId, workspaceId: ws.id, createdAt: 'x', proxyToken: 't' } as unknown as SandboxRecord;
      store.putSandbox(record);
      return record;
    },
    start: async () => undefined,
    delete: async (id: string) => store.deleteSandbox(id),
    sh: async (_id: string, _script: string, env?: Record<string, string>) => {
      if (faults.sh) throw faults.sh;
      if (env?.TARGET) dropped.push(env.TARGET);
      await shGate;
      return shOutput;
    },
  } as unknown as SandboxManager;
  // Image copies removed from the sandbox again.
  const dropped: string[] = [];
  // Files written into the sandbox (the task's images).
  const written: { path: string; content: string }[] = [];
  const files = {
    checkoutBranch: async () => undefined,
    diff: async () => ({ files: [] }),
    publish: async () => ({ pushed: [] }),
    write: async (p: { path: string; content: string }) => {
      written.push({ path: p.path, content: p.content });
    },
    list: async (_sandboxId: string, path: string) => {
      if (faults.list) throw faults.list;
      return {
        path,
        entries: [...sandboxFiles]
          .filter(([file]) => file.startsWith(`${path}/`))
          .map(([file, f]) => ({ name: file.slice(path.length + 1), type: f.type ?? 'file', size: f.content.length, modifiedAt: 'x' }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    },
    read: async (_sandboxId: string, path: string) => {
      const file = sandboxFiles.get(path);
      if (file) return { path, size: file.content.length, truncated: false, encoding: 'utf8', ...file };
      if (planFile === undefined) throw new Error(`${path} not found`);
      return { path, content: planFile, size: planFile.length, ...planRead };
    },
  } as unknown as FilesService;
  const agents = {
    spawn: async (p: { sandboxId: string; kind: string; prompt?: string; model?: string; contextWindow?: number; args?: string[]; env?: Record<string, string> }) => {
      await spawnGate;
      const agent = { id: `ag_${++agentNo}`, sandboxId: p.sandboxId, kind: p.kind, status: 'working' } as Agent;
      spawned.push({ id: agent.id, kind: p.kind, prompt: p.prompt, model: p.model, contextWindow: p.contextWindow, args: p.args, env: p.env });
      store.putAgent(agent);
      return agent;
    },
    kill: async (id: string) => {
      killed.push(id);
    },
    read: async () => '',
    sendInput: async (p: { text: string }) => {
      sent.push(p.text);
    },
    runCheck: async (_sandboxId: string, command: string) => {
      checked.push(command);
      await checkGate;
      const next = checkResults.shift() ?? { exitCode: 0, output: '' };
      if (next instanceof Error) throw next;
      return next;
    },
  } as unknown as AgentManager;
  const notifier = { notify: () => undefined } as unknown as Notifier;
  const tasks = new TaskService(store, bus, settings, workspaces, sandboxes, files, agents, notifier, () => undefined);
  const report = (agentId: string, status: AgentStatus, exitCode?: number | null) => {
    const agent = { ...store.agent(agentId)!, status, ...(exitCode !== undefined ? { exitCode } : {}) };
    store.putAgent(agent);
    bus.publish({ type: 'agent.updated', agent });
  };
  const status = (taskId: string) => store.task(taskId)?.status;
  const verdict = (value: 'approved' | 'changes_requested' | 'missing', summary = 'Add a test for the empty case') => {
    shOutput = value === 'missing' ? '' : JSON.stringify({ verdict: value, summary });
  };
  return { store, tasks, settings, workspaces, ws, report, status, killed, hold, verdict, checkResults, checked, spawned, sent, written, dropped, writePlan, sandboxFiles, faults };
}

/** Starts a task and waits until its agent is spawned. */
async function running(e: ReturnType<typeof engine>) {
  const task = e.tasks.create({ workspaceId: e.ws.id, title: 'Add dark mode' });
  e.tasks.start(task.id);
  await vi.waitFor(() => expect(e.store.task(task.id)?.agentId).toBeDefined());
  return e.store.task(task.id)!;
}

describe('TaskService: failed tasks whose agent finished after all', () => {
  it('marks a failed task as finished, so it can be approved', async () => {
    const e = engine();
    const task = await running(e);
    e.report(task.agentId!, 'exited', 1);
    expect(e.status(task.id)).toBe('failed');
    expect(e.tasks.get(task.id).runs.at(-1)?.outcome).toBe('failed');

    const marked = e.tasks.markFinished(task.id);
    expect(marked).toMatchObject({ status: 'review', attention: false, noteKey: 'note.markedFinished' });
    expect(marked.runs.at(-1)?.outcome).toBe('finished');

    const approved = await e.tasks.approve(task.id);
    expect(approved.status).toBe('done');
  });

  it('only marks failed tasks as finished', async () => {
    const e = engine();
    const task = await running(e);
    expect(() => e.tasks.markFinished(task.id)).toThrow(/has not failed|nicht fehlgeschlagen/);
    e.report(task.agentId!, 'done');
    expect(e.status(task.id)).toBe('review');
    expect(() => e.tasks.markFinished(task.id)).toThrow(/has not failed|nicht fehlgeschlagen/);
  });

  it('follows an agent that was declared gone but finishes after all', async () => {
    const e = engine();
    const task = await running(e);
    e.report(task.agentId!, 'exited', null);
    expect(e.store.task(task.id)).toMatchObject({ status: 'failed', noteKey: 'note.agentGone' });

    e.report(task.agentId!, 'done');
    expect(e.store.task(task.id)).toMatchObject({ status: 'review', noteKey: undefined });
    expect(e.store.task(task.id)?.runs.at(-1)).toMatchObject({ outcome: 'finished' });
  });

  it('runs again when the agent of a failed task works again, and goes to review when it is done', async () => {
    const e = engine();
    const task = await running(e);
    e.report(task.agentId!, 'exited', 2);
    e.report(task.agentId!, 'working');
    expect(e.store.task(task.id)?.status).toBe('running');
    expect(e.store.task(task.id)?.runs.at(-1)).toMatchObject({ outcome: 'running', finishedAt: undefined });

    e.report(task.agentId!, 'exited', 0);
    expect(e.status(task.id)).toBe('review');
  });

  it('stays failed while the agent stays failed or idle', async () => {
    const e = engine();
    const task = await running(e);
    e.report(task.agentId!, 'exited', 1);
    e.report(task.agentId!, 'exited', 1);
    e.report(task.agentId!, 'idle');
    expect(e.status(task.id)).toBe('failed');
  });

  it('does not bring back a task that was retried with a new agent', async () => {
    const e = engine();
    const task = await running(e);
    const first = task.agentId!;
    e.report(first, 'exited', 1);
    e.tasks.start(task.id);
    await vi.waitFor(() => expect(e.store.task(task.id)?.agentId).not.toBe(first));
    e.report(first, 'done');
    expect(e.store.task(task.id)).toMatchObject({ status: 'running', runs: [{ agentId: first, outcome: 'failed' }, { outcome: 'running' }] });
  });

  it('follows the agent a failed task was switched to', async () => {
    const e = engine();
    const task = await running(e);
    e.report(task.agentId!, 'exited', 1);
    const next = { id: 'ag_next', sandboxId: 'sb_1', kind: 'codex', status: 'working' } as Agent;
    e.store.putAgent(next);
    e.tasks.adoptAgent(task.agentId!, next);
    expect(e.store.task(task.id)).toMatchObject({ status: 'running', agentId: 'ag_next' });
    expect(e.store.task(task.id)?.runs.at(-1)).toMatchObject({ agentId: 'ag_next', outcome: 'running', stageName: 'codex' });

    e.report('ag_next', 'done');
    expect(e.status(task.id)).toBe('review');
  });
});

describe('TaskService: removed workflows', () => {
  const workflow = { label: 'Build', stages: [{ name: 'Build', agentKind: 'shell', prompt: '{{task}}', approval: false }] };

  /** A running task of workflow "build". */
  async function withWorkflow(e: ReturnType<typeof engine>) {
    e.settings.update({ workflows: { build: workflow } });
    const task = e.tasks.create({ workspaceId: e.ws.id, title: 'Add dark mode', workflowId: 'build' });
    e.tasks.start(task.id);
    await vi.waitFor(() => expect(e.store.task(task.id)?.agentId).toBeDefined());
    return e.store.task(task.id)!;
  }

  it('fails the task instead of throwing when its workflow is gone as the agent finishes', async () => {
    const e = engine();
    const task = await withWorkflow(e);
    e.settings.update({ workflows: {} });
    expect(() => e.report(task.agentId!, 'done')).not.toThrow();
    expect(e.store.task(task.id)).toMatchObject({ status: 'failed', noteKey: 'note.workflowGone' });
  });

  it('refuses settings that drop a workflow of an unfinished task', async () => {
    const e = engine();
    const task = await withWorkflow(e);
    expect(() => e.tasks.assertWorkflowsUnused({})).toThrow(/build/);
    expect(() => e.tasks.assertWorkflowsUnused({ build: workflow })).not.toThrow();
    e.report(task.agentId!, 'exited', 1);
    expect(() => e.tasks.assertWorkflowsUnused({})).not.toThrow();
  });

  it('keeps the settings unchanged when a guard vetoes them', async () => {
    const e = engine();
    await withWorkflow(e);
    e.settings.addGuard((next) => e.tasks.assertWorkflowsUnused(next.workflows));
    expect(() => e.settings.update({ workflows: {} })).toThrow(/build/);
    expect(e.settings.get().workflows).toHaveProperty('build');
  });
});

describe('TaskService: races', () => {
  it('does not start a second agent or sandbox when a task is stopped and started while it is still starting', async () => {
    const e = engine();
    const release = e.hold('spawn');
    const task = e.tasks.create({ workspaceId: e.ws.id, title: 'Add dark mode' });
    e.tasks.start(task.id);
    await vi.waitFor(() => expect(e.store.sandboxes()).toHaveLength(1));
    e.tasks.stop(task.id);
    e.tasks.start(task.id);
    release();

    await vi.waitFor(() => expect(e.store.task(task.id)?.agentId).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(e.store.sandboxes()).toHaveLength(1);
    expect(e.store.task(task.id)).toMatchObject({ status: 'running', agentId: 'ag_2' });
    expect(e.store.task(task.id)?.runs).toHaveLength(1);
    // The agent of the outdated start was stopped instead of running untracked.
    expect(e.killed).toEqual(['ag_1']);
  });

  it('stops the agent of a task in review when it is stopped, deleted or started again', async () => {
    const stopped = engine();
    const a = await running(stopped);
    stopped.report(a.agentId!, 'done');
    expect(stopped.status(a.id)).toBe('review');
    stopped.tasks.stop(a.id);
    expect(stopped.killed).toEqual([a.agentId]);

    const deleted = engine();
    const b = await running(deleted);
    deleted.report(b.agentId!, 'done');
    await deleted.tasks.delete(b.id);
    expect(deleted.killed).toEqual([b.agentId]);

    const restarted = engine();
    const c = await running(restarted);
    restarted.report(c.agentId!, 'done');
    restarted.tasks.start(c.id);
    expect(restarted.killed).toEqual([c.agentId]);
  });

  it('forgets an agent it stopped as soon as the agent has exited, even if the task moved on', async () => {
    const e = engine();
    const task = await running(e);
    const stopping = (e.tasks as unknown as { stopping: Set<string> }).stopping;
    e.tasks.stop(task.id);
    expect(stopping.has(task.agentId!)).toBe(true);
    // The task is in the backlog by now, so nothing else looks at this agent any more.
    e.report(task.agentId!, 'exited', 143);
    expect(stopping.size).toBe(0);
  });

  it('publishes only once when a task is approved twice at the same time', async () => {
    const e = engine();
    const task = await running(e);
    e.report(task.agentId!, 'done');
    const first = e.tasks.approve(task.id);
    await expect(e.tasks.approve(task.id)).rejects.toThrow(/being finished/);
    await first;
    expect(e.status(task.id)).toBe('done');
    // Afterwards the usual "not in review" applies.
    await expect(e.tasks.approve(task.id)).rejects.toThrow(/review/);
  });

  it('does not bring back a task that was deleted while its review result was read', async () => {
    const e = engine();
    e.workspaces.update({ workspaceId: e.ws.id, review: { enabled: true, agentKinds: ['shell'], agentPushes: false } });
    const task = await running(e);
    e.report(task.agentId!, 'done');
    await e.tasks.approve(task.id);
    await vi.waitFor(() => expect(e.store.task(task.id)).toMatchObject({ status: 'running', reviewStep: 0 }));
    await vi.waitFor(() => expect(e.store.task(task.id)?.runs).toHaveLength(2));

    const release = e.hold('sh');
    e.report(e.store.task(task.id)!.agentId!, 'done');
    await e.tasks.delete(task.id);
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(e.store.task(task.id)).toBeUndefined();
  });
});

describe('TaskService: update cannot skip review and publishing', () => {
  it('refuses status done for running, failed and review tasks and leaves them untouched', async () => {
    const e = engine();
    const task = await running(e);
    expect(() => e.tasks.update({ taskId: task.id, status: 'done', title: 'sneaky' })).toThrow(/already started|schon gestartet/);
    expect(e.store.task(task.id)).toMatchObject({ status: 'running', title: 'Add dark mode' });

    e.report(task.agentId!, 'exited', 1);
    expect(e.status(task.id)).toBe('failed');
    expect(() => e.tasks.update({ taskId: task.id, status: 'done' })).toThrow(/already started|schon gestartet/);
    expect(e.status(task.id)).toBe('failed');

    e.tasks.markFinished(task.id);
    expect(e.status(task.id)).toBe('review');
    expect(() => e.tasks.update({ taskId: task.id, status: 'done' })).toThrow(/already started|schon gestartet/);
    expect(e.status(task.id)).toBe('review');

    // The way to done stays open: approve.
    expect((await e.tasks.approve(task.id)).status).toBe('done');
  });

  it('still lets a task that never ran be closed or moved around', () => {
    const e = engine();
    const task = e.tasks.create({ workspaceId: e.ws.id, title: 'Not needed' });
    expect(e.tasks.update({ taskId: task.id, status: 'done' }).status).toBe('done');
    expect(e.tasks.update({ taskId: task.id, status: 'backlog' }).status).toBe('backlog');
    expect(e.tasks.update({ taskId: task.id, status: 'queued' }).status).toBe('queued');
  });
});

describe('TaskService: dependencies', () => {
  it('rejects dependency cycles', () => {
    const e = engine();
    const a = e.tasks.create({ workspaceId: e.ws.id, title: 'A' });
    const b = e.tasks.create({ workspaceId: e.ws.id, title: 'B', dependsOn: [a.id] });
    const c = e.tasks.create({ workspaceId: e.ws.id, title: 'C', dependsOn: [b.id] });
    expect(() => e.tasks.update({ taskId: a.id, dependsOn: [b.id] })).toThrow(/cycle/);
    expect(() => e.tasks.update({ taskId: a.id, dependsOn: [c.id] })).toThrow(/cycle/);
    expect(e.store.task(a.id)?.dependsOn).toEqual([]);
    // Other shapes stay allowed: diamonds and chains.
    expect(() => e.tasks.update({ taskId: c.id, dependsOn: [a.id, b.id] })).not.toThrow();
  });
});

describe('TaskService: review-fix loop', () => {
  /** A task whose working agent is done and approved, so that the (single) review agent is running. */
  async function reviewing(e: ReturnType<typeof engine>, maxFixRounds: number) {
    e.workspaces.update({ workspaceId: e.ws.id, review: { enabled: true, agentKinds: ['shell'], agentPushes: false, maxFixRounds } });
    const task = await running(e);
    e.report(task.agentId!, 'done');
    await e.tasks.approve(task.id);
    await vi.waitFor(() => expect(e.store.task(task.id)?.runs).toHaveLength(2));
    return task.id;
  }
  /** The agent of the task's latest run reports "done" and the task follows. */
  const finishLatest = (e: ReturnType<typeof engine>, taskId: string) => e.report(e.store.task(taskId)!.agentId!, 'done');

  it('sends the findings to a new working agent, reviews again and finishes when the review approves', async () => {
    const e = engine();
    const id = await reviewing(e, 2);
    const reviewer = e.store.task(id)!.agentId!;

    e.verdict('changes_requested');
    finishLatest(e, id);
    await vi.waitFor(() => expect(e.store.task(id)?.runs).toHaveLength(3));
    let task = e.store.task(id)!;
    expect(task).toMatchObject({ status: 'running', fixRounds: 1, autoReview: true, reviewStep: undefined });
    expect(task.agentId).not.toBe(reviewer);
    expect(e.killed).toContain(reviewer);

    // The fixing agent is done: the review starts again without anybody approving.
    e.verdict('approved');
    finishLatest(e, id);
    await vi.waitFor(() => expect(e.store.task(id)?.runs).toHaveLength(4));
    task = e.store.task(id)!;
    expect(task).toMatchObject({ status: 'running', reviewStep: 0, autoReview: undefined, reviews: [] });

    finishLatest(e, id);
    await vi.waitFor(() => expect(e.status(id)).toBe('done'));
  });

  it('stops after the maximum number of rounds and hands the task to you', async () => {
    const e = engine();
    const id = await reviewing(e, 1);

    e.verdict('changes_requested', 'First finding');
    finishLatest(e, id);
    await vi.waitFor(() => expect(e.store.task(id)?.runs).toHaveLength(3));
    finishLatest(e, id);
    await vi.waitFor(() => expect(e.store.task(id)?.runs).toHaveLength(4));

    e.verdict('changes_requested', 'Second finding');
    finishLatest(e, id);
    await vi.waitFor(() => expect(e.status(id)).toBe('review'));
    expect(e.store.task(id)).toMatchObject({ fixRounds: 1, noteKey: 'note.reviewFixExhausted', autoReview: undefined });
    expect(e.store.task(id)?.runs).toHaveLength(4);
  });

  it('does not loop when the maximum is 0 (default) or when the review left no verdict', async () => {
    const off = engine();
    const offId = await reviewing(off, 0);
    off.verdict('changes_requested');
    finishLatest(off, offId);
    await vi.waitFor(() => expect(off.status(offId)).toBe('review'));
    expect(off.store.task(offId)).toMatchObject({ fixRounds: 0, noteKey: 'note.reviewChanges' });

    const missing = engine();
    const missingId = await reviewing(missing, 3);
    missing.verdict('missing');
    finishLatest(missing, missingId);
    await vi.waitFor(() => expect(missing.status(missingId)).toBe('review'));
    expect(missing.store.task(missingId)).toMatchObject({ fixRounds: 0, noteKey: 'note.reviewNoResult' });
  });

  it('gives a manual approval a fresh round budget and lets your feedback end the automatic loop', async () => {
    const e = engine();
    const id = await reviewing(e, 1);
    e.verdict('changes_requested');
    finishLatest(e, id);
    await vi.waitFor(() => expect(e.store.task(id)?.runs).toHaveLength(3));

    // Your own feedback takes over: when the agent is done, the task waits for you instead of reviewing by itself.
    await e.tasks.reject(id, 'Please also update the docs');
    expect(e.store.task(id)?.autoReview).toBeUndefined();
    finishLatest(e, id);
    await vi.waitFor(() => expect(e.status(id)).toBe('review'));

    await e.tasks.approve(id);
    expect(e.store.task(id)).toMatchObject({ status: 'running', reviewStep: 0, fixRounds: 0 });
  });
});

describe('TaskService: iteration loop', () => {
  type LoopInput = { requirement: string; maxIterations: number; maxMinutes?: number; mode?: 'fresh' | 'continue' };
  const loopWorkflow = (loop: LoopInput, extraStage = false) => ({
    label: 'Loop',
    stages: [
      { name: 'Build', agentKind: 'claude-code', prompt: '{{task}}{{feedback}}', approval: false, loop },
      ...(extraStage ? [{ name: 'Docs', agentKind: 'claude-code', prompt: '{{task}}', approval: false }] : []),
    ],
  });
  const fail = (output: string) => ({ exitCode: 1, output });

  /** A running task whose first stage loops until `pnpm test` passes. */
  async function looping(e: ReturnType<typeof engine>, loop: Partial<LoopInput> = {}, extraStage = false) {
    e.settings.update({ workflows: { loop: loopWorkflow({ requirement: 'pnpm test', maxIterations: 3, mode: 'fresh', ...loop }, extraStage) } });
    const task = e.tasks.create({ workspaceId: e.ws.id, title: 'Fix tests', workflowId: 'loop' });
    e.tasks.start(task.id);
    await vi.waitFor(() => expect(e.store.task(task.id)?.agentId).toBeDefined());
    return task.id;
  }
  const agentOf = (e: ReturnType<typeof engine>, id: string) => e.store.task(id)!.agentId!;
  /** The latest agent reports "done" and the requirement check gets `result`. */
  const finishWith = (e: ReturnType<typeof engine>, id: string, result: { exitCode: number; output: string } | Error) => {
    e.checkResults.push(result);
    e.report(agentOf(e, id), 'done');
  };

  it('tells the agent how it is judged and starts another agent with the output until the requirement is met', async () => {
    const e = engine();
    const id = await looping(e);
    expect(e.spawned[0]?.prompt).toContain('Done criterion');
    expect(e.spawned[0]?.prompt).toContain('`pnpm test`');
    expect(e.store.task(id)).toMatchObject({ loopIteration: 1, noteKey: 'note.loopIteration' });

    finishWith(e, id, fail('2 tests failed: parser'));
    await vi.waitFor(() => expect(e.spawned).toHaveLength(2));
    expect(e.spawned[1]?.prompt).toContain('The requirement is not met yet');
    expect(e.spawned[1]?.prompt).toContain('2 tests failed: parser');
    await vi.waitFor(() => expect(e.store.task(id)).toMatchObject({ status: 'running', loopIteration: 2 }));

    finishWith(e, id, fail('1 test failed: parser'));
    await vi.waitFor(() => expect(e.spawned).toHaveLength(3));

    // Met: a single-stage workflow ends in review like any other task.
    finishWith(e, id, { exitCode: 0, output: 'ok' });
    await vi.waitFor(() => expect(e.status(id)).toBe('review'));
    expect(e.store.task(id)).toMatchObject({ noteKey: undefined, loopLastFailure: undefined });
    expect(e.checked).toEqual(['pnpm test', 'pnpm test', 'pnpm test']);
  });

  it('goes on with the next stage once the requirement is met', async () => {
    const e = engine();
    const id = await looping(e, {}, true);
    finishWith(e, id, { exitCode: 0, output: '' });
    await vi.waitFor(() => expect(e.store.task(id)).toMatchObject({ status: 'running', stage: 1 }));
    // The second stage has no loop: no check, no loop state.
    expect(e.store.task(id)?.loopIteration).toBeUndefined();
    e.report(agentOf(e, id), 'done');
    await vi.waitFor(() => expect(e.status(id)).toBe('review'));
    expect(e.checked).toHaveLength(1);
  });

  it('stops at the maximum number of iterations and hands the task to you with the last output', async () => {
    const e = engine();
    const id = await looping(e, { maxIterations: 2 });
    finishWith(e, id, fail('first failure'));
    await vi.waitFor(() => expect(e.spawned).toHaveLength(2));
    finishWith(e, id, fail('second failure'));
    await vi.waitFor(() => expect(e.status(id)).toBe('review'));
    expect(e.store.task(id)).toMatchObject({ noteKey: 'note.loopExhausted', noteParams: { iterations: 2, output: 'second failure' } });
    expect(e.spawned).toHaveLength(2);
  });

  it('stops when the check fails with the same output twice in a row', async () => {
    const e = engine();
    const id = await looping(e, { maxIterations: 5 });
    finishWith(e, id, fail('same failure'));
    await vi.waitFor(() => expect(e.spawned).toHaveLength(2));
    finishWith(e, id, fail('same failure'));
    await vi.waitFor(() => expect(e.status(id)).toBe('review'));
    expect(e.store.task(id)).toMatchObject({ noteKey: 'note.loopStuck' });
    expect(e.spawned).toHaveLength(2);
  });

  it('stops when the time limit is over', async () => {
    const e = engine();
    const id = await looping(e, { maxIterations: 5, maxMinutes: 10 });
    e.store.task(id)!.loopStartedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    finishWith(e, id, fail('still failing'));
    await vi.waitFor(() => expect(e.status(id)).toBe('review'));
    expect(e.store.task(id)).toMatchObject({ noteKey: 'note.loopTimeout', noteParams: { minutes: 10 } });
  });

  it('sends the output to the same agent in continue mode', async () => {
    const e = engine();
    const id = await looping(e, { mode: 'continue' });
    const agent = agentOf(e, id);
    finishWith(e, id, fail('lint error in a.ts'));
    await vi.waitFor(() => expect(e.sent).toHaveLength(1));
    expect(e.sent[0]).toContain('lint error in a.ts');
    await vi.waitFor(() => expect(e.store.task(id)).toMatchObject({ status: 'running', loopIteration: 2 }));
    expect(agentOf(e, id)).toBe(agent);
    expect(e.spawned).toHaveLength(1);
    expect(e.store.task(id)?.runs.at(-1)?.outcome).toBe('running');

    // The same agent finishes again and this time the requirement is met.
    finishWith(e, id, { exitCode: 0, output: '' });
    await vi.waitFor(() => expect(e.status(id)).toBe('review'));
  });

  it('hands the task to you when the requirement cannot be checked', async () => {
    const e = engine();
    const id = await looping(e);
    finishWith(e, id, new Error('sandbox is gone'));
    await vi.waitFor(() => expect(e.status(id)).toBe('review'));
    expect(e.store.task(id)).toMatchObject({ noteKey: 'note.loopCheckError', noteParams: { error: 'sandbox is gone' } });
  });

  it('does not continue the loop when the task is stopped while the check runs', async () => {
    const e = engine();
    const id = await looping(e);
    const release = e.hold('check');
    finishWith(e, id, fail('failure'));
    await vi.waitFor(() => expect(e.checked).toHaveLength(1));
    e.tasks.stop(id);
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(e.status(id)).toBe('backlog');
    expect(e.spawned).toHaveLength(1);
  });

  it('gives a rejection a fresh budget: feedback goes to the agent and the loop starts counting again', async () => {
    const e = engine();
    const id = await looping(e, { maxIterations: 1 });
    finishWith(e, id, fail('failure'));
    await vi.waitFor(() => expect(e.status(id)).toBe('review'));
    await e.tasks.reject(id, 'Try the other approach');
    await vi.waitFor(() => expect(e.status(id)).toBe('running'));
    expect(e.store.task(id)?.loopIteration).toBe(1);
  });
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest of the image')]);

describe('TaskService: images', () => {
  it('stores images, copies them into the sandbox and names them in the prompt', async () => {
    const e = engine();
    const task = e.tasks.create({ workspaceId: e.ws.id, title: 'Fix the header' });
    const content = PNG.toString('base64');
    e.tasks.addAttachment({ taskId: task.id, name: 'Screenshot 1.PNG', content });
    const withTwo = e.tasks.addAttachment({ taskId: task.id, name: 'Screenshot 1.png', content });
    expect(withTwo.attachments.map((a) => a.name)).toEqual(['Screenshot-1.png', 'Screenshot-1-2.png']);
    expect(e.tasks.attachment(task.id, withTwo.attachments[0]!.id).content).toBe(content);

    e.tasks.start(task.id);
    await vi.waitFor(() => expect(e.spawned).toHaveLength(1));
    const dir = `/workspace/.cocoon/attachments/${task.id}`;
    expect(e.written).toEqual([
      { path: `${dir}/Screenshot-1.png`, content },
      { path: `${dir}/Screenshot-1-2.png`, content },
    ]);
    expect(e.spawned[0]!.prompt).toContain(`- ${dir}/Screenshot-1.png`);
    expect(e.spawned[0]!.prompt).toContain(`- ${dir}/Screenshot-1-2.png`);
  });

  it('gives the agent an image added after the start, and takes a removed one out of the sandbox', async () => {
    const e = engine();
    const task = e.tasks.create({ workspaceId: e.ws.id, title: 'Fix the header' });
    e.tasks.start(task.id);
    // Named .jpg, but a PNG: the content decides.
    const added = e.tasks.addAttachment({ taskId: task.id, name: 'late.jpg', content: PNG.toString('base64') }).attachments[0]!;
    expect(added).toMatchObject({ name: 'late.png', type: 'image/png' });
    await vi.waitFor(() => expect(e.spawned).toHaveLength(1));
    const path = `/workspace/.cocoon/attachments/${task.id}/late.png`;
    expect(e.spawned[0]!.prompt).toContain(`- ${path}`);
    expect(e.status(task.id)).toBe('running');

    e.tasks.removeAttachment(task.id, added.id);
    expect(e.dropped).toEqual([path]);
  });

  it('refuses files that are not images, too many and too large images', () => {
    const e = engine();
    const task = e.tasks.create({ workspaceId: e.ws.id, title: 'Fix the header' });
    expect(() => e.tasks.addAttachment({ taskId: task.id, name: 'x.png', content: Buffer.from('<svg/>').toString('base64') })).toThrow();
    const big = Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]).toString('base64');
    expect(() => e.tasks.addAttachment({ taskId: task.id, name: 'x.png', content: big })).toThrow();
    for (let i = 0; i < MAX_ATTACHMENTS; i++) e.tasks.addAttachment({ taskId: task.id, name: 'x.png', content: PNG.toString('base64') });
    expect(() => e.tasks.addAttachment({ taskId: task.id, name: 'x.png', content: PNG.toString('base64') })).toThrow();
    expect(e.store.task(task.id)!.attachments).toHaveLength(MAX_ATTACHMENTS);
  });

  it('removes the files with the image, the task and the workspace', () => {
    const e = engine();
    const a = e.tasks.create({ workspaceId: e.ws.id, title: 'A' });
    const b = e.tasks.create({ workspaceId: e.ws.id, title: 'B' });
    const content = PNG.toString('base64');
    const first = e.tasks.addAttachment({ taskId: a.id, name: 'a.png', content }).attachments[0]!;
    const second = e.tasks.addAttachment({ taskId: a.id, name: 'b.png', content }).attachments[1]!;
    const other = e.tasks.addAttachment({ taskId: b.id, name: 'c.png', content }).attachments[0]!;

    expect(e.tasks.removeAttachment(a.id, first.id).attachments.map((x) => x.id)).toEqual([second.id]);
    expect(e.store.attachment(a.id, first.id)).toBeUndefined();
    void e.tasks.delete(a.id);
    expect(e.store.attachment(a.id, second.id)).toBeUndefined();
    e.store.deleteWorkspace(e.ws.id);
    expect(e.store.attachment(b.id, other.id)).toBeUndefined();
  });

  it('gives shell agents no images', async () => {
    const e = engine();
    const task = e.tasks.create({ workspaceId: e.ws.id, title: 'List files', description: 'ls', agentKind: 'shell' });
    e.tasks.addAttachment({ taskId: task.id, name: 'a.png', content: PNG.toString('base64') });
    e.tasks.start(task.id);
    await vi.waitFor(() => expect(e.spawned).toHaveLength(1));
    expect(e.written).toEqual([]);
    expect(e.spawned[0]!.prompt).not.toContain('.cocoon/attachments');
  });

  it('detects image types and builds safe file names', () => {
    expect(detectImageType(PNG)).toBe('image/png');
    expect(detectImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(detectImageType(Buffer.from('GIF89a......'))).toBe('image/gif');
    expect(detectImageType(Buffer.from('RIFF....WEBPVP8 '))).toBe('image/webp');
    expect(detectImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined();
    expect(attachmentName('../../etc/passwd', 'image/png', [])).toBe('passwd.png');
    expect(attachmentName('Übersicht – Entwurf.jpeg', 'image/jpeg', [])).toBe('Ubersicht-Entwurf.jpg');
    expect(attachmentName('...', 'image/gif', ['image.gif'])).toBe('image-2.gif');
  });

  it('takes SVG, HTML and Markdown by name if they are text, raster images by content', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect(detectAttachmentType(svg, 'wireframe.SVG')).toBe('image/svg+xml');
    expect(detectAttachmentType(Buffer.from('<!doctype html><p>Login</p>'), 'login.htm')).toBe('text/html');
    expect(detectAttachmentType(Buffer.from('# Design\n```mermaid\ngraph TD\n```'), 'design.md')).toBe('text/markdown');
    expect(detectAttachmentType(Buffer.from([0x23, 0xff, 0xfe, 0x00]), 'design.md')).toBeUndefined();
    expect(detectAttachmentType(PNG, 'design.md')).toBe('image/png');
    expect(detectAttachmentType(svg, 'wireframe.png')).toBeUndefined();
    expect(detectAttachmentType(svg, 'notes.txt')).toBeUndefined();
    expect(detectAttachmentType(svg, 'x.constructor')).toBeUndefined();

    const e = engine();
    const task = e.tasks.create({ workspaceId: e.ws.id, title: 'Fix the header' });
    const added = e.tasks.addAttachment({ taskId: task.id, name: 'Header.svg', content: svg.toString('base64') });
    expect(added.attachments[0]).toMatchObject({ name: 'Header.svg', type: 'image/svg+xml' });
  });
});

describe('TaskService: planning in the backlog', () => {
  /** A backlog task with a live planning agent. */
  async function planning(e: ReturnType<typeof engine>, params: { model?: string } = {}, limits: { contextWindow?: number } = {}) {
    const task = e.tasks.create({ workspaceId: e.ws.id, title: 'Add dark mode', description: 'Users want a dark theme', ...params });
    e.tasks.plan({ taskId: task.id, ...limits });
    await vi.waitFor(() => expect(e.store.task(task.id)?.planAgentId).toBeDefined());
    return e.store.task(task.id)!;
  }

  it('starts a planner without a GitHub token, and the task stays an untouched backlog task', async () => {
    const e = engine();
    const task = await planning(e, { model: 'opus' }, { contextWindow: 200_000 });
    const dir = `/workspace/.cocoon/plan/${task.id}`;
    expect(task).toMatchObject({ status: 'backlog', runs: [], noteKey: undefined });
    expect(task.agentId).toBeUndefined();
    expect(e.spawned).toHaveLength(1);
    const [planner] = e.spawned;
    expect(planner).toMatchObject({ id: task.planAgentId, kind: 'claude-code', model: 'opus', contextWindow: 200_000, env: { GITHUB_TOKEN: '', GH_TOKEN: '', COCOON_PLAN_DIR: dir } });
    expect(planner!.prompt).toContain('Users want a dark theme');
    expect(planner!.prompt).toContain(`${dir}/plan.json`);
    expect(planner!.args).toEqual(['--settings', JSON.stringify({ permissions: { allow: [`Edit(/${dir}/**)`, `Write(/${dir}/**)`] } })]);

    // The branch name still follows the title: planning is not a run.
    e.tasks.update({ taskId: task.id, title: 'Add a dark theme' });
    expect(e.store.task(task.id)?.branch).toMatch(/-add-a-dark-theme$/);
    // A second click while the planner lives changes nothing.
    e.tasks.plan({ taskId: task.id });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(e.spawned).toHaveLength(1);
  });

  it('reads the plan after every turn and on exit, keeping the last readable one', async () => {
    const e = engine();
    const task = await planning(e);
    const planner = task.planAgentId!;
    e.report(planner, 'done');
    await vi.waitFor(() => expect(e.store.task(task.id)?.plan?.status).toBe('missing'));

    e.writePlan('```json\n{"summary":"Toggle in the header","plan":"## Goal\\nDark mode"}\n```');
    e.report(planner, 'working');
    e.report(planner, 'done');
    await vi.waitFor(() => expect(e.store.task(task.id)?.plan).toMatchObject({ status: 'ok', summary: 'Toggle in the header', plan: '## Goal\nDark mode' }));

    e.writePlan('{"summary": "half writ');
    e.report(planner, 'working');
    e.report(planner, 'done');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(e.store.task(task.id)?.plan?.plan).toBe('## Goal\nDark mode');
    // A file cut off at the read limit or not text keeps the previous plan too, and a question (blocked) reads nothing.
    for (const read of [{ truncated: true }, { encoding: 'base64' }]) {
      e.writePlan('{"plan":"## Goal\\nSomething else"}', read);
      e.report(planner, 'working');
      e.report(planner, 'done');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(e.store.task(task.id)?.plan?.plan).toBe('## Goal\nDark mode');
    }
    e.writePlan('{"plan":"## Goal\\nSomething else"}');
    e.report(planner, 'blocked');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(e.store.task(task.id)?.plan?.plan).toBe('## Goal\nDark mode');

    e.writePlan('{"plan":"## Goal\\nDark mode, also for emails"}');
    e.report(planner, 'exited', 0);
    await vi.waitFor(() => expect(e.store.task(task.id)?.plan?.plan).toBe('## Goal\nDark mode, also for emails'));
    // Nothing of the task lifecycle moved, and the exited planner stays linked for its transcript.
    expect(e.store.task(task.id)).toMatchObject({ status: 'backlog', runs: [], planAgentId: planner });
    expect(e.spawned).toHaveLength(1);

    const applied = await e.tasks.applyPlan(task.id);
    expect(applied.description).toBe('## Goal\nDark mode, also for emails');
    expect(applied.plan).toBeUndefined();
    await expect(e.tasks.applyPlan(task.id)).rejects.toThrow(/no plan|keinen Plan/);
  });

  it('does not offer an applied plan again, and a new session drops the old proposal', async () => {
    const e = engine();
    const task = await planning(e);
    const planner = task.planAgentId!;
    e.writePlan('{"plan":"## Goal\\nDark mode"}');
    e.report(planner, 'done');
    await vi.waitFor(() => expect(e.store.task(task.id)?.plan?.plan).toBe('## Goal\nDark mode'));
    await e.tasks.applyPlan(task.id);
    // Ending the planning reads the same plan.json again.
    e.report(planner, 'exited', 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(e.store.task(task.id)?.plan).toBeUndefined();

    e.writePlan('{"plan":"## Goal\\nDark mode, also for emails"}');
    e.report(planner, 'exited', 0);
    await vi.waitFor(() => expect(e.store.task(task.id)?.plan?.plan).toBe('## Goal\nDark mode, also for emails'));
    e.tasks.plan({ taskId: task.id });
    await vi.waitFor(() => expect(e.store.task(task.id)?.planAgentId).not.toBe(planner));
    expect(e.store.task(task.id)?.plan).toBeUndefined();
  });

  it('attaches the design files on apply, replacing only those of an earlier apply', async () => {
    const e = engine();
    const task = await planning(e);
    const dir = `/workspace/.cocoon/plan/${task.id}`;
    const design = (name: string, file: { content: string; encoding?: 'utf8' | 'base64'; truncated?: boolean; type?: string }) => e.sandboxFiles.set(`${dir}/${name}`, file);
    design('login.html', { content: '<!doctype html><button>Sign in</button>' });
    design('design.md', { content: '# Design' });
    design('flow.svg', { content: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    design('screen.png', { content: PNG.toString('base64'), encoding: 'base64' });
    // Skipped: no design type, not a regular file, cut off at the read limit, not text.
    design('notes.txt', { content: 'todo' });
    design('old.html', { content: '<p>', type: 'symlink' });
    design('huge.svg', { content: '<svg', truncated: true });
    design('binary.md', { content: Buffer.from([0x23, 0xff, 0x00]).toString('base64'), encoding: 'base64' });
    // The user's own screenshot has the name of a design: it stays, the design gets another name.
    const upload = e.tasks.addAttachment({ taskId: task.id, name: 'screen.png', content: PNG.toString('base64') }).attachments[0]!;
    const apply = async (plan: string) => {
      e.writePlan(JSON.stringify({ plan }));
      e.report(task.planAgentId!, 'done');
      await vi.waitFor(() => expect(e.store.task(task.id)?.plan?.plan).toBe(plan));
      return e.tasks.applyPlan(task.id);
    };

    const first = await apply('## Goal\nSign in');
    expect(first.description).toBe('## Goal\nSign in');
    expect(first.plan).toBeUndefined();
    expect(first.attachments.map((a) => [a.name, a.type, a.fromPlan])).toEqual([
      ['screen.png', 'image/png', undefined],
      ['design.md', 'text/markdown', true],
      ['flow.svg', 'image/svg+xml', true],
      ['login.html', 'text/html', true],
      ['screen-2.png', 'image/png', true],
    ]);
    const login = first.attachments.find((a) => a.name === 'login.html')!;
    expect(e.tasks.attachment(task.id, login.id).content).toBe(Buffer.from('<!doctype html><button>Sign in</button>').toString('base64'));

    // The second apply replaces the designs by name (and deletes their old files), the upload stays.
    design('login.html', { content: '<!doctype html><button>Log in</button>' });
    const second = await apply('## Goal\nLog in');
    expect(second.attachments.map((a) => a.name)).toEqual(['screen.png', 'design.md', 'flow.svg', 'login.html', 'screen-2.png']);
    expect(second.attachments[0]!.id).toBe(upload.id);
    expect(e.store.attachment(task.id, login.id)).toBeUndefined();
    const relogin = second.attachments.find((a) => a.name === 'login.html')!;
    expect(Buffer.from(e.tasks.attachment(task.id, relogin.id).content, 'base64').toString()).toContain('Log in');

    // More files than a task can carry: nothing changes.
    for (let i = 0; i < MAX_ATTACHMENTS; i++) design(`extra-${i}.svg`, { content: '<svg/>' });
    e.writePlan(JSON.stringify({ plan: '## Goal\nToo much' }));
    e.report(task.planAgentId!, 'done');
    await vi.waitFor(() => expect(e.store.task(task.id)?.plan?.plan).toBe('## Goal\nToo much'));
    await expect(e.tasks.applyPlan(task.id)).rejects.toThrow(/20/);
    expect(e.store.task(task.id)).toMatchObject({ description: '## Goal\nLog in', plan: { plan: '## Goal\nToo much' } });
    expect(e.store.task(task.id)?.attachments).toEqual(second.attachments);
  });

  it('refuses an apply that would carry too many files with the uploads, and changes nothing', async () => {
    const e = engine();
    const task = await planning(e);
    for (const name of ['a.png', 'b.png']) e.tasks.addAttachment({ taskId: task.id, name, content: PNG.toString('base64') });
    // 19 designs fit the folder limit, but not next to the two uploads.
    for (let i = 0; i < MAX_ATTACHMENTS - 1; i++) e.sandboxFiles.set(`/workspace/.cocoon/plan/${task.id}/s${i}.svg`, { content: '<svg/>' });
    e.writePlan('{"plan":"## Goal\\nDark mode"}');
    e.report(task.planAgentId!, 'done');
    await vi.waitFor(() => expect(e.store.task(task.id)?.plan?.plan).toBe('## Goal\nDark mode'));
    const before = structuredClone(e.store.task(task.id));
    await expect(e.tasks.applyPlan(task.id)).rejects.toThrow(/20/);
    expect(e.store.task(task.id)).toEqual(before);
  });

  it('refuses an apply outside the backlog or while the designs cannot be listed; a missing folder applies the plan alone', async () => {
    const e = engine();
    const task = await planning(e);
    e.writePlan('{"plan":"## Goal\\nDark mode"}');
    e.report(task.planAgentId!, 'done');
    await vi.waitFor(() => expect(e.store.task(task.id)?.plan?.plan).toBe('## Goal\nDark mode'));
    const before = structuredClone(e.store.task(task.id));

    e.faults.list = e.faults.sh = new Error('the sandbox is not running');
    await expect(e.tasks.applyPlan(task.id)).rejects.toThrow('the sandbox is not running');
    expect(e.store.task(task.id)).toEqual(before);
    delete e.faults.sh;
    expect((await e.tasks.applyPlan(task.id)).description).toBe('## Goal\nDark mode');

    // Started with an open proposal: its agent already has the old description and files.
    const started = await planning(e);
    e.writePlan('{"plan":"## Goal\\nLight mode"}');
    e.report(started.planAgentId!, 'done');
    await vi.waitFor(() => expect(e.store.task(started.id)?.plan?.plan).toBe('## Goal\nLight mode'));
    e.tasks.start(started.id);
    await expect(e.tasks.applyPlan(started.id)).rejects.toThrow(/backlog/i);
    expect(e.store.task(started.id)?.description).toBe('Users want a dark theme');
  });

  it('does not restart a planner that is still starting, and a cut-short start leaves no note', async () => {
    const e = engine();
    const release = e.hold('spawn');
    const task = e.tasks.create({ workspaceId: e.ws.id, title: 'Add dark mode' });
    e.tasks.plan({ taskId: task.id });
    await new Promise((resolve) => setTimeout(resolve, 20));
    e.tasks.plan({ taskId: task.id });
    release();
    await vi.waitFor(() => expect(e.store.task(task.id)?.planAgentId).toBe('ag_1'));
    expect(e.spawned).toHaveLength(1);
    expect(e.killed).toEqual([]);

    const closed = engine();
    const held = closed.hold('spawn');
    const other = closed.tasks.create({ workspaceId: closed.ws.id, title: 'Add dark mode' });
    closed.tasks.plan({ taskId: other.id });
    expect(closed.store.task(other.id)?.noteKey).toBe('note.planStarting');
    closed.tasks.update({ taskId: other.id, status: 'done' });
    held();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed.spawned).toHaveLength(0);
    expect(closed.store.task(other.id)).toMatchObject({ status: 'done', noteKey: undefined });
  });

  it('follows a switched planner', async () => {
    const e = engine();
    const task = await planning(e);
    e.tasks.adoptAgent(task.planAgentId!, { id: 'ag_next', sandboxId: 'sb_1', kind: 'codex', status: 'working' } as Agent);
    expect(e.store.task(task.id)).toMatchObject({ status: 'backlog', runs: [], planAgentId: 'ag_next' });
    expect(e.store.task(task.id)?.agentId).toBeUndefined();
  });

  it('ends the planning when the task is started, moved or deleted', async () => {
    const started = engine();
    const a = await planning(started);
    started.tasks.start(a.id);
    expect(started.killed).toEqual([a.planAgentId]);
    await vi.waitFor(() => expect(started.store.task(a.id)?.agentId).toBeDefined());
    expect(started.status(a.id)).toBe('running');
    expect(started.store.task(a.id)?.planAgentId).toBeUndefined();
    expect(started.store.task(a.id)?.runs).toHaveLength(1);

    const queued = engine();
    const b = await planning(queued);
    queued.tasks.update({ taskId: b.id, status: 'queued' });
    expect(queued.killed).toEqual([b.planAgentId]);
    expect(queued.store.task(b.id)?.planAgentId).toBeUndefined();

    const deleted = engine();
    const c = await planning(deleted);
    await deleted.tasks.delete(c.id);
    expect(deleted.killed).toEqual([c.planAgentId]);
  });

  it('shares one sandbox with a start that comes while the planner is starting', async () => {
    const e = engine();
    const creating = e.hold('create');
    const task = e.tasks.create({ workspaceId: e.ws.id, title: 'Add dark mode' });
    e.tasks.plan({ taskId: task.id });
    // The planner's sandbox is being created when the start comes.
    await new Promise((resolve) => setTimeout(resolve, 20));
    e.tasks.start(task.id);
    creating();
    await vi.waitFor(() => expect(e.store.task(task.id)?.agentId).toBeDefined());
    expect(e.store.sandboxes()).toHaveLength(1);
    expect(e.status(task.id)).toBe('running');
    expect(e.store.task(task.id)?.planAgentId).toBeUndefined();

    // The planner was already spawned when the start came: it is stopped instead of planning a running task.
    const late = engine();
    const release = late.hold('spawn');
    const other = late.tasks.create({ workspaceId: late.ws.id, title: 'Add dark mode' });
    late.tasks.plan({ taskId: other.id });
    // Let the planner's start reach the (held) spawn.
    await new Promise((resolve) => setTimeout(resolve, 20));
    late.tasks.start(other.id);
    release();
    await vi.waitFor(() => expect(late.store.task(other.id)?.agentId).toBe('ag_2'));
    expect(late.killed).toEqual(['ag_1']);
    expect(late.store.sandboxes()).toHaveLength(1);
    expect(late.store.task(other.id)?.planAgentId).toBeUndefined();
  });

  it('plans only backlog tasks and only with agents that can talk', async () => {
    const e = engine();
    // The first stage of the task's workflow plans.
    e.settings.update({ workflows: { build: { label: 'Build', stages: [{ name: 'Build', agentKind: 'codex', prompt: '{{task}}', approval: false }] } } });
    const coded = e.tasks.create({ workspaceId: e.ws.id, title: 'Add dark mode', workflowId: 'build' });
    e.tasks.plan({ taskId: coded.id });
    await vi.waitFor(() => expect(e.spawned.at(-1)).toMatchObject({ kind: 'codex' }));
    const task = await running(e);
    expect(() => e.tasks.plan({ taskId: task.id })).toThrow(/backlog/i);
    const other = e.tasks.create({ workspaceId: e.ws.id, title: 'Add dark mode' });
    expect(() => e.tasks.plan({ taskId: other.id, agentKind: 'shell' })).toThrow(/shell/);
    expect(() => e.tasks.plan({ taskId: other.id, agentKind: 'nope' })).toThrow(/nope/);
    // A removed workflow falls back to the workspace's default agent type.
    e.settings.update({ workflows: { build: { label: 'Build', stages: [{ name: 'Build', agentKind: 'codex', prompt: '{{task}}', approval: false }] } } });
    const flow = e.tasks.create({ workspaceId: e.ws.id, title: 'Add dark mode', workflowId: 'build' });
    e.settings.update({ workflows: {} });
    e.tasks.plan({ taskId: flow.id });
    await vi.waitFor(() => expect(e.spawned.at(-1)).toMatchObject({ kind: 'claude-code', env: { COCOON_PLAN_DIR: `/workspace/.cocoon/plan/${flow.id}` } }));
  });
});
