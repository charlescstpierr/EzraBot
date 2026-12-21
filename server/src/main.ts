import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataDirError, preparePrivateDataDir } from './data-dir.js';
import { loadMascots } from './domain.js';
import { createCodexEngine } from './engine.js';
import { ChatEngineConfigError, ConcurrencyConfigError, chatConcurrency, chatEngineKind, claudeSlots, codexSlots, createEngineRouter, createEnginePool } from './engine-pool.js';
import { createApiEngine } from './api-engine.js';
import { createClaudeEngine } from './claude-engine.js';
import { API_ENGINE_KINDS } from './protocol.js';
import { createLiveHub } from './live.js';
import { createHttpServer } from './http.js';
import { createPcSessions, deliverPcLogin } from './pc-session.js';
import { openStore, StoreLockedError, type Store } from './store.js';
import { createWorker } from './worker.js';
import type { Devices } from './devices.js';
import type { createDeviceServer } from './device-http.js';
import type { BrowserAdmission } from './web-admission.js';
import { createAgentEngine } from './agent-engine.js';
import { createAgentRoutes } from './agent-http.js';
import { createAgentWorker } from './agent-worker.js';
import { MissionsLockedError, openMissions } from './missions.js';
import { missionOrigins } from './routines.js';
import { buildMissionChatContext } from './mission-context.js';
import {
  ApiProviderConfigError, HonchoConfigError, takeApiProviderConfig, takeDecisionConfig, takeHonchoConfig, takeProviderKey, takeXaiOAuthConfig,
} from './child-env.js';
import { withMemoryCapabilities } from './memory-ledger.js';
import { createMemoryDesk } from './memory-desk.js';
import type { IpcChannel } from './provider-key.js';
import { takeDesktopBridges } from './desktop-bridge.js';
import { createDesktopModeRegistry, serveDesktopModeIpc, type DesktopModeChannel } from './desktop-mode.js';
import { createIntegrationsDesk, readIntegrationsSettings } from './integrations-config.js';
import { createIntegrationsRuntime, type IntegrationsParts } from './integrations-runtime.js';
import { createProviderDesk, providerSwitch } from './provider-config.js';
import { createXaiOAuthDesk } from './provider-oauth.js';
import { createActionDesk } from './tool-desk.js';
import { BudgetConfigError, envBudgetNames, policyFromEnv, withApiCapabilities, withReadCapabilities } from './admission.js';
import { ROUTINE_LIMITS } from './protocol.js';
import { EventIngressConfigError, createEventIngress, takeEventIngressConfig } from './event-ingress.js';
import { McpConfigError, createMcpHub, takeMcpConfig } from './mcp-client.js';
import { WebSearchConfigError, createWebSearch, takeWebSearchConfig } from './web-search.js';
import { browserFromEnv } from './browser-sandbox.js';
import type { BrowserSessionTools } from './browser-session-tools.js';
import { createPodmanSandbox, hostPodmanBin, podmanAt, sandboxFromEnv, sandboxInstanceId } from './sandbox.js';
import { builtinReads } from './builtin-reads.js';
import { createSkillRegistry, skillsForTurn } from './skills.js';
import { providerOnFirstCall } from './tool-provider.js';
import { ChannelConfigError } from './channel-adapter.js';
import { createChannelRuntime, createThreadReplyHandler, takeChannelConfig } from './channel-runtime.js';

const VERSION = '0.1.0';
const startedAt = new Date().toISOString();
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function log(entry: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
}

function fail(message: string): never {
  process.stderr.write(message + '\n');
  process.exit(1);
}

const envProviderKey = takeProviderKey(process.env);
const apiProviders = (() => {
  try {
    return takeApiProviderConfig(process.env);
  } catch (error) {
    if (error instanceof ApiProviderConfigError) fail(error.message);
    throw error;
  }
})();
const decisionFromEnv = (() => {
  try {
    return takeDecisionConfig(process.env);
  } catch (error) {
    if (error instanceof ApiProviderConfigError) fail(error.message);
    throw error;
  }
})();
const apiKinds = API_ENGINE_KINDS.filter(kind => apiProviders[kind]);
const xaiOAuthConfig = (() => {
  try {
    return takeXaiOAuthConfig(process.env);
  } catch (error) {
    if (error instanceof ApiProviderConfigError) fail(error.message);
    throw error;
  }
})();
const honcho = (() => {
  try {
    return takeHonchoConfig(process.env);
  } catch (error) {
    if (error instanceof HonchoConfigError) fail(error.message);
    throw error;
  }
})();
const eventConfig = (() => {
  try {
    return takeEventIngressConfig(process.env);
  } catch (error) {
    if (error instanceof EventIngressConfigError) fail(error.message);
    throw error;
  }
})();
const mcpServers = (() => {
  try {
    return takeMcpConfig(process.env);
  } catch (error) {
    if (error instanceof McpConfigError) fail(error.message);
    throw error;
  }
})();
const webSearch = (() => {
  try {
    return takeWebSearchConfig(process.env);
  } catch (error) {
    if (error instanceof WebSearchConfigError) fail(error.message);
    throw error;
  }
})();
const channelConfig = (() => {
  try {
    return takeChannelConfig(process.env);
  } catch (error) {
    if (error instanceof ChannelConfigError) fail(error.message);
    throw error;
  }
})();
// The one Podman binary the host trusts. The browser, the « Navigateur des Bots » sessions and the mission sandbox all run it.
const podmanBin = hostPodmanBin(process.env);
const podman = podmanAt(podmanBin);
const browser = browserFromEnv(process.env, podman);
const port = Number(process.env.MINO_PORT ?? 4317);
if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('MINO_PORT doit être un numéro de port entre 1024 et 65535.');
if (eventConfig && eventConfig.port === port) fail('Utilisez pour MINO_EVENTS_PORT un port distinct de MINO_PORT.');
const chatCapacity = (() => {
  try {
    return chatConcurrency(process.env.MINO_CHAT_CONCURRENCY);
  } catch (error) {
    if (error instanceof ConcurrencyConfigError) fail(error.message);
    throw error;
  }
})();
const chatEngine = (() => {
  try {
    return chatEngineKind(process.env.MINO_CHAT_ENGINE);
  } catch (error) {
    if (error instanceof ChatEngineConfigError) fail(error.message);
    throw error;
  }
})();
const apiDefault = apiKinds.find(kind => kind === chatEngine);
if (chatEngine === 'local' && !apiDefault) fail('MINO_CHAT_ENGINE=local exige MINO_LOCAL_BASE_URL. Voir docs/providers.md.');
if (chatEngine === 'compatible' && !apiDefault) fail('MINO_CHAT_ENGINE=compatible exige MINO_COMPATIBLE_BASE_URL. Voir docs/providers.md.');
if (chatEngine !== 'codex' && chatEngine !== 'claude' && !apiDefault) fail(`MINO_CHAT_ENGINE=${chatEngine} exige la clé API de ce fournisseur. Voir docs/providers.md.`);
// Codex is always offered: documents run on it. Claude Code is offered when it is the default or MINO_CLAUDE_BIN names it.
const claudeOffered = chatEngine === 'claude' || Boolean(process.env.MINO_CLAUDE_BIN);
const { dataDir, ...databases } = (() => {
  try {
    return preparePrivateDataDir(process.env.MINO_DATA_DIR ?? join(root, 'data'));
  } catch (error) {
    if (error instanceof DataDirError) fail(error.message);
    throw error;
  }
})();
const workDir = join(dataDir, 'codex-cwd');
mkdirSync(workDir, { recursive: true });
// A key in the environment wins. Otherwise an encrypted desktop keyring vault (or session RAM only, never plaintext on disk) is used.
const ipcChannel: IpcChannel | undefined = typeof process.send === 'function'
  ? { send: msg => process.send!(msg), on: (ev, fn) => { process.on(ev, fn); }, off: (ev, fn) => { process.off(ev, fn); } }
  : undefined;
const { keyStore, desktop: desktopBridge } = takeDesktopBridges(process.env, ipcChannel);
// The integrations saved from the PC page: one `lstat` when there is none, and no keyring read, no module loaded.
const integrationSettings = readIntegrationsSettings(dataDir, log);
// Kick off the keyring IPC read immediately so it overlaps with SQLite open and recovery below.
const vaultProviderKeyPromise = envProviderKey ? Promise.resolve(null) : keyStore.load();

const policy = (() => {
  try {
    const declared = withApiCapabilities(withReadCapabilities(policyFromEnv(process.env.MINO_BUDGETS), { webSearch: webSearch !== null, browser: browser !== null }), apiKinds);
    return honcho ? withMemoryCapabilities(declared) : declared;
  } catch (error) {
    if (error instanceof BudgetConfigError) fail(error.message);
    throw error;
  }
})();

const skills = createSkillRegistry({ dataDir });

const engineOptions = { command: process.env.MINO_CODEX_BIN ?? 'codex', workDir, clientVersion: VERSION };
const claudeOptions = { command: process.env.MINO_CLAUDE_BIN ?? 'claude', workDir };
const createApiEngines = () => Object.fromEntries(apiKinds.flatMap(kind => {
  const config = apiProviders[kind];
  return config ? [[kind, createApiEngine({ provider: kind, ...config })]] : [];
}));
const engine = createEngineRouter({
  defaultKind: chatEngine,
  capacity: chatCapacity,
  engines: {
    // Service tools are always accepted: a key saved from the PC turns them on without restarting the engine.
    codex: createEnginePool(codexSlots({ ...engineOptions, dynamicTools: true as const }, chatCapacity)),
    ...(claudeOffered ? { claude: createEnginePool(claudeSlots(claudeOptions, chatCapacity)) } : {}),
    ...createApiEngines(),
  },
});
const docEngine = createEngineRouter({
  defaultKind: 'codex',
  capacity: 1,
  engines: {
    codex: createCodexEngine(engineOptions),
    ...(claudeOffered ? { claude: createClaudeEngine(claudeOptions) } : {}),
    ...createApiEngines(),
  },
});

function open(): Store {
  try {
    return openStore({ path: databases.mino, mascots: loadMascots(join(root, 'assets/mascots.json')), missionContext: () => buildMissionChatContext(missions),
      missions: () => missionOrigins(missions),
      serviceTools: () => desk.hasProvider(), policy, chatCapacity,
      engines: { default: chatEngine, configured: () => engine.kinds, tools: () => engine.kinds }, readTools: () => desk.readTools(), skills: () => skillsForTurn(skills, log), ...(honcho ? { memory: { workspacePrefix: honcho.workspacePrefix } } : {}),
      ...(eventConfig ? { events: { transport: eventConfig.transport } } : {}) });
  } catch (error) {
    if (error instanceof StoreLockedError) fail(error.message);
    throw error;
  }
}
const store = open();
log({ event: 'budgets', usage: store.admission.usage() });
const missions = (() => {
  try {
    return openMissions({ path: databases.missions, minoRoot: root, dataDir, admission: store.admission });
  } catch (error) {
    if (error instanceof MissionsLockedError) fail(error.message);
    throw error;
  }
})();
const interruptedMissions = missions.recoverInterrupted();
if (interruptedMissions) log({ event: 'recovery', interruptedMissionAttempts: interruptedMissions });
if (store.erasurePending()) log({ event: 'erasure', state: 'incomplete' });
const recovered = store.recoverInterrupted();
if (recovered) log({ event: 'recovery', interruptedAttempts: recovered });

// Read tools are always accepted: a search or a browser saved from the PC reaches the missions without restarting the engine.
const agentEngine = createAgentEngine({ command: engineOptions.command, tmpDir: join(dataDir, 'agent-tmp'), clientVersion: VERSION, dynamicTools: true });
const [envBrowserImage, envSandboxImage] = [process.env.MINO_BROWSER_IMAGE, process.env.MINO_SANDBOX_IMAGE].map(value => value?.trim());
// A sandbox image saved from the PC applies at start, unless the environment sets the Podman images.
const savedSandboxImage = envBrowserImage || envSandboxImage ? undefined : integrationSettings.podman?.sandboxImage;
const sandbox = savedSandboxImage ? createPodmanSandbox({ image: savedSandboxImage, instanceId: sandboxInstanceId(dataDir), podman }) : sandboxFromEnv(process.env, podman);
const agentWorker = createAgentWorker({ missions, engine: agentEngine, log, sandbox, tools: claim => desk.forMission(claim), onFatal: () => fail('Le registre des missions a échoué. Mino est arrêté; redémarrez-le pour reprendre depuis les données enregistrées.') });
const agents = createAgentRoutes({ missions, worker: agentWorker, engine: agentEngine,
  coordination: { bot: botId => store.leadCandidate(botId), origin: messageId => store.missionOrigin(messageId) } });
const live = createLiveHub({ rev: store.rev });
store.onChange(() => live.publishRev(store.rev));
// A setting changed from the tray: the next revision tells an open page to read the desktop settings again.
desktopBridge.onSettingsChanged(() => store.touch());
// The desktop mode lives only beside the desktop app that asks for it on the private channel, and ends with that channel.
const modeChannel: DesktopModeChannel | undefined = ipcChannel && desktopBridge.available
  ? { send: message => process.connected && process.send!(message), on: (event, listener) => { process.on(event, listener); } }
  : undefined;
const desktopMode = modeChannel ? createDesktopModeRegistry({
  spaceId: store.spaceId,
  conversation: (botId, threadId) => store.liveConversation(botId, threadId),
  onEnd: (generation, reason) => modeChannel.send({ type: 'desktop:mode:ended', generation, reason }),
}) : undefined;
if (modeChannel && desktopMode) {
  serveDesktopModeIpc(modeChannel, desktopMode);
  store.onChange(() => desktopMode.sweep());
  process.once('disconnect', () => desktopMode.end('link'));
}
const providerDesk = createProviderDesk({
  dataDir, keyStore, fromEnv: apiProviders, decisionFromEnv, xaiOAuth: xaiOAuthConfig, log,
  ...providerSwitch({ routers: [engine, docEngine], admission: store.admission }),
  onChange: () => store.touch(),
});
const xaiOAuth = createXaiOAuthDesk({ config: xaiOAuthConfig, host: providerDesk.xai, log });
const [vaultProviderKey] = await Promise.all([vaultProviderKeyPromise, providerDesk.restore()]);
const providerKey = envProviderKey ?? vaultProviderKey;
const providerKeySource = envProviderKey ? 'env' as const : vaultProviderKey ? 'vault' as const : null;
const mcp = mcpServers ? createMcpHub(mcpServers, { clientVersion: VERSION }) : null;
// The « Navigateur des Bots » sessions use the browser image under their own container label. A takeover waits for the chat bridge's steps on that session.
// Its modules load only on a server that has the image.
const [sessionModule, sessionToolsModule] = envBrowserImage ? await Promise.all([import('./browser-session.js'), import('./browser-session-tools.js')]) : [];
const browserSessions = envBrowserImage && sessionModule
  ? sessionModule.createBrowserSessionRegistry({ driver: sessionModule.podmanSessionDriver({ image: envBrowserImage, instanceId: sandboxInstanceId(dataDir), podman }), confirmAgentPause: input => sessionTools?.confirmAgentPause(input) ?? Promise.resolve(true) })
  : undefined;
const offBrowserSessions = browserSessions?.onChange((_, kind) => {
  if (kind !== 'viewers') live.publishBrowser();
});
const sessionTools: BrowserSessionTools | undefined = browserSessions && sessionToolsModule
  ? sessionToolsModule.createBrowserSessionTools({ registry: browserSessions, decision: providerDesk.decision })
  : undefined;
// The Composio SDK loads at the provider's first call: a server without a key never pays for it at start.
const composioProvider = (apiKey: string) => providerOnFirstCall(async () => {
  const { createComposioProvider, createComposioSdk } = await import('./composio.js');
  return createComposioProvider({ sdk: createComposioSdk(apiKey), ownerId: store.tools.ownerId });
});
const desk = createActionDesk({
  store, port, log, mcp, onReceipt: sessionId => (browserSessions ?? integrationParts?.browserSessions())?.touch(sessionId),
  reads: builtinReads({ webSearch: webSearch ? createWebSearch(webSearch) : null, browser }),
  ...(sessionTools ? { sessionTools: sessionTools.tools } : {}),
  provider: providerKey ? composioProvider(providerKey) : null,
  keySource: providerKeySource,
  keyManager: {
    get persistent() { return keyStore.persistent; },
    createProvider: composioProvider,
    save: apiKey => keyStore.save(apiKey),
    remove: () => keyStore.remove(),
    // The pages read the key state with the view: a new revision tells them to read it again.
    onChange: configured => {
      log({ event: 'composio', configured });
      live.publishRev(store.rev);
    },
  },
  wake: () => worker.kick(),
});
const memoryDesk = (() => {
  if (!honcho) return null;
  try {
    return createMemoryDesk({ store, config: honcho, log });
  } catch {
    fail(new HonchoConfigError().message);
  }
})();
/** The parts an integration saved from the PC created: Honcho, the browser, the phone connection. Set before any port opens. */
let integrationParts: IntegrationsParts | null = null;
const worker = createWorker({ store, engines: { chat: engine, doc: docEngine }, tools: desk, live, memory: () => memoryDesk ?? integrationParts?.memoryDesk() ?? null, log, onFatal: () => fail('Le stockage du travail a échoué. Mino est arrêté; redémarrez-le pour reprendre depuis les données enregistrées.') });
// The leftovers of an earlier run go before any port opens: no request, routine, event or worker can start a turn that opens a page
// while this sweep runs. A sweep never removes a page this process runs. A Podman that fails or is missing leaves the result
// `unknown` and Mino starts anyway; each later read then checks Podman again.
if (browser) log({ event: 'browser-sweep', state: await browser.sweep().catch(() => 'unknown' as const) });
if (browserSessions) log({ event: 'browser-session-sweep', state: await browserSessions.sweep().catch(() => 'unknown' as const) });
let devices: Devices | undefined;
let browserAdmission: BrowserAdmission | undefined;
let deviceServer: ReturnType<typeof createDeviceServer> | undefined;
const deviceUrl = process.env.MINO_DEVICE_URL;
if (deviceUrl) {
  const certPath = process.env.MINO_DEVICE_CERT;
  const keyPath = process.env.MINO_DEVICE_KEY;
  if (!certPath || !keyPath) fail('La connexion téléphone exige MINO_DEVICE_CERT et MINO_DEVICE_KEY, avec un certificat approuvé par le téléphone.');
  // The phone modules load only on a server that has a phone connection.
  const [{ openDevices }, { createDeviceServer }, { createBrowserAdmission }] = await Promise.all([import('./devices.js'), import('./device-http.js'), import('./web-admission.js')]);
  try {
    const url = new URL(deviceUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) fail('MINO_DEVICE_URL doit contenir uniquement une origine HTTPS.');
    const devicePort = Number(url.port || 443);
    if (!Number.isInteger(devicePort) || devicePort < 1024 || devicePort > 65535 || devicePort === port || devicePort === eventConfig?.port) fail('Utilisez pour MINO_DEVICE_URL un port distinct entre 1024 et 65535.');
    devices = openDevices({ path: databases.devices, spaceId: store.spaceId, publicUrl: url.origin });
    const browserClientDir = process.env.MINO_BROWSER_CLIENT_DIR;
    if (browserClientDir) browserAdmission = createBrowserAdmission(devices);
    deviceServer = createDeviceServer({ store, worker, engine, devices, agents, publicUrl: url.origin, cert: readFileSync(certPath, 'utf8'), key: readFileSync(keyPath, 'utf8'),
      browserSessions: () => browserSessions ?? integrationParts?.browserSessions(),
      ...(browserClientDir && browserAdmission ? { browserClientDir: resolve(browserClientDir), browserAdmission } : {}),
      allowedOrigins: (process.env.MINO_DEVICE_WEB_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean) });
    deviceServer.on('error', () => fail('La connexion téléphone n’a pas pu démarrer. Vérifiez le port et l’adresse réseau.'));
    deviceServer.listen(devicePort, process.env.MINO_DEVICE_BIND ?? '127.0.0.1', () => log({ event: 'devices-ready', url: url.origin }));
  } catch { fail('Configuration téléphone invalide. Vérifiez l’origine HTTPS, le certificat, sa clé et les dates de validité.'); }
}
const channels = createChannelRuntime({
  config: channelConfig, ledger: store.channels, log,
  onMessage: createThreadReplyHandler({ store, worker, log, botFor: (kind) => store.channels.settings(kind)?.botId ?? null }),
});
const integrationsRuntime = createIntegrationsRuntime({
  store, actions: desk, channels, dataDir, podman, log,
  onBrowserSessionsChange: () => live.publishBrowser(),
  phone: {
    worker, engine, agents, browserSessions: () => browserSessions,
    ...(process.env.MINO_BROWSER_CLIENT_DIR ? { browserClientDir: process.env.MINO_BROWSER_CLIENT_DIR } : {}),
  },
});
integrationParts = integrationsRuntime;
const integrationsDesk = createIntegrationsDesk({
  dataDir, keyStore, log, settings: integrationSettings, runtime: integrationsRuntime,
  reservedPorts: [port, ...(eventConfig ? [eventConfig.port] : [])],
  onChange: () => store.touch(),
  fromEnv: {
    telegram: channelConfig.telegram !== null,
    slack: channelConfig.slack ? { ...(channelConfig.slack.botUserId ? { botUserId: channelConfig.slack.botUserId } : {}) } : null,
    honcho,
    webSearch,
    budgets: envBudgetNames(process.env.MINO_BUDGETS),
    podman: envBrowserImage || envSandboxImage
      ? { ...(envBrowserImage ? { browserImage: envBrowserImage } : {}), ...(envSandboxImage ? { sandboxImage: envSandboxImage } : {}) }
      : null,
    podmanBin,
    mobile: deviceUrl && process.env.MINO_DEVICE_CERT && process.env.MINO_DEVICE_KEY
      ? { url: new URL(deviceUrl).origin, certPath: process.env.MINO_DEVICE_CERT, keyPath: process.env.MINO_DEVICE_KEY, bind: process.env.MINO_DEVICE_BIND ?? '127.0.0.1',
        allowedOrigins: (process.env.MINO_DEVICE_WEB_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean) }
      : null,
    secrets: [
      ...(channelConfig.telegram ? [channelConfig.telegram.token] : []),
      ...(channelConfig.slack ? [channelConfig.slack.appToken, channelConfig.slack.botToken] : []),
      ...(honcho ? [honcho.apiKey] : []),
      ...(webSearch && webSearch.provider !== 'searxng' ? [webSearch.apiKey] : []),
    ],
  },
});
// Before any port opens: a request never sees an integration half restored.
await integrationsDesk.restore();
// The sessions of this run: a restart closes them all. The login goes to the desktop app's channel or to the terminal.
const pcSessions = createPcSessions({ port });
const server = createHttpServer({
  store, worker, engine, port, root, log,
  devices: () => devices ?? integrationsRuntime.devices(),
  browserAdmission: () => browserAdmission ?? integrationsRuntime.browserAdmission(),
  agents,
  actions: desk,
  live,
  skills,
  browserSessions: () => browserSessions ?? integrationsRuntime.browserSessions(),
  browserSessionLog: log,
  reads: () => ({ mcp: mcpServers !== null, webSearch: webSearch !== null || integrationsRuntime.searchOffered(), browser: browser !== null || integrationsRuntime.browserOffered(), composio: desk.hasProvider() }),
  channels,
  providerConfig: providerDesk,
  xaiOAuth,
  integrationsConfig: integrationsDesk,
  desktopBridge,
  ...(desktopMode ? { desktopMode } : {}),
  csrfToken: randomBytes(32).toString('hex'),
  sessions: pcSessions,
});

const ingress = eventConfig
  ? createEventIngress({ config: eventConfig, ownerId: store.tools.ownerId, receive: delivery => store.receiveEvent(delivery), wake: () => worker.kick(), log })
  : undefined;

function tickRoutines(): void {
  try {
    if (store.tickRoutines(startedAt) > 0) worker.kick();
  } catch {
    fail('Les routines ont échoué. Mino est arrêté; redémarrez-le pour reprendre depuis les données enregistrées.');
  }
  try {
    if (store.tickCheckins()) worker.kick();
  } catch {
    fail('Les bilans de Mino ont échoué. Mino est arrêté; redémarrez-le pour reprendre depuis les données enregistrées.');
  }
}
let routineClock: NodeJS.Timeout | undefined;
const BROWSER_IDLE_CHECK_MS = 30_000;
// Freezes each « Navigateur des Bots » session left with no viewer, no action and no controller for its idle time.
const browserIdleClock = browserSessions ? setInterval(() => void browserSessions.suspendIdle().catch(() => {}), BROWSER_IDLE_CHECK_MS).unref() : undefined;

server.on('error', error => fail(`Le serveur n’a pas pu démarrer sur 127.0.0.1:${port} (${'code' in error ? String(error.code) : 'erreur'}).`));
server.listen(port, '127.0.0.1', () => {
  log({ event: 'pc-login', delivery: deliverPcLogin(pcSessions, ipcChannel ? { send: message => process.send!(message) } : {}) });
  log({ event: 'ready', url: `http://127.0.0.1:${port}`, dataDir, chatCapacity, chatEngine, chatEngines: engine.kinds });
  if (chatEngine === 'xai' || (chatEngine === 'compatible' && engine.status().state === 'ready')) log({ event: 'engine', state: engine.status().state });
  else void engine.catalog().then(status => log({ event: 'engine', state: status.state }));
  // The local server is asked for its models now, so Governance shows them; a stopped one is only `unavailable`.
  if (chatEngine !== 'local') void engine.engineFor('local')?.catalog().then(status => log({ event: 'engine', engine: 'local', state: status.state }));
  worker.kick();
  agentWorker.kick();
  desk.kick();
  memoryDesk?.kick();
  void mcp?.start().then(servers => { for (const server of servers) log({ event: 'mcp', ...server }); });
  if (webSearch) log({ event: 'web-search', provider: webSearch.provider });
  if (browser) void browser.status().then(status => log({ event: 'browser', state: status.state }));
  void channels.start();
  tickRoutines();
  routineClock = setInterval(tickRoutines, ROUTINE_LIMITS.tickSeconds * 1000);
  if (ingress && eventConfig) {
    ingress.on('error', () => fail(`La réception d’événements n’a pas pu démarrer sur ${eventConfig.bind}:${eventConfig.port}.`));
    ingress.listen(eventConfig.port, eventConfig.bind, () => log({ event: 'events-ready', transport: eventConfig.transport, bind: eventConfig.bind, port: eventConfig.port }));
  }
});

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearInterval(routineClock);
  clearInterval(browserIdleClock);
  xaiOAuth.close();
  ingress?.closeAllConnections();
  ingress?.close();
  offBrowserSessions?.();
  live.close();
  server.closeAllConnections();
  server.close();
  deviceServer?.closeAllConnections();
  deviceServer?.close();
  await channels.stop();
  await Promise.all([worker.close(), agentWorker.close(), desk.close(), memoryDesk?.close(), integrationsDesk.close()]);
  await mcp?.close();
  await browser?.close();
  if (browserSessions) log({ event: 'browser-sessions-closed', state: await browserSessions.closeAll().catch(() => 'unknown' as const) });
  await Promise.all([engine.close(), docEngine.close(), agentEngine.close()]);
  const interrupted = store.recoverInterrupted();
  store.close();
  missions.close();
  devices?.close();
  log({ event: 'stopped', interruptedAttempts: interrupted });
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
