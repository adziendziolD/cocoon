import { DEFAULT_PROFILES, PROVIDER_PRESETS, type ApiProvider, type CocoonEvent, type MethodName, type MethodParams, type ServiceInfo, type UserRole } from '@cocoon/protocol';
import type { Principal } from './principal.ts';

/** Roles control installation administration. Both roles work inside their own space. */
export type Access = 'admin' | 'member';

/**
 * Who may call which method. Complete on purpose: a method added to the registry without an entry here does not
 * compile, so no method becomes available to members by accident.
 */
export const METHOD_ACCESS: Record<MethodName, Access> = {
  // system
  'system.info': 'member',
  'system.setup_status': 'member',
  'activity.list': 'member',
  'image.status': 'member',
  'image.build': 'admin',
  'update.status': 'admin',
  'update.apply': 'admin',
  'system.restart': 'admin',

  // ports
  'ports.list': 'member',
  'ports.open': 'member',
  'ports.close': 'member',
  'ports.preview_link': 'member',

  // personal settings, credentials and access
  'settings.get': 'member',
  'settings.update': 'member',
  'settings.reset': 'member',
  'secrets.list': 'member',
  'secrets.set': 'member',
  'secrets.delete': 'member',
  'codex_login.start': 'member',
  'codex_login.status': 'member',
  'tokens.list': 'member',
  'tokens.create': 'member',
  'tokens.revoke': 'member',
  'providers.test': 'member',
  'models.list': 'member',
  'notifications.test': 'member',
  'egress.denied': 'admin',

  // own account
  'auth.me': 'member',
  'auth.logout': 'member',
  'auth.change_password': 'member',

  // users
  'users.list': 'admin',
  'users.create': 'admin',
  'users.update': 'admin',
  'users.reset_password': 'admin',
  'users.delete': 'admin',

  // shared services: members attach them to their sandboxes, admins run them
  'services.list': 'member',
  'services.add': 'admin',
  'services.update': 'admin',
  'services.remove': 'admin',
  'services.start': 'admin',
  'services.stop': 'admin',
  'services.test': 'admin',
  'services.credentials': 'admin',
  'services.connections': 'member',
  'services.attach': 'member',
  'services.detach': 'member',
  'services.reset': 'member',

  // sandboxes, files, git
  'sandbox.create': 'member',
  'sandbox.list': 'member',
  'sandbox.get': 'member',
  'sandbox.update': 'member',
  'sandbox.start': 'member',
  'sandbox.stop': 'member',
  'sandbox.delete': 'member',
  'sandbox.exec': 'member',
  'sandbox.diff': 'member',
  'sandbox.apply_patch': 'member',
  'sandbox.add_repo': 'member',
  'sandbox.remove_repo': 'member',
  'files.list': 'member',
  'files.read': 'member',
  'files.write': 'member',
  'files.mkdir': 'member',
  'files.delete': 'member',
  'git.repos': 'member',
  'git.status': 'member',
  'git.commit': 'member',
  'git.push': 'member',
  'git.create_pr': 'member',

  // agents
  'agent.spawn': 'member',
  'agent.list': 'member',
  'agent.get': 'member',
  'agent.send_input': 'member',
  'agent.send_keys': 'member',
  'agent.read': 'member',
  'agent.wait': 'member',
  'agent.kill': 'member',
  'agent.switch': 'member',

  // workspaces, tasks, schedules
  'workspace.list': 'member',
  'workspace.get': 'member',
  'workspace.create': 'member',
  'workspace.update': 'member',
  'workspace.delete': 'member',
  'task.share': 'member',
  'task.unshare': 'member',
  'task.recipients': 'member',
  'task.shared': 'member',
  'task.copy_shared': 'member',
  'task.list': 'member',
  'task.get': 'member',
  'task.create': 'member',
  'task.update': 'member',
  'task.delete': 'member',
  'task.add_attachment': 'member',
  'task.remove_attachment': 'member',
  'task.attachment': 'member',
  'task.start': 'member',
  'task.approve': 'member',
  'task.reject': 'member',
  'task.mark_finished': 'member',
  'task.stop': 'member',
  'task.plan': 'member',
  'task.apply_plan': 'member',
  'jira.status': 'member',
  'jira.configure': 'member',
  'jira.disconnect': 'member',
  'jira.issues': 'member',
  'jira.import_issues': 'member',
  'github.issues': 'member',
  'github.import_issues': 'member',
  'schedule.list': 'member',
  'schedule.get': 'member',
  'schedule.create': 'member',
  'schedule.update': 'member',
  'schedule.delete': 'member',
  'schedule.run': 'member',
  'schedule.preview': 'member',

  // environment variables (secret values are never returned), cockpit
  'env.get': 'member',
  'env.set': 'member',
  'env.unset': 'member',
  'env.import': 'member',
  'env.resolve': 'member',
  'env.apply': 'member',
  'layout.get': 'member',
  'layout.save': 'member',
};

export const mayCall = (role: UserRole, method: MethodName): boolean => role === 'admin' || METHOD_ACCESS[method] === 'member';

// A member must not direct server-side probes or a credential proxy at an arbitrary internal URL.
// Opt in by preset ID so new local gateways and custom templates stay private by default.
const publicProviderUrls = new Set(
  ['openrouter', 'deepseek', 'groq', 'mistral'].map((id) => PROVIDER_PRESETS[id]!.provider.baseUrl),
);
export function memberProviderAllowed(provider: ApiProvider): boolean {
  if (publicProviderUrls.has(provider.baseUrl)) return true;
  return !!process.env.COCOON_MEMBER_PROVIDER_URLS?.split(',').some((url) => url.trim() === provider.baseUrl);
}

const personal = new Set(['general', 'agents', 'workflows', 'providers', 'git', 'notifications']);
const patterns = new Set(Object.values(DEFAULT_PROFILES).flatMap((profile) => [...profile.workingPatterns, ...profile.blockedPatterns]));

export function mayUseParams(role: UserRole, method: MethodName, params: unknown): boolean {
  if (role === 'admin') return true;
  if (method === 'sandbox.create') {
    const p = params as MethodParams<'sandbox.create'>;
    return p.runtime === undefined && p.image === undefined;
  }
  if (method === 'settings.reset') return personal.has((params as MethodParams<'settings.reset'>).section ?? '');
  if (method === 'settings.update') {
    const patch = params as MethodParams<'settings.update'>;
    if (!Object.keys(patch).every((key) => personal.has(key))) return false;
    // Status regexes run on the control plane. Members may use the built-in ones.
    return Object.values(patch.agents ?? {}).every((p) => [...(p.workingPatterns ?? []), ...(p.blockedPatterns ?? [])].every((r) => patterns.has(r)));
  }
  return true;
}

/** Values of a custom container's env can be secrets (only admins add services): members get the names. */
const redactService = (s: ServiceInfo): ServiceInfo =>
  s.container?.env ? { ...s, container: { ...s.container, env: Object.fromEntries(Object.keys(s.container.env).map((k) => [k, ''])) } } : s;

/** The result of a method as the caller may see it. */
export function redactResult(method: MethodName, result: unknown, caller: Principal): unknown {
  if (caller.role === 'admin') return result;
  switch (method) {
    case 'services.list':
      return (result as ServiceInfo[]).map(redactService);
    default:
      return result;
  }
}

/** An event as the caller may see it: undefined hides it (administration). */
export function eventFor(event: CocoonEvent, caller: Principal): CocoonEvent | undefined {
  if (caller.role === 'admin') return event;
  switch (event.type) {
    case 'update.progress':
    case 'update.status':
    case 'image.build':
      return undefined;
    case 'service.updated':
      return { ...event, service: redactService(event.service) };
    default:
      return event;
  }
}
