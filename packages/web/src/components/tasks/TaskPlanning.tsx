import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { SandboxStatus, Task } from '@cocoon/protocol';
import { Check, CircleStop, ExternalLink, Sparkles } from 'lucide-react';
import { useAgents, useSettings, useWorkspaces } from '../../api/queries';
import { rpc } from '../../api/rpc';
import { useAction } from '../../api/useAction';
import { useT } from '../../i18n';
import { AgentConsole } from '../AgentConsole';
import { AgentLaunchFields, EMPTY_CHOICE, launchLimits, launchModel, useLaunchInfo, type LaunchChoice } from '../AgentLaunchFields';
import { AgentStatusBadge } from '../Badge';
import { Button } from '../Button';
import { Dialog } from '../Dialog';
import { MessageBox } from '../MessageBox';
import { LoadingState } from '../States';
import { Section } from './TaskBits';
import { useStoreTask } from './useTaskActions';

/** "Plan with agent": agent type and model (preset from the task), then task.plan. */
export function PlanDialog({ task, open, onClose }: { task: Task; open: boolean; onClose: () => void }) {
  const t = useT();
  const settings = useSettings();
  const workspace = useWorkspaces().data?.find((w) => w.id === task.workspaceId);
  const store = useStoreTask();
  const [choice, setChoice] = useState<LaunchChoice>(EMPTY_CHOICE);
  const info = useLaunchInfo(choice);

  useEffect(() => {
    if (!open) return;
    // The agent the task would run with (the server falls back the same way).
    const kind = task.agentKind || (task.workflowId && settings.data?.workflows[task.workflowId]?.stages[0]?.agentKind) || workspace?.defaultAgentKind || '';
    setChoice({ kind, providers: task.providers ?? null, model: task.model ?? '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const plan = useAction(() => rpc('task.plan', { taskId: task.id, agentKind: choice.kind, providers: info.providers, model: launchModel(choice, info) ?? '', ...launchLimits(choice) }), {
    success: t('taskPlan.started'),
    error: t('taskPlan.startFailed'),
    onSuccess: (next) => {
      store(next);
      onClose();
    },
  });
  const problem = info.isShell ? t('taskPlan.shellAgent') : info.problem;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="lg"
      dismissable={!plan.isPending}
      title={t('taskPlan.start')}
      description={t('taskPlan.dialogText')}
      footer={
        <>
          {problem && choice.kind && <span className="mr-auto self-center text-xs text-amber-700 dark:text-amber-400">{problem}</span>}
          <Button onClick={onClose} disabled={plan.isPending}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" icon={<Sparkles className="size-4" />} loading={plan.isPending} disabled={!!problem} onClick={() => plan.mutate()}>
            {t('taskPlan.go')}
          </Button>
        </>
      }
    >
      {info.loading ? <LoadingState /> : <AgentLaunchFields choice={choice} onChange={setChoice} info={info} onNavigate={onClose} />}
    </Dialog>
  );
}

/** The planning agent of a backlog task: its terminal, a message box and its latest plan, which can become the description. */
export function PlanningSection({ task, sandboxStatus, onNavigate }: { task: Task; sandboxStatus?: SandboxStatus; onNavigate: () => void }) {
  const t = useT();
  const agents = useAgents();
  const store = useStoreTask();
  const agent = agents.data?.find((a) => a.id === task.planAgentId);
  const live = agent?.status !== 'exited' ? agent : undefined;
  const end = useAction(() => rpc('agent.kill', { agentId: task.planAgentId! }), { error: t('taskPlan.endFailed') });
  const apply = useAction(() => rpc('task.apply_plan', { taskId: task.id }), { success: t('taskPlan.applied'), error: t('taskPlan.applyFailed'), onSuccess: store });

  return (
    <Section
      title={t('taskPlan.title')}
      action={
        agent && (
          <span className="flex items-center gap-2">
            <AgentStatusBadge status={agent.status} />
            {live && (
              <Button size="sm" variant="ghost" icon={<CircleStop className="size-3.5" />} loading={end.isPending} onClick={() => end.mutate()}>
                {t('taskPlan.end')}
              </Button>
            )}
            <Link to={`/agents/${agent.id}`} onClick={onNavigate} className="inline-flex items-center gap-1 text-xs text-fg-muted hover:text-fg hover:underline">
              <ExternalLink className="size-3.5" /> {t('taskDrawer.agentPage')}
            </Link>
          </span>
        )
      }
    >
      <div className="space-y-3">
        {agent ? (
          <div className="relative h-[380px] overflow-hidden rounded-xl border border-line">
            <AgentConsole agent={agent} sandboxStatus={sandboxStatus} autoFocus={false} compact />
          </div>
        ) : (
          <p className="text-sm text-fg-muted">{agents.isLoading ? t('common.loading') : t('taskDrawer.agentGone')}</p>
        )}
        {live && <MessageBox agentId={live.id} />}
        <div className="rounded-xl border border-line bg-surface p-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h4 className="text-sm font-semibold text-fg">{t('taskPlan.proposal')}</h4>
            {task.plan?.plan && (
              <Button size="sm" variant="primary" icon={<Check className="size-3.5" />} loading={apply.isPending} onClick={() => apply.mutate()} title={t('taskPlan.applyHint')}>
                {t('taskPlan.apply')}
              </Button>
            )}
          </div>
          {task.plan?.plan ? (
            <>
              {task.plan.summary && <p className="mb-2 text-sm font-medium text-fg">{task.plan.summary}</p>}
              <pre className="max-h-96 overflow-auto rounded-lg bg-surface-2 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-fg">{task.plan.plan}</pre>
            </>
          ) : (
            <p className="text-sm text-fg-muted">{t('taskPlan.noProposal')}</p>
          )}
        </div>
      </div>
    </Section>
  );
}
