import { BrowserWindow, shell, type Session } from 'electron';
import { join } from 'node:path';
import { navigationVerdict, subFrameNavigationVerdict, windowOpenVerdict, type PageAction } from './policy';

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
    autoHideMenuBar: true,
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

  const guard = (event: { preventDefault(): void }, url: string) => {
    const verdict = navigationVerdict(url, options.appOrigin());
    if (verdict.kind === 'allow') return;
    event.preventDefault();
    if (verdict.kind === 'action') options.onAction(verdict.action);
  };
  contents.on('will-navigate', (event, url) => guard(event, url));
  contents.on('will-redirect', (event, url) => guard(event, url));
  // `will-navigate` above governs the main frame.
  contents.on('will-frame-navigate', details => {
    if (!details.isMainFrame && subFrameNavigationVerdict(details.url, options.appOrigin()) === 'deny') details.preventDefault();
  });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (windowOpenVerdict(url, options.appOrigin()) === 'external') void shell.openExternal(url);
    return { action: 'deny' };
  });

  window.once('ready-to-show', () => window.show());
  return window;
}
