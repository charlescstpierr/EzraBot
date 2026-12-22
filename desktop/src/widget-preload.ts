import { ipcRenderer, webFrame } from 'electron';
import type { DraftDrawing } from './widget-dictation';
import type { WidgetCommand, WidgetDrawing, WidgetView } from './widget-drawing';
import type { QuestionDrawing } from './widget-pilot';

// The widget page has no script and this preload exposes nothing to it. This isolated world draws what main
// sends and, on a real click or key press (isTrusted), sends one command. The sandbox loads no other local file,
// so the channel names are repeated in widget-window.ts.
const STATE_CHANNEL = 'widget:state';
const READY_CHANNEL = 'widget:ready';
const COMMAND_CHANNEL = 'widget:command';
const SIZE_CHANNEL = 'widget:size';
const DRAFT_CHANNEL = 'widget:draft';
const QUESTION_CHANNEL = 'widget:question';
const DECISION_CHANNEL = 'widget:decision';
/** The margin around the card, in CSS pixels, that holds its shadow. */
const MARGIN = 4;
/** A press this soon after the page learns that the pilot is idle may still be the Bot's last click. */
const LAST_CLICK_MS = 250;
const ZOOM = { min: 1, max: 2, step: 0.25 };

const NEXT_VIEW: Record<WidgetView, WidgetView> = { icon: 'bar', bar: 'panel', panel: 'bar' };
const VIEW_OF: Partial<Record<WidgetCommand, WidgetView>> = { 'view:icon': 'icon', 'view:bar': 'bar', 'view:panel': 'panel' };
/** The commands that stop something: the page shows « Arrêt demandé » at once, before main answers. */
const STOPS: readonly WidgetCommand[] = ['stop', 'interrupt', 'takeover'];
/**
 * The buttons a stop hides on this frame, before main answers: no second stop to press while the first is under way.
 * Each of these stops also ends the desktop pilot's session. « Arrêter le Bot » shows no « Arrêt demandé »: main answers
 * with « Arrêt… » on the « Agir » line.
 */
const HIDDEN_BY: Partial<Record<WidgetCommand, readonly string[]>> = {
  ...Object.fromEntries(STOPS.map(command => [command, ['interrupt', 'takeover', 'restore', 'stop-pilot']])), 'stop-pilot': ['stop-pilot'],
};
/** Ctrl with these keys zooms the widget, as in a browser. */
const ZOOM_KEYS: Record<string, (zoom: number) => number> = {
  '+': zoom => zoom + ZOOM.step, '=': zoom => zoom + ZOOM.step, '-': zoom => zoom - ZOOM.step, '0': () => 1,
};
const FACE_LABEL: Record<WidgetView, (name: string) => string> = {
  icon: name => `Afficher la barre de ${name}`,
  bar: name => `Ouvrir le panneau de ${name}`,
  panel: name => `Fermer le panneau de ${name}`,
};

/** The texts of the page. Each is set as text: nothing from main becomes markup. */
function drawTexts(next: WidgetDrawing, slots: Record<'name' | 'thread' | 'activity' | 'reply' | 'details', HTMLElement>): void {
  slots.name.textContent = next.botName;
  // Two elements: a long thread title is cut, never what the Bot does.
  slots.thread.textContent = next.threadTitle;
  slots.activity.textContent = ` · ${next.status}`;
  slots.reply.textContent = next.reply || 'La réponse du Bot s’affiche ici.';
  slots.reply.classList.toggle('empty', !next.reply);
  slots.details.replaceChildren(...next.details.flatMap(({ label, value }) => {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    return [term, description];
  }));
}

/** Each button, and the command it sends from the view it is pressed in. */
const CLICKS: readonly (readonly [string, (view: WidgetView) => WidgetCommand])[] = [
  ['face', view => `view:${NEXT_VIEW[view]}`],
  ['more', view => (view === 'panel' ? 'view:bar' : 'view:panel')],
  ['stop', () => 'stop'], ['interrupt', () => 'interrupt'], ['takeover', () => 'takeover'], ['restore', () => 'restore'], ['stop-pilot', () => 'stop-pilot'],
  ['share-stop', () => 'share-stop'], ['share-start', () => 'share-start'], ['open-thread', () => 'open-thread'], ['to-icon', () => 'view:icon'],
  ['dictate', () => 'dictate'], ['mute', () => 'mute'], ['send-draft', () => 'send-draft'], ['clear-draft', () => 'clear-draft'],
];
/** The buttons each drawing shows or hides. */
const TOGGLED = ['stop-pilot', 'share-start', 'share-stop', 'interrupt', 'takeover', 'restore', 'dictate', 'mute'] as const;
const SHOWN: Record<(typeof TOGGLED)[number], (next: WidgetDrawing) => boolean> = {
  'stop-pilot': next => next.stopPilot, 'share-start': next => next.shareStart, 'share-stop': next => next.shareStop,
  interrupt: next => next.interrupt, takeover: next => next.takeover, restore: next => next.restore,
  dictate: next => next.draft.dictate, mute: next => next.draft.mute,
};

/** The button that closes the microphone says which use of it ends. */
function drawMute({ stopWords, muteLabel, muteEnds }: DraftDrawing, root: HTMLElement, mute: HTMLButtonElement): void {
  root.dataset.stopWords = stopWords;
  mute.title = muteLabel;
  mute.setAttribute('aria-label', muteLabel);
  mute.dataset.ends = muteEnds;
}

/**
 * The draft as main holds it. While the person types in the field, main's echo of their own keys does not move the caret:
 * the field takes main's text only when the person is not typing in it, or when it was read-only (dictation, « Envoyer »).
 */
function drawDraft(next: DraftDrawing, botName: string, slots: { field: HTMLTextAreaElement; notice: HTMLElement; send: HTMLButtonElement;
  clear: HTMLButtonElement; }): void {
  const { field } = slots;
  const typing = document.activeElement === field && !field.readOnly && next.editable;
  if (!typing && field.value !== next.text) field.value = next.text;
  field.readOnly = !next.editable;
  field.setAttribute('aria-label', `Brouillon pour ${botName}`);
  slots.notice.textContent = next.notice;
  slots.send.disabled = !next.send;
  slots.clear.disabled = !next.clear;
}

/** The draft field is the keyboard: its text reaches main, Échap leaves the field and never the mode, Ctrl+Entrée is « Envoyer ». */
function wireDraft(field: HTMLTextAreaElement, leave: () => void, sendDraft: (event: Event) => void): void {
  field.addEventListener('input', event => { if (event.isTrusted) ipcRenderer.send(DRAFT_CHANNEL, field.value); });
  field.addEventListener('keydown', event => {
    if (!event.isTrusted || !(event.key === 'Escape' || (event.key === 'Enter' && event.ctrlKey))) return;
    event.preventDefault();
    if (event.key === 'Escape') leave();
    else sendDraft(event);
  });
}

type Question = {
  draw(next: QuestionDrawing | null): void;
  /** Échap while the question waits is « Refuser ». False when no question waits. */
  escape(): boolean;
};

/** The lines of the summary that must show at once. A longer summary scrolls. */
const SUMMARY_LINES = 2;

/** Whether the person can read and answer the question now: every part in the window, and the summary not squeezed to nothing. */
function seenWhole(card: HTMLElement, summary: HTMLElement): boolean {
  const inside = (part: Element) => {
    const { top, right, bottom } = part.getBoundingClientRect();
    return top >= 0 && right <= innerWidth && bottom <= innerHeight;
  };
  const lines = parseFloat(getComputedStyle(summary).lineHeight) * SUMMARY_LINES;
  return document.visibilityState === 'visible' && inside(card) && Array.from(card.querySelectorAll('h2, p, button')).every(inside)
    && summary.clientHeight >= Math.min(summary.scrollHeight, Math.floor(lines));
}

/** Tells main when the person sees the whole question, and when they no longer do: a zoom or a hidden page can come at any time. */
function watchShown(card: HTMLElement, summary: HTMLElement, current: () => string | undefined): { fresh(): void } {
  // Null until the question is on screen.
  let seen: boolean | null = null;
  const look = () => {
    const id = current();
    if (id === undefined || seen === null || seenWhole(card, summary) === seen) return;
    seen = !seen;
    ipcRenderer.send(QUESTION_CHANNEL, id, seen);
  };
  const sizes = new ResizeObserver(look);
  for (const part of [card, summary]) sizes.observe(part);
  window.addEventListener('resize', look);
  document.addEventListener('visibilitychange', look);
  return {
    fresh() {
      const id = current();
      seen = null;
      // The first frame draws the question, the second one runs once it is on screen.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (current() !== id) return;
        seen ??= false;
        look();
      }));
    },
  };
}

type Presses = {
  /** The buttons are open from now on, for a new question. */
  open(): void;
  close(): void;
  /** Whether the press that ends in this click began on this button, while the buttons were open. It counts once. */
  take(click: Event, button: HTMLElement): boolean;
};

/**
 * Where each press began: one per finger or mouse, one per key. Another key or finger, or a question that opens meanwhile,
 * lends nothing to a press that began before. A click with no known press, such as one a program asks for, does not count.
 */
function trackPresses(): Presses {
  const begun = new Map<string, Element | null>();
  let openedAt = Infinity;
  let lastKey = '';
  const begin = (id: string, event: Event) => {
    // The page may hear late of a press made before the buttons opened: its own time decides.
    if (!event.isTrusted || event.timeStamp < openedAt) begun.delete(id);
    else begun.set(id, event.target instanceof Element ? event.target.closest('button') : null);
  };
  const pointer = (event: PointerEvent) => `pointer ${event.pointerId}`;
  const lose = () => begun.clear();
  document.addEventListener('pointerdown', event => {
    if (event.button === 0) begin(pointer(event), event);
    else begun.delete(pointer(event));
  }, true);
  document.addEventListener('pointercancel', event => begun.delete(pointer(event)), true);
  document.addEventListener('keydown', event => {
    lastKey = `key ${event.code || event.key}`;
    if (!event.repeat) begin(lastKey, event);
  }, true);
  document.addEventListener('keyup', event => { lastKey = `key ${event.code || event.key}`; }, true);
  document.addEventListener('visibilitychange', lose);
  window.addEventListener('blur', lose);
  return {
    open() {
      lose();
      openedAt = performance.now();
    },
    close() {
      lose();
      openedAt = Infinity;
    },
    take(click, button) {
      // A click from the keyboard has no pointer: it belongs to the key that just moved.
      const id = click instanceof PointerEvent && click.pointerId >= 0 ? pointer(click) : lastKey;
      const mine = begun.get(id) === button;
      begun.delete(id);
      return mine;
    },
  };
}

/** The pilot's question. The buttons open when main says so. The focus never goes to « Confirmer » by itself. */
function wireQuestion(root: HTMLElement): Question | null {
  const ids = ['question', 'question-title', 'question-summary', 'question-gesture', 'question-hint', 'refuse', 'confirm'];
  const [card, title, summary, gesture, hint, refuse, confirm] = ids.map(id => document.getElementById(id));
  if (!card || !title || !summary || !gesture || !hint || !(refuse instanceof HTMLButtonElement) || !(confirm instanceof HTMLButtonElement)) return null;
  let drawn: QuestionDrawing | null = null;
  const presses = trackPresses();
  const watch = watchShown(card, summary, () => drawn?.id);
  const answer = (accepted: boolean) => {
    if (!drawn?.ready || refuse.disabled) return;
    refuse.disabled = confirm.disabled = true;
    ipcRenderer.send(DECISION_CHANNEL, drawn.id, accepted);
  };
  refuse.addEventListener('click', event => { if (event.isTrusted && presses.take(event, refuse)) answer(false); });
  // Main may not know yet that the person just zoomed: a yes needs the whole question in view.
  confirm.addEventListener('click', event => { if (event.isTrusted && presses.take(event, confirm) && seenWhole(card, summary)) answer(true); });
  return {
    draw(next) {
      const fresh = next?.id !== drawn?.id;
      if (!next?.ready) presses.close();
      else if (fresh || !drawn?.ready) presses.open();
      drawn = next;
      card.hidden = !next;
      root.toggleAttribute('data-asking', next !== null);
      if (!next) return;
      title.textContent = next.title;
      summary.textContent = next.summary;
      gesture.textContent = next.gesture;
      hint.textContent = next.hint;
      refuse.hidden = !next.refuse;
      confirm.hidden = !next.confirm;
      refuse.disabled = confirm.disabled = !next.ready;
      if (fresh) watch.fresh();
    },
    escape() {
      if (!drawn?.refuse) return false;
      answer(false);
      return true;
    },
  };
}

/** Échap and the zoom keys, in the whole widget. */
function wireKeys(widget: { question: Question; view(): WidgetView; send(command: WidgetCommand, event: Event): void; reportSize(): void }): void {
  document.addEventListener('keydown', event => {
    if (!event.isTrusted || event.defaultPrevented) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      // Held down, Échap acts once: the press that refused a question does not go on to stop the mode.
      if (event.repeat || widget.question.escape()) return;
      // Échap folds an open panel first; from the bar or the icon it stops the mode.
      widget.send(widget.view() === 'panel' ? 'view:bar' : 'stop', event);
      return;
    }
    const zoomed = event.ctrlKey && !event.altKey && !event.metaKey ? ZOOM_KEYS[event.key] : undefined;
    if (!zoomed) return;
    event.preventDefault();
    webFrame.setZoomFactor(Math.min(ZOOM.max, Math.max(ZOOM.min, zoomed(webFrame.getZoomFactor()))));
    widget.reportSize();
  });
}

/** The pilot's idle period a press was made in: none if it was made before the page knew that period, however late it is heard. */
function trackIdle(): { learn(period: number | null): void; of(press: Event): number | null } {
  let known: number | null = null;
  // On the clock of the page's own events.
  let since = 0;
  return {
    learn(period) {
      if (period !== known) since = performance.now();
      known = period;
    },
    // In period 0 the pilot has never run: no click can be the Bot's.
    of: press => (known === 0 || press.timeStamp > since + LAST_CLICK_MS ? known : null),
  };
}

document.addEventListener('DOMContentLoaded', () => {
  const byId = (id: string) => document.getElementById(id);
  const root = byId('widget');
  const buttons = Object.fromEntries(CLICKS.map(([id]) => [id, byId(id)])) as Record<string, HTMLElement | null>;
  const [name, thread, activity, reply, details, live, field, notice] = ['name', 'thread', 'activity', 'reply', 'details', 'live', 'draft', 'notice'].map(byId);
  const allButtons = Object.values(buttons).every(button => button instanceof HTMLButtonElement);
  if (!root || !name || !thread || !activity || !reply || !details || !live || !allButtons || !(field instanceof HTMLTextAreaElement) || !notice) return;
  const question = wireQuestion(root);
  if (!question) return;
  const button = (id: string) => buttons[id] as HTMLButtonElement;

  let drawn: WidgetDrawing | null = null;
  let announced = '';
  const idle = trackIdle();
  const view = () => (root.dataset.view ?? 'bar') as WidgetView;
  /** A view change shows at once, before main answers: the widget answers the hand, not the round trip. */
  const setView = (next: WidgetView) => {
    root.dataset.view = next;
    const botName = drawn?.botName ?? '';
    button('face').setAttribute('aria-label', FACE_LABEL[next](botName));
    button('face').title = botName;
    const open = next === 'panel';
    button('more').setAttribute('aria-expanded', String(open));
    button('more').setAttribute('aria-label', open ? 'Fermer le panneau' : 'Ouvrir le panneau');
    // A button that just disappeared must not keep the keyboard focus.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused !== document.body && focused.offsetParent === null) button('face').focus();
  };
  /** The stop shows on this frame: the right is already closed in main, which confirms with the next state. */
  const showStopping = () => {
    if (!drawn) return;
    root.dataset.stopping = 'true';
    activity.textContent = ` · ${drawn.stoppingLabel}`;
  };
  /** The press in wall-clock milliseconds. « Envoyer » carries the draft the person sees: main sends it only if it is still its own. */
  const send = (command: WidgetCommand, event: Event) => {
    const local = VIEW_OF[command];
    if (local) setView(local);
    if (STOPS.includes(command)) showStopping();
    for (const id of HIDDEN_BY[command] ?? []) button(id).hidden = true;
    ipcRenderer.send(COMMAND_CHANNEL, command, performance.timeOrigin + event.timeStamp, command === 'send-draft' ? field.value : null, idle.of(event));
  };
  for (const [id, command] of CLICKS) button(id).addEventListener('click', event => { if (event.isTrusted) send(command(view()), event); });

  let screenHeight = 0;
  /** The screen's height without the shadow, in CSS pixels. A question taller than that scrolls its summary (widget-window.ts). */
  const limitHeight = () => root.style.setProperty('--room', `${Math.floor(screenHeight / webFrame.getZoomFactor()) - 2 * MARGIN}px`);
  const reportSize = () => {
    limitHeight();
    const zoom = webFrame.getZoomFactor();
    ipcRenderer.send(SIZE_CHANNEL, (root.offsetWidth + 2 * MARGIN) * zoom, (root.offsetHeight + 2 * MARGIN) * zoom);
  };
  new ResizeObserver(reportSize).observe(root);

  wireDraft(field, () => button('face').focus(), event => { if (!button('send-draft').disabled) send('send-draft', event); });
  wireKeys({ question, view, send, reportSize });

  ipcRenderer.on(STATE_CHANNEL, (_event, next: WidgetDrawing, room: number) => {
    idle.learn(next.draft.idlePeriod);
    drawn = next;
    screenHeight = room;
    limitHeight();
    root.dataset.activity = next.activity;
    drawTexts(next, { name, thread, activity, reply, details });
    for (const id of TOGGLED) button(id).hidden = !SHOWN[id](next);
    drawMute(next.draft, root, button('mute'));
    drawDraft(next.draft, next.botName, { field, notice, send: button('send-draft'), clear: button('clear-draft') });
    root.dataset.stopping = String(next.stopping);
    question.draw(next.question);
    setView(next.view);
    // A screen reader hears each new activity once, not every word of the reply. A question comes before the activity.
    const said = next.question?.announce ?? `${next.botName} : ${next.status}`;
    if (said !== announced) {
      announced = said;
      live.textContent = said;
    }
  });
  ipcRenderer.send(READY_CHANNEL);
}, { once: true });
