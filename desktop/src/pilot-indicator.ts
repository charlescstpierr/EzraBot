import { BrowserWindow, ipcMain, nativeTheme, session, type IpcMainEvent } from 'electron';
import { join } from 'node:path';
import type { IndicatorEvents, PilotIndicator, PilotSession } from './desktop-pilot';
import { lockSession } from './window';

/** No `persist:` prefix: the indicator's session lives in memory only, apart from the application's. */
const PARTITION = 'ezrabot-pilot-indicator';
/** Repeated in pilot-indicator-preload.ts, which cannot load another file under the sandbox. */
const VIEW_CHANNEL = 'pilot:view';
const READY_CHANNEL = 'pilot:ready';
const STOP_CHANNEL = 'pilot:stop';

const POINTER_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6"
stroke-linecap="round" stroke-linejoin="round"><path d="M5 3.5l13 7-5.6 1.6L10 18z"/><path d="M12.6 12.4l4.9 4.9"/></svg>`;

const PAGE = `<!doctype html><html lang="fr"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>EzraBot — Le Bot agit</title><style>
:root {
  color-scheme: light dark;
  --surface: #ffffff; --text: #18181b; --muted: #5c5c63; --line: #e4e4e7;
  --accent: #5e6ad2; --accent-surface: #eceefb; --live: #b3261e; --live-text: #8c1d18;
  --danger: #b3261e; --danger-hover: #9a2019;
  font: 13px/1.45 Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root { --surface: #141415; --text: #f4f4f5; --muted: #a1a1aa; --line: #2a2a2e; --accent: #8b93f0; --accent-surface: #20213a;
    --live: #f2b8b5; --live-text: #f2b8b5; --danger: #b3261e; --danger-hover: #c62f26; }
}
* { box-sizing: border-box; }
body { margin: 0; height: 100vh; overflow: hidden; display: grid; grid-template-rows: auto minmax(0, 1fr);
  background: var(--surface); color: var(--text); -webkit-font-smoothing: antialiased; }
svg { display: block; flex: none; }
header { display: flex; align-items: center; gap: 10px; padding: 12px 12px 12px 14px; border-bottom: 1px solid var(--line); }
.mark { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 8px; flex: none;
  background: var(--accent-surface); color: var(--accent); }
.mark svg { width: 19px; height: 19px; }
.heading { min-width: 0; margin-right: auto; }
h1 { margin: 0; font-size: 13.5px; font-weight: 600; letter-spacing: -.005em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.status { display: flex; align-items: center; gap: 6px; margin: 1px 0 0; font-size: 11.5px; color: var(--muted); white-space: nowrap; }
.status::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--muted); flex: none; }
body.acting .status { color: var(--live-text); }
body.acting .status::before { background: var(--live); }
button { display: inline-flex; align-items: center; gap: 7px; height: 32px; padding: 0 12px 0 11px; flex: none; border: 0; border-radius: 8px;
  background: var(--danger); color: #ffffff; font: inherit; font-size: 12.5px; font-weight: 600; line-height: 1; white-space: nowrap; cursor: pointer;
  box-shadow: 0 1px 2px rgb(24 24 27 / .18); transition: background-color .12s ease-out; }
button:hover { background: var(--danger-hover); }
button:active { transform: translateY(.5px); }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
button svg { width: 10px; height: 10px; }
main { padding: 12px 14px 14px; color: var(--muted); font-size: 12.5px; }
main p { margin: 0 0 6px; text-wrap: pretty; }
kbd { font: inherit; font-weight: 600; color: var(--text); }
[hidden] { display: none !important; }
</style></head><body>
<header><span class="mark">${POINTER_ICON}</span>
<div class="heading"><h1 id="title">Agir sur mon bureau</h1><p class="status" id="status">En attente de votre accord dans GNOME</p></div>
<button id="stop" type="button"><svg viewBox="0 0 10 10" aria-hidden="true"><rect width="10" height="10" rx="2" fill="currentColor"/></svg>
Arrêter</button></header>
<main><p id="consent">Dans la fenêtre de GNOME, choisissez un écran et autorisez le contrôle. Sans votre accord, le Bot ne fait aucun geste.
Pour vous répondre, il envoie des images de cet écran à son modèle, avec tout ce qu’elles montrent.</p>
<p id="move" hidden>Bougez la souris pour reprendre la main : le Bot s’arrête aussitôt.</p>
<p id="asking" hidden>Le Bot attend votre réponse dans le widget et ne fait aucun geste. Pendant ce temps, votre souris n’arrête pas le Bot.</p>
<p id="shortcut" hidden><kbd>Ctrl+Alt+B</kbd> arrête aussi le Bot, dans toutes les applications.</p>
<p id="no-shortcut" hidden>GNOME n’a pas accepté le raccourci d’arrêt : utilisez la souris, ce bouton ou l’indicateur de GNOME.</p>
<p>L’indicateur de GNOME, en haut de l’écran, arrête aussi le contrôle.</p></main>
</body></html>`;

/**
 * Opens the « Le Bot agit » window: its own in-memory session with every permission and request refused, no navigation,
 * no new window, a page without script. Only its preload talks to main, and main checks the sender. Closing it stops the Bot.
 */
export function openPilotIndicator(icon: string, events: IndicatorEvents): PilotIndicator {
  const indicatorSession = session.fromPartition(PARTITION);
  lockSession(indicatorSession);
  indicatorSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('data:') }));
  const window = new BrowserWindow({
    width: 440, height: 220, minWidth: 360, minHeight: 200, title: 'EzraBot — Le Bot agit', icon, autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#141415' : '#ffffff',
    webPreferences: {
      partition: PARTITION, preload: join(__dirname, 'pilot-indicator-preload.js'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, webSecurity: true, webviewTag: false, spellcheck: false, backgroundThrottling: false,
    },
  });
  const contents = window.webContents;
  let closing = false;
  let ready = false;
  const live = () => !closing && !window.isDestroyed() && !contents.isDestroyed();
  const fromIndicator = (event: IpcMainEvent) => {
    const frame = event.senderFrame;
    return live() && event.sender === contents && frame !== null && frame.parent === null && frame.url.startsWith('data:');
  };
  const listeners: [string, (event: IpcMainEvent) => void][] = [
    [READY_CHANNEL, event => {
      if (!fromIndicator(event) || ready) return;
      ready = true;
      events.ready();
    }],
    [STOP_CHANNEL, event => { if (fromIndicator(event)) events.stop('user'); }],
  ];
  for (const [channel, listener] of listeners) ipcMain.on(channel, listener);
  const fail = () => { if (live()) events.stop('indicator-failed'); };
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
    if (!closing) events.stop('indicator-closed');
  });
  void window.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(PAGE).toString('base64')}`).catch(fail);
  return {
    acting(current: PilotSession) {
      if (live()) contents.send(VIEW_CHANNEL, { kind: 'acting', shortcut: current.shortcut });
    },
    asking(on) {
      if (live()) contents.send(VIEW_CHANNEL, { kind: 'asking', on });
    },
    close() {
      if (closing) return;
      closing = true;
      if (!window.isDestroyed()) window.destroy();
    },
  };
}
