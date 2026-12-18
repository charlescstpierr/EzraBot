import type { Server } from 'node:https';
import { join, resolve } from 'node:path';
import { shippedBudget } from './admission.js';
import type { AgentRoutes } from './agent-http.js';
import { builtinReads } from './builtin-reads.js';
import { createBrowserSandbox, type BrowserRuntime } from './browser-sandbox.js';
import type { BrowserSessionRegistry } from './browser-session.js';
import type { ChannelRuntime } from './channel-runtime.js';
import type { HonchoConfig } from './child-env.js';
import type { Devices } from './devices.js';
import type { Engine } from './engine.js';
import { IntegrationRefused, type IntegrationsRuntime, type MobilePhone, type PodmanSettings } from './integrations-config.js';
import { createMemoryDesk, type MemoryDesk } from './memory-desk.js';
import { checkPodmanBinary, sandboxInstanceId, type Podman } from './sandbox.js';
import type { Store } from './store.js';
import type { ActionDesk } from './tool-desk.js';
import type { BrowserAdmission } from './web-admission.js';
import { createWebSearch, type WebSearchConfig } from './web-search.js';
import type { Worker } from './worker.js';

const BROWSER_IDLE_CHECK_MS = 30_000;

type Browsing = { browser: BrowserRuntime; sessions: BrowserSessionRegistry; idle: NodeJS.Timeout; unsubscribe: () => void };
type Phone = { devices: Devices; admission?: BrowserAdmission; server: Server };

/** What the routes read while the server runs: the parts a change from the PC created. */
export type IntegrationsParts = {
  memoryDesk(): MemoryDesk | null;
  devices(): Devices | undefined;
  browserAdmission(): BrowserAdmission | undefined;
  browserSessions(): BrowserSessionRegistry | undefined;
  /** True while a built-in read configured from the PC is offered. */
  searchOffered(): boolean;
  browserOffered(): boolean;
};

export type IntegrationsRuntimeOptions = {
  store: Store;
  actions: Pick<ActionDesk, 'setBuiltinRead' | 'removeBuiltinRead' | 'setSessionTools'>;
  channels: Pick<ChannelRuntime, 'setCredentials' | 'removeCredentials'>;
  dataDir: string;
  /** The client of the Podman binary the host trusts, the same one `main.ts` gives the mission sandbox. */
  podman: Podman;
  /** What the phone server serves, as `main.ts` gives it. */
  phone: { worker: Worker; engine: Engine; agents?: AgentRoutes; browserClientDir?: string; browserSessions?: () => BrowserSessionRegistry | undefined };
  log(entry: Record<string, unknown>): void;
  /** Tests: Honcho over plain HTTP on the loopback. */
  allowLoopbackHttpForTests?: boolean;
  /** Called when the PC browser session registry or its open sessions change. */
  onBrowserSessionsChange?: () => void;
};

function closeServer(server: Server): Promise<void> {
  return new Promise(done => {
    server.closeAllConnections();
    server.close(() => done());
  });
}

/**
 * The parts an integration saved from the PC turns on, replaces or off, without a restart. Each hook converges to the
 * state it is given, and closes what it replaces. The browser and phone modules load only when one is configured.
 */
export function createIntegrationsRuntime(options: IntegrationsRuntimeOptions): IntegrationsRuntime & IntegrationsParts {
  const { store, actions, dataDir, podman: hostPodman, log } = options;
  let memory: MemoryDesk | null = null;
  let searching = false;
  let browsing: Browsing | null = null;
  let phone: Phone | null = null;

  async function honcho(config: HonchoConfig | null): Promise<void> {
    const next = config ? createMemoryDesk({ store, config, log, ...(options.allowLoopbackHttpForTests ? { allowLoopbackHttpForTests: true } : {}) }) : null;
    const previous = memory;
    memory = next;
    if (config) store.admission.enableMemoryCapabilities();
    store.memory.setConfig(config ? { workspacePrefix: config.workspacePrefix } : null);
    await previous?.close();
    next?.kick();
    store.touch();
  }

  function webSearch(config: WebSearchConfig | null): void {
    const [read] = config ? builtinReads({ webSearch: createWebSearch(config) }) : [];
    if (read) {
      store.admission.enableReadCapability('web');
      actions.setBuiltinRead(read);
    } else {
      actions.removeBuiltinRead('web_search');
    }
    searching = Boolean(read);
    store.touch();
  }

  async function closeBrowsing(current: Browsing): Promise<void> {
    clearInterval(current.idle);
    try {
      await current.browser.close().catch(() => undefined);
      log({ event: 'browser-sessions-closed', state: await current.sessions.closeAll().catch(() => 'unknown' as const) });
    } finally {
      current.unsubscribe();
    }
  }

  async function podman(settings: PodmanSettings | null): Promise<void> {
    const previous = browsing;
    const image = settings?.browserImage;
    browsing = null;
    actions.removeBuiltinRead('browser_read');
    actions.setSessionTools(null);
    try {
      if (previous) await closeBrowsing(previous);
      if (image) {
        const instanceId = sandboxInstanceId(dataDir);
        const [sessionModule, toolsModule] = await Promise.all([import('./browser-session.js'), import('./browser-session-tools.js')]);
        const browser = createBrowserSandbox({ image, instanceId, podman: hostPodman });
        let tools: ReturnType<typeof toolsModule.createBrowserSessionTools> | undefined;
        const sessions = sessionModule.createBrowserSessionRegistry({
          driver: sessionModule.podmanSessionDriver({ image, instanceId, podman: hostPodman }),
          confirmAgentPause: input => tools?.confirmAgentPause(input) ?? Promise.resolve(true),
        });
        tools = toolsModule.createBrowserSessionTools({ registry: sessions });
        log({ event: 'browser-sweep', state: await browser.sweep().catch(() => 'unknown' as const) });
        log({ event: 'browser-session-sweep', state: await sessions.sweep().catch(() => 'unknown' as const) });
        const [read] = builtinReads({ browser });
        store.admission.enableReadCapability('browser');
        if (read) actions.setBuiltinRead(read);
        const unsubscribe = sessions.onChange((_, kind) => {
          if (kind !== 'viewers') options.onBrowserSessionsChange?.();
        });
        actions.setSessionTools(tools.tools);
        browsing = { browser, sessions, idle: setInterval(() => void sessions.suspendIdle().catch(() => {}), BROWSER_IDLE_CHECK_MS).unref(), unsubscribe };
        void browser.status().then(status => log({ event: 'browser', state: status.state }));
      }
    } finally {
      if (previous || browsing) options.onBrowserSessionsChange?.();
      store.touch();
    }
  }

  async function stopPhone(): Promise<void> {
    const current = phone;
    phone = null;
    if (!current) return;
    await closeServer(current.server);
    current.devices.close();
  }

  async function mobile(next: MobilePhone | null): Promise<void> {
    await stopPhone();
    if (!next) return;
    const { settings, tls: { cert, key } } = next;
    const [{ openDevices }, { createDeviceServer }, { createBrowserAdmission }] = await Promise.all([import('./devices.js'), import('./device-http.js'), import('./web-admission.js')]);
    const devices = openDevices({ path: join(dataDir, 'devices.sqlite'), spaceId: store.spaceId, publicUrl: settings.url });
    const { browserClientDir, worker, engine, agents } = options.phone;
    const admission = browserClientDir ? createBrowserAdmission(devices) : undefined;
    let server: Server;
    try {
      server = createDeviceServer({ store, worker, engine, devices, ...(agents ? { agents } : {}), publicUrl: settings.url, cert, key,
        browserSessions: () => browsing?.sessions ?? options.phone.browserSessions?.(),
        ...(browserClientDir && admission ? { browserClientDir: resolve(browserClientDir), browserAdmission: admission } : {}),
        allowedOrigins: settings.allowedOrigins });
    } catch {
      devices.close();
      throw new IntegrationRefused(422, 'Le certificat ne correspond pas à cette adresse, à sa clé ou à la date du jour. Rien n’a démarré.');
    }
    const port = Number(new URL(settings.url).port || 443);
    try {
      await new Promise<void>((listening, failed) => {
        server.once('error', failed);
        server.listen(port, settings.bind, () => {
          server.off('error', failed);
          listening();
        });
      });
    } catch (error) {
      devices.close();
      const busy = error instanceof Error && 'code' in error && error.code === 'EADDRINUSE';
      throw new IntegrationRefused(busy ? 409 : 422, busy
        ? `Le port ${port} est déjà pris sur ce PC. Choisissez-en un autre. Rien n’a démarré.`
        : 'La connexion téléphone n’a pas pu écouter à cette adresse. Vérifiez l’adresse d’écoute. Rien n’a démarré.');
    }
    // A later failure of the listening server stops only the phone connection, never EzraBot.
    server.on('error', () => {
      log({ event: 'devices', state: 'error' });
      void stopPhone();
    });
    phone = { devices, server, ...(admission ? { admission } : {}) };
    log({ event: 'devices-ready', url: settings.url });
  }

  return {
    channels: options.channels,
    honcho,
    webSearch,
    budgets: store.admission,
    shippedBudget,
    podman,
    checkPodman: () => checkPodmanBinary(hostPodman),
    mobile,
    mobileRunning: () => phone !== null,
    async close() {
      const current = browsing;
      browsing = null;
      await Promise.all([memory?.close(), current ? closeBrowsing(current) : undefined, stopPhone()]);
      memory = null;
    },
    memoryDesk: () => memory,
    devices: () => phone?.devices,
    browserAdmission: () => phone?.admission,
    browserSessions: () => browsing?.sessions,
    searchOffered: () => searching,
    browserOffered: () => browsing !== null,
  };
}
