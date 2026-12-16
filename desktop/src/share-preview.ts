import { BrowserWindow, ipcMain, session, type IpcMainEvent } from 'electron';
import { join } from 'node:path';
import type { SharePreview } from './window-share';
import { lockSession } from './window';

/** No `persist:` prefix: the preview's session lives in memory only, apart from the application's. */
const PARTITION = 'ezrabot-share-preview';
/** Repeated in share-preview-preload.ts, which cannot load another file under the sandbox. */
const VIEW_CHANNEL = 'share:view';
const STOP_CHANNEL = 'share:stop';

const PAGE = `<!doctype html><html lang="fr"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>EzraBot — Partage d’une fenêtre</title><style>
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { margin: 0; height: 100vh; display: grid; grid-template-rows: auto 1fr auto; background: Canvas; color: CanvasText; }
header { display: flex; align-items: center; gap: .75rem; padding: .6rem .9rem; }
header { border-bottom: 1px solid color-mix(in srgb, CanvasText 15%, Canvas); }
h1 { font-size: 1rem; margin: 0; }
.badge { font-size: .8rem; padding: .2rem .55rem; border-radius: 999px; background: color-mix(in srgb, #2f7a3a 18%, Canvas); }
button { margin-left: auto; font: inherit; padding: .45rem 1rem; border-radius: 6px; cursor: pointer; }
button { border: 1px solid #b3261e; background: #b3261e; color: white; }
button:focus-visible { outline: 2px solid #5e6ad2; outline-offset: 2px; }
main { display: grid; place-items: center; min-height: 0; padding: .75rem; background: color-mix(in srgb, CanvasText 6%, Canvas); }
img { max-width: 100%; max-height: 100%; object-fit: contain; box-shadow: 0 1px 6px rgb(0 0 0 / .25); }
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
 * navigation, no new window, a page without script. Only its preload, on a real click, sends `share:stop`.
 */
export function openSharePreview(icon: string, onStop: (reason: 'user' | 'preview-closed') => void): SharePreview {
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
  let loaded = false;
  let previewing = false;
  const onStopMessage = (event: IpcMainEvent) => {
    const frame = event.senderFrame;
    if (event.sender === contents && frame !== null && frame.parent === null && frame.url.startsWith('data:')) onStop('user');
  };
  ipcMain.on(STOP_CHANNEL, onStopMessage);
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-frame-navigate', event => { if (!event.isMainFrame) event.preventDefault(); });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.once('did-finish-load', () => {
    loaded = true;
    if (previewing) contents.send(VIEW_CHANNEL, { kind: 'previewing' });
  });
  window.on('closed', () => {
    ipcMain.removeListener(STOP_CHANNEL, onStopMessage);
    if (!closing) onStop('preview-closed');
  });
  void window.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(PAGE).toString('base64')}`).catch(() => undefined);
  const live = () => !closing && !window.isDestroyed();
  return {
    previewing() {
      previewing = true;
      if (live() && loaded) contents.send(VIEW_CHANNEL, { kind: 'previewing' });
    },
    frame(jpeg) {
      if (live() && loaded) contents.send(VIEW_CHANNEL, { kind: 'frame', jpeg: jpeg.toString('base64') });
    },
    close() {
      if (closing) return;
      closing = true;
      if (!window.isDestroyed()) window.destroy();
      void previewSession.clearCache();
    },
  };
}
