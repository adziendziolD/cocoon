import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { attachmentTypeOf, isDesignFile, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, type SandboxStatus, type Task } from '@cocoon/protocol';
import { Check, CircleStop, ExternalLink, Maximize2, Sparkles } from 'lucide-react';
import { qk } from '../../api/keys';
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
import { ErrorState, LoadingState } from '../States';
import { Tabs } from '../Tabs';
import { FileView, viewFile, type ViewFile } from './DesignFrame';
import { Section } from './TaskBits';
import { AttachmentViewer } from './TaskImages';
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

/**
 * The planning agent of a backlog task: its terminal and a message box next to its latest plan and designs (read live from
 * its folder in the sandbox). The plan can become the description; the drawer widens while this is shown (data-planning).
 */
export function PlanningSection({ task, sandboxStatus, onNavigate }: { task: Task; sandboxStatus?: SandboxStatus; onNavigate: () => void }) {
  const t = useT();
  const agents = useAgents();
  const store = useStoreTask();
  const agent = agents.data?.find((a) => a.id === task.planAgentId);
  const live = agent?.status !== 'exited' ? agent : undefined;
  const end = useAction(() => rpc('agent.kill', { agentId: task.planAgentId! }), { error: t('taskPlan.endFailed') });
  const apply = useAction(() => rpc('task.apply_plan', { taskId: task.id }), { success: t('taskPlan.applied'), error: t('taskPlan.applyFailed'), onSuccess: store });
  const [tab, setTab] = useState('');
  const [large, setLarge] = useState(false);

  // The designs: what task.apply_plan attaches (the same filter, in the same order).
  const sandboxId = task.sandboxId ?? '';
  const dir = `.cocoon/plan/${task.id}`;
  const listing = useQuery({
    // Listed again whenever the agent's status changes (a turn ended or began).
    queryKey: [...qk.files(sandboxId, dir), agent?.statusChangedAt],
    queryFn: () => rpc('files.list', { sandboxId, path: dir }),
    enabled: !!task.sandboxId && sandboxStatus === 'running',
    placeholderData: keepPreviousData,
  });
  const found = (listing.data?.entries ?? []).filter(isDesignFile);
  const designs = found.slice(0, MAX_ATTACHMENTS);
  const entry = designs.find((e) => e.name === tab);
  const design = useQuery({
    // A file is read again only when it changed.
    queryKey: ['plan.file', sandboxId, `${dir}/${entry?.name}`, entry?.modifiedAt],
    queryFn: async (): Promise<ViewFile> => {
      const file = await rpc('files.read', { sandboxId, path: `${dir}/${entry!.name}`, maxBytes: MAX_ATTACHMENT_BYTES });
      return viewFile(entry!.name, attachmentTypeOf(entry!.name)!, file.content, file.encoding);
    },
    enabled: !!entry,
    staleTime: Infinity,
  });
  const plan = task.plan?.plan;
  const shown: ViewFile | undefined = entry ? design.data : plan ? { name: t('taskPlan.planTab'), kind: 'markdown', text: plan } : undefined;

  return (
    <div data-planning>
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
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="min-w-0 space-y-3">
            {agent ? (
              <div className="relative h-[65vh] min-h-[420px] overflow-hidden rounded-xl border border-line">
                <AgentConsole agent={agent} sandboxStatus={sandboxStatus} autoFocus={false} compact />
              </div>
            ) : (
              <p className="text-sm text-fg-muted">{agents.isLoading ? t('common.loading') : t('taskDrawer.agentGone')}</p>
            )}
            {live && <MessageBox agentId={live.id} />}
          </div>
          <div className="min-w-0">
            <Tabs tabs={[{ id: '', label: t('taskPlan.planTab') }, ...designs.map((e) => ({ id: e.name, label: e.name }))]} value={entry ? tab : ''} onChange={setTab} />
            <div className="mb-3 flex items-start justify-between gap-2">
              <div className="min-w-0 text-sm">
                {!entry && task.plan?.summary && <p className="font-medium text-fg">{task.plan.summary}</p>}
                {!entry && !plan && <p className="text-fg-muted">{t('taskPlan.noProposal')}</p>}
                {found.length > MAX_ATTACHMENTS && <p className="text-xs text-amber-700 dark:text-amber-400">{t('taskPlan.tooManyDesigns', { count: found.length, max: MAX_ATTACHMENTS })}</p>}
              </div>
              <div className="flex shrink-0 gap-2">
                {shown && (
                  <Button size="sm" variant="ghost" icon={<Maximize2 className="size-3.5" />} onClick={() => setLarge(true)}>
                    {t('taskPlan.openLarge')}
                  </Button>
                )}
                {plan && (
                  <Button size="sm" variant="primary" icon={<Check className="size-3.5" />} loading={apply.isPending} onClick={() => apply.mutate()} title={t('taskPlan.applyHint')}>
                    {t('taskPlan.apply')}
                  </Button>
                )}
              </div>
            </div>
            {entry && design.isError ? (
              <ErrorState error={design.error} />
            ) : entry && !design.data ? (
              <LoadingState />
            ) : (
              shown && <FileView file={shown} className="h-[65vh] min-h-[420px]" />
            )}
          </div>
        </div>
      </Section>
      <AttachmentViewer file={large ? (shown ?? null) : null} onClose={() => setLarge(false)} />
    </div>
  );
}
