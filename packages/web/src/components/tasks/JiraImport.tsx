import { useEffect, useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { JIRA_DEFAULT_JQL, JIRA_PAGE_SIZE, JiraSite, jiraLink, type JiraConnection, type Workspace } from '@cocoon/protocol';
import { ExternalLink, Import, Search } from 'lucide-react';
import { qk } from '../../api/keys';
import { useWorkspaces } from '../../api/queries';
import { rpc } from '../../api/rpc';
import { useAction } from '../../api/useAction';
import { useT } from '../../i18n';
import { Button } from '../Button';
import { Card, CardBody, CardHeader } from '../Card';
import { ConfirmDialog, Dialog } from '../Dialog';
import { Checkbox, Field, Input, Select } from '../Field';
import { SecretInput } from '../SecretInput';
import { ErrorState, LoadingState } from '../States';
import { PriorityIcon } from './TaskBits';

const useConnection = () => useQuery({ queryKey: qk.jiraConnection, queryFn: () => rpc('jira.status'), staleTime: 0 });

/** The token is only held while editing. A site change always needs a new one. */
function ConnectionForm({ previous, done, cancel = done }: { previous: JiraConnection | null; done: () => void; cancel?: () => void }) {
  const t = useT();
  const id = useId();
  const [site, setSite] = useState(previous?.site ?? '');
  const [email, setEmail] = useState(previous?.email ?? '');
  const [scoped, setScoped] = useState(previous?.scoped ?? true);
  const [token, setToken] = useState('');
  const address = site.trim() && !site.includes('://') ? 'https://' + site.trim() : site.trim();
  const validSite = JiraSite.safeParse(address).success;
  const save = useAction(() => rpc('jira.configure', { site: address, email: email.trim(), scoped, token: token.trim(), previousId: previous?.id ?? null }), {
    invalidate: [qk.jiraConnection],
    success: t('jira.connected'),
    error: t('jira.connectError'),
    onSuccess: () => { setToken(''); done(); },
  });
  return (
    <form className="space-y-4" onSubmit={(e) => {
      e.preventDefault();
      if (validSite && token.trim() && !save.isPending) save.mutate();
    }}>
      <p className="text-sm text-fg-muted">{t('jira.personal')}</p>
      <Field label={t('jira.site')} htmlFor={id + '-site'} error={site && !validSite ? t('jira.siteError') : undefined}>
        <Input id={id + '-site'} placeholder="https://team.atlassian.net" required value={site} onChange={(e) => setSite(e.target.value)} />
      </Field>
      <Field label={t('jira.email')} htmlFor={id + '-email'}>
        <Input id={id + '-email'} type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      </Field>
      <Field label={t('jira.token')} htmlFor={id + '-token'} hint={
        <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-accent hover:underline">
          {t('jira.createToken')} <ExternalLink className="size-3" />
        </a>
      }>
        <SecretInput id={id + '-token'} required maxLength={4096} value={token} onChange={(e) => setToken(e.target.value)} />
      </Field>
      <Checkbox checked={scoped} onChange={setScoped} label={t('jira.scoped')} description={t('jira.scopeHint')} />
      <div className="flex justify-end gap-2">
        <Button onClick={cancel} disabled={save.isPending}>{t('common.cancel')}</Button>
        <Button type="submit" variant="primary" loading={save.isPending} disabled={!validSite || !email.trim() || !token.trim()}>{t('jira.connect')}</Button>
      </div>
    </form>
  );
}

export function JiraSettings() {
  const t = useT();
  const connection = useConnection();
  const [edit, setEdit] = useState(false);
  const [remove, setRemove] = useState<JiraConnection | null>(null);
  const disconnect = useAction((connectionId: string) => rpc('jira.disconnect', { connectionId }), {
    invalidate: [qk.jiraConnection],
    success: t('jira.disconnected'),
    error: t('common.deleteFailed'),
    onSuccess: () => setRemove(null),
  });
  const current = connection.data;
  return (
    <Card>
      <CardHeader title="Jira Cloud" description={t('jira.personal')} />
      <CardBody>
        {connection.isPending ? <LoadingState /> : connection.error ? <ErrorState error={connection.error} onRetry={() => void connection.refetch()} /> : (
          <div className="flex flex-wrap items-center gap-2">
            {current && <span className="mr-auto text-sm break-all">{current.site} · {current.email}</span>}
            <Button onClick={() => setEdit(true)}>{current ? t('common.edit') : t('jira.connect')}</Button>
            {current && <Button onClick={() => setRemove(current)}>{t('jira.disconnect')}</Button>}
          </div>
        )}
      </CardBody>
      <Dialog open={edit} onClose={() => setEdit(false)} title="Jira Cloud">
        {edit && <ConnectionForm key={current?.id} previous={current ?? null} done={() => setEdit(false)} />}
      </Dialog>
      <ConfirmDialog open={!!remove} onClose={() => setRemove(null)} title={t('jira.disconnect')} message={t('jira.disconnectHint')}
        confirmLabel={t('jira.disconnect')} danger loading={disconnect.isPending} onConfirm={() => remove && disconnect.mutate(remove.id)} />
    </Card>
  );
}

export function JiraImport({ workspace }: { workspace?: Workspace }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const workspaces = useWorkspaces().data;
  if (!workspaces?.length) return null;
  return (
    <>
      <Button icon={<Import className="size-4" />} onClick={() => setOpen(true)}>{t('jira.import')}</Button>
      {open && <ImportDialog workspace={workspace} choices={workspaces} close={() => setOpen(false)} />}
    </>
  );
}

function ImportDialog({ workspace, choices, close }: { workspace?: Workspace; choices: Workspace[]; close: () => void }) {
  const t = useT();
  const connection = useConnection();
  const [selected, setSelected] = useState(workspace?.id ?? choices[0]!.id);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const target = choices.find((w) => w.id === selected);
  const current = connection.data;
  return (
    <Dialog open onClose={close} title={t('jira.import')} size={current && !editing ? 'xl' : 'md'} dismissable={!busy}>
      {connection.isPending ? <LoadingState /> : connection.error ? <ErrorState error={connection.error} onRetry={() => void connection.refetch()} />
        : !current || editing ? <ConnectionForm key={current?.id} previous={current ?? null} done={() => setEditing(false)} cancel={() => current ? setEditing(false) : close()} />
        : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="min-w-0 flex-1 text-fg-muted break-all">{current.site} · {current.email}</span>
              <Button size="sm" disabled={busy} onClick={() => setEditing(true)}>{t('common.edit')}</Button>
            </div>
            <Field label={t('jira.workspace')} htmlFor="jira-workspace">
              <Select id="jira-workspace" disabled={busy} value={target?.id ?? ''} onChange={(e) => setSelected(e.target.value)}>
                {!target && <option value="" disabled>{t('jira.workspace')}</option>}
                {choices.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
              </Select>
            </Field>
            {target && <IssuePicker key={current.id + target.id} connectionId={current.id} workspace={target} close={close} setBusy={setBusy} />}
          </div>
        )}
    </Dialog>
  );
}

function IssuePicker({ connectionId, workspace, close, setBusy }: { connectionId: string; workspace: Workspace; close: () => void; setBusy: (busy: boolean) => void }) {
  const t = useT();
  const [draft, setDraft] = useState(JIRA_DEFAULT_JQL);
  const [jql, setJql] = useState(draft);
  const [pages, setPages] = useState<string[]>([]);
  const [selected, setSelected] = useState<Map<string, string>>(new Map());
  const [queue, setQueue] = useState(false);
  const nextPageToken = pages.at(-1);
  const workspaceId = workspace.id;
  const issues = useQuery({
    queryKey: ['jira.issues', connectionId, workspaceId, jql, nextPageToken],
    queryFn: () => rpc('jira.issues', { workspaceId, connectionId, jql, nextPageToken }),
    gcTime: 0, staleTime: Infinity, retry: false, refetchOnWindowFocus: false,
  });
  const submit = useAction(() => rpc('jira.import_issues', {
    workspaceId, connectionId, issueIds: [...selected.keys()], status: queue ? 'queued' : 'backlog',
  }), {
    invalidate: [qk.tasks, qk.workspaces],
    success: ({ tasks, skipped }) => t('jira.done', { count: tasks.length, skipped, workspace: workspace.name }),
    error: t('jira.failed'),
    onSuccess: close,
  });
  useEffect(() => {
    setBusy(submit.isPending);
    return () => setBusy(false);
  }, [setBusy, submit.isPending]);
  const next = issues.data?.nextPageToken;
  const toggle = (id: string, key: string, on: boolean) => setSelected((prev) => {
    const copy = new Map(prev);
    if (on) copy.set(id, key);
    else copy.delete(id);
    return copy;
  });
  return (
    <>
      <form className="flex items-end gap-2" onSubmit={(e) => {
        e.preventDefault();
        if (!draft.trim()) return;
        if (jql === draft.trim() && !pages.length) void issues.refetch();
        setJql(draft.trim());
        setPages([]);
        setSelected(new Map());
      }}>
        <Field label={t('jira.query')} htmlFor="jira-jql" className="min-w-0 flex-1">
          <Input id="jira-jql" maxLength={4096} value={draft} onChange={(e) => setDraft(e.target.value)} />
        </Field>
        <Button type="submit" icon={<Search className="size-4" />} disabled={!draft.trim() || submit.isPending} loading={issues.isFetching}>{t('jira.search')}</Button>
      </form>
      {issues.isPending ? <LoadingState /> : issues.error ? <ErrorState error={issues.error} onRetry={() => void issues.refetch()} /> : (
        <div className="max-h-[38vh] overflow-y-auto rounded-lg border border-line">
          {!issues.data.issues.length && <p className="p-5 text-sm text-fg-muted">{t('jira.empty')}</p>}
          <ul className="divide-y divide-line">
            {issues.data.issues.map((issue) => (
              <li key={issue.id} className="space-y-1 px-3 py-2">
                <div className="flex items-start justify-between gap-3">
                  <Checkbox checked={selected.has(issue.id)} onChange={(on) => toggle(issue.id, issue.key, on)}
                    disabled={!!issue.taskId || submit.isPending || (!selected.has(issue.id) && selected.size >= JIRA_PAGE_SIZE)}
                    label={<span className="wrap-anywhere">{issue.title}</span>}
                    description={<span className="flex flex-wrap items-center gap-2"><PriorityIcon priority={issue.priority} />{issue.type} · {issue.status}{issue.taskId && ' · ' + t('jira.already')}</span>} />
                  <a href={jiraLink(issue)} target="_blank" rel="noopener noreferrer" className="inline-flex shrink-0 items-center gap-1 text-xs text-accent hover:underline">
                    {issue.key}<ExternalLink className="size-3" />
                  </a>
                </div>
                {issue.description && (
                  <details className="ml-6 text-xs text-fg-muted">
                    <summary className="cursor-pointer">{t('jira.preview')}</summary>
                    <p className="mt-1 whitespace-pre-wrap wrap-anywhere">{issue.description}</p>
                  </details>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-xs text-fg-muted">{t('jira.selected', { count: selected.size, limit: JIRA_PAGE_SIZE })}</span>
        {selected.size > 0 && <Button size="sm" onClick={() => setSelected(new Map())} disabled={submit.isPending}>{t('jira.clear')}</Button>}
        <Button size="sm" disabled={!pages.length || submit.isPending} onClick={() => setPages(pages.slice(0, -1))}>{t('common.back')}</Button>
        <Button size="sm" disabled={!next || submit.isPending} onClick={() => next && setPages([...pages, next])}>{t('common.next')}</Button>
      </div>
      {!!selected.size && <p className="text-xs text-fg-muted">{[...selected.values()].join(', ')}</p>}
      <Checkbox checked={queue} onChange={setQueue} disabled={submit.isPending} label={t('jira.queue')} description={t('jira.queueHint')} />
      <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
        <Button onClick={close} disabled={submit.isPending}>{t('common.cancel')}</Button>
        <Button variant="primary" loading={submit.isPending} disabled={!selected.size} onClick={() => submit.mutate()}>{t(queue ? 'jira.queueAction' : 'jira.backlog', { count: selected.size })}</Button>
      </div>
    </>
  );
}
