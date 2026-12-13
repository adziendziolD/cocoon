import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Copy, Share2 } from 'lucide-react';
import { qk } from '../../api/keys';
import { useWorkspaces } from '../../api/queries';
import { rpc } from '../../api/rpc';
import { useAction } from '../../api/useAction';
import { useT } from '../../i18n';
import { Button } from '../Button';
import { Dialog } from '../Dialog';
import { Field, Input, Select } from '../Field';
import { ErrorState, LoadingState } from '../States';
import { PriorityIcon, TaskStatusBadge } from './TaskBits';
import { useOpenTask } from './useTaskActions';

export function ShareTask({ taskId }: { taskId: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [username, setUsername] = useState('');
  const recipients = useQuery({
    queryKey: qk.recipients(taskId),
    queryFn: () => rpc('task.recipients', { taskId }),
    enabled: open,
    staleTime: 0,
  });
  const change = useAction(
    ({ name, remove }: { name: string; remove?: boolean }) => rpc(remove ? 'task.unshare' : 'task.share', { taskId, username: name }),
    {
      invalidate: [qk.recipients(taskId)],
      error: t('share.failed'),
      onSuccess: (_, { remove }) => { if (!remove) setUsername(''); },
    },
  );
  return (
    <>
      <Button size="sm" icon={<Share2 className="size-3.5" />} onClick={() => setOpen(true)}>{t('share.action')}</Button>
      <Dialog open={open} onClose={() => setOpen(false)} title={t('share.title')} description={t('share.about')}>
        <form className="flex items-end gap-2" onSubmit={(e) => {
          e.preventDefault();
          if (username.trim() && !change.isPending) change.mutate({ name: username.trim() });
        }}>
          <div className="min-w-0 flex-1">
            <Field label={t('login.usernameLabel')}>
              <Input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" autoFocus />
            </Field>
          </div>
          <Button type="submit" variant="primary" loading={change.isPending} disabled={!username.trim()}>{t('share.action')}</Button>
        </form>
        <div className="mt-4 divide-y divide-line text-sm">
          {recipients.isLoading && <LoadingState />}
          {recipients.error && <ErrorState error={recipients.error} onRetry={() => void recipients.refetch()} />}
          {recipients.data?.length === 0 && <p className="text-fg-muted">{t('share.private')}</p>}
          {recipients.data?.map((name) => (
            <div key={name} className="flex items-center justify-between gap-2 py-2">
              <span>{name}</span>
              <Button size="sm" disabled={change.isPending} onClick={() => change.mutate({ name, remove: true })}>{t('share.remove')}</Button>
            </div>
          ))}
        </div>
      </Dialog>
    </>
  );
}

/** Read-only projections stay out of the private board, automation and task detail caches. */
export function SharedTasks({ workspaceId }: { workspaceId?: string }) {
  const t = useT();
  const openTask = useOpenTask();
  const workspaces = useWorkspaces().data ?? [];
  const [destination, setDestination] = useState('');
  const target = workspaces.find((w) => w.id === (workspaceId ?? destination)) ?? workspaces[0];
  const inbox = useQuery({ queryKey: qk.sharedTasks, queryFn: () => rpc('task.shared'), gcTime: 0, staleTime: 0 });
  const copy = useAction((taskId: string) => rpc('task.copy_shared', { taskId, workspaceId: target!.id }), {
    invalidate: [qk.tasks, qk.workspaces, qk.sharedTasks],
    error: t('share.copyFailed'),
    onSuccess: (task) => openTask(task.id),
  });
  if (inbox.error) return <ErrorState error={inbox.error} onRetry={() => void inbox.refetch()} />;
  if (!inbox.data?.length) return null;
  return (
    <details className="mb-5 rounded-xl border border-line bg-surface px-4">
      <summary className="cursor-pointer py-3 text-sm font-semibold">{t('share.inbox')} ({inbox.data.length})</summary>
      <p className="pb-3 text-sm text-fg-muted">{t('share.hint')}</p>
      {!workspaceId && workspaces.length > 1 && (
        <div className="mb-3 max-w-xs">
          <Field label={t('share.destination')}>
            <Select value={target?.id} onChange={(e) => setDestination(e.target.value)}>
              {workspaces.map((w) => <option value={w.id} key={w.id}>{w.name}</option>)}
            </Select>
          </Field>
        </div>
      )}
      {inbox.data.map((task) => (
        <article className="border-t border-line py-3 text-sm" key={task.id}>
          <div className="flex flex-wrap items-center gap-2">
            <PriorityIcon priority={task.priority} />
            <strong className="wrap-anywhere">{task.title}</strong>
            <TaskStatusBadge status={task.status} />
            <span className="text-fg-muted">{task.owner ?? t('share.installation')}</span>
            {target && (
              <Button className="ml-auto" size="sm" icon={<Copy className="size-3.5" />} disabled={copy.isPending} onClick={() => copy.mutate(task.id)}>
                {t('share.copy', { workspace: target.name })}
              </Button>
            )}
          </div>
          {task.description && <p className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap text-fg-muted wrap-anywhere">{task.description}</p>}
        </article>
      ))}
    </details>
  );
}
