#!/usr/bin/env -S npx tsx
import { loadConfig } from './config.ts';
import { buildHttpServer } from './http.ts';
import { setFallbackLanguage, t } from './i18n.ts';
import { selectDriver } from './sandbox/select.ts';
import { createSpaces } from './spaces.ts';
import { RESTART_EXIT_CODE } from './updates.ts';

const config = loadConfig();
let driver: Awaited<ReturnType<typeof selectDriver>>;
try {
  driver = await selectDriver(config.driver, {
    socket: config.dockerSocket,
    dataDir: config.dataDir,
    bwrapHostNetwork: config.bwrapHostNetwork,
    kubernetes: { ...config.kubernetes, controlLabels: { 'app.kubernetes.io/name': 'cocoon' }, proxyPorts: [config.proxyPort, config.proxyPort + 1], probeImage: config.toolboxImage },
  });
} catch (err) {
  console.error(t('console.driverDown', { error: (err as Error).message }));
  process.exit(1);
}

// Logger is created with the HTTP server; route early logs through console until then.
let log: (msg: string, err?: unknown) => void = (msg, err) => console.error(msg, err ?? '');
const logProxy = (msg: string, err?: unknown) => log(msg, err);
// Last line of defense: a forgotten promise must not take the whole control plane (and every running task) down.
process.on('unhandledRejection', (err) => log('unhandled rejection', err));

const spaces = createSpaces(config, driver, () => void shutdown(RESTART_EXIT_CODE), logProxy);
const { settings, tokens, images, egress, services, ports, activity } = spaces.installation;
setFallbackLanguage(() => settings.get().general.language);
const app = await buildHttpServer({ config, auth: spaces.auth, spaceFor: spaces.spaceFor, ports });
log = (msg, err) => app.log.warn({ err }, msg);

await spaces.restore();
spaces.start();
await app.listen({ host: config.host, port: config.port });

const baseUrl = config.publicUrl ?? `http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`;
const adminToken = tokens.ensureAdminToken();
console.log(`\n  ${t('console.running')}: ${baseUrl}`);
console.log(`  ${t('console.driver')}: ${driver.name}`);
if (driver.kind === 'bwrap' && config.bwrapHostNetwork) console.warn(`  ${t('console.bwrapHostNetwork')}`);
if (adminToken) {
  // Only on a terminal: with output redirected to a file or a service log the token would be stored there.
  if (process.stdout.isTTY) console.log(`  ${t('console.login')}: ${baseUrl}/?token=${adminToken}`);
  console.log(`  (${t('console.tokenFile', { file: `${config.dataDir}/admin-token.txt` })})\n`);
} else console.log(`  ${t('console.envToken')}\n`);

// Background setup so the UI is usable immediately: egress network/proxy, and the sandbox image on first start.
void (async () => {
  try {
    await egress.ensure();
  } catch (err) {
    activity.add('error', 'activity.proxyFailed', { error: (err as Error).message });
  }
  // Shared services and the port gateway need the internal network (created by egress.ensure()).
  void services.start();
  void ports.start().catch((err) => activity.add('error', 'activity.portsFailed', { error: (err as Error).message }));
  if (driver.capabilities.images) {
    const sandboxImage = settings.get().sandbox.image;
    if (!(await images.exists(sandboxImage))) {
      if (sandboxImage !== 'cocoon/sandbox:latest') return;
      activity.add('info', 'activity.imageAutoBuild');
      if (!(await images.build('sandbox').done)) return;
    }
  }
  // The agent CLIs (Claude Code, Codex, …) and their Node.js runtime live in a shared toolbox, installed once.
  if (process.env.COCOON_TOOLBOX_AUTOINSTALL === '0') return;
  if (!images.toolboxReady()) {
    activity.add('info', 'activity.toolboxAutoInstall');
    images.build('agents');
  } else if (!(await images.toolboxHasRuntime()) && images.installedTools().length) {
    // Installed by an older version, without Node.js: the slim sandbox image has none, so add it.
    activity.add('info', 'activity.toolboxRuntimeInstall');
    images.build('agents', { tools: images.installedTools() });
  }
})();

// Sandboxes and agents keep running (tmux in the sandbox); the next start picks them up again.
let stopping = false;
async function shutdown(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  spaces.stop();
  await app.close();
  process.exit(code);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void shutdown(0));
