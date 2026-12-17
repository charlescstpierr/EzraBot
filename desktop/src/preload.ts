import { contextBridge, ipcRenderer } from 'electron';
import type { UpdateView } from './updater';

const VERSION_ARG = '--ezrabot-version=';

const version = process.argv.find(arg => arg.startsWith(VERSION_ARG))?.slice(VERSION_ARG.length) ?? 'inconnue';

// The desktop mode of the chat: main checks the sender and the server checks the Bot and the thread. The page may ask
// only after a real gesture of the person, so no script opens it alone. Channel names are repeated in main.ts.
const MODE_ENTER = 'desktop:mode:enter';
const MODE_LEAVE = 'desktop:mode:leave';
const MODE_ENDED = 'desktop:mode:ended';
const mode = Object.freeze({
  enter: (botId: string, threadId: string): Promise<unknown> => navigator.userActivation.isActive
    ? ipcRenderer.invoke(MODE_ENTER, String(botId), String(threadId))
    : Promise.resolve({ ok: false, message: 'Ouvrez le mode bureau avec le bouton du chat.' }),
  leave: (): Promise<unknown> => ipcRenderer.invoke(MODE_LEAVE),
  /** Calls `listener` with `{ generation, reason }` each time the session ends. Returns the function that stops it. */
  onEnded(listener: (ended: unknown) => void): () => void {
    const relay = (_event: unknown, ended: unknown) => listener(ended);
    ipcRenderer.on(MODE_ENDED, relay);
    return () => { ipcRenderer.off(MODE_ENDED, relay); };
  },
});

contextBridge.exposeInMainWorld('ezrabotDesktop', Object.freeze({ version, platform: process.platform, mode }));

// The update button stays in this isolated world, inside a closed shadow root of the slot the page
// leaves in its header (src/main.tsx). Page scripts cannot read it or press it: only a real click or key
// press (isTrusted) sends one of the three actions, and main checks the sender. The sandbox loads no
// other local file, so the channel names are repeated in main.ts.
const SLOT_ID = 'ez-desktop-update';
const VIEW_CHANNEL = 'desktop:update:view';
const ACTION_CHANNEL = 'desktop:update:action';

const STYLE = `
:host { display: contents; }
.wrap { position: relative; display: inline-flex; align-items: center; gap: 4px; }
[hidden] { display: none !important; }
button {
  position: relative; overflow: hidden; display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px;
  border: 1px solid var(--ez-border, #e4e4e7); border-radius: 999px; background: transparent;
  color: var(--ez-muted-foreground, #5c5c63); font: inherit; font-size: 12px; line-height: 1; white-space: nowrap; cursor: pointer;
}
button:hover { background: var(--ez-surface-hover, #f4f4f5); color: var(--ez-foreground, #18181b); }
button:focus-visible { outline: 2px solid var(--ez-ring, #5e6ad2); outline-offset: 2px; }
button[aria-disabled="true"] { cursor: default; }
.dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ez-accent, #5e6ad2); flex: none; }
.main[data-kind="restart"] .dot { background: var(--ez-success, #2f7a3a); }
.main[data-kind="error"] .dot { background: var(--ez-danger, #b3261e); }
.bar { position: absolute; left: 0; right: 0; bottom: 0; height: 2px; }
.bar > span { display: block; height: 100%; background: var(--ez-accent, #5e6ad2); transition: width 0.2s; }
.cancel { padding: 0 8px; }
.tip {
  position: absolute; top: calc(100% + 6px); right: 0; z-index: 30; width: max-content; max-width: min(280px, calc(100vw - 24px));
  padding: 6px 8px; border-radius: 6px; background: var(--ez-primary, #18181b); color: var(--ez-primary-foreground, #ffffff);
  font-size: 12px; line-height: 1.4; white-space: normal; visibility: hidden; opacity: 0; pointer-events: none; transition: opacity 0.12s;
}
.wrap:hover .tip, .main:focus-visible ~ .tip { visibility: visible; opacity: 1; }
.wrap.quiet .tip { visibility: hidden; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (prefers-reduced-motion: reduce) { .bar > span, .tip { transition: none; } }
`;

let view: UpdateView = { visible: false };
let host: HTMLElement | null = null;
let paint: ((next: UpdateView) => void) | null = null;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function mount(slot: HTMLElement): (next: UpdateView) => void {
  const root = slot.attachShadow({ mode: 'closed' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLE);
  root.adoptedStyleSheets = [sheet];
  const wrap = element('span', 'wrap');
  const button = element('button', 'main');
  const dot = element('span', 'dot');
  const label = element('span', 'label');
  const bar = element('span', 'bar');
  const fill = element('span', '');
  const cancel = element('button', 'cancel');
  const tip = element('span', 'tip');
  const status = element('span', 'sr');
  button.type = 'button';
  cancel.type = 'button';
  cancel.textContent = 'Annuler';
  cancel.setAttribute('aria-label', 'Annuler la mise à jour');
  dot.setAttribute('aria-hidden', 'true');
  bar.setAttribute('aria-hidden', 'true');
  tip.id = 'tip';
  tip.setAttribute('role', 'tooltip');
  button.setAttribute('aria-describedby', 'tip');
  status.setAttribute('role', 'status');
  bar.append(fill);
  button.append(dot, label, bar);
  wrap.append(button, cancel, tip);
  root.append(wrap, status);

  let current: UpdateView = { visible: false };
  let announced = '';
  button.addEventListener('click', event => {
    if (event.isTrusted && current.visible && current.action) ipcRenderer.send(ACTION_CHANNEL, current.action);
  });
  cancel.addEventListener('click', event => {
    if (event.isTrusted && current.visible && current.cancel) ipcRenderer.send(ACTION_CHANNEL, 'cancel');
  });
  // Escape hides the tooltip without moving the focus (WCAG 1.4.13).
  wrap.addEventListener('keydown', event => { if (event.key === 'Escape') wrap.classList.add('quiet'); });
  for (const name of ['focusin', 'mouseenter']) wrap.addEventListener(name, () => wrap.classList.remove('quiet'));

  return next => {
    current = next;
    wrap.hidden = !next.visible;
    if (!next.visible) {
      announced = '';
      return;
    }
    button.dataset.kind = next.kind;
    label.textContent = next.label;
    tip.textContent = next.detail;
    button.setAttribute('aria-disabled', String(next.action === null));
    bar.hidden = next.progress === null;
    fill.style.width = `${next.progress ?? 0}%`;
    if (!next.cancel && root.activeElement === cancel) button.focus();
    cancel.hidden = !next.cancel;
    // A screen reader hears each new step once, not every percent.
    if (next.kind !== announced) {
      announced = next.kind;
      status.textContent = next.detail;
    }
  };
}

/** The page may render its header again: a new slot gets a new button. */
function attach(): void {
  const slot = document.getElementById(SLOT_ID);
  if (!slot || slot === host) return;
  host = slot;
  try {
    paint = mount(slot);
    paint(view);
  } catch {
    paint = null;
  }
}

ipcRenderer.on(VIEW_CHANNEL, (_event, next: UpdateView) => {
  view = next;
  paint?.(view);
});

document.addEventListener('DOMContentLoaded', () => {
  attach();
  new MutationObserver(attach).observe(document.body, { childList: true, subtree: true });
  ipcRenderer.invoke(VIEW_CHANNEL).then((next: UpdateView) => {
    view = next;
    paint?.(view);
  }, () => undefined);
}, { once: true });
