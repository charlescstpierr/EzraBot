import { BrowserWindow, shell, type Session } from 'electron';
import { join } from 'node:path';
import { frameNavigationVerdict, windowOpenVerdict, type PageAction } from './policy';

export type WindowOptions = {
  icon: string;
  version: string;
  /** The origin the window may show; null while the server is not running. */
  appOrigin: () => string | null;
  onAction: (action: PageAction) => void;
};

/** No permission prompt reaches the page: camera, microphone, notifications and the rest are refused. */
export function lockSession(session: Session): void {
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
}

export function createMainWindow(options: WindowOptions): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    // Narrower than 700 px, the page switches to its phone layout with the tabs at the foot.
    minWidth: 360,
    minHeight: 520,
    // The sizes count the page, not the frame: the smallest page stays 520 px high and keeps the tabs (src/style.css).
    useContentSize: true,
    title: 'EzraBot',
    icon: options.icon,
    show: false,
    backgroundColor: '#ffffff',
    // Always shown: it holds « Partage », the one share entry when GNOME shows no tray icon.
    autoHideMenuBar: false,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      additionalArguments: [`--ezrabot-version=${options.version}`],
    },
  });
  const contents = window.webContents;

  const guard = (event: { preventDefault(): void }, url: string, isMainFrame: boolean) => {
    const verdict = frameNavigationVerdict(url, isMainFrame, options.appOrigin());
    if (verdict.kind === 'allow') return;
    event.preventDefault();
    if (verdict.kind === 'action') options.onAction(verdict.action);
  };
  contents.on('will-navigate', (event, url) => guard(event, url, true));
  contents.on('will-redirect', details => guard(details, details.url, details.isMainFrame));
  // `will-navigate` above governs the main frame.
  contents.on('will-frame-navigate', details => {
    if (!details.isMainFrame) guard(details, details.url, false);
  });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (windowOpenVerdict(url, options.appOrigin()) === 'external') void shell.openExternal(url);
    return { action: 'deny' };
  });

  return window;
}

type Revealable = {
  once(event: 'ready-to-show', listener: () => void): unknown;
  show(): void;
  webContents: { once(event: 'did-finish-load', listener: () => void): unknown };
};

/**
 * Shows the window on its first paint, or else once its first page has loaded. Under Wayland a hidden window
 * may never paint, so `ready-to-show` never comes and only a second launch showed it (Signal-Desktop#6740).
 */
export function revealOnFirstPage(window: Revealable): void {
  let revealed = false;
  const reveal = () => {
    if (revealed) return;
    revealed = true;
    window.show();
  };
  window.once('ready-to-show', reveal);
  window.webContents.once('did-finish-load', reveal);
}
