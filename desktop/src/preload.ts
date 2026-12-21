import { contextBridge, ipcRenderer } from 'electron';
import type { UpdateView } from './updater';

const VERSION_ARG = '--ezrabot-version=';

const version = process.argv.find(arg => arg.startsWith(VERSION_ARG))?.slice(VERSION_ARG.length) ?? 'inconnue';

const MODE_SLOT_ID = 'ez-desktop-mode';
const MODE_TOGGLE_EVENT = 'ez-desktop-mode-toggle';
const MODE_ENTER = 'desktop:mode:enter';
const MODE_LEAVE = 'desktop:mode:leave';
const MODE_ENDED = 'desktop:mode:ended';
const MODE_REPORT = 'desktop:mode:report';
const MODE_SUMMON = 'desktop:mode:summon';
const MODE_DICTATED = 'desktop:mode:dictated';
const MODE_DICTATED_RESULT = 'desktop:mode:dictated:result';
const MODE_DRAFT = 'desktop:mode:draft';
const MODE_DRAFT_TAKEN = 'desktop:mode:draft:taken';
const DRAFT_MAX = 20_000;
const REPLY_MAX = 600;
const MODE_REFUSED = Object.freeze({ ok: false, message: 'Ouvrez le mode bureau avec le bouton du chat.' });
const MODE_REF = /^[A-Za-z0-9_-]{43}$/;
let trustedModeGesture = false;

function cleanLeaveTarget(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const input = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof input.generation === 'number' && Number.isSafeInteger(input.generation) && input.generation > 0) {
    out.generation = input.generation;
  }
  if (typeof input.ref === 'string' && MODE_REF.test(input.ref)) {
    out.ref = input.ref;
  }
  if (typeof input.botId === 'string' && input.botId && typeof input.threadId === 'string' && input.threadId) {
    out.botId = input.botId;
    out.threadId = input.threadId;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const mode = Object.freeze({
  enter(botId: unknown, threadId: unknown): Promise<unknown> {
    if (!trustedModeGesture) return Promise.resolve(MODE_REFUSED);
    trustedModeGesture = false;
    if (typeof botId !== 'string' || !botId || typeof threadId !== 'string' || !threadId) {
      return Promise.resolve(MODE_REFUSED);
    }
    return ipcRenderer.invoke(MODE_ENTER, botId, threadId);
  },
  leave: (target?: unknown): Promise<unknown> => ipcRenderer.invoke(MODE_LEAVE, cleanLeaveTarget(target)),
  /** What the thread does now, for the widget. Main keeps it only for the open session of this window. */
  report(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const { generation, activity, reply } = raw as Record<string, unknown>;
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || typeof activity !== 'string' || typeof reply !== 'string') return;
    ipcRenderer.send(MODE_REPORT, { generation, activity: activity.slice(0, 16), reply: reply.slice(0, REPLY_MAX) });
  },
  onEnded(listener: (ended: unknown) => void): () => void {
    const relay = (_event: unknown, ended: unknown) => listener(ended);
    ipcRenderer.on(MODE_ENDED, relay);
    return () => { ipcRenderer.off(MODE_ENDED, relay); };
  },
  /** « Envoyer » in the widget: main sends the draft the person read, with its requestId. Only main sends this. */
  onDictated(listener: (send: unknown) => void): () => void {
    const relay = (_event: unknown, send: unknown) => listener(send);
    ipcRenderer.on(MODE_DICTATED, relay);
    return () => { ipcRenderer.off(MODE_DICTATED, relay); };
  },
  dictatedResult(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const { generation, requestId, outcome, message } = raw as Record<string, unknown>;
    if (typeof generation !== 'number' || typeof requestId !== 'string' || typeof outcome !== 'string' || typeof message !== 'string') return;
    ipcRenderer.send(MODE_DICTATED_RESULT, { generation, requestId: requestId.slice(0, 120), outcome: outcome.slice(0, 16), message: message.slice(0, 300) });
  },
  /** The draft of a mode that ended. Kept here until the page listens, so a reload loses nothing; main hears when it is taken. */
  onDraftReturned(listener: (draft: unknown) => void): () => void {
    draftListener = listener;
    for (const draft of heldDrafts.splice(0)) deliverDraft(draft);
    return () => { if (draftListener === listener) draftListener = null; };
  },
});

let draftListener: ((draft: unknown) => void) | null = null;
const heldDrafts: Record<string, unknown>[] = [];
/** Main sends a draft again until this page confirms it: each one reaches the composer once. */
const deliveredDrafts = new Set<string>();
function deliverDraft(draft: Record<string, unknown>): void {
  if (!draftListener) {
    heldDrafts.push(draft);
    return;
  }
  draftListener({ botId: draft.botId, threadId: draft.threadId, text: draft.text, requestId: draft.requestId });
  deliveredDrafts.add(String(draft.id));
  ipcRenderer.send(MODE_DRAFT_TAKEN, draft.id);
}

contextBridge.exposeInMainWorld('ezrabotDesktop', Object.freeze({ version, platform: process.platform, mode }));
ipcRenderer.on(MODE_DRAFT, (_event, raw: unknown) => {
  if (!raw || typeof raw !== 'object') return;
  const { id, botId, threadId, text, requestId } = raw as Record<string, unknown>;
  if (typeof id !== 'string' || typeof botId !== 'string' || typeof threadId !== 'string' || typeof text !== 'string') return;
  if (requestId !== undefined && requestId !== null && typeof requestId !== 'string') return;
  if (deliveredDrafts.has(id) || heldDrafts.some(held => held.id === id)) return;
  deliverDraft({ id, botId, threadId, text: text.slice(0, DRAFT_MAX), requestId: typeof requestId === 'string' ? requestId.slice(0, 120) : null });
});

const MODE_STYLE = `
:host { display: inline-flex; align-items: center; }
button {
  display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; padding: 0;
  border: 0; border-radius: 9px; background: transparent; color: var(--ez-muted-foreground, #5c5c63);
  font: inherit; cursor: pointer;
}
button:hover:not(:disabled) { background: var(--ez-surface-hover, #f4f4f5); color: var(--ez-foreground, #18181b); }
button[aria-pressed="true"] { background: var(--ez-accent-surface, rgba(94, 106, 210, 0.12)); color: var(--ez-foreground, #18181b); }
button:focus-visible { outline: 2px solid var(--ez-primary, #18181b); outline-offset: 1px; }
button:disabled { opacity: 0.55; cursor: default; }
`;

const SVG_NS = 'http://www.w3.org/2000/svg';
let modeHost: HTMLElement | null = null;
let modeObserver: MutationObserver | null = null;

function buildModeIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '20');
  svg.setAttribute('height', '20');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const rect = document.createElementNS(SVG_NS, 'rect');
  rect.setAttribute('x', '2');
  rect.setAttribute('y', '4');
  rect.setAttribute('width', '20');
  rect.setAttribute('height', '16');
  rect.setAttribute('rx', '2');
  const path1 = document.createElementNS(SVG_NS, 'path');
  path1.setAttribute('d', 'M10 4v4');
  const path2 = document.createElementNS(SVG_NS, 'path');
  path2.setAttribute('d', 'M2 8h20');
  const path3 = document.createElementNS(SVG_NS, 'path');
  path3.setAttribute('d', 'M6 4v4');
  svg.append(rect, path1, path2, path3);
  return svg;
}

/**
 * The tray or the keyboard shortcut asked for the widget while no mode is open: main alone sends this, so it
 * counts as the person's gesture on the mode button of the thread shown now. Without a thread, nothing opens.
 */
function summonMode(): void {
  const slot = modeHost;
  if (!slot?.isConnected || document.getElementById(MODE_SLOT_ID) !== slot) return;
  if (slot.dataset.active === '1' || slot.dataset.opening === '1') return;
  trustedModeGesture = true;
  try {
    slot.dispatchEvent(new CustomEvent(MODE_TOGGLE_EVENT));
  } finally {
    trustedModeGesture = false;
  }
}
ipcRenderer.on(MODE_SUMMON, summonMode);

function attachMode(): void {
  const slot = document.getElementById(MODE_SLOT_ID);
  if (!slot || slot === modeHost) return;
  modeObserver?.disconnect();
  modeObserver = null;
  modeHost = slot;
  try {
    const root = slot.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(MODE_STYLE);
    root.adoptedStyleSheets = [sheet];
    const button = element('button', 'ez-desktop-mode-toggle');
    button.type = 'button';
    button.append(buildModeIcon());
    const sync = () => {
      const on = slot.dataset.active === '1';
      const opening = slot.dataset.opening === '1';
      button.setAttribute('aria-pressed', String(on));
      button.setAttribute('aria-busy', String(opening));
      button.disabled = opening;
      button.setAttribute('aria-label', on ? 'Quitter le mode bureau' : 'Passer en mode bureau');
      button.title = on ? 'Quitter le mode bureau' : 'Mode bureau : même Bot, même fil';
    };
    sync();
    button.addEventListener('click', event => {
      if (!event.isTrusted || !button.isConnected || button.getRootNode() !== root) return;
      trustedModeGesture = true;
      try {
        slot.dispatchEvent(new CustomEvent(MODE_TOGGLE_EVENT));
      } finally {
        trustedModeGesture = false;
      }
    });
    root.append(button);
    modeObserver = new MutationObserver(sync);
    modeObserver.observe(slot, { attributes: true, attributeFilter: ['data-active', 'data-opening'] });
  } catch {
    modeObserver = null;
  }
}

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
  const attachAll = () => {
    attach();
    attachMode();
  };
  attachAll();
  new MutationObserver(attachAll).observe(document.body, { childList: true, subtree: true });
  ipcRenderer.invoke(VIEW_CHANNEL).then((next: UpdateView) => {
    view = next;
    paint?.(view);
  }, () => undefined);
}, { once: true });
