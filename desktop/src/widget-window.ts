// docs/desktop.md#widget-du-mode-bureau
import { BrowserWindow, ipcMain, screen, session, type IpcMainEvent } from 'electron';
import { join } from 'node:path';
import {
  cornerOf, fitOnScreen, isWidgetCommand, pressedAt, resized, type Rect, type WidgetWindow, type WidgetWindowEvents,
} from './mode-widget';
import { DRAFT_MAX } from './dictation-notices';
import { draftInput } from './widget-dictation';
import { widgetDrawing, type WidgetFace, type WidgetState } from './widget-drawing';
import { lockSession } from './window';

/** No `persist:` prefix: the widget's session lives in memory only, apart from the application's. */
const PARTITION = 'ezrabot-widget';
/** Repeated in widget-preload.ts, which cannot load another file under the sandbox. */
const STATE_CHANNEL = 'widget:state';
const READY_CHANNEL = 'widget:ready';
const COMMAND_CHANNEL = 'widget:command';
const SIZE_CHANNEL = 'widget:size';
const DRAFT_CHANNEL = 'widget:draft';
const QUESTION_CHANNEL = 'widget:question';
const DECISION_CHANNEL = 'widget:decision';
const FIRST_SIZE = { width: 320, height: 64 };
const SIZE_LIMIT = { min: 24, max: 1200 };

/** The Bot's face from the application's own symbol sheet. The shape was checked against [a-z]. */
export function faceMarkup(sheet: string, shape: string): string {
  const symbol = (name: string) =>
    new RegExp(`<symbol id="profile-${name}" viewBox="0 0 100 90">([\\s\\S]*?)</symbol>`).exec(sheet)?.[1];
  return symbol(shape) ?? symbol('sprout') ?? '';
}

const ICON = (path: string, width = 2) =>
  `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round"
stroke-linejoin="round">${path}</svg>`;
const STOP_ICON = '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="4" y="4" width="12" height="12" rx="3" fill="currentColor"/></svg>';
const CHEVRON = ICON('<path d="m6 14 6-6 6 6"/>');
const WINDOW_ICON = ICON('<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M3 9h18"/>', 1.75);
const THREAD_ICON = ICON('<path d="M4 5h16v11H9l-5 4z"/>', 1.75);
const SHARE_STOP_ICON = ICON('<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="m9 10 6 6m0-6-6 6"/>', 1.9);
const INTERRUPT_ICON = ICON('<path d="M9 6v12M15 6v12"/>', 2.25);
/** The pointer of « Le Bot agit », crossed out. */
const PILOT_STOP_ICON = ICON('<path d="M4 3l11 6-4.8 1.4L8 15z"/><path d="m14.5 14.5 6 6m0-6-6 6"/>', 1.9);
const HAND_ICON = ICON('<path d="M8 13V6.5a1.5 1.5 0 0 1 3 0V12m0-6.5v-1a1.5 1.5 0 0 1 3 0V12m0-6a1.5 1.5 0 0 1 3 0v8'
  + 'a6 6 0 0 1-6 6h-.5a6 6 0 0 1-5-2.7L3.8 14a1.5 1.5 0 0 1 2.4-1.8L8 14"/>', 1.75);
const GIVE_BACK_ICON = ICON('<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>', 1.75);
const MIC_PATH = '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>';
const MIC_ICON = ICON(MIC_PATH, 1.9);
const DONE_ICON = ICON('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 2.25);
const MIC_OFF_ICON = ICON(`${MIC_PATH}<path d="M4 4l16 16"/>`, 1.9);
/** Ctrl with these keys edits the draft, as in any text field. */
const EDIT_KEYS = ['a', 'c', 'v', 'x', 'z', 'y', 'backspace', 'delete', 'arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'home', 'end', 'enter'];

const STYLE = `
:root {
  color-scheme: light dark;
  --surface: #ffffff; --text: #111113; --muted: #57575e; --line: #e8e8ec; --hover: #f1f1f3; --soft: #f6f6f8;
  --primary: #111113; --on-primary: #ffffff; --ring: #111113;
  --danger: #ad241c; --danger-surface: #fdf1ef; --danger-text: #8a2525;
  --shadow: 0 4px 22px #00000014, 0 1px 3px #0000001a;
  font: 15px/1.35 Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --surface: #1c1c1f; --text: #f4f4f5; --muted: #a1a1aa; --line: #2c2c31; --hover: #26262a; --soft: #141415;
    --primary: #f4f4f5; --on-primary: #111113; --ring: #f4f4f5;
    --danger: #f28b7d; --danger-surface: #2e1b19; --danger-text: #f7b9ae;
    --shadow: 0 1px 3px #000000a0;
  }
}
@media (prefers-contrast: more) {
  :root { --muted: var(--text); --line: var(--text); }
}
* { box-sizing: border-box; }
html, body { margin: 0; background: transparent; overflow: hidden; }
body { color: var(--text); -webkit-font-smoothing: antialiased; user-select: none; }
svg { display: block; flex: none; }
[hidden] { display: none !important; }
#widget { display: inline-block; vertical-align: top; margin: 4px; background: var(--surface); border: 1px solid var(--line);
  border-radius: 28px; box-shadow: var(--shadow); }
#widget[data-view="panel"], #widget[data-asking] { width: 336px; border-radius: 24px; }
.toolbar { display: flex; align-items: center; gap: 4px; padding: 6px; -webkit-app-region: drag; }
button { -webkit-app-region: no-drag; display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 40px;
  padding: 0 12px; border: 0; border-radius: 999px; background: none; color: inherit; font: inherit; font-size: 13px; cursor: pointer; }
button:hover { background: var(--hover); }
button:focus-visible { outline: 3px solid var(--ring); outline-offset: 2px; }
.face { width: 46px; height: 46px; min-height: 46px; padding: 2px; border-radius: 50%; background: var(--soft); position: relative; }
.face svg { width: 40px; height: 36px; }
.face::after { content: ""; position: absolute; inset: -3px; border-radius: 50%; border: 2px solid var(--primary); opacity: 0; }
#widget[data-activity="thinking"] .face::after, #widget[data-activity="replying"] .face::after { opacity: 1; animation: ez-pulse 1.4s ease-in-out infinite; }
#widget[data-activity="listening"] .face::after, #widget[data-activity="acting"] .face::after {
  opacity: 1; border-color: var(--danger); animation: ez-pulse 1s ease-in-out infinite; }
@keyframes ez-pulse { 0%, 100% { opacity: .25; transform: scale(.96); } 50% { opacity: 1; transform: scale(1.04); } }
@media (prefers-reduced-motion: reduce) {
  #widget[data-activity] .face::after { animation: none; transform: none; }
}
.copy { min-width: 0; width: 156px; padding: 0 6px; cursor: grab; }
.copy strong { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 15px; font-weight: 600; }
.copy .status { display: flex; min-width: 0; font-size: 12px; color: var(--muted); white-space: nowrap; }
#thread { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
#activity { flex: none; white-space: pre; }
.control { width: 40px; padding: 0; }
.control svg { width: 18px; height: 18px; }
#more svg { transition: transform .15s ease-out; }
#widget[data-view="panel"] #more svg { transform: rotate(180deg); }
@media (prefers-reduced-motion: reduce) { #more svg { transition: none; } }
.stop { background: var(--danger-surface); color: var(--danger); }
.stop:hover { background: var(--danger-surface); color: var(--danger-text); }
#share-stop, #stop-pilot { color: var(--danger); }
#mute { background: var(--primary); color: var(--on-primary); }
#mute[data-ends="dictation"] svg:last-child, #mute[data-ends="listening"] svg:first-child { display: none; }
/* One more button and a longer status than the narrow toolbar holds: the name and the status take their own line. */
#widget:is([data-view="panel"], [data-asking]):not([data-stop-words="off"]) .toolbar { flex-wrap: wrap; justify-content: flex-end; }
#widget:is([data-view="panel"], [data-asking]):not([data-stop-words="off"]) .copy { order: 1; flex-basis: 100%; }
#widget:is([data-view="panel"], [data-asking]):not([data-stop-words="off"]) .face { margin-right: auto; }
#widget[data-view="icon"] .copy, #widget[data-view="icon"] #more, #widget[data-view="icon"] #interrupt, #widget[data-view="icon"] #dictate { display: none; }
#widget:not([data-view="panel"]):not([data-asking]) #panel { display: none; }
/* While a question waits, the panel keeps only « Reprendre la main », and a summary too long for the screen scrolls. */
#widget[data-asking] #panel > :not(.actions), #widget[data-asking] .actions > :not(#takeover), #widget[data-asking] #panel:has(#takeover[hidden]) {
  display: none; }
#widget[data-asking] { display: inline-flex; flex-direction: column; max-height: var(--room); }
#widget[data-asking] > *, #question > * { flex: none; }
#widget[data-asking] #question { flex: 0 1 auto; min-height: 0; display: flex; flex-direction: column; }
#question > .summary { flex: 0 1 auto; min-height: 0; overflow-y: auto; }
section { border-top: 1px solid var(--line); margin: 0 12px; padding: 10px 2px 12px; }
.reply { margin: 2px 0 10px; font-size: 15px; max-height: 7.2em; overflow: auto; user-select: text; white-space: pre-wrap; }
.reply.empty { color: var(--muted); font-size: 13px; }
dl { display: grid; grid-template-columns: auto 1fr; gap: 3px 10px; margin: 0 0 10px; font-size: 12px; }
dt { color: var(--muted); }
dd { margin: 0; }
.draft { margin: 0 0 10px; }
textarea { display: block; width: 100%; min-height: 4.6em; max-height: 10em; resize: none; padding: 8px 10px; border: 1px solid var(--line);
  border-radius: 14px; background: var(--soft); color: inherit; font: inherit; font-size: 14px; user-select: text; }
textarea:focus-visible { outline: 3px solid var(--ring); outline-offset: 1px; }
textarea[readonly] { color: var(--muted); }
.notice { margin: 6px 2px 0; font-size: 12px; color: var(--muted); }
.notice:empty { display: none; }
.draft-actions { display: flex; gap: 6px; margin-top: 6px; }
.draft-actions button { min-height: 36px; background: var(--soft); }
.draft-actions .primary { background: var(--primary); color: var(--on-primary); font-weight: 600; }
.draft-actions button:disabled { opacity: .45; cursor: default; }
.question h2 { margin: 2px 0 6px; font-size: 13px; font-weight: 600; color: var(--danger-text); }
.question .summary { margin: 0 0 6px; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.question .gesture, .question .hint { margin: 0 0 8px; font-size: 12px; color: var(--muted); }
.answers { display: flex; gap: 8px; }
.answers button { flex: 1; min-height: 44px; font-size: 14px; font-weight: 600; background: var(--soft); border: 1px solid var(--line); }
.answers button:hover { background: var(--hover); }
.answers #confirm { background: var(--primary); color: var(--on-primary); border-color: var(--primary); }
.answers button:disabled { opacity: .45; cursor: default; }
.actions { display: flex; flex-direction: column; gap: 4px; }
.actions button { width: 100%; justify-content: flex-start; background: var(--soft); }
.actions button:hover { background: var(--hover); }
.actions svg { width: 16px; height: 16px; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (forced-colors: active) {
  #widget, button { border: 1px solid CanvasText; }
  .face::after { border-color: Highlight; }
}
`;

function page(face: string, color: string): string {
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>EzraBot — Mode bureau</title><style>
${STYLE}</style></head><body>
<div id="widget" data-view="bar" data-activity="idle" data-stop-words="off">
<div class="toolbar">
<button id="face" class="face" type="button"><svg viewBox="0 0 100 90" aria-hidden="true" style="--bot-color:${color}">${face}</svg></button>
<div class="copy"><strong id="name"></strong><span id="status" class="status"><span id="thread"></span><span id="activity"></span></span></div>
<button id="stop-pilot" class="control" type="button" aria-label="Arrêter le Bot" title="Arrêter le Bot" hidden>${PILOT_STOP_ICON}</button>
<button id="share-stop" class="control" type="button" aria-label="Arrêter le partage de fenêtre" title="Arrêter le partage de fenêtre"
hidden>${SHARE_STOP_ICON}</button>
<button id="interrupt" class="control" type="button" aria-label="Interrompre la réponse" title="Interrompre la réponse" hidden>${INTERRUPT_ICON}</button>
<button id="dictate" class="control" type="button" aria-label="Dicter" title="Dicter" hidden>${MIC_ICON}</button>
<button id="mute" class="control" type="button" hidden>${DONE_ICON}${MIC_OFF_ICON}</button>
<button id="more" class="control" type="button" aria-controls="panel">${CHEVRON}</button>
<button id="stop" class="control stop" type="button" aria-label="Arrêter le mode bureau" title="Arrêter le mode bureau">${STOP_ICON}</button>
</div>
<section id="question" class="question" role="group" aria-labelledby="question-title" hidden>
<h2 id="question-title"></h2>
<p id="question-summary" class="summary"></p>
<p id="question-gesture" class="gesture"></p>
<p id="question-hint" class="hint"></p>
<div class="answers"><button id="refuse" type="button" disabled>Refuser</button>
<button id="confirm" type="button" disabled>Confirmer</button></div>
</section>
<section id="panel" aria-label="Détails du mode bureau">
<p id="reply" class="reply"></p>
<div class="draft">
<textarea id="draft" rows="3" maxlength="${DRAFT_MAX}" spellcheck="false" placeholder="Dictez ou écrivez ici. Rien ne part sans « Envoyer »."></textarea>
<p id="notice" class="notice" aria-live="polite"></p>
<div class="draft-actions"><button id="send-draft" class="primary" type="button" disabled>Envoyer</button>
<button id="clear-draft" type="button" disabled>Effacer</button></div>
</div>
<dl id="details"></dl>
<div class="actions">
<button id="share-start" type="button" hidden>${WINDOW_ICON}Partager une fenêtre</button>
<button id="takeover" type="button" hidden>${HAND_ICON}Reprendre la main</button>
<button id="restore" type="button" hidden>${GIVE_BACK_ICON}Rendre la main au Bot</button>
<button id="open-thread" type="button">${THREAD_ICON}Revenir au fil</button>
<button id="to-icon" type="button">Réduire en icône</button>
</div>
</section>
<p id="live" class="sr" role="status"></p>
</div>
</body></html>`;
}

/** No navigation, no new window, no embedded page. A page that fails to load, crashes or hangs fails the widget. */
function guard(window: BrowserWindow, fail: () => void): void {
  const contents = window.webContents;
  contents.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => { if (isMainFrame) fail(); });
  contents.on('preload-error', fail);
  contents.on('render-process-gone', fail);
  window.on('unresponsive', fail);
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-frame-navigate', event => { if (!event.isMainFrame) event.preventDefault(); });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // On Linux the application menu reaches every window, so its shortcuts would act from the widget. Only
  // Ctrl with a zoom key or a text-editing key passes, for the page; Alt, Super and every other Ctrl shortcut stop here.
  contents.on('before-input-event', (event, input) => {
    const ctrl = input.control && !input.alt && !input.meta;
    const page = ctrl && (['+', '=', '-', '0'].includes(input.key) || EDIT_KEYS.includes(input.key.toLowerCase()));
    if ((input.control || input.alt || input.meta) && !page) event.preventDefault();
  });
}

/** A size the page asks for, in whole pixels, or null when it is not a plausible widget. */
function sizeOf(width: unknown, height: unknown): { width: number; height: number } | null {
  if (typeof width !== 'number' || typeof height !== 'number') return null;
  const size = { width: Math.ceil(width), height: Math.ceil(height) };
  return [size.width, size.height].every(n => Number.isFinite(n) && n >= SIZE_LIMIT.min && n <= SIZE_LIMIT.max) ? size : null;
}

/** When the page says the person pressed, checked against main's own clock. */
const pressedNow = (at: unknown) => pressedAt(at, performance.timeOrigin + performance.now());

function workAreas(): Rect[] {
  const primary = screen.getPrimaryDisplay();
  return [primary, ...screen.getAllDisplays().filter(display => display.id !== primary.id)].map(display => display.workArea);
}

/**
 * The room every screen offers. A Wayland window does not know where it is, so not on which screen: the smallest one counts.
 * Its size is reliable.
 */
function room(): { width: number; height: number } {
  const areas = workAreas();
  return { width: Math.min(SIZE_LIMIT.max, ...areas.map(area => area.width)), height: Math.min(SIZE_LIMIT.max, ...areas.map(area => area.height)) };
}

/** A question on a window larger than the screen is not shown, whatever the page says: the pilot then refuses the gesture. */
function fits(window: BrowserWindow): boolean {
  const { width, height } = window.getBounds();
  const most = room();
  return width <= most.width && height <= most.height;
}

/** Hears the widget's page, and only it, until the returned function stops listening. */
function servePage(window: BrowserWindow, live: () => boolean, events: WidgetWindowEvents): () => void {
  const fromWidget = (event: IpcMainEvent) => {
    const frame = event.senderFrame;
    return live() && event.sender === window.webContents && frame !== null && frame.parent === null && frame.url.startsWith('data:');
  };
  const listeners: [string, (event: IpcMainEvent, ...args: unknown[]) => void][] = [
    [READY_CHANNEL, event => { if (fromWidget(event)) events.ready(); }],
    [COMMAND_CHANNEL, (event, command, at, shown, idlePeriod) => {
      if (!fromWidget(event) || !isWidgetCommand(command)) return;
      events.command(command, pressedNow(at), draftInput(shown, DRAFT_MAX) ?? undefined, typeof idlePeriod === 'number' ? idlePeriod : null);
    }],
    [SIZE_CHANNEL, (event, width, height) => {
      const size = fromWidget(event) ? sizeOf(width, height) : null;
      if (size) window.setBounds(resized(window.getBounds(), size, workAreas()));
    }],
    [DRAFT_CHANNEL, (event, raw) => {
      const text = fromWidget(event) ? draftInput(raw, DRAFT_MAX) : null;
      if (text !== null) events.draft(text);
    }],
    [QUESTION_CHANNEL, (event, id, whole) => {
      if (!fromWidget(event) || typeof id !== 'string') return;
      if (whole === true && fits(window)) events.questionShown(id);
      else events.questionHidden(id);
    }],
    [DECISION_CHANNEL, (event, id, confirm) => {
      if (fromWidget(event) && typeof id === 'string' && typeof confirm === 'boolean') events.decide(id, confirm);
    }],
  ];
  for (const [channel, listener] of listeners) ipcMain.on(channel, listener);
  return () => { for (const [channel, listener] of listeners) ipcMain.removeListener(channel, listener); };
}

/**
 * Opens the widget: its own in-memory session with every permission and request refused, no navigation, no new
 * window, a page without script. Only its preload talks to main, and main checks the sender of each message.
 * Its first show takes no focus, so the person stays in the application they use; only `reveal`, asked from a menu, takes it.
 */
export function openWidgetWindow(options: {
  icon: string;
  symbols: string;
  face: WidgetFace;
  events: WidgetWindowEvents;
}): WidgetWindow {
  const { face, events } = options;
  const widgetSession = session.fromPartition(PARTITION);
  lockSession(widgetSession);
  widgetSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('data:') }));
  const window = new BrowserWindow({
    ...cornerOf(FIRST_SIZE, workAreas()[0] ?? { x: 0, y: 0, width: 1280, height: 800 }),
    title: 'EzraBot — Mode bureau', icon: options.icon, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
    resizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true,
    webPreferences: {
      partition: PARTITION, preload: join(__dirname, 'widget-preload.js'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, webSecurity: true, webviewTag: false, spellcheck: false,
    },
  });
  window.setMenu(null);
  const contents = window.webContents;
  let closing = false;
  let shown = false;
  const live = () => !closing && !window.isDestroyed() && !contents.isDestroyed();
  let latest: WidgetState | null = null;
  const draw = () => { if (latest) contents.send(STATE_CHANNEL, widgetDrawing(latest), room().height); };
  const keepOnScreen = () => {
    if (!live()) return;
    window.setBounds(fitOnScreen(window.getBounds(), workAreas()));
    draw();
  };
  const stopServing = servePage(window, live, events);
  const displays = ['display-added', 'display-removed', 'display-metrics-changed'] as const;
  for (const name of displays) screen.on(name as 'display-added', keepOnScreen);
  const fail = () => { if (live()) events.failed(); };
  guard(window, fail);
  window.on('closed', () => {
    stopServing();
    for (const name of displays) screen.removeListener(name as 'display-added', keepOnScreen);
    if (!closing) events.closed();
  });
  const html = page(faceMarkup(options.symbols, face.botShape), face.botColor);
  void window.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(html).toString('base64')}`).catch(fail);
  return {
    show(state) {
      if (!live()) return;
      latest = state;
      draw();
      if (shown) return;
      shown = true;
      window.showInactive();
    },
    raise() {
      if (!live() || !shown) return;
      if (window.isMinimized()) window.restore();
      window.showInactive();
      window.moveTop();
    },
    reveal() {
      // Before its page listens, the stop would do nothing: the widget shows only from its first state.
      if (!live() || !shown) return;
      const primary = workAreas()[0];
      if (primary) window.setBounds(cornerOf(window.getBounds(), primary));
      // The person asked for it from the menu, so it takes the focus: Tab, Entrée and Échap work at once.
      window.show();
      window.moveTop();
    },
    close() {
      if (closing) return;
      closing = true;
      if (!window.isDestroyed()) window.destroy();
      void widgetSession.clearCache();
    },
  };
}
