// docs/desktop.md#widget-du-mode-bureau
/**
 * The desktop-mode widget's session, the commands it runs and where it sits; widget-drawing.ts says what it shows. Kept
 * free of Electron so the tests call it directly. The widget mirrors one desktop-mode session: it opens with the session
 * and closes with it.
 */
import type { DesktopPilot } from './desktop-pilot';
import type { Dictation } from './dictation';
import { NOTICES } from './dictation-notices';
import type { StopCause, StopKind } from './driver-lease';
import { commandAllowed, WIDGET_COMMANDS, type Activity, type WidgetCommand, type WidgetFace, type WidgetState, type WidgetView } from './widget-drawing';
import type { ShareKind } from './window-share';

export { WIDGET_COMMANDS, widgetDrawing, type WidgetCommand, type WidgetFace, type WidgetState } from './widget-drawing';

const DELIVERED_ACTIVITIES: readonly Activity[] = ['idle', 'thinking', 'replying'];

const VIEW_OF = { 'view:icon': 'icon', 'view:bar': 'bar', 'view:panel': 'panel' } as const satisfies Record<string, WidgetView>;

export const isWidgetCommand = (value: unknown): value is WidgetCommand => WIDGET_COMMANDS.some(command => command === value);

/** When the page says the person pressed, in wall-clock milliseconds: kept only if it is a plausible recent time. */
export function pressedAt(raw: unknown, now: number): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw <= now + 1_000 && raw >= now - 10_000 ? raw : undefined;
}

export const REPLY_MAX = 600;

/** What the chat page says about its thread while the mode is open. */
export type ModeReport = { generation: number; activity: Activity; reply: string };

export function parseReport(raw: unknown): ModeReport | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { generation, activity, reply } = raw as Record<string, unknown>;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) return null;
  const delivered = DELIVERED_ACTIVITIES.find(known => known === activity);
  if (!delivered || typeof reply !== 'string') return null;
  return { generation, activity: delivered, reply: reply.slice(0, REPLY_MAX) };
}

const SHAPE = /^[a-z]{1,32}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const TEXT_MAX = 200;

/** The session's face, checked before it reaches the page: a shape names a symbol, a colour goes into CSS. */
export function widgetFace(session: { botName: unknown; botShape: unknown; botColor: unknown; threadTitle: unknown }): WidgetFace | null {
  const { botName, botShape, botColor, threadTitle } = session;
  if (typeof botName !== 'string' || typeof threadTitle !== 'string' || typeof botShape !== 'string' || typeof botColor !== 'string') return null;
  return {
    botName: botName.slice(0, TEXT_MAX),
    threadTitle: threadTitle.slice(0, TEXT_MAX),
    botShape: SHAPE.test(botShape) ? botShape : 'sprout',
    botColor: COLOR.test(botColor) ? botColor : '#8de343',
  };
}

export type Rect = { x: number; y: number; width: number; height: number };

export const WIDGET_MARGIN = 16;

function overlap(a: Rect, b: Rect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

/** The bottom-right corner of the screen's work area, clear of its edges. */
export function cornerOf(size: { width: number; height: number }, area: Rect): Rect {
  return {
    x: area.x + Math.max(0, area.width - size.width - WIDGET_MARGIN),
    y: area.y + Math.max(0, area.height - size.height - WIDGET_MARGIN),
    width: size.width,
    height: size.height,
  };
}

/**
 * Keeps the widget wholly on the screen that holds most of it. A widget on no screen at all (a display unplugged,
 * a position from elsewhere) goes back to the corner of the first work area, the primary screen.
 */
export function fitOnScreen(bounds: Rect, areas: readonly Rect[]): Rect {
  const primary = areas[0];
  if (!primary) return bounds;
  let best: Rect | null = null;
  let bestOverlap = 0;
  for (const area of areas) {
    const shared = overlap(bounds, area);
    if (shared > bestOverlap) {
      best = area;
      bestOverlap = shared;
    }
  }
  if (!best) return cornerOf(bounds, primary);
  const x = Math.min(Math.max(bounds.x, best.x), best.x + Math.max(0, best.width - bounds.width));
  const y = Math.min(Math.max(bounds.y, best.y), best.y + Math.max(0, best.height - bounds.height));
  return { x, y, width: bounds.width, height: bounds.height };
}

/** A new size keeps the widget's bottom-right corner where it was, then stays on screen. */
export function resized(bounds: Rect, size: { width: number; height: number }, areas: readonly Rect[]): Rect {
  return fitOnScreen({
    x: bounds.x + bounds.width - size.width,
    y: bounds.y + bounds.height - size.height,
    width: size.width,
    height: size.height,
  }, areas);
}

/** Why the widget ends the mode on its own. Each one is logged; none is shown to the person. */
export type WidgetEnd = 'widget-closed' | 'widget-failed';

export type WidgetWindowEvents = {
  /** The page is loaded and its stop button listens. Only then does the window appear. */
  ready(): void;
  /**
   * `at`: when the person pressed, in wall-clock milliseconds, as the page saw it. `shown`: with « Envoyer », the draft
   * the page showed. `idlePeriod`: the pilot's idle period in which the page saw the press (DictationView).
   */
  command(command: WidgetCommand, at?: number, shown?: string, idlePeriod?: number | null): void;
  failed(): void;
  /** The person closed the window by other means than the stop button, such as Alt+F4. */
  closed(): void;
  /** The person edited the dictation's draft with the keyboard. */
  draft(text: string): void;
  /** The page drew this question, whole, in a visible window. */
  questionShown(id: string): void;
  /** Part of the question is no longer in view. */
  questionHidden(id: string): void;
  /** The person pressed « Confirmer » or « Refuser » of this question. */
  decide(id: string, confirm: boolean): void;
};

export type WidgetWindow = {
  /** Draws the state. The first call after `ready` shows the window, without taking the focus. */
  show(state: WidgetState): void;
  /** A question waits: the window shows above the others where the desktop allows it, without taking the focus. */
  raise(): void;
  /**
   * The person asked for the widget: it shows, takes the focus and goes back to the corner of the primary screen when
   * the desktop allows it. Before the first state, it does nothing: the stop would not listen yet.
   */
  reveal(): void;
  close(): void;
};

export type ModeWidgetDeps = {
  open(face: WidgetFace, events: WidgetWindowEvents): WidgetWindow;
  /**
   * Revokes every driver now (desktop-stop.ts) and resolves once each one confirmed or surely expired.
   * `requestedAt`: the person's input, in wall-clock milliseconds. `cause`: absent when nothing says who asked.
   */
  stop(kind: StopKind, requestedAt?: number, cause?: StopCause): Promise<unknown>;
  /** The person gives the hand back. */
  restore(): void;
  share: { kind(): ShareKind; start(): void; stop(reason: 'user'): void };
  shareAvailable(): boolean;
  /** Ends the desktop mode of this generation. Its end then closes the widget. */
  leave(generation: number): void;
  openThread(): void;
  /** The dictation of the open mode. `mute` reaches it through `stop`. */
  dictation: Pick<Dictation, 'view' | 'dictate' | 'edit' | 'clear' | 'send'>;
  /** The desktop pilot: the widget shows its session, ends it and answers its question, never starts one. */
  pilot: Pick<DesktopPilot, 'kind' | 'session' | 'stop' | 'question'>;
  log(event: Record<string, unknown>): void;
  readyMs?: number;
  /** Runs the window's creation later, so the answer to the page goes first. Default: `setImmediate`. */
  defer?: (run: () => void) => void;
};

export type ModeWidget = {
  entered(session: { generation: number } & Record<'botName' | 'botShape' | 'botColor' | 'threadTitle', unknown>): void;
  ended(generation: number): void;
  report(raw: unknown): void;
  /** The window share, the desktop pilot or its question changed. */
  toolsChanged(): void;
  dictationChanged(): void;
  /** The dictation stops the Bot: the turn, the drivers and the pilot's session end, the mode stays. `at`: wall-clock milliseconds. */
  interrupt(at: number, cause: StopCause): void;
  /** Shows the open widget again at the corner. False when no mode is open. */
  reveal(): boolean;
  /** Stops the mode as the red button does, from the menu. False when no widget is open. */
  quit(): boolean;
  state(): WidgetState | null;
};

export const WIDGET_READY_MS = 5_000;

type ToolsState = Pick<WidgetState, 'share' | 'pilot' | 'stopShortcut' | 'question'>;
function toolsState({ share, pilot }: ModeWidgetDeps): ToolsState {
  return { share: share.kind(), pilot: pilot.kind(), stopShortcut: pilot.session()?.shortcut === true, question: pilot.question.view() };
}

function firstState(face: WidgetFace, generation: number, deps: ModeWidgetDeps): WidgetState {
  return {
    ...face, generation, activity: 'idle', reply: '', shareAvailable: deps.shareAvailable(), view: 'bar',
    stopping: false, held: false, dictation: deps.dictation.view(), ...toolsState(deps),
  };
}

/** What a stop of the widget asks the drivers, and the hand it leaves to the person. */
const STOPS = { stop: 'quit', interrupt: 'interrupt', takeover: 'takeover', mute: 'mute' } as const satisfies Partial<Record<WidgetCommand, StopKind>>;

/** Runs one command. Returns the view it asks for, or null when it acts elsewhere. */
function act(command: WidgetCommand, deps: ModeWidgetDeps, stopped: (kind: StopKind) => void,
  press: { shown: string | null; idlePeriod: number | null }): WidgetView | null {
  switch (command) {
    case 'stop':
    case 'interrupt':
    case 'takeover':
    case 'mute':
      stopped(STOPS[command]);
      return null;
    case 'dictate':
      deps.dictation.dictate(press.idlePeriod);
      // The draft and the microphone's state show in the panel.
      return 'panel';
    case 'send-draft':
      deps.dictation.send(press.shown);
      return null;
    case 'clear-draft':
      deps.dictation.clear();
      return null;
    case 'restore':
      deps.restore();
      return null;
    case 'stop-pilot':
      // The pilot's own stop, as its menu item and Ctrl+Alt+B: the session ends, the mode, the turn and the microphone go on.
      deps.pilot.stop('user');
      return null;
    case 'open-thread':
      deps.openThread();
      return null;
    case 'share-start':
      deps.share.start();
      return null;
    case 'share-stop':
      deps.share.stop('user');
      return null;
    case 'view:icon':
    case 'view:bar':
    case 'view:panel':
      return VIEW_OF[command];
  }
}

/** Builds the window. A missing symbol sheet or a window that cannot be built fails now, not after the wait for ready. */
function openWindow(deps: ModeWidgetDeps, face: WidgetFace, events: WidgetWindowEvents): WidgetWindow | null {
  try {
    return deps.open(face, events);
  } catch (error) {
    deps.log({ event: 'widget-open-failed', error: (error as NodeJS.ErrnoException | null)?.code ?? (error instanceof Error ? error.name : 'unknown') });
    events.failed();
    return null;
  }
}

/** The one owner of the widget: one window per desktop-mode session, closed with it. */
type OpenWidget = { state: WidgetState; window: WidgetWindow | null; ready: boolean; timer: ReturnType<typeof setTimeout> };
/** What the window events and the stops reach of the widget that is open. */
type WidgetControl = {
  current(): OpenWidget | null;
  update(patch: Partial<WidgetState>): void;
  end(generation: number, reason: WidgetEnd): void;
};

/**
 * The right closes now, « Arrêt demandé » shows now, and stays until every driver confirmed or surely expired.
 * A quit then ends the mode; a takeover leaves the hand to the person. Only the latest stop ends « Arrêt demandé ».
 */
function stopper(deps: ModeWidgetDeps, control: WidgetControl): (kind: StopKind, cause: StopCause, at?: number) => void {
  let stops = 0;
  return (kind, cause, at) => {
    const open = control.current();
    if (!open) return;
    // A mute closes the microphone and reaches no driver: nothing to wait for, no « Arrêt demandé ».
    if (kind === 'mute') {
      void deps.stop(kind, at, cause);
      return;
    }
    const { generation } = open.state;
    const mine = ++stops;
    if (kind === 'quit') deps.log({ event: 'widget-ended', generation, reason: 'stop' });
    control.update({ stopping: true, ...(kind === 'takeover' ? { held: true } : {}) });
    void deps.stop(kind, at, cause).then(() => {
      if (control.current()?.state.generation !== generation) return;
      if (kind === 'quit') deps.leave(generation);
      else if (mine === stops) control.update({ stopping: false });
    });
  };
}

function windowEvents(deps: ModeWidgetDeps, control: WidgetControl, stopNow: (kind: StopKind, cause: StopCause, at?: number) => void,
  generation: number): WidgetWindowEvents {
  const mine = () => {
    const open = control.current();
    return open?.state.generation === generation ? open : null;
  };
  return {
    ready: () => {
      const open = mine();
      if (!open || open.ready) return;
      open.ready = true;
      clearTimeout(open.timer);
      deps.log({ event: 'widget-shown', generation });
      control.update({});
    },
    command: (command, at, shown, idlePeriod) => {
      const open = mine();
      if (!open?.ready || !commandAllowed(open.state, command)) return;
      const view = act(command, deps, kind => stopNow(kind, 'user', at), { shown: shown ?? null, idlePeriod: idlePeriod ?? null });
      if (command === 'restore') control.update({ held: false });
      if (view) control.update({ view });
    },
    failed: () => control.end(generation, 'widget-failed'),
    closed: () => control.end(generation, 'widget-closed'),
    draft: text => { if (mine()?.ready) deps.dictation.edit(text); },
    questionShown: id => { if (mine()?.ready) deps.pilot.question.shown(id); },
    questionHidden: id => { if (mine()?.ready) deps.pilot.question.hidden(id); },
    decide: (id, confirm) => { if (mine()?.ready) deps.pilot.question.decide(id, confirm); },
  };
}

export function createModeWidget(deps: ModeWidgetDeps): ModeWidget {
  const readyMs = deps.readyMs ?? WIDGET_READY_MS;
  const defer = deps.defer ?? (run => { setImmediate(run); });
  let current: OpenWidget | null = null;

  const update = (patch: Partial<WidgetState>) => {
    if (!current) return;
    const asked = current.state.question?.id;
    current.state = { ...current.state, ...patch };
    if (!current.ready) return;
    current.window?.show(current.state);
    if (current.state.question && current.state.question.id !== asked) current.window?.raise();
  };
  const end = (generation: number, reason: WidgetEnd) => {
    if (current?.state.generation !== generation) return;
    deps.log({ event: 'widget-ended', generation, reason });
    // No widget, no feedback to wait for: the drivers are revoked and the mode ends at once.
    void deps.stop('quit');
    deps.leave(generation);
  };
  const control: WidgetControl = { current: () => current, update, end };
  const stopNow = stopper(deps, control);
  const close = () => {
    const open = current;
    if (!open) return;
    current = null;
    clearTimeout(open.timer);
    open.window?.close();
  };

  return {
    entered(session) {
      close();
      const { generation } = session;
      const face = widgetFace(session);
      if (!face) {
        deps.log({ event: 'widget-ended', generation, reason: 'widget-failed' });
        deps.leave(generation);
        return;
      }
      const timer = setTimeout(() => end(generation, 'widget-failed'), readyMs);
      timer.unref?.();
      const open: OpenWidget = { state: firstState(face, generation, deps), window: null, ready: false, timer };
      current = open;
      defer(() => { if (current === open) open.window = openWindow(deps, face, windowEvents(deps, control, stopNow, generation)); });
    },
    ended(generation) {
      if (current?.state.generation === generation) close();
    },
    report(raw) {
      const report = parseReport(raw);
      if (!current || report?.generation !== current.state.generation) return;
      if (report.activity !== current.state.activity || report.reply !== current.state.reply) update({ activity: report.activity, reply: report.reply });
    },
    toolsChanged: () => update(toolsState(deps)),
    dictationChanged() {
      const dictation = deps.dictation.view();
      const shown = current?.state.dictation;
      const failed = dictation.stopWords === 'failed' && shown?.stopWords !== 'failed';
      const late = dictation.notice === NOTICES.late && shown?.notice !== NOTICES.late;
      // The reason shows in the panel only.
      update({ dictation, ...(failed || late ? { view: 'panel' } : {}) });
    },
    interrupt: (at, cause) => stopNow('interrupt', cause, at),
    reveal() {
      if (!current) return false;
      if (current.state.view === 'icon') update({ view: 'bar' });
      current.window?.reveal();
      return true;
    },
    quit() {
      if (!current) return false;
      stopNow('quit', 'user');
      return true;
    },
    state: () => current?.state ?? null,
  };
}
