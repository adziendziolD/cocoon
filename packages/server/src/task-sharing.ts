import { SharedTask, type MethodParams, type Task } from '@cocoon/protocol';
import { CocoonError, notFound } from './errors.ts';
import type { EventBus } from './events.ts';
import { t } from './i18n.ts';
import type { Store } from './store.ts';
import type { TaskService } from './tasks.ts';

interface Source {
  store: Store;
  bus: EventBus;
}

/** The one bridge between personal task stores. Grants live with the original and die with it. */
export class TaskSharing {
  private readonly sources = new Map<string | undefined, Source & { track: (task: Task) => void }>();

  constructor(private readonly accounts: Store) {}

  register({ store, bus }: Source): void {
    // Remember whom to notify after a deletion, when the store has already dropped the grant.
    const audience = new Map<string, { workspaceId: string; ids: string[] }>();
    const track = (task: Task) => {
      const ids = store.recipients(task.id);
      if (ids.length) audience.set(task.id, { workspaceId: task.workspaceId, ids });
      else audience.delete(task.id);
    };
    this.sources.set(store.userId, { store, bus, track });
    for (const task of store.tasks()) track(task);
    bus.subscribe((event) => {
      switch (event.type) {
        case 'task.updated':
          this.notify(store.recipients(event.task.id));
          break;
        case 'task.deleted':
          this.notify(audience.get(event.taskId)?.ids ?? []);
          audience.delete(event.taskId);
          break;
        case 'workspace.deleted':
          for (const [id, grant] of audience) {
            if (grant.workspaceId !== event.workspaceId) continue;
            this.notify(grant.ids);
            audience.delete(id);
          }
          break;
      }
    });
  }

  private notify(ids: string[]): void {
    for (const id of ids) this.sources.get(id)?.bus.publish({ type: 'task.shares_changed' });
  }

  accountChanged(id: string): void {
    const source = this.sources.get(id);
    if (source) for (const task of source.store.tasks()) this.notify(source.store.recipients(task.id));
    if (this.accounts.user(id)) return;
    this.sources.delete(id);
    for (const { store, bus, track } of this.sources.values()) {
      const tasks = store.sharedWith(id);
      for (const task of tasks) {
        store.share(task.id, id, false);
        track(task);
      }
      if (tasks.length) bus.publish({ type: 'task.shares_changed' });
    }
  }

  recipients(store: Store, taskId: string): string[] {
    if (!store.task(taskId)) throw notFound('Task', taskId);
    return store.recipients(taskId).flatMap((id) => this.accounts.user(id)?.username ?? []);
  }

  set(store: Store, taskId: string, username: string, enabled: boolean): void {
    const task = store.task(taskId);
    if (!task) throw notFound('Task', taskId);
    const user = this.accounts.users().find((u) => u.username === username);
    if (!user || user.id === store.userId || (enabled && (user.disabled || !user.passwordHash))) {
      throw new CocoonError('bad_request', t('error.shareTarget'));
    }
    store.share(taskId, user.id, enabled);
    const source = this.sources.get(store.userId);
    source?.track(task);
    source?.bus.publish({ type: 'task.shares_changed' });
    this.notify([user.id]);
  }

  inbox(userId?: string): SharedTask[] {
    if (!userId) return [];
    const result: SharedTask[] = [];
    for (const { store } of this.sources.values()) {
      const owner = store.userId ? this.accounts.user(store.userId) : undefined;
      if (store.userId && (!owner || owner.disabled)) continue;
      for (const task of store.sharedWith(userId)) result.push(SharedTask.parse({ ...task, owner: owner?.username ?? null }));
    }
    return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  copy(userId: string | undefined, tasks: TaskService, { taskId, workspaceId }: MethodParams<'task.copy_shared'>): Task {
    const source = this.inbox(userId).find((task) => task.id === taskId);
    if (!source) throw notFound('Task', taskId);
    const { title, description, priority } = source;
    return tasks.create({ workspaceId, title, description, priority, status: 'backlog' });
  }
}
