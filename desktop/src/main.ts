import {
  app, dialog, ipcMain, net, powerMonitor, safeStorage, session, shell, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent,
} from 'electron';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { BackendError, reapServerTree, startBackend, type Backend } from './backend';
import { readSettings, syncAutostart, writeSettings, execArg, type DesktopSettings, type DesktopSettingsPatch } from './desktop-settings';
import { createDesktopShare } from './desktop-share';
import {
  backgroundAllowed, dataLayout, dataRoot, type DataLayout, DesktopConfigError, desktopPort, ENGINES_NOTICE, findEngines,
  preparePrivateDir, searchDirs, serverEnvironment, shouldWarnMissingEngines, xdgConfigHome,
} from './env';
import { createDesktopMode, MODE_CHANNELS, serveModeWindow } from './desktop-mode';
import { createLogger } from './logger';
import { notificationForEvent, showDesktopNotification } from './notifications';
import { errorPage, startingPage } from './pages';
import { isAppUrl, type PageAction } from './policy';
import { createRestartPolicy } from './restart-policy';
import { createSecretVault } from './secret-vault';
import { createTray, type DesktopTray, type ServerStatus, type TrayState } from './tray';
import { debControl, installedVersion, openInstaller, updateSupport } from './update-system';
import { createUpdater, isUpdateAction, updateView, type Updater, type UpdateView } from './updater';
import type { WindowShare } from './window-share';
import { createMainWindow, lockSession, revealOnFirstPage } from './window';

function serverEntry(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'server/dist/src/main.js')
    : resolve(__dirname, '../../../server/dist/src/main.js');
}

/** A warm server is ready before the starting page would paint: the hidden window waits this long before showing it. */
const STARTING_PAGE_DELAY_MS = 400;
/** Exit waits this long at most for the log file to take its last lines. */
const LOG_FLUSH_MS = 1000;
/** Repeated in preload.ts, which cannot load another file under the sandbox. */
const UPDATE_VIEW_CHANNEL = 'desktop:update:view';
const UPDATE_ACTION_CHANNEL = 'desktop:update:action';

/** The command the XDG autostart entry runs: the packaged binary, or Electron with this app folder in development. */
function launchCommand(): string {
  return (app.isPackaged ? [process.execPath] : [process.execPath, resolve(__dirname, '../..')]).map(execArg).join(' ');
}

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
  // Only the first instance writes the log file: two writers would race on its rotation.
  createLogger(null).writeDesktop({ event: 'second-instance' });
  app.exit(0);
} else {
  run();
}

function run(): void {
  const compileCache = preparePrivateDir(layout.root, layout.compileCache);
  const logger = createLogger(preparePrivateDir(layout.root, layout.logs) ?? null);
  const log = logger.writeDesktop;
  let settings = readSettings(layout.root);
  const restartPolicy = createRestartPolicy();
  /** Shown notices by key, so a repeated event does not flood the desktop. */
  const shownNotices = new Map<string, number>();
  /** `--hidden` comes from the autostart entry: the window waits in the tray until asked for. */
  const launchedHidden = process.argv.includes('--hidden');
  let tray: DesktopTray | null = null;
  let status: ServerStatus = { kind: 'starting' };
  /** True from an automatic restart until the server is ready again: a failed start then counts as one more crash. */
  let recovering = false;
  let restartTimer: NodeJS.Timeout | undefined;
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
  let updater: Updater | null = null;
  let updateShown: UpdateView = { visible: false };
  const mode = createDesktopMode({
    log,
    onEnded: (generation, reason) => {
      log({ event: 'desktop-mode-ended', generation, reason });
      if (window && !window.isDestroyed()) window.webContents.send(MODE_CHANNELS.ended, { generation, reason });
    },
  });
  let share: WindowShare | null = null;

  function showWindow(via: string): void {
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    log({ event: 'window-shown', via });
  }

  // An autostart launch while EzraBot already runs leaves the window where it is.
  app.on('second-instance', (_event, argv) => {
    if (!argv.includes('--hidden')) showWindow('second-instance');
  });

  function trayState(): TrayState {
    return { status, settings, share: share?.kind() ?? 'idle' };
  }

  function setStatus(next: ServerStatus): void {
    status = next;
    tray?.update(trayState());
  }

  /** Before the window exists, the window itself is about to say what happened. */
  function notify(event: Record<string, unknown>): void {
    if (!window || window.isDestroyed()) return;
    const focused = window.isFocused();
    const notice = notificationForEvent(event, { windowFocused: focused, notificationsEnabled: settings.notifications, now: Date.now() }, shownNotices);
    if (notice) showDesktopNotification(notice, () => showWindow('notification'));
  }

  /** The autostart entry changes before the file is saved, so a refused autostart change leaves the saved settings as they were. */
  function updateSettings(patch: DesktopSettingsPatch): DesktopSettings {
    const next = { ...settings, ...patch };
    if (next.startAtLogin !== settings.startAtLogin) syncAutostart(next.startAtLogin, xdgConfigHome(env, home), launchCommand());
    writeSettings(layout.root, next);
    settings = next;
    tray?.update(trayState());
    log({ event: 'desktop-settings', ...settings });
    return settings;
  }

  async function openLogs(): Promise<boolean> {
    const error = await shell.openPath(layout.logs);
    if (error) log({ event: 'logs-open-failed', error });
    return error === '';
  }

  function show(url: string): Promise<void> {
    clearTimeout(startingTimer);
    page = url;
    return window ? window.loadURL(url).catch(() => undefined) : Promise.resolve();
  }

  async function start(): Promise<void> {
    void show(startingPage());
    setStatus(recovering ? { kind: 'restarting' } : { kind: 'starting' });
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
        desktopControl: {
          getSettings: () => ({ settings, logsDir: layout.logs }),
          updateSettings: patch => ({ settings: updateSettings(patch), logsDir: layout.logs }),
          openLogs,
        },
        onServerLog: line => logger.writeServer(line),
        onServerEvent: notify,
      });
    } catch (error) {
      const failure = error instanceof BackendError ? error : new BackendError('crashed', 'Le serveur d’EzraBot n’a pas pu démarrer.', String(error));
      if (recovering && (failure.code === 'crashed' || failure.code === 'timeout')) backendDown(failure.message, failure.detail);
      else serverStopped(failure.code, failure.message, failure.detail);
      return;
    }
    const current = backend;
    try {
      await app.whenReady();
      await session.defaultSession.cookies.set({
        url: current.url, name: current.session.name, value: current.session.value, path: '/', httpOnly: true, sameSite: 'strict',
      });
    } catch {
      backend = null;
      await current.stop();
      serverStopped('crashed', 'Impossible d’ouvrir la session du bureau. Réessayez.', 'session-cookie-failed');
      return;
    }
    recovering = false;
    mode.attach(current.mode);
    setStatus({ kind: 'ready', port: current.port });
    log({ event: 'backend-ready', url: current.url, pid: current.pid, dataDir: current.dataDir });
    void current.exited.then(code => {
      if (backend !== current) return;
      backend = null;
      mode.attach(null);
      log({ event: 'backend-exited', code });
      backendDown('Le serveur d’EzraBot s’est arrêté de façon inattendue.', `code ${code ?? 'signal'}`);
    });
    await show(current.url);
    if (!enginesChecked) {
      enginesChecked = true;
      void warnMissingEngines(current);
      void startUpdater();
    }
  }

  /** The packaged app on Ubuntu amd64, installed by dpkg, with its release key: checks begin in the background. */
  async function startUpdater(): Promise<void> {
    const support = updateSupport({
      isPackaged: app.isPackaged, platform: process.platform, arch: process.arch, env,
      packagedKeyFile: join(__dirname, '../../update-public-key.pem'),
      execPath: process.execPath, installedExecutable: '/opt/ezrabot/ezrabot',
    });
    if (!support.enabled) {
      log({ event: 'update-disabled', reason: support.reason });
      return;
    }
    const { tools } = support;
    if (await installedVersion(tools.dpkgQuery) === null) {
      log({ event: 'update-disabled', reason: 'not-installed' });
      return;
    }
    let shownKind = 'hidden';
    updater = createUpdater({
      currentVersion: app.getVersion(),
      publicKey: support.publicKey,
      feed: support.feed,
      fetch: (url, init) => net.fetch(url, init),
      dir: join(layout.root, 'updates'),
      installedVersion: () => installedVersion(tools.dpkgQuery),
      inspectPackage: file => debControl(tools.dpkgDeb, file),
      openInstaller: file => openInstaller(tools.xdgOpen, file),
      restart: restartForUpdate,
      onState: state => {
        updateShown = updateView(state, app.getVersion());
        if (window && !window.isDestroyed()) window.webContents.send(UPDATE_VIEW_CHANNEL, updateShown);
        if (state.kind !== shownKind) log({ event: 'update-state', kind: state.kind, version: state.kind === 'hidden' ? null : state.release.version });
        shownKind = state.kind;
      },
      log,
    });
    updater.start();
  }

  /** Only the main frame of the window, showing the application, may read or press the update button or open the mode. */
  function trustedSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    const frame = event.senderFrame;
    if (!window || window.isDestroyed() || event.sender !== window.webContents || !frame || frame.parent !== null) return false;
    const main = window.webContents.mainFrame;
    return frame.processId === main.processId && frame.routingId === main.routingId && isAppUrl(frame.url, backend?.url ?? null);
  }

  /** The new version is installed: relaunch only once the person agrees, even with no work running now. */
  async function restartForUpdate(): Promise<void> {
    const target = window;
    if (!target || target.isDestroyed() || quitting) return;
    const active = backend ? await backend.activeWork() : 0;
    if (quitting || target.isDestroyed()) return;
    const agreed = await mayInterrupt(target, active, 'restart');
    if (quitting || target.isDestroyed()) return;
    if (!agreed) {
      log({ event: 'update-restart-deferred' });
      return;
    }
    log({ event: 'update-restart' });
    app.relaunch({ args: process.argv.slice(1).filter(arg => arg !== '--hidden') });
    closeConfirmed = true;
    app.quit();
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
    // A launch at login stays quiet until the person opens the window.
    if (window && !window.isDestroyed() && window.isVisible() && !quitting && app.commandLine.getSwitchValue('ozone-platform') !== 'headless') {
      void dialog.showMessageBox(window, { type: 'warning', title: 'EzraBot', message: 'Moteur de réponse introuvable', detail: ENGINES_NOTICE });
    }
  }

  /** The server is gone without being asked: a bounded number of automatic restarts, then the error page. */
  function backendDown(message: string, detail: string): void {
    if (quitting) return;
    const decision = restartPolicy.nextRestart(Date.now());
    if (decision.action === 'give_up') {
      recovering = false;
      serverStopped('crashed', message, detail);
      return;
    }
    recovering = true;
    setStatus({ kind: 'restarting' });
    const event = { event: 'backend-restarting', attempt: decision.attempt, delayMs: decision.delayMs };
    log(event);
    notify(event);
    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      restart();
    }, decision.delayMs);
  }

  /** The server stays stopped until the person presses Réessayer. */
  function serverStopped(code: string, message: string, detail: string): void {
    const event = { event: 'backend-failed', code };
    log(event);
    if (quitting) return;
    setStatus({ kind: 'stopped' });
    void show(errorPage(message, detail));
    notify(event);
  }

  function restart(): void {
    if (starting || backend) return;
    starting = start().finally(() => { starting = null; });
  }

  function onAction(action: PageAction): void {
    if (action === 'retry') {
      clearTimeout(restartTimer);
      restartPolicy.reset();
      recovering = false;
      restart();
    } else {
      app.quit();
    }
  }

  /**
   * Asks before chats, documents or missions are cut. `active` is null when the server did not say: that
   * counts as work. A close with nothing running goes on; a restart always asks, since work may start
   * before it happens. True when the person agrees; the safe button is the default.
   */
  async function mayInterrupt(target: BrowserWindow, active: number | null, purpose: 'close' | 'restart'): Promise<boolean> {
    if (active === 0 && purpose === 'close') return true;
    // A quit from the tray can find the window hidden: the question needs it in front.
    if (!target.isVisible()) target.show();
    log({ event: purpose === 'close' ? 'close-asked' : 'restart-asked', active });
    const { response } = await dialog.showMessageBox(target, {
      type: 'warning',
      buttons: purpose === 'close' ? ['Annuler', 'Fermer quand même'] : ['Plus tard', 'Redémarrer maintenant'],
      defaultId: 0,
      cancelId: 0,
      title: 'EzraBot',
      message: active === null ? 'EzraBot ne peut pas vérifier le travail en cours.'
        : active === 0 ? 'Redémarrer EzraBot maintenant ?' : active === 1 ? 'Un travail est en cours.' : `${active} travaux sont en cours.`,
      detail: purpose === 'close'
        ? 'Si vous fermez EzraBot, le travail en cours est interrompu. Il pourra être relancé à la prochaine ouverture.'
        : 'Redémarrer maintenant interrompt tout travail en cours, y compris un travail lancé depuis un autre appareil. Avec « Plus tard », le bouton Redémarrer reste dans l’en-tête.',
    });
    return response === 1;
  }

  /** Asks before closing while chats, documents or missions are working. A signal skips the question. */
  async function confirmClose(target: BrowserWindow): Promise<void> {
    const active = backend ? await backend.activeWork() : 0;
    if (signalled || target.isDestroyed()) return;
    const agreed = await mayInterrupt(target, active, 'close');
    if (signalled || target.isDestroyed()) return;
    if (!agreed) {
      quitting = false;
      return;
    }
    closeConfirmed = true;
    target.close();
  }

  function openTray(icon: string): DesktopTray | null {
    try {
      return createTray(icon, {
        onOpen: () => showWindow('tray'),
        onToggle: (key, value) => {
          try {
            updateSettings({ [key]: value });
            // An open Préférences window shows the change at once.
            backend?.notifyDesktopSettingsChanged();
          } catch (error) {
            log({ event: 'desktop-settings-failed', key, error: String(error) });
            tray?.update(trayState());
          }
        },
        onOpenLogs: () => void openLogs(),
        onQuit: () => app.quit(),
        share: { start: () => share?.start(), stop: reason => share?.stop(reason) },
      }, trayState());
    } catch (error) {
      log({ event: 'tray-failed', error: String(error) });
      return null;
    }
  }

  /** Stops the server if it still runs, then every process left with its marker, even after a crash. */
  async function shutdown(): Promise<void> {
    clearTimeout(startingTimer);
    clearTimeout(restartTimer);
    updater?.dispose();
    await share?.dispose();
    tray?.destroy();
    tray = null;
    await starting?.catch(() => undefined);
    const running = backend;
    backend = null;
    mode.attach(null);
    if (running) {
      const clean = await running.stop();
      log({ event: 'backend-stopped', pid: running.pid, clean });
    }
    await reapServerTree(layout.server, 2000).catch(() => undefined);
  }

  let stopping: Promise<void> | null = null;
  function stopAndExit(): Promise<void> {
    stopping ??= shutdown()
      .finally(() => Promise.race([logger.flush(), new Promise(done => setTimeout(done, LOG_FLUSH_MS))]))
      .finally(() => app.exit(0));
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
    tray?.destroy();
    tray = null;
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
    lockSession(session.defaultSession);
    ipcMain.handle(UPDATE_VIEW_CHANNEL, event => (trustedSender(event) ? updateShown : { visible: false }));
    ipcMain.on(UPDATE_ACTION_CHANNEL, (event, action: unknown) => {
      if (trustedSender(event) && isUpdateAction(action)) updater?.act(action);
      else log({ event: 'update-action-refused' });
    });
    const icon = join(__dirname, '../assets/ezrabot.png');
    share = createDesktopShare({
      icon, env, headless: app.commandLine.getSwitchValue('ozone-platform') === 'headless', log,
      onChange: () => tray?.update(trayState()),
    });
    window = createMainWindow({
      icon,
      version: app.getVersion(),
      appOrigin: () => backend?.url ?? null,
      onAction,
    });
    // Ozone headless has no tray to come back from, so closing the window still quits there.
    if (backgroundAllowed(env) && app.commandLine.getSwitchValue('ozone-platform') !== 'headless') {
      tray = openTray(icon);
    }
    serveModeWindow(mode, { ipcMain, powerMonitor, window, trusted: trustedSender });
    // A launch at login stays in the tray.
    if (!(tray && launchedHidden)) revealOnFirstPage(window);
    window.on('close', event => {
      if (closeConfirmed || !window) return;
      event.preventDefault();
      if (!quitting && tray && settings.keepInBackground) {
        // The server keeps running; the tray, a second launch or a notification brings the window back.
        window.hide();
        log({ event: 'window-hidden' });
        return;
      }
      void confirmClose(window);
    });
    window.on('closed', () => {
      clearTimeout(startingTimer);
      window = null;
      // The preview would otherwise keep the application open after its window closed.
      share?.stop('quit');
    });
    // At launch the window stays hidden until its first page: the app itself, when the server is ready in time.
    if (page === startingPage()) startingTimer = setTimeout(() => void show(page), STARTING_PAGE_DELAY_MS);
    else void show(page);
  });
  restart();
}
