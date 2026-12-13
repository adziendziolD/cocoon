import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultMaxOutput, type DeniedConnection, type NetworkMode } from '@cocoon/protocol';
import type { EventBus } from './events.ts';
import { PROXY_IMAGE, type ImageService } from './images.ts';
import { authHeaderFor, providerRoute, providerUrls, translatedRoute, type ProviderService } from './providers.ts';
import { DockerDriver, EGRESS_NETWORK, ignoreStatus, statusOf } from './sandbox/docker.ts';
import type { SandboxDriver } from './sandbox/driver.ts';
import { KubernetesDriver } from './sandbox/kubernetes.ts';
import type { SecretsService } from './secrets.ts';
import type { SettingsService } from './settings.ts';
import type { SandboxRecord, Store } from './store.ts';
import { scoped } from './instance.ts';

export const PROXY_HOST = 'cocoon-proxy';
const PROXY_CONTAINER = scoped('cocoon-egress-proxy');

/**
 * Secrets that are never handed to sandboxes in egress mode; agents get a placeholder + base URL instead.
 * `adapters` limits a secret to agent adapters known to send it to the base URL (and nowhere else), so a placeholder
 * is never used where the real key would be expected on a fixed host.
 * Not listed on purpose: GITHUB_TOKEN. gh, git and most GitHub clients talk to api.github.com / github.com directly
 * over TLS with no base URL to redirect, and the proxy cannot rewrite TLS. That token stays readable in the sandbox.
 */
export interface ProxiedSecret {
  route: string;
  upstream: string;
  baseUrlEnv: string;
  basePath: string;
  adapters?: string[];
  /** Only proxied with COCOON_PROXY_EXTRA_SECRETS=1: how the agent CLI uses the base URL is not verified against the real CLI. */
  optIn?: boolean;
}

/** Turns on proxying of the Claude subscription token and the Gemini key (experimental, see PROXIED_SECRETS). */
export const EXTRA_SECRETS_ENV = 'COCOON_PROXY_EXTRA_SECRETS';
export const PROXIED_SECRETS: Record<string, ProxiedSecret> = {
  ANTHROPIC_API_KEY: { route: 'anthropic', upstream: 'https://api.anthropic.com', baseUrlEnv: 'ANTHROPIC_BASE_URL', basePath: '' },
  // Claude subscription token: Claude Code sends it as "Authorization: Bearer <token>", the proxy swaps the placeholder.
  CLAUDE_CODE_OAUTH_TOKEN: { route: 'anthropic', upstream: 'https://api.anthropic.com', baseUrlEnv: 'ANTHROPIC_BASE_URL', basePath: '', adapters: ['claude-code'], optIn: true },
  OPENAI_API_KEY: { route: 'openai', upstream: 'https://api.openai.com', baseUrlEnv: 'OPENAI_BASE_URL', basePath: '/v1' },
  // Gemini CLI sends the key as "x-goog-api-key" to GOOGLE_GEMINI_BASE_URL and appends /v1beta/... itself.
  GEMINI_API_KEY: { route: 'gemini', upstream: 'https://generativelanguage.googleapis.com', baseUrlEnv: 'GOOGLE_GEMINI_BASE_URL', basePath: '', adapters: ['gemini'], optIn: true },
};

/** Proxy definition of a secret for an agent adapter, or undefined if the real value has to enter the sandbox. */
export function proxiedSecret(name: string, adapter: string): ProxiedSecret | undefined {
  const def = Object.hasOwn(PROXIED_SECRETS, name) ? PROXIED_SECRETS[name] : undefined;
  if (def?.optIn && process.env[EXTRA_SECRETS_ENV] !== '1') return undefined;
  return def && (!def.adapters || def.adapters.includes(adapter)) ? def : undefined;
}

export const placeholderFor = (proxyToken: string, secret: string) => `cocoon_${proxyToken}_${secret}`;

/** How a sandbox reaches the egress proxy. */
export interface ProxyEndpoints {
  /** HTTP(S)_PROXY value including the sandbox token as credentials. */
  forward: string;
  /** Prefix for credential-proxy routes: `${credentialBase}/<route>/...`. */
  credentialBase: string;
  noProxy: string;
}

/** Runs the egress proxy: as a container next to container sandboxes, or as a local process for bubblewrap. */
interface ProxyRunner {
  ensure(): Promise<void>;
  recreate(): Promise<void>;
  running(): Promise<boolean>;
  /** `network`: sandboxes with full internet reach the proxy differently than those on the internal network. */
  endpoints(token: string, network?: NetworkMode): ProxyEndpoints;
  /** URL under which the proxy reaches a provider base URL ("localhost" means the host). */
  reachableUrl(url: string): string;
  /** Address TCP relays bind to (the proxy's internal-network IP), if relays are supported. */
  relayBind(): string | undefined;
}

/** TCP relay in the proxy: sandboxes on the internal network reach an external server (e.g. a database). */
export interface Relay {
  listen: number;
  host: string;
  port: number;
}

/** Exact host/port pairs of provider base URLs, deduplicated (port defaults to 80/443 by scheme). */
export function providerTargets(urls: string[]): { host: string; port: number }[] {
  const targets = new Map<string, { host: string; port: number }>();
  for (const url of urls) {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    targets.set(`${host}:${port}`, { host, port });
  }
  return [...targets.values()];
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function rewriteLocalhost(url: string, host: string): string {
  const parsed = new URL(url);
  if (LOCAL_HOSTS.has(parsed.hostname)) parsed.hostname = host;
  return parsed.toString().replace(/\/$/, '');
}

class ContainerProxyRunner implements ProxyRunner {
  /** Proxy address on the default bridge network (for sandboxes with full internet; no DNS there). */
  private bridgeIp?: string;
  /** Proxy address on the internal network (TCP relays bind here only). */
  private internalIp?: string;

  constructor(
    private readonly driver: DockerDriver,
    private readonly dir: string,
    private readonly images: ImageService,
  ) {}

  private get name(): string {
    return this.driver.userId ? `${PROXY_CONTAINER}-${this.driver.userId}` : PROXY_CONTAINER;
  }

  async dispose(): Promise<void> {
    await this.remove();
    if (this.driver.userId) {
      await this.driver.removeNetwork(this.driver.internalNetwork);
      await this.driver.removeNetwork(this.driver.openNetwork);
    }
  }

  private async remove(): Promise<void> {
    await ignoreStatus(404, () => this.driver.docker.getContainer(this.name).remove({ force: true }));
  }

  async ensure(): Promise<void> {
    await this.ensureNetwork(this.driver.internalNetwork, true);
    if (this.driver.userId) await this.ensureNetwork(this.driver.openNetwork, false);
    else if (this.driver.kind === 'podman') await this.ensureNetwork(EGRESS_NETWORK, false);
    if (!(await this.images.exists(PROXY_IMAGE))) {
      const ok = await this.images.build('proxy').done;
      if (!ok) throw new Error('egress proxy image build failed');
      return this.recreate();
    }
    await this.start();
  }

  async recreate(): Promise<void> {
    await this.remove();
    await this.start();
  }

  async running(): Promise<boolean> {
    try {
      return (await this.driver.docker.getContainer(this.name).inspect()).State.Running;
    } catch {
      return false;
    }
  }

  endpoints(token: string, network?: NetworkMode): ProxyEndpoints {
    const host = network === 'open' && this.bridgeIp ? this.bridgeIp : PROXY_HOST;
    return {
      forward: `http://cocoon:${token}@${PROXY_HOST}:3128`,
      credentialBase: `http://${host}:8080/t/${token}`,
      noProxy: `localhost,127.0.0.1,${PROXY_HOST}`,
    };
  }

  private async ensureNetwork(name: string, internal: boolean): Promise<void> {
    const docker = this.driver.docker;
    try {
      await docker.getNetwork(name).inspect();
    } catch (err) {
      if (statusOf(err) !== 404) throw err;
      await docker.createNetwork({ Name: name, Internal: internal, Labels: { 'cocoon.managed': 'true' } });
    }
  }

  private async refreshBridgeIp(): Promise<void> {
    try {
      const networks = (await this.driver.docker.getContainer(this.name).inspect()).NetworkSettings.Networks;
      this.bridgeIp =
        Object.entries(networks).find(([name]) => name !== this.driver.internalNetwork && name !== EGRESS_NETWORK)?.[1]?.IPAddress || undefined;
      this.internalIp = networks[this.driver.internalNetwork]?.IPAddress || undefined;
    } catch {
      this.bridgeIp = undefined;
      this.internalIp = undefined;
    }
  }

  relayBind(): string | undefined {
    return this.internalIp;
  }

  reachableUrl(url: string): string {
    return rewriteLocalhost(url, this.driver.hostAlias);
  }

  private async start(): Promise<void> {
    const docker = this.driver.docker;
    const container = docker.getContainer(this.name);
    const podman = this.driver.kind === 'podman';
    const legacyPodman = podman && !this.driver.userId;
    try {
      const info = await container.inspect();
      // Proxies created before the egress network existed cannot resolve upstream hosts under Podman.
      if (legacyPodman && !info.NetworkSettings.Networks[EGRESS_NETWORK]) {
        await container.remove({ force: true });
      } else {
        if (!info.State.Running) await container.start();
        await this.refreshBridgeIp();
        return;
      }
    } catch (err) {
      if (statusOf(err) !== 404) throw err;
    }
    const created = await docker.createContainer({
      name: this.name,
      Image: PROXY_IMAGE,
      // Must be able to read the policy file (0600) and write denied.json: Docker → same uid as cocoond;
      // rootless Podman → container root, which is mapped to the user running cocoond.
      User: podman ? '0:0' : `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      Labels: { 'cocoon.managed': 'true' },
      HostConfig: {
        // Podman: the egress network comes first, so its DNS server (which forwards external names) is used.
        NetworkMode: legacyPodman ? EGRESS_NETWORK : this.driver.openNetwork,
        Binds: [`${this.dir}:/policy`],
        // Providers on the server itself (e.g. Ollama on localhost) are reached via the host alias.
        ExtraHosts: podman ? undefined : ['host.docker.internal:host-gateway'],
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        ReadonlyRootfs: true,
        Memory: 256 * 1024 * 1024,
        RestartPolicy: { Name: 'unless-stopped' },
      },
    });
    // Sandboxes with full internet sit on the default bridge and reach the credential proxy there.
    if (legacyPodman) await docker.getNetwork('bridge').connect({ Container: created.id });
    await docker.getNetwork(this.driver.internalNetwork).connect({ Container: created.id, EndpointConfig: { Aliases: [PROXY_HOST] } });
    await created.start();
    await this.refreshBridgeIp();
  }
}

/**
 * The proxy as a local process. bubblewrap sandboxes share the host network, so it binds to 127.0.0.1. On Kubernetes it
 * runs in the cocoond pod and listens on all addresses; sandboxes reach it at `host`, the cluster IP of cocoond's Service
 * (an address, because restricted sandboxes have no DNS).
 */
class ProcessProxyRunner implements ProxyRunner {
  private child?: ChildProcess;
  private stopped = false;

  constructor(
    private readonly script: string,
    private readonly dir: string,
    private readonly port: number,
    private readonly log: (msg: string, err?: unknown) => void,
    private readonly host: () => string = () => '127.0.0.1',
    private readonly bind = '127.0.0.1',
  ) {}

  async ensure(): Promise<void> {
    if (!this.child) process.once('exit', () => {
      this.stopped = true;
      this.child?.kill();
    });
    if (!this.child || this.child.exitCode !== null) this.spawn();
  }

  async recreate(): Promise<void> {
    this.child?.kill();
    this.spawn();
  }

  async running(): Promise<boolean> {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  endpoints(token: string): ProxyEndpoints {
    const host = this.host();
    return {
      forward: `http://cocoon:${token}@${host}:${this.port}`,
      credentialBase: `http://${host}:${this.port + 1}/t/${token}`,
      noProxy: [...new Set(['localhost', '127.0.0.1', host])].join(','),
    };
  }

  reachableUrl(url: string): string {
    return url.replace(/\/$/, '');
  }

  relayBind(): undefined {
    return undefined; // bubblewrap sandboxes share the host network and need no relays
  }

  private spawn(): void {
    const child = spawn(process.execPath, [this.script], {
      env: { POLICY_DIR: this.dir, FORWARD_PORT: String(this.port), CREDENTIAL_PORT: String(this.port + 1), BIND_HOST: this.bind },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => this.log(`egress proxy: ${chunk.toString().trim()}`));
    child.on('exit', (code) => {
      if (this.stopped || child !== this.child) return;
      this.log(`egress proxy exited (${code}), restarting`);
      setTimeout(() => this.spawn(), 1000);
    });
    this.child = child;
  }
}

/**
 * Runs the egress proxy and keeps its policy file (allowlist, sandboxes, credentials) in sync with settings,
 * secrets and sandboxes.
 */
export class EgressManager {
  private readonly dir: string;
  private readonly runner: ProxyRunner;
  private version = Date.now();
  // Kubernetes and bubblewrap have one pair of proxy ports. The process selects the
  // credential table and provider targets by authenticated sandbox, never by URL.
  private readonly parent?: EgressManager;
  private readonly children = new Set<EgressManager>();
  private active = true;
  private started = false;
  private starting?: Promise<void>;
  private readonly offBuild?: () => void;
  private relays: () => Relay[] = () => [];
  private envRoutes: (sandboxId: string) => { name: string; upstream: string; secrets: Record<string, string> }[] = () => [];

  constructor(
    driver: SandboxDriver,
    private readonly store: Store,
    private readonly settings: SettingsService,
    private readonly secrets: SecretsService,
    private readonly providers: ProviderService,
    images: ImageService,
    bus: EventBus,
    opts: { proxyScript: string; processPort: number; sharedProcess?: EgressManager },
    private readonly log: (msg: string, err?: unknown) => void,
  ) {
    this.parent = opts.sharedProcess;
    this.parent?.children.add(this);
    this.dir = this.parent?.dir ?? join(store.dataDir, 'egress');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.runner = this.parent?.runner ?? (driver instanceof DockerDriver
        ? new ContainerProxyRunner(driver, this.dir, images)
        : driver instanceof KubernetesDriver
          ? new ProcessProxyRunner(opts.proxyScript, this.dir, opts.processPort, log, () => driver.controlHost, '0.0.0.0')
          : new ProcessProxyRunner(opts.proxyScript, this.dir, opts.processPort, log));
    bus.subscribe((event) => {
      if (event.type === 'sandbox.updated' || event.type === 'sandbox.deleted' || event.type === 'settings.updated') this.writePolicy();
    });
    secrets.onChange(() => this.writePolicy());
    if (!this.parent) this.offBuild = images.onFinished((kind, ok) => {
      if (kind === 'proxy' && ok && this.started && !this.starting && this.active) void this.runner.recreate().catch((err) => this.log('egress proxy restart failed', err));
    });
  }

  async ensure(): Promise<void> {
    if (this.parent) return this.parent.ensure();
    this.started = true;
    this.writePolicy();
    this.starting ??= this.runner.ensure().finally(() => { this.starting = undefined; });
    await this.starting;
    this.writePolicy();
  }

  setActive(active: boolean): void {
    this.active = active;
    this.writePolicy();
  }

  async dispose(): Promise<void> {
    this.offBuild?.();
    this.parent?.children.delete(this);
    this.setActive(false);
    if (!this.parent && this.runner instanceof ContainerProxyRunner) {
      await this.starting?.catch(() => undefined);
      await this.runner.dispose();
    }
  }

  running(): Promise<boolean> {
    return this.runner.running();
  }

  /** Environment for a sandbox in egress mode (set when the sandbox is created). */
  sandboxEnv(record: Pick<SandboxRecord, 'proxyToken'>): Record<string, string> {
    const { forward, noProxy } = this.runner.endpoints(record.proxyToken);
    return {
      HTTP_PROXY: forward, HTTPS_PROXY: forward, http_proxy: forward, https_proxy: forward,
      NO_PROXY: noProxy, no_proxy: noProxy,
    };
  }

  /** NO_PROXY value for a sandbox, plus extra hosts (shared services are reached directly, not via the proxy). */
  noProxy(record: Pick<SandboxRecord, 'proxyToken'>, extraHosts: string[] = []): string {
    return [...new Set([...this.runner.endpoints(record.proxyToken).noProxy.split(','), ...extraHosts])].join(',');
  }

  /** Base URL of a credential-proxy route for this sandbox. */
  credentialUrl(record: Pick<SandboxRecord, 'proxyToken' | 'network'>, route: string): string {
    return `${this.runner.endpoints(record.proxyToken, record.network).credentialBase}/${route}`;
  }

  /** Supplies the TCP relays for the policy (shared services on external servers). */
  setRelaySource(source: () => Relay[]): void {
    this.relays = source;
    this.writePolicy();
  }

  /** Supplies the routes for per-sandbox "API key for host X" environment variables. */
  setEnvRoutes(source: (sandboxId: string) => { name: string; upstream: string; secrets: Record<string, string> }[]): void {
    this.envRoutes = source;
    this.writePolicy();
  }

  /** Host under which the proxy reaches a server address ("localhost" means the CoCoon server). */
  reachableHost(host: string): string {
    return new URL(this.runner.reachableUrl(`tcp://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}`)).hostname;
  }

  /** Whether the proxy can relay TCP connections (container drivers, once the proxy runs). */
  relaysSupported(): boolean {
    return Boolean(this.runner.relayBind());
  }

  denied(): DeniedConnection[] {
    try {
      const denied = JSON.parse(readFileSync(join(this.dir, 'denied.json'), 'utf8')) as DeniedConnection[];
      return denied.filter((item) => item.sandboxId && this.store.sandbox(item.sandboxId));
    } catch {
      return [];
    }
  }

  private policy() {
    const settings = this.settings.get();
    type Entry = { sandboxId: string; token: string; routes: string[] };
    const sandboxes: Record<string, Entry> = {};
    const tokens: Record<string, Entry> = {};
    const envRoutes: Record<string, { upstream: string; secrets: Record<string, string>; publicOnly?: boolean }> = {};
    for (const sb of this.active ? this.store.sandboxes() : []) {
      if (sb.network === 'none' || (sb.status !== 'running' && sb.status !== 'creating')) continue;
      const own = settings.egress.credentialProxy ? this.envRoutes(sb.id) : [];
      const entry = { sandboxId: sb.id, token: sb.proxyToken, routes: [...(sb.grants ?? []), ...own.map((r) => r.name)] };
      for (const route of own) envRoutes[route.name] = { upstream: this.runner.reachableUrl(route.upstream), secrets: route.secrets, ...(this.store.userId && { publicOnly: true }) };
      // Credential routes work for every sandbox with network access (identified by token);
      // the forward proxy (by IP) only matters for "restricted" sandboxes on the internal network.
      tokens[sb.proxyToken] = entry;
      if (sb.ip && sb.network === 'egress') sandboxes[sb.ip] = entry;
    }
    type Route = {
      upstream: string;
      secrets: Record<string, string>;
      inject?: { header: string; value: string };
      /** Translate requests in this API style to the upstream's Chat Completions endpoint. */
      translate?: { from: 'messages' | 'responses'; chatPath: string; maxTokens?: Record<string, number> };
    };
    const routes: Record<string, Route> = { ...envRoutes };
    if (this.active && settings.egress.credentialProxy) {
      for (const [name, def] of Object.entries(PROXIED_SECRETS)) {
        if (def.optIn && process.env[EXTRA_SECRETS_ENV] !== '1') continue;
        const value = this.secrets.resolve(name);
        // Several secrets can share a route (API key and subscription token both go to Anthropic).
        if (value) (routes[def.route] ??= { upstream: def.upstream, secrets: {} }).secrets[name] = value;
      }
      for (const [id, provider] of Object.entries(this.providers.all())) {
        const key = this.providers.key(provider);
        const header = key ? authHeaderFor(provider, key) : undefined;
        const secrets = key && provider.secret ? { [provider.secret]: key } : {};
        const inject = header && { header: header.name, value: header.value };
        if (provider.kind === 'http') {
          routes[providerRoute(id)] = { upstream: this.runner.reachableUrl(provider.baseUrl), secrets, inject };
          continue;
        }
        // Model providers: the route forwards to the API root; agents add /v1/... themselves.
        const { root, v1Suffix } = providerUrls(provider);
        const upstream = this.runner.reachableUrl(root);
        routes[providerRoute(id)] = { upstream, secrets, inject };
        // Answer-length caps per model, so a translated request never asks for more than the model can return.
        const maxTokens = Object.fromEntries(
          Object.entries(provider.modelInfo ?? {})
            .map(([model, info]) => [model, info.maxOutputTokens ?? (info.contextWindow ? defaultMaxOutput(info.contextWindow) : undefined)] as const)
            .filter((entry): entry is readonly [string, number] => entry[1] !== undefined),
        );
        for (const from of ['messages', 'responses'] as const) {
          routes[translatedRoute(id, from)] = { upstream, secrets, inject, translate: { from, chatPath: `${v1Suffix}/chat/completions`, maxTokens } };
        }
      }
    }
    // Provider endpoints are always reachable (needed when the credential proxy is off), but only on their own host and
    // port. Adding the bare host to the allowlist would open ports 80/443 on it, and for a local provider (Ollama on the
    // CoCoon host, reached as host.docker.internal) that means every web service of the host. The proxy also accepts
    // internal addresses for these targets, since an administrator configured them.
    const targets = providerTargets(Object.values(this.providers.all()).map((p) => this.runner.reachableUrl(p.baseUrl)));
    return { targets, sandboxes, tokens, routes, relays: this.active ? this.relays() : [] };
  }

  writePolicy(): void {
    if (this.parent) return this.parent.writePolicy();
    const settings = this.settings.get();
    const { targets, sandboxes, tokens, routes, relays } = this.policy();
    const spaces: Record<string, { targets: typeof targets; routes: typeof routes }> = {};
    for (const child of this.children) {
      if (!child.active) continue;
      const id = child.store.userId!;
      const part = child.policy();
      spaces[id] = { targets: part.targets, routes: part.routes };
      for (const [key, entry] of Object.entries(part.tokens)) Object.assign(tokens, { [key]: { ...entry, space: id } });
      for (const [ip, entry] of Object.entries(part.sandboxes)) Object.assign(sandboxes, { [ip]: { ...entry, space: id } });
    }
    const file = join(this.dir, 'policy.json');
    this.version++;
    writeFileSync(
      `${file}.tmp`,
      JSON.stringify({ version: this.version, allowlist: settings.egress.allowlist, allowPrivate: settings.egress.allowPrivate, targets, sandboxes, tokens, routes, spaces, relays, relayBind: this.runner.relayBind() }),
      { mode: 0o600 },
    );
    renameSync(`${file}.tmp`, file);
  }

  /** Resolves once the proxy has loaded the latest policy (or after a timeout). */
  async awaitPolicy(timeoutMs = 5000): Promise<void> {
    if (this.parent) return this.parent.awaitPolicy(timeoutMs);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (Number(readFileSync(join(this.dir, 'ack'), 'utf8')) >= this.version) return;
      } catch {
        // proxy not up yet
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    this.log('egress proxy did not confirm the policy in time');
  }
}
