import { app, dialog, Menu, safeStorage, session, type BrowserWindow } from 'electron';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { BackendError, reapServerTree, startBackend, type Backend } from './backend';
import { dataLayout, dataRoot, type DataLayout, DesktopConfigError, desktopPort, ENGINES_NOTICE, findEngines, preparePrivateDir, searchDirs, serverEnvironment, shouldWarnMissingEngines } from './env';
import { errorPage, startingPage } from './pages';
import type { PageAction } from './policy';
import { createSecretVault } from './secret-vault';
import { createMainWindow, lockSession } from './window';

function log(entry: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ at: new Date().toISOString(), source: 'desktop', ...entry }) + '\n');
}

function serverEntry(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'server/dist/src/main.js')
    : resolve(__dirname, '../../../server/dist/src/main.js');
}

/** A warm server is ready before the starting page would paint: the hidden window waits this long before showing it. */
const STARTING_PAGE_DELAY_MS = 400;

function fatal(message: string): never {
  dialog.showErrorBox('EzraBot', message);
  process.exit(1);
}

const env = process.env;
const home = homedir();
let layout: DataLayout;
let port: number;
try {
  layout = dataLayout(dataRoot(env, home));
  port = desktopPort(env);
} catch (error) {
  if (error instanceof DesktopConfigError) fatal(error.message);
  throw error;
}
for (const dir of [layout.root, layout.server, layout.profile]) mkdirSync(dir, { recursive: true, mode: 0o700 });
app.setName('EzraBot');
app.setPath('userData', layout.profile);

if (!app.requestSingleInstanceLock()) {
  log({ event: 'second-instance' });
  app.exit(0);
} else {
  run();
}

function run(): void {
  const compileCache = preparePrivateDir(layout.root, layout.compileCache);
  let window: BrowserWindow | null = null;
  /** The page the window shows, kept while the window does not exist yet: a startup error waits for it. */
  let page = startingPage();
  /** Shows the starting page of the first launch, unless another page comes first. */
  let startingTimer: NodeJS.Timeout | undefined;
  let backend: Backend | null = null;
  let starting: Promise<void> | null = null;
  let closeConfirmed = false;
  let quitting = false;
  let signalled = false;
  let enginesChecked = false;
  const engines = findEngines(env, home);

  app.on('second-instance', () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });

  function show(url: string): Promise<void> {
    clearTimeout(startingTimer);
    page = url;
    return window ? window.loadURL(url).catch(() => undefined) : Promise.resolve();
  }

  async function start(): Promise<void> {
    void show(startingPage());
    try {
      backend = await startBackend({
        runtime: process.execPath,
        serverEntry: serverEntry(),
        guard: join(__dirname, 'server-guard.js'),
        env: serverEnvironment(env, { dataDir: layout.server, port, engines, searchPath: searchDirs(env, home), ...(compileCache ? { compileCache } : {}) }),
        port,
        dataDir: layout.server,
        // safeStorage reads the OS keyring only once Electron is ready.
        vault: app.whenReady().then(() => createSecretVault(layout.root, safeStorage)),
      });
    } catch (error) {
      const failure = error instanceof BackendError ? error : new BackendError('crashed', 'Le serveur d’EzraBot n’a pas pu démarrer.', String(error));
      log({ event: 'backend-failed', code: failure.code });
      if (!quitting) void show(errorPage(failure.message, failure.detail));
      return;
    }
    const current = backend;
    log({ event: 'backend-ready', url: current.url, pid: current.pid, dataDir: current.dataDir });
    void current.exited.then(code => {
      if (backend !== current) return;
      backend = null;
      log({ event: 'backend-exited', code });
      if (!quitting) void show(errorPage('Le serveur d’EzraBot s’est arrêté de façon inattendue.', `code ${code ?? 'signal'}`));
    });
    await show(current.url);
    if (!enginesChecked) {
      enginesChecked = true;
      void warnMissingEngines(current);
    }
  }

  /** Warns once per launch when no engine can answer: no Codex, no Claude, and the server restored no AI provider. */
  async function warnMissingEngines(current: Backend): Promise<void> {
    await opened;
    if (!shouldWarnMissingEngines(engines, await current.diagnostics())) {
      log({ event: 'engines', codex: engines.codex !== null, claude: engines.claude !== null });
      return;
    }
    log({ event: 'engines-missing' });
    // Native GTK dialogs abort Electron with SIGTRAP under Ozone headless (no display).
    if (window && !window.isDestroyed() && !quitting && app.commandLine.getSwitchValue('ozone-platform') !== 'headless') {
      void dialog.showMessageBox(window, { type: 'warning', title: 'EzraBot', message: 'Moteur de réponse introuvable', detail: ENGINES_NOTICE });
    }
  }

  function restart(): void {
    if (starting || backend) return;
    starting = start().finally(() => { starting = null; });
  }

  function onAction(action: PageAction): void {
    if (action === 'retry') restart();
    else app.quit();
  }

  /** Asks before closing while chats, documents or missions are working. A signal skips the question. */
  async function confirmClose(target: BrowserWindow): Promise<void> {
    const active = backend ? await backend.activeWork().catch(() => 0) : 0;
    if (signalled || target.isDestroyed()) return;
    if (active > 0) {
      log({ event: 'close-asked', active });
      const { response } = await dialog.showMessageBox(target, {
        type: 'warning',
        buttons: ['Annuler', 'Fermer quand même'],
        defaultId: 0,
        cancelId: 0,
        title: 'EzraBot',
        message: active === 1 ? 'Un travail est en cours.' : `${active} travaux sont en cours.`,
        detail: 'Si vous fermez EzraBot, le travail en cours est interrompu. Il pourra être relancé à la prochaine ouverture.',
      });
      if (signalled || target.isDestroyed()) return;
      if (response === 0) {
        quitting = false;
        return;
      }
    }
    closeConfirmed = true;
    target.close();
  }

  /** Stops the server if it still runs, then every process left with its marker, even after a crash. */
  async function shutdown(): Promise<void> {
    clearTimeout(startingTimer);
    await starting?.catch(() => undefined);
    const running = backend;
    backend = null;
    if (running) {
      const clean = await running.stop();
      log({ event: 'backend-stopped', pid: running.pid, clean });
    }
    await reapServerTree(layout.server, 2000).catch(() => undefined);
  }

  let stopping: Promise<void> | null = null;
  function stopAndExit(): Promise<void> {
    stopping ??= shutdown().finally(() => app.exit(0));
    return stopping;
  }

  /**
   * SIGTERM (session logout, systemd) or SIGINT quits at once, even with work in progress or the close
   * question open: no window close, so no question. The window is destroyed, the server tree stopped.
   */
  function onSignal(signal: NodeJS.Signals): void {
    if (signalled) return;
    signalled = true;
    quitting = true;
    closeConfirmed = true;
    log({ event: 'signal', signal });
    if (window && !window.isDestroyed()) window.destroy();
    void stopAndExit();
  }

  app.on('before-quit', () => { quitting = true; });
  app.on('window-all-closed', () => app.quit());

  app.on('will-quit', event => {
    event.preventDefault();
    void stopAndExit();
  });

  const opened = app.whenReady().then(() => {
    // Chromium installs its own SIGTERM and SIGINT handlers during start-up. They quit through the
    // window close, which asks the question while work runs. Listening only now puts Node's handler last.
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    Menu.setApplicationMenu(null);
    lockSession(session.defaultSession);
    window = createMainWindow({
      icon: join(__dirname, '../assets/ezrabot.png'),
      version: app.getVersion(),
      appOrigin: () => backend?.url ?? null,
      onAction,
    });
    window.on('close', event => {
      if (closeConfirmed || !window) return;
      event.preventDefault();
      void confirmClose(window);
    });
    window.on('closed', () => {
      clearTimeout(startingTimer);
      window = null;
    });
    // At launch the window stays hidden until its first page: the app itself, when the server is ready in time.
    if (page === startingPage()) startingTimer = setTimeout(() => void show(page), STARTING_PAGE_DELAY_MS);
    else void show(page);
  });
  restart();
}
