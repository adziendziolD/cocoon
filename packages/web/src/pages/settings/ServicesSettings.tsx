import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ContainerConfig,
  ENV_NAME,
  isReservedEnvName,
  joinCommand,
  localize,
  SERVICE_ID,
  SERVICE_IDLE_MINUTES,
  SERVICE_KINDS,
  SERVICE_PRESETS,
  splitCommand,
  type ServiceInfo,
  type ServiceKind,
  type ServiceKindInfo,
  type ServicePreset,
} from '@cocoon/protocol';
import { Box, Check, ChevronDown, ChevronRight, Database, ExternalLink, KeyRound, Mail, Pencil, Play, Plus, Server, Square, Trash2, Zap } from 'lucide-react';
import { qk } from '../../api/keys';
import { useServices } from '../../api/queries';
import { describeError, rpc } from '../../api/rpc';
import { useAction } from '../../api/useAction';
import { Badge } from '../../components/Badge';
import { Button, IconButton } from '../../components/Button';
import { Card, CardBody, CardHeader } from '../../components/Card';
import { CodeBlock } from '../../components/CodeBlock';
import { ConfirmDialog, Dialog } from '../../components/Dialog';
import { Checkbox, ChoiceCard, Field, Input, Toggle } from '../../components/Field';
import { Callout } from '../../components/HelpText';
import { fromRows, KeyValueEditor, toRows, type KeyValueRow } from '../../components/KeyValueEditor';
import { SecretInput } from '../../components/SecretInput';
import { SecretValue, ServiceStatusBadge } from '../../components/ServiceBits';
import { ErrorState, LoadingState, Spinner } from '../../components/States';
import { useToast } from '../../components/Toast';
import { rich, useLanguage, useT, type TFunction } from '../../i18n';
import { useBackend } from '../../lib/backend';
import { SERVICE_ICON, serviceLabel } from '../../lib/services';

const KINDS = Object.keys(SERVICE_KINDS) as ServiceKind[];
const CATEGORIES: Array<ServiceKindInfo['category']> = ['database', 'mock', 'container'];

/** Whether CoCoon can run containers for managed services (not with bubblewrap). */
function useManagedSupported() {
  const backend = useBackend();
  return { supported: backend.kind !== 'bwrap' && backend.kind !== 'kubernetes' && backend.capabilities.images !== false, name: backend.name ?? '' };
}

export function ServicesSettings() {
  const t = useT();
  const services = useServices();
  const [adding, setAdding] = useState<{ kind: ServiceKind; preset?: string } | null>(null);

  if (services.isLoading) return <LoadingState />;
  if (services.error) return <ErrorState error={services.error} onRetry={() => services.refetch()} />;
  const list = services.data ?? [];

  return (
    <div className="space-y-6">
      <Callout tone="info" title={t('services.introTitle')}>
        <p>{t('services.intro')}</p>
        <p className="mt-1.5">{t('services.introAgents')}</p>
      </Callout>

      <Card>
        <CardHeader icon={<Server className="size-4.5" />} title={t('services.listTitle')} description={t('services.listDescription')} />
        {list.length === 0 ? (
          <CardBody className="py-8 text-center text-sm text-fg-muted">{t('services.empty')}</CardBody>
        ) : (
          <ul className="divide-y divide-line">
            {list.map((s) => (
              <ServiceRow key={s.id} service={s} all={list} />
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <CardHeader icon={<Plus className="size-4.5" />} title={t('services.catalogTitle')} description={t('services.catalogDescription')} />
        <CardBody className="space-y-5">
          {CATEGORIES.map((cat) => {
            const Icon = SERVICE_ICON[cat];
            return (
              <section key={cat}>
                <h3 className="mb-2.5 flex items-center gap-2 text-sm font-semibold text-fg">
                  <Icon className="size-4 text-fg-muted" />
                  {t(`services.category.${cat}`)}
                </h3>
                <div className="grid gap-3 sm:grid-cols-2">
                  {cat === 'container' &&
                    Object.keys(SERVICE_PRESETS).map((p) => (
                      <CatalogCard key={p} kind="container" preset={p} added={list.some((s) => s.id === p)} onAdd={() => setAdding({ kind: 'container', preset: p })} />
                    ))}
                  {KINDS.filter((k) => SERVICE_KINDS[k].category === cat).map((k) => (
                    <CatalogCard key={k} kind={k} added={k !== 'container' && list.some((s) => s.kind === k)} onAdd={() => setAdding({ kind: k })} />
                  ))}
                </div>
              </section>
            );
          })}
        </CardBody>
      </Card>

      {adding && <AddServiceDialog kind={adding.kind} preset={adding.preset} onClose={() => setAdding(null)} />}
    </div>
  );
}

function CatalogCard({ kind, preset, added, onAdd }: { kind: ServiceKind; preset?: string; added: boolean; onAdd: () => void }) {
  const t = useT();
  const { lang } = useLanguage();
  const info = SERVICE_KINDS[kind];
  const presetInfo = preset ? SERVICE_PRESETS[preset] : undefined;
  const managed = useManagedSupported();
  const unavailable = info.category !== 'database' && !managed.supported;
  return (
    <div className="flex flex-col rounded-xl border border-line bg-surface-2/30 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-fg">{presetInfo?.label ?? (kind === 'container' ? t('services.container.custom') : info.label)}</span>
        {added && (
          <Badge tone="green">
            <Check className="size-3" /> {t('services.added')}
          </Badge>
        )}
      </div>
      <p className="mt-1 flex-1 text-sm leading-relaxed text-fg-muted">{localize(presetInfo?.description ?? info.description, lang)}</p>
      <div className="mt-3 flex items-center gap-2">
        <Button size="sm" variant={added ? 'secondary' : 'primary'} icon={<Plus className="size-3.5" />} onClick={onAdd} disabled={unavailable}>
          {added ? t('services.addAnother') : t('common.add')}
        </Button>
        {unavailable && <span className="text-xs text-fg-subtle">{t('services.mockNeedsContainers')}</span>}
      </div>
    </div>
  );
}

function ServiceRow({ service: s, all }: { service: ServiceInfo; all: ServiceInfo[] }) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const info = SERVICE_KINDS[s.kind];
  const name = serviceLabel(s, all);
  const Icon = SERVICE_ICON[info.category];
  // One container per sandbox: no shared container to pause, test or keep data of.
  const perSandbox = s.container?.scope === 'sandbox';
  const [credsOpen, setCredsOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [deleteData, setDeleteData] = useState(false);
  const setCache = (next: ServiceInfo) => qc.setQueryData<ServiceInfo[]>(qk.services, (old) => old?.map((x) => (x.id === next.id ? next : x)));

  const update = useAction((attach: 'all' | 'manual') => rpc('services.update', { serviceId: s.id, attach }), {
    success: (_, attach) => (attach === 'all' ? t('services.autoAttachOn') : t('services.autoAttachOff')),
    error: t('services.updateFailed'),
    onSuccess: setCache,
  });
  const updateAutoStop = useAction((autoStop: boolean) => rpc('services.update', { serviceId: s.id, autoStop }), {
    success: (_, autoStop) => (autoStop ? t('services.autoStopOn') : t('services.autoStopOff')),
    error: t('services.updateFailed'),
    onSuccess: setCache,
  });
  const start = useAction(() => rpc('services.start', { serviceId: s.id }), { success: t('services.started'), error: t('services.startFailed'), onSuccess: setCache });
  const stop = useAction(() => rpc('services.stop', { serviceId: s.id }), { success: t('services.stopped'), error: t('services.stopFailed'), onSuccess: setCache });
  const test = useAction(() => rpc('services.test', { serviceId: s.id }), {
    error: t('services.testFailed'),
    invalidate: [qk.services],
    onSuccess: (r) => {
      if (r.ok) toast.success(r.version ? t('services.testOkVersion', { version: r.version }) : t('services.testOk'));
      else toast.error(t('services.testFailed'), r.error);
    },
  });
  const remove = useAction(() => rpc('services.remove', { serviceId: s.id, deleteData: s.mode === 'managed' && deleteData }), {
    success: t('services.remove.success'),
    error: t('services.remove.failed'),
    invalidate: [qk.services, qk.serviceConnectionsAll, qk.sandboxes],
    onSuccess: () => setRemoveOpen(false),
  });

  const busy = s.status === 'starting' || s.status === 'pulling';
  return (
    <li className="px-5 py-4">
      <div className="flex flex-wrap items-start gap-3">
        <Icon className="mt-0.5 size-4 text-fg-subtle" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-fg">{name}</span>
            <ServiceStatusBadge status={s.status} />
            <Badge tone="gray">{t(`services.mode.${s.mode}`)}</Badge>
            {perSandbox && <Badge tone="blue">{t('services.scope.sandbox')}</Badge>}
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-fg-muted">
            {s.version && <span>{t('services.version', { version: s.version })}</span>}
            {s.container && (
              <span className="font-mono">
                {s.image} · {s.container.port}
              </span>
            )}
            {s.mode === 'external' && s.host && (
              <span className="font-mono">
                {s.host}:{s.port ?? info.port}
              </span>
            )}
            <span>{t('services.sandboxCount', { count: s.sandboxes.length })}</span>
            {s.workspaceId && <span>{t('services.workspaceBound', { id: s.workspaceId })}</span>}
          </div>
          {s.error && (s.status === 'error' || s.status === 'unsupported') && (
            <p className="text-xs break-words text-red-600 dark:text-red-400">{s.error}</p>
          )}
          <div className="pt-1">
            <Toggle
              checked={s.attach === 'all'}
              onChange={(v) => update.mutate(v ? 'all' : 'manual')}
              disabled={update.isPending}
              label={t('services.autoAttach')}
              description={t('services.autoAttachHint')}
            />
          </div>
          {s.mode === 'managed' && !perSandbox && (
            <div className="pt-1">
              <Toggle
                checked={s.autoStop !== false}
                onChange={(v) => updateAutoStop.mutate(v)}
                disabled={updateAutoStop.isPending}
                label={t('services.autoStop')}
                description={t('services.autoStopHint', { minutes: SERVICE_IDLE_MINUTES })}
              />
            </div>
          )}
        </div>
        <div className="flex basis-full flex-wrap items-center gap-1.5 pl-7">
          {s.mode === 'managed' && s.status === 'idle' && (
            <Button size="sm" variant="primary" icon={<Play className="size-3.5" />} loading={start.isPending} onClick={() => start.mutate()}>
              {t('services.start')}
            </Button>
          )}
          {s.mode === 'managed' &&
            (s.status === 'running' || s.status === 'idle' || busy ? (
              <Button size="sm" icon={<Square className="size-3.5" />} loading={stop.isPending} onClick={() => stop.mutate()}>
                {t('services.stop')}
              </Button>
            ) : s.status !== 'unsupported' ? (
              <Button size="sm" variant="primary" icon={<Play className="size-3.5" />} loading={start.isPending} onClick={() => start.mutate()}>
                {t('services.start')}
              </Button>
            ) : null)}
          {!perSandbox && (
            <Button size="sm" icon={<Zap className="size-3.5" />} loading={test.isPending} onClick={() => test.mutate()} disabled={busy}>
              {t('services.test')}
            </Button>
          )}
          {s.kind === 'container' && (
            <Button size="sm" icon={<Pencil className="size-3.5" />} onClick={() => setEditOpen(true)}>
              {t('common.edit')}
            </Button>
          )}
          {info.category === 'database' && (
            <Button size="sm" icon={<KeyRound className="size-3.5" />} onClick={() => setCredsOpen(true)} disabled={s.status !== 'running'}>
              {t('services.credentials')}
            </Button>
          )}
          {s.webUrl && (
            <a
              href={s.webUrl}
              target="_blank"
              rel="noreferrer"
              title={t('services.webHint')}
              className="inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-fg ring-1 ring-line-strong ring-inset hover:bg-surface-2"
            >
              {s.kind === 'mailpit' ? <Mail className="size-3.5" /> : <ExternalLink className="size-3.5" />}
              {s.kind === 'mailpit' ? t('services.openMailbox') : t('services.openWeb')}
            </a>
          )}
          <IconButton
            label={t('common.remove')}
            icon={<Trash2 className="size-4" />}
            onClick={() => {
              setDeleteData(false);
              setRemoveOpen(true);
            }}
          />
        </div>
      </div>

      {credsOpen && <CredentialsDialog service={s} name={name} onClose={() => setCredsOpen(false)} />}
      {editOpen && <AddServiceDialog kind={s.kind} service={s} onClose={() => setEditOpen(false)} />}

      <ConfirmDialog
        open={removeOpen}
        onClose={() => setRemoveOpen(false)}
        onConfirm={() => remove.mutate()}
        loading={remove.isPending}
        danger
        title={t('services.remove.title')}
        confirmLabel={t('common.remove')}
        message={
          <div className="space-y-3">
            <p>{rich(t('services.remove.text'), { name: <strong className="text-fg">{name}</strong> })}</p>
            {s.mode === 'managed' && !perSandbox && (
              <Checkbox checked={deleteData} onChange={setDeleteData} label={t('services.remove.deleteData')} description={t('services.remove.deleteDataHint')} />
            )}
          </div>
        }
      />
    </li>
  );
}

function CredentialsDialog({ service, name, onClose }: { service: ServiceInfo; name: string; onClose: () => void }) {
  const t = useT();
  const creds = useQuery({
    queryKey: qk.serviceCredentials(service.id),
    queryFn: () => rpc('services.credentials', { serviceId: service.id }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const c = creds.data;
  return (
    <Dialog open onClose={onClose} title={t('services.cred.title', { name })} description={t('services.cred.description')} footer={<Button onClick={onClose}>{t('common.close')}</Button>}>
      {creds.isLoading ? (
        <LoadingState />
      ) : creds.error || !c ? (
        <ErrorState error={creds.error} onRetry={() => creds.refetch()} />
      ) : (
        <div className="space-y-3">
          <Field label={t('services.cred.url')}>
            <SecretValue value={c.url} secret={c.password} />
          </Field>
          <Field label={t('services.cred.host')}>
            <SecretValue value={`${c.host}:${c.port}`} />
          </Field>
          {c.user && (
            <Field label={t('services.cred.user')}>
              <SecretValue value={c.user} />
            </Field>
          )}
          {c.password && (
            <Field label={t('services.cred.password')}>
              <SecretValue value={c.password} mask />
            </Field>
          )}
          <Callout tone="warning">{t('services.cred.serverOnly')}</Callout>
          <CodeBlock title={t('services.cred.tunnel')} code={`ssh -N -L ${c.port}:127.0.0.1:${c.port} <user>@<cocoon-server>`} />
        </div>
      )}
    </Dialog>
  );
}

interface ContainerDraft {
  id: string;
  scope: 'server' | 'sandbox';
  port: string;
  extraPorts: string;
  env: KeyValueRow[];
  sandboxEnv: KeyValueRow[];
  /** from → to */
  files: KeyValueRow[];
  entrypoint: string;
  command: string;
  readyCommand: string;
  dataPath: string;
  memoryMb: string;
}

function containerDraft(id: string, c: ServicePreset['container'] | undefined, memoryMb: number | undefined): ContainerDraft {
  return {
    id,
    scope: c?.scope ?? 'server',
    port: c?.port ? String(c.port) : '',
    extraPorts: c?.extraPorts?.join(' ') ?? '',
    env: toRows(c?.env),
    sandboxEnv: toRows(c?.sandboxEnv),
    files: c?.files?.map((f) => [f.from, f.to]) ?? [],
    entrypoint: c?.entrypoint ? joinCommand(c.entrypoint) : '',
    command: c?.command ? joinCommand(c.command) : '',
    readyCommand: c?.readyCommand ? joinCommand(c.readyCommand) : '',
    dataPath: c?.dataPath ?? '',
    memoryMb: memoryMb ? String(memoryMb) : '',
  };
}

const isPort = (s: string) => /^\d{1,5}$/.test(s) && Number(s) >= 1 && Number(s) <= 65535;
const portList = (s: string) => s.split(/[\s,]+/).filter(Boolean);
/** Same rule as the server: absolute, no trailing "/", no "//", "." or "..". */
const isContainerPath = (p: string) => ContainerConfig.shape.dataPath.unwrap().safeParse(p).success;
const envKeys = (rows: KeyValueRow[]) => rows.map(([k]) => k.trim()).filter(Boolean);
const usedFiles = (d: ContainerDraft) => (d.scope === 'sandbox' ? d.files.filter(([from, to]) => from.trim() || to.trim()) : []);

/** Client-side checks with friendly texts; the server validates everything again. */
function containerErrors(t: TFunction, d: ContainerDraft, image: string, taken: boolean) {
  const e: Partial<Record<'id' | 'image' | 'port' | 'extraPorts' | 'env' | 'sandboxEnv' | 'memoryMb' | 'dataPath' | 'files', string>> = {};
  const id = d.id.trim();
  if (!SERVICE_ID.test(id)) e.id = t('services.container.idInvalid');
  else if (taken) e.id = t('services.container.idTaken');
  if (!image.trim()) e.image = t('services.add.imageRequired');
  if (!isPort(d.port.trim())) e.port = t('services.container.portInvalid');
  const extra = portList(d.extraPorts);
  if (!extra.every(isPort)) e.extraPorts = t('services.container.portInvalid');
  else if (extra.length > 10) e.extraPorts = t('services.container.tooMany', { max: 10 });
  if (!envKeys(d.env).every((k) => ENV_NAME.test(k))) e.env = t('services.container.envNameInvalid');
  if (!envKeys(d.sandboxEnv).every((k) => ENV_NAME.test(k) && !isReservedEnvName(k))) e.sandboxEnv = t('services.container.sandboxEnvNameInvalid');
  const mem = d.memoryMb.trim();
  if (mem && !(/^\d+$/.test(mem) && Number(mem) >= 128)) e.memoryMb = t('services.container.memoryInvalid');
  if (d.dataPath.trim() && !isContainerPath(d.dataPath.trim())) e.dataPath = t('services.container.pathInvalid');
  const files = usedFiles(d);
  if (files.some(([from, to]) => !isContainerPath(from.trim()) || !isContainerPath(to.trim()))) e.files = t('services.container.pathInvalid');
  else if (files.length > 10) e.files = t('services.container.tooMany', { max: 10 });
  return e;
}

/** The container settings as sent to the server; empty fields are left out (= the image's defaults). */
function containerConfig(d: ContainerDraft) {
  const argv = (s: string) => {
    const a = splitCommand(s);
    return a.length ? a : undefined;
  };
  const record = (rows: KeyValueRow[]) => {
    const r = fromRows(rows);
    return Object.keys(r).length ? r : undefined;
  };
  const extra = portList(d.extraPorts).map(Number);
  const files = usedFiles(d).map(([from, to]) => ({ from: from.trim(), to: to.trim() }));
  return {
    scope: d.scope,
    port: Number(d.port),
    extraPorts: extra.length ? extra : undefined,
    env: record(d.env),
    sandboxEnv: record(d.sandboxEnv),
    entrypoint: argv(d.entrypoint),
    command: argv(d.command),
    readyCommand: argv(d.readyCommand),
    dataPath: d.dataPath.trim() || undefined,
    files: files.length ? files : undefined,
  };
}

/** Adds a service, or edits a custom container (`service` set; its id and scope stay fixed). */
function AddServiceDialog({ kind, preset, service, onClose }: { kind: ServiceKind; preset?: string; service?: ServiceInfo; onClose: () => void }) {
  const t = useT();
  const { lang } = useLanguage();
  const toast = useToast();
  const qc = useQueryClient();
  const list = useServices().data ?? [];
  const info = SERVICE_KINDS[kind];
  const presetInfo = preset ? SERVICE_PRESETS[preset] : undefined;
  const isContainer = kind === 'container';
  const name = service ? serviceLabel(service, list) : (presetInfo?.label ?? (isContainer ? t('services.container.custom') : info.label));
  const managedInfo = useManagedSupported();
  const canExternal = info.category === 'database';
  const [mode, setMode] = useState<'managed' | 'external'>(managedInfo.supported || !canExternal ? 'managed' : 'external');
  const [image, setImage] = useState(service?.image ?? presetInfo?.image ?? '');
  const [d, setD] = useState(() =>
    containerDraft(service?.id ?? (preset && !list.some((s) => s.id === preset) ? preset : ''), service?.container ?? presetInfo?.container, service?.memoryMb),
  );
  const set = (patch: Partial<ContainerDraft>) => setD((old) => ({ ...old, ...patch }));
  const perSandbox = isContainer && d.scope === 'sandbox';
  // One container per sandbox costs memory in every sandbox, so it is opt-in per sandbox by default.
  const [attachAll, setAttachAll] = useState(service ? service.attach === 'all' : !perSandbox);
  const [attachExisting, setAttachExisting] = useState(true);
  const [autoStop, setAutoStop] = useState(service?.autoStop !== false);
  const [host, setHost] = useState('localhost');
  const [port, setPort] = useState(String(info.port));
  const [adminUser, setAdminUser] = useState(info.defaultAdminUser ?? '');
  const [adminPassword, setAdminPassword] = useState('');
  const [tls, setTls] = useState(false);
  const [advanced, setAdvanced] = useState(!!(d.entrypoint || d.command || d.readyCommand || d.dataPath || d.memoryMb || d.files.length));
  const [touched, setTouched] = useState(false);

  // Once system.info has loaded, switch away from an impossible mode.
  useEffect(() => {
    if (!managedInfo.supported && canExternal) setMode('external');
  }, [managedInfo.supported, canExternal]);

  const managedParams = () =>
    isContainer
      ? {
          image: image.trim(),
          memoryMb: d.memoryMb.trim() ? Number(d.memoryMb) : undefined,
          autoStop: perSandbox ? undefined : autoStop,
          container: containerConfig(d),
        }
      : { image: image.trim() || undefined, autoStop };
  const attach = attachAll ? ('all' as const) : ('manual' as const);

  const add = useMutation({
    mutationFn: () =>
      service
        ? // An empty memory field resets the limit to the default (null); undefined would keep the old one.
          rpc('services.update', { serviceId: service.id, attach, ...managedParams(), ...(isContainer && !d.memoryMb.trim() && { memoryMb: null }) })
        : rpc('services.add', {
            kind,
            mode,
            attach,
            attachExisting: attachAll && attachExisting,
            // The preset label only fits the preset's own id; other ids show as themselves.
            ...(isContainer && { id: d.id.trim(), label: preset && d.id.trim() === preset ? presetInfo?.label : undefined }),
            ...(mode === 'managed'
              ? managedParams()
              : {
                  host: host.trim(),
                  port: Number(port) || info.port,
                  adminUser: info.externalAuth ? adminUser.trim() || undefined : undefined,
                  adminPassword: info.externalAuth ? adminPassword || undefined : undefined,
                  tls,
                }),
          }),
    onSuccess: (s) => {
      qc.setQueryData<ServiceInfo[]>(qk.services, (old) => (old ? [...old.filter((x) => x.id !== s.id), s] : old));
      void qc.invalidateQueries({ queryKey: qk.services });
      void qc.invalidateQueries({ queryKey: qk.sandboxes });
      void qc.invalidateQueries({ queryKey: qk.serviceConnectionsAll });
      toast.success(
        service
          ? t('services.edit.success', { name })
          : mode === 'managed'
            ? t('services.add.successManaged', { name })
            : t('services.add.success', { name }),
      );
      onClose();
    },
  });

  const errors = isContainer && mode === 'managed' ? containerErrors(t, d, image, !service && list.some((s) => s.id === d.id.trim())) : {};
  const shown = touched ? errors : {};
  const hostError = touched && mode === 'external' && !host.trim() ? t('services.add.hostRequired') : undefined;
  const impossible = mode === 'managed' && !managedInfo.supported;
  const submit = () => {
    setTouched(true);
    if (mode === 'external' && !host.trim()) return;
    if (errors.memoryMb || errors.dataPath || errors.files) setAdvanced(true);
    if (Object.keys(errors).length) return;
    add.mutate();
  };
  const setScope = (scope: ContainerDraft['scope']) => {
    set({ scope });
    setAttachAll(scope === 'server');
  };

  const imageField = (
    <Field
      label={t('services.add.image')}
      htmlFor="svc-image"
      optional={!isContainer}
      error={shown.image}
      hint={info.images[0] ? t('services.add.imageHint', { name: info.label, image: info.images[0].ref }) : t('services.container.imageHint')}
    >
      <Input
        id="svc-image"
        list="svc-image-suggestions"
        className="font-mono"
        value={image}
        placeholder={info.images[0]?.ref}
        invalid={!!shown.image}
        onChange={(e) => setImage(e.target.value)}
      />
      <datalist id="svc-image-suggestions">
        {info.images.map((img, i) => (
          <option key={img.ref} value={img.ref} label={i === 0 ? `${img.label} (${t('common.default')})` : img.label} />
        ))}
      </datalist>
    </Field>
  );

  return (
    <Dialog
      open
      onClose={onClose}
      dismissable={!add.isPending}
      size={isContainer ? 'lg' : 'md'}
      title={service ? t('services.edit.title', { name }) : t('services.add.title', { name })}
      description={localize(presetInfo?.description ?? info.description, lang)}
      footer={
        <>
          <Button onClick={onClose} disabled={add.isPending}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" icon={service ? undefined : <Plus className="size-4" />} onClick={submit} loading={add.isPending} disabled={impossible}>
            {service ? t('common.save') : t('services.add.submit')}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        {canExternal ? (
          <div className="space-y-2.5">
            <div className="text-sm font-medium text-fg">{t('services.add.how')}</div>
            <ChoiceCard
              selected={mode === 'managed'}
              onSelect={() => setMode('managed')}
              disabled={!managedInfo.supported}
              icon={<Server className="size-5" />}
              title={t('services.add.managed')}
              description={managedInfo.supported ? t('services.add.managedText') : t('services.add.managedUnavailable', { name: managedInfo.name })}
            />
            <ChoiceCard
              selected={mode === 'external'}
              onSelect={() => setMode('external')}
              icon={<Database className="size-5" />}
              title={t('services.add.external')}
              description={t('services.add.externalText')}
            />
          </div>
        ) : (
          !managedInfo.supported && <Callout tone="warning">{t('services.add.managedUnavailableMock', { name: managedInfo.name })}</Callout>
        )}

        {service && <Callout tone="info">{t('services.edit.note')}</Callout>}

        {mode === 'managed' && managedInfo.supported && !isContainer && imageField}

        {isContainer && !impossible && (
          <div className="space-y-4">
            <div className="space-y-2.5">
              <div className="text-sm font-medium text-fg">{t('services.container.scope')}</div>
              <ChoiceCard
                selected={d.scope === 'sandbox'}
                onSelect={() => setScope('sandbox')}
                disabled={!!service}
                icon={<Box className="size-5" />}
                title={t('services.container.scopeSandbox')}
                description={t('services.container.scopeSandboxText', { port: d.port.trim() || '…' })}
              />
              <ChoiceCard
                selected={d.scope === 'server'}
                onSelect={() => setScope('server')}
                disabled={!!service}
                icon={<Server className="size-5" />}
                title={t('services.container.scopeServer')}
                description={t('services.container.scopeServerText', { id: d.id.trim() || '…', port: d.port.trim() || '…' })}
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('services.container.id')} htmlFor="svc-id" hint={t('services.container.idHint')} error={shown.id}>
                <Input id="svc-id" className="font-mono" value={d.id} disabled={!!service} invalid={!!shown.id} onChange={(e) => set({ id: e.target.value })} />
              </Field>
              {imageField}
            </div>
            <div className="grid gap-3 sm:grid-cols-[160px_1fr]">
              <Field label={t('services.add.port')} htmlFor="svc-cport" hint={t('services.container.portHint')} error={shown.port}>
                <Input id="svc-cport" type="number" min={1} max={65535} value={d.port} invalid={!!shown.port} onChange={(e) => set({ port: e.target.value })} />
              </Field>
              <Field label={t('services.container.extraPorts')} htmlFor="svc-extra" optional hint={t('services.container.extraPortsHint')} error={shown.extraPorts}>
                <Input id="svc-extra" className="font-mono" value={d.extraPorts} invalid={!!shown.extraPorts} onChange={(e) => set({ extraPorts: e.target.value })} />
              </Field>
            </div>
            <Field label={t('services.container.env')} optional hint={t('services.container.envHint')} error={shown.env}>
              <KeyValueEditor rows={d.env} onChange={(env) => set({ env })} />
            </Field>
            <Field label={t('services.container.sandboxEnv')} optional hint={t('services.container.sandboxEnvHint')} error={shown.sandboxEnv}>
              <KeyValueEditor rows={d.sandboxEnv} onChange={(sandboxEnv) => set({ sandboxEnv })} />
            </Field>

            <div className="rounded-xl border border-line">
              <button type="button" aria-expanded={advanced} onClick={() => setAdvanced((a) => !a)} className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm font-medium text-fg">
                {advanced ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                {t('common.advanced')}
              </button>
              {advanced && (
                <div className="space-y-4 border-t border-line px-4 py-4">
                  <Field label={t('services.container.entrypoint')} htmlFor="svc-entrypoint" optional hint={t('services.container.commandHint')}>
                    <Input id="svc-entrypoint" className="font-mono" value={d.entrypoint} onChange={(e) => set({ entrypoint: e.target.value })} />
                  </Field>
                  <Field label={t('services.container.command')} htmlFor="svc-command" optional hint={t('services.container.commandHint')}>
                    <Input id="svc-command" className="font-mono" value={d.command} onChange={(e) => set({ command: e.target.value })} />
                  </Field>
                  <Field label={t('services.container.ready')} htmlFor="svc-ready" optional hint={t('services.container.readyHint', { port: d.port.trim() || '…' })}>
                    <Input id="svc-ready" className="font-mono" value={d.readyCommand} onChange={(e) => set({ readyCommand: e.target.value })} />
                  </Field>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label={t('services.container.dataPath')} htmlFor="svc-data" optional hint={t('services.container.dataPathHint')} error={shown.dataPath}>
                      <Input
                        id="svc-data"
                        className="font-mono"
                        value={d.dataPath}
                        placeholder="/data"
                        invalid={!!shown.dataPath}
                        onChange={(e) => set({ dataPath: e.target.value })}
                      />
                    </Field>
                    <Field label={t('services.container.memory')} htmlFor="svc-memory" optional hint={t('services.container.memoryHint')} error={shown.memoryMb}>
                      <Input
                        id="svc-memory"
                        type="number"
                        min={128}
                        value={d.memoryMb}
                        placeholder="1024"
                        invalid={!!shown.memoryMb}
                        onChange={(e) => set({ memoryMb: e.target.value })}
                      />
                    </Field>
                  </div>
                  {d.scope === 'sandbox' && (
                    <Field label={t('services.container.files')} optional hint={t('services.container.filesHint')} error={shown.files}>
                      <KeyValueEditor
                        rows={d.files}
                        onChange={(files) => set({ files })}
                        separator="→"
                        keyPlaceholder="/workspace/…"
                        valuePlaceholder="/opt/…"
                        keyLabel={t('services.container.fileFrom')}
                        valueLabel={t('services.container.fileTo')}
                        addLabel={t('services.container.addFile')}
                      />
                    </Field>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {mode === 'external' && (
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-[1fr_120px]">
              <Field label={t('services.add.host')} htmlFor="svc-host" hint={t('services.add.hostHint')} error={hostError}>
                <Input id="svc-host" value={host} invalid={!!hostError} onChange={(e) => setHost(e.target.value)} placeholder="localhost" />
              </Field>
              <Field label={t('services.add.port')} htmlFor="svc-port">
                <Input id="svc-port" type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} />
              </Field>
            </div>
            {info.externalAuth && (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label={t('services.add.adminUser')} htmlFor="svc-user">
                    <Input id="svc-user" value={adminUser} onChange={(e) => setAdminUser(e.target.value)} autoComplete="off" />
                  </Field>
                  <Field label={t('services.add.adminPassword')} htmlFor="svc-pass">
                    <SecretInput id="svc-pass" value={adminPassword} onChange={(e) => setAdminPassword(e.target.value)} />
                  </Field>
                </div>
                <p className="-mt-2 text-xs leading-relaxed text-fg-muted">{t('services.add.adminHint')}</p>
              </>
            )}
            <Checkbox checked={tls} onChange={setTls} label={t('services.add.tls')} />
          </div>
        )}

        {!impossible && (
          <div className="space-y-3 rounded-xl border border-line px-4 py-3">
            <Toggle
              checked={attachAll}
              onChange={setAttachAll}
              label={t('services.add.attachAll')}
              description={perSandbox ? t('services.container.attachAllHintSandbox') : t('services.add.attachAllHint')}
            />
            {attachAll && !service && (
              <Toggle
                checked={attachExisting}
                onChange={setAttachExisting}
                label={t('services.add.attachExisting')}
                description={t('services.add.attachExistingHint')}
              />
            )}
            {mode === 'managed' && !perSandbox && (
              <Toggle
                checked={autoStop}
                onChange={setAutoStop}
                label={t('services.autoStop')}
                description={t('services.autoStopHint', { minutes: SERVICE_IDLE_MINUTES })}
              />
            )}
          </div>
        )}

        {add.isPending && mode === 'external' && (
          <p className="flex items-center gap-2 text-sm text-fg-muted">
            <Spinner /> {t('services.add.testing')}
          </p>
        )}
        {add.error && (
          <Callout tone="danger" title={service ? t('services.edit.failed') : t('services.add.failed')}>
            {describeError(add.error)}
          </Callout>
        )}
      </div>
    </Dialog>
  );
}
