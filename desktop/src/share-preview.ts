import { BrowserWindow, ipcMain, nativeTheme, session, type IpcMainEvent } from 'electron';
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

/** The window outline drawn in the toolbar and the waiting view. */
const WINDOW_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5"
stroke-linecap="round" stroke-linejoin="round">
<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M3 9h18"/><path d="M6 6.75h.01M8.5 6.75h.01" stroke-width="2"/></svg>`;

/** The stage's backgrounds are the helper's two mattes (MATTE in helper/window-share.py): GNOME's window shadow melts into them. */
const PAGE = `<!doctype html><html lang="fr"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>EzraBot — Partage d’une fenêtre</title><style>
:root {
  color-scheme: light dark;
  --surface: #ffffff; --text: #18181b; --muted: #5c5c63; --line: #e4e4e7; --stage: #f3f3f6;
  --accent: #5e6ad2; --accent-surface: #eceefb; --success: #2f7a3a; --success-text: #245c2d;
  --danger: #b3261e; --danger-hover: #9a2019;
  --raise: 0 1px 2px rgb(24 24 27 / .06), 0 8px 24px -8px rgb(24 24 27 / .16);
  font: 13px/1.4 Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --surface: #141415; --text: #f4f4f5; --muted: #a1a1aa; --line: #2a2a2e; --stage: #0e0e11;
    --accent: #8b93f0; --accent-surface: #20213a; --success: #7cc58a; --success-text: #a9dcb3;
    --danger: #b3261e; --danger-hover: #c62f26;
    --raise: 0 1px 2px rgb(0 0 0 / .5), 0 10px 28px -8px rgb(0 0 0 / .7);
  }
}
* { box-sizing: border-box; }
::selection { background: var(--accent-surface); color: var(--text); }
body { margin: 0; height: 100vh; overflow: hidden; display: grid; grid-template-rows: auto minmax(0, 1fr) auto;
  background: var(--surface); color: var(--text); -webkit-font-smoothing: antialiased; }
svg { display: block; flex: none; }
header { display: flex; align-items: center; gap: 10px; padding: 10px 12px 10px 14px; border-bottom: 1px solid var(--line); }
.mark { display: grid; place-items: center; width: 30px; height: 30px; border-radius: 8px; flex: none;
  background: var(--accent-surface); color: var(--accent); }
.mark svg { width: 18px; height: 18px; }
.heading { min-width: 0; margin-right: auto; }
h1 { margin: 0; font-size: 13px; font-weight: 600; letter-spacing: -.005em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.status { display: flex; align-items: center; gap: 6px; margin: 1px 0 0; font-size: 11.5px; color: var(--success-text); white-space: nowrap; }
.status::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--success); flex: none; }
button { display: inline-flex; align-items: center; gap: 7px; height: 32px; padding: 0 12px 0 11px; flex: none;
  border: 0; border-radius: 8px; background: var(--danger); color: #ffffff; font: inherit; font-size: 12.5px; font-weight: 600; line-height: 1;
  white-space: nowrap; cursor: pointer; box-shadow: 0 1px 2px rgb(24 24 27 / .18); transition: background-color .12s ease-out; }
button:hover { background: var(--danger-hover); }
button:active { transform: translateY(.5px); }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
button svg { width: 10px; height: 10px; }
main { display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); place-items: center; min-height: 0; padding: 20px;
  background: var(--stage); container-type: size; }
/* The preload sets --ratio and --zoom-limit from the image: as large as the stage allows, never distorted. */
img { grid-area: 1 / 1; width: min(100cqw, 100cqh * var(--ratio, 1), var(--zoom-limit, 100cqw)); height: auto;
  border-radius: 6px; box-shadow: var(--raise); }
.waiting { grid-area: 1 / 1; display: flex; flex-direction: column; align-items: center; max-width: 34ch; text-align: center; }
.waiting .mark { width: 52px; height: 52px; border-radius: 14px; margin-bottom: 14px; }
.waiting .mark svg { width: 28px; height: 28px; }
h2 { margin: 0 0 4px; font-size: 15px; font-weight: 600; letter-spacing: -.01em; text-wrap: balance; }
.waiting p { margin: 0; color: var(--muted); text-wrap: pretty; }
footer { display: flex; align-items: flex-start; gap: 7px; padding: 8px 14px 9px; border-top: 1px solid var(--line);
  font-size: 11.5px; line-height: 1.45; color: var(--muted); }
footer svg { width: 13px; height: 13px; margin-top: 1.5px; }
@media (max-height: 400px) {
  main { padding: 12px; }
  .waiting .mark { width: 40px; height: 40px; border-radius: 11px; margin-bottom: 10px; }
  .waiting .mark svg { width: 22px; height: 22px; }
}
[hidden] { display: none !important; }
</style></head><body>
<header><span class="mark">${WINDOW_ICON}</span>
<div class="heading"><h1>Partage d’une fenêtre</h1><p class="status">Aperçu local, aucun envoi</p></div>
<button id="stop" type="button"><svg viewBox="0 0 10 10" aria-hidden="true"><rect width="10" height="10" rx="2" fill="currentColor"/></svg>
Arrêter le partage</button></header>
<main><div class="waiting" id="hint"><span class="mark">${WINDOW_ICON}</span>
<h2 id="hint-title">Choisissez une fenêtre</h2>
<p id="hint-text">Sélectionnez une seule fenêtre dans la boîte de dialogue de GNOME. Rien n’est affiché avant votre choix.</p></div>
<img id="frame" alt="Aperçu de la fenêtre partagée" hidden></main>
<footer><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/></svg>
<span>Ezra ne reçoit rien et ne peut pas agir. L’indicateur de GNOME, en haut de l’écran, arrête aussi le partage.</span></footer>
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
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#141415' : '#ffffff',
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
