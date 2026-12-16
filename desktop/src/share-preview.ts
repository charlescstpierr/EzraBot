import { BrowserWindow, ipcMain, session, type IpcMainEvent } from 'electron';
import { join } from 'node:path';
import type { PreviewEvents, SharePreview } from './window-share';
import { lockSession } from './window';

/** No `persist:` prefix: the preview's session lives in memory only, apart from the application's. */
const PARTITION = 'ezrabot-share-preview';
/** Repeated in share-preview-preload.ts, which cannot load another file under the sandbox. */
const VIEW_CHANNEL = 'share:view';
const READY_CHANNEL = 'share:ready';
const PAINTED_CHANNEL = 'share:painted';
const STOP_CHANNEL = 'share:stop';

const PAGE = `<!doctype html><html lang="fr"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>EzraBot — Partage d’une fenêtre</title><style>
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { margin: 0; height: 100vh; display: grid; grid-template-rows: auto minmax(0, 1fr) auto; background: Canvas; color: CanvasText; }
header { display: flex; align-items: center; gap: .75rem; padding: .6rem .9rem; }
header { border-bottom: 1px solid color-mix(in srgb, CanvasText 15%, Canvas); }
h1 { font-size: 1rem; margin: 0; }
.badge { font-size: .8rem; padding: .2rem .55rem; border-radius: 999px; background: color-mix(in srgb, #2f7a3a 18%, Canvas); }
button { margin-left: auto; font: inherit; padding: .45rem 1rem; border-radius: 6px; cursor: pointer; }
button { border: 1px solid #b3261e; background: #b3261e; color: white; }
button:focus-visible { outline: 2px solid #5e6ad2; outline-offset: 2px; }
main { display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); place-items: center;
  min-width: 0; padding: .75rem; background: color-mix(in srgb, CanvasText 6%, Canvas); }
img { min-width: 0; min-height: 0; max-width: 100%; max-height: 100%; object-fit: contain; box-shadow: 0 1px 6px rgb(0 0 0 / .25); }
p { max-width: 30rem; text-align: center; line-height: 1.5; }
footer { font-size: .8rem; padding: .45rem .9rem; opacity: .8; }
[hidden] { display: none !important; }
</style></head><body>
<header><h1>Partage d’une fenêtre</h1><span class="badge">Aperçu local, aucun envoi</span>
<button id="stop" type="button">Arrêter le partage</button></header>
<main><p id="hint">Choisissez une seule fenêtre dans la fenêtre de GNOME. Rien n’est affiché avant votre choix.</p>
<img id="frame" alt="Aperçu de la fenêtre partagée" hidden></main>
<footer>Ezra ne reçoit rien et ne peut pas agir. L’indicateur de GNOME, en haut de l’écran, arrête aussi le partage.</footer>
</body></html>`;

/**
 * Opens the preview window: its own in-memory session with every permission and request refused, no
 * navigation, no new window, a page without script. Only its preload talks to main, and main checks the sender.
 * One image at a time is in flight: the next leaves once the page says it drew the last, so the queue stays bounded.
 */
export function openSharePreview(icon: string, events: PreviewEvents): SharePreview {
  const previewSession = session.fromPartition(PARTITION);
  lockSession(previewSession);
  previewSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('data:') }));
  const window = new BrowserWindow({
    width: 960, height: 680, minWidth: 420, minHeight: 320, title: 'EzraBot — Partage d’une fenêtre', icon, autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      partition: PARTITION, preload: join(__dirname, 'share-preview-preload.js'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, webSecurity: true, webviewTag: false, spellcheck: false, backgroundThrottling: false,
    },
  });
  const contents = window.webContents;
  let closing = false;
  let ready = false;
  let inFlight = false;
  let pending: Buffer | null = null;
  const live = () => !closing && !window.isDestroyed();
  const fromPreview = (event: IpcMainEvent) => {
    const frame = event.senderFrame;
    return live() && event.sender === contents && frame !== null && frame.parent === null && frame.url.startsWith('data:');
  };
  const send = (jpeg: Buffer) => {
    inFlight = true;
    contents.send(VIEW_CHANNEL, { kind: 'frame', jpeg: jpeg.toString('base64') });
  };
  const listeners: [string, (event: IpcMainEvent, ...args: unknown[]) => void][] = [
    [READY_CHANNEL, event => {
      if (!fromPreview(event) || ready) return;
      ready = true;
      events.ready();
    }],
    [PAINTED_CHANNEL, (event, drawn) => {
      if (!fromPreview(event) || !inFlight) return;
      if (drawn !== true) {
        events.stop('preview-failed');
        return;
      }
      inFlight = false;
      events.painted();
      if (pending && live()) send(pending);
      pending = null;
    }],
    [STOP_CHANNEL, event => { if (fromPreview(event)) events.stop('user'); }],
  ];
  for (const [channel, listener] of listeners) ipcMain.on(channel, listener);
  const fail = () => { if (live()) events.stop('preview-failed'); };
  contents.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => { if (isMainFrame) fail(); });
  contents.on('preload-error', fail);
  contents.on('render-process-gone', fail);
  window.on('unresponsive', fail);
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-frame-navigate', event => { if (!event.isMainFrame) event.preventDefault(); });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.on('closed', () => {
    for (const [channel, listener] of listeners) ipcMain.removeListener(channel, listener);
    if (!closing) events.stop('preview-closed');
  });
  void window.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(PAGE).toString('base64')}`).catch(fail);
  return {
    chosen() {
      if (live()) contents.send(VIEW_CHANNEL, { kind: 'chosen' });
    },
    frame(jpeg) {
      if (!live()) return;
      if (inFlight) pending = jpeg;
      else send(jpeg);
    },
    close() {
      if (closing) return;
      closing = true;
      pending = null;
      if (!window.isDestroyed()) window.destroy();
      void previewSession.clearCache();
    },
  };
}
