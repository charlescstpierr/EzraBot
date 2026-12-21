// docs/desktop.md#widget-du-mode-bureau
/**
 * What the desktop-mode widget shows, the commands it may send and where it sits. Kept free of Electron so the
 * tests call it directly. The widget mirrors one desktop-mode session: it opens with the session and closes with it.
 */
import type { DesktopPilot, PilotKind } from './desktop-pilot';
import type { Dictation, DictationView } from './dictation';
import type { StopKind } from './driver-lease';
import { DICTATION_COMMANDS, dictationAllowed, draftDrawing, isDictationCommand, micDetail, type DraftDrawing } from './widget-dictation';
import { actDetail, pilotStoppable } from './widget-pilot';
import type { ShareKind } from './window-share';

export const WIDGET_VIEWS = ['icon', 'bar', 'panel'] as const;
export type WidgetView = (typeof WIDGET_VIEWS)[number];

/**
 * Every activity the widget can name. Listening and acting come from main only: listening while the dictation's microphone
 * is really open, acting while the desktop pilot really acts. A report of the page that claims either one is refused.
 */
export const ACTIVITY_LABELS = {
  idle: 'Prêt',
  listening: 'Écoute…',
  thinking: 'Réfléchit…',
  replying: 'Répond…',
  acting: 'Agit…',
} as const;
export type Activity = keyof typeof ACTIVITY_LABELS;
const DELIVERED_ACTIVITIES: readonly Activity[] = ['idle', 'thinking', 'replying'];

/** The Bot and the thread of the session, as the server read them from the store when the mode opened. */
export type WidgetFace = { botName: string; botShape: string; botColor: string; threadTitle: string };

export type WidgetState = WidgetFace & {
  generation: number;
  activity: Activity;
  /** The Bot's latest reply in the thread, cut to REPLY_MAX characters. Empty before the first one. */
  reply: string;
  share: ShareKind;
  /** False when window sharing cannot start on this desktop: its button stays hidden. */
  shareAvailable: boolean;
  view: WidgetView;
  /** A stop the drivers have not all confirmed yet, or that has not surely expired: « Arrêt demandé ». */
  stopping: boolean;
  /** The person took the hand back: the Bot acts again only after « Rendre la main au Bot ». */
  held: boolean;
  dictation: DictationView;
  /** The desktop pilot's session (desktop-pilot.ts), as main holds it. */
  pilot: PilotKind;
};

export const WIDGET_COMMANDS = [
  'stop', 'interrupt', 'takeover', 'restore', 'open-thread', 'view:icon', 'view:bar', 'view:panel', 'share-start', 'share-stop', 'stop-pilot',
  ...DICTATION_COMMANDS,
] as const;
export type WidgetCommand = (typeof WIDGET_COMMANDS)[number];

const VIEW_OF = { 'view:icon': 'icon', 'view:bar': 'bar', 'view:panel': 'panel' } as const satisfies Record<string, WidgetView>;

export const isWidgetCommand = (value: unknown): value is WidgetCommand => WIDGET_COMMANDS.some(command => command === value);

/** When the page says the person pressed, in wall-clock milliseconds: kept only if it is a plausible recent time. */
export function pressedAt(raw: unknown, now: number): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw <= now + 1_000 && raw >= now - 10_000 ? raw : undefined;
}

/** A command the widget shows now. A hidden button cannot act, even if a message names it. */
export function commandAllowed(state: WidgetState, command: WidgetCommand): boolean {
  if (isDictationCommand(command)) return dictationAllowed(state.dictation, command);
  switch (command) {
    case 'share-start': return state.shareAvailable && state.share === 'idle';
    case 'share-stop': return state.share === 'selecting' || state.share === 'previewing';
    case 'interrupt': return !state.stopping && (state.activity === 'thinking' || state.activity === 'replying');
    case 'takeover': return !state.stopping && !state.held;
    case 'restore': return !state.stopping && state.held;
    case 'stop-pilot': return !state.stopping && pilotStoppable(state.pilot);
    default: return true;
  }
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

/** The panel's lines: what each right, the screen, the microphone and the data do now. */
export function widgetDetails(state: Pick<WidgetState, 'botName' | 'share' | 'held' | 'dictation' | 'pilot'>): { label: string; value: string }[] {
  return [
    { label: 'Observer', value: 'Fermé' },
    { label: 'Guider', value: 'Fermé' },
    { label: 'Agir', value: actDetail(state.pilot, state.held) },
    { label: 'Fenêtre', value: SHARE_LABELS[state.share] },
    { label: 'Micro', value: micDetail(state.dictation) },
    { label: 'Envois', value: `Vos messages vont à ${state.botName} quand vous les envoyez. Aucune image ni aucun son ne part.` },
  ];
}

const SHARE_LABELS: Record<ShareKind, string> = {
  idle: 'Aucune fenêtre partagée',
  selecting: 'Choix dans GNOME…',
  previewing: 'Aperçu local, rien n’est envoyé',
  stopping: 'Arrêt du partage…',
};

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
   * the page showed.
   */
  command(command: WidgetCommand, at?: number, shown?: string): void;
  failed(): void;
  /** The person closed the window by other means than the stop button, such as Alt+F4. */
  closed(): void;
  /** The person edited the dictation's draft with the keyboard. */
  draft(text: string): void;
};

export type WidgetWindow = {
  /** Draws the state. The first call after `ready` shows the window, without taking the focus. */
  show(state: WidgetState): void;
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
   * `requestedAt`: the person's input, in wall-clock milliseconds.
   */
  stop(kind: StopKind, requestedAt?: number): Promise<unknown>;
  /** The person gives the hand back. */
  restore(): void;
  share: { kind(): ShareKind; start(): void; stop(reason: 'user'): void };
  shareAvailable(): boolean;
  /** Ends the desktop mode of this generation. Its end then closes the widget. */
  leave(generation: number): void;
  openThread(): void;
  /** The dictation of the open mode. `mute` reaches it through `stop`. */
  dictation: Pick<Dictation, 'view' | 'dictate' | 'edit' | 'clear' | 'send'>;
  /** The desktop pilot: the widget shows its session and ends it, never starts one. */
  pilot: Pick<DesktopPilot, 'kind' | 'stop'>;
  log(event: Record<string, unknown>): void;
  readyMs?: number;
  /** Runs the window's creation later, so the answer to the page goes first. Default: `setImmediate`. */
  defer?: (run: () => void) => void;
};

export type ModeWidget = {
  entered(session: { generation: number } & Record<'botName' | 'botShape' | 'botColor' | 'threadTitle', unknown>): void;
  ended(generation: number): void;
  report(raw: unknown): void;
  /** The window share or the desktop pilot changed. */
  toolsChanged(): void;
  dictationChanged(): void;
  /** Shows the open widget again at the corner. False when no mode is open. */
  reveal(): boolean;
  /** Stops the mode as the red button does, from the menu. False when no widget is open. */
  quit(): boolean;
  state(): WidgetState | null;
};

export const WIDGET_READY_MS = 5_000;

function firstState(face: WidgetFace, generation: number, deps: ModeWidgetDeps): WidgetState {
  return {
    ...face, generation, activity: 'idle', reply: '', share: deps.share.kind(), shareAvailable: deps.shareAvailable(), view: 'bar',
    stopping: false, held: false, dictation: deps.dictation.view(), pilot: deps.pilot.kind(),
  };
}

/** What a stop of the widget asks the drivers, and the hand it leaves to the person. */
const STOPS = { stop: 'quit', interrupt: 'interrupt', takeover: 'takeover', mute: 'mute' } as const satisfies Partial<Record<WidgetCommand, StopKind>>;

/** Runs one command. Returns the view it asks for, or null when it acts elsewhere. */
function act(command: WidgetCommand, deps: ModeWidgetDeps, stopped: (kind: StopKind) => void, shown: string | null): WidgetView | null {
  switch (command) {
    case 'stop':
    case 'interrupt':
    case 'takeover':
    case 'mute':
      stopped(STOPS[command]);
      return null;
    case 'dictate':
      deps.dictation.dictate();
      // The draft and the microphone's state show in the panel.
      return 'panel';
    case 'send-draft':
      deps.dictation.send(shown);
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
function stopper(deps: ModeWidgetDeps, control: WidgetControl): (kind: StopKind, at?: number) => void {
  let stops = 0;
  return (kind, at) => {
    const open = control.current();
    if (!open) return;
    // A mute closes the microphone and reaches no driver: nothing to wait for, no « Arrêt demandé ».
    if (kind === 'mute') {
      void deps.stop(kind, at);
      return;
    }
    const { generation } = open.state;
    const mine = ++stops;
    if (kind === 'quit') deps.log({ event: 'widget-ended', generation, reason: 'stop' });
    control.update({ stopping: true, ...(kind === 'takeover' ? { held: true } : {}) });
    void deps.stop(kind, at).then(() => {
      if (control.current()?.state.generation !== generation) return;
      if (kind === 'quit') deps.leave(generation);
      else if (mine === stops) control.update({ stopping: false });
    });
  };
}

function windowEvents(deps: ModeWidgetDeps, control: WidgetControl, stopNow: (kind: StopKind, at?: number) => void,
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
    command: (command, at, shown) => {
      const open = mine();
      if (!open?.ready || !commandAllowed(open.state, command)) return;
      const view = act(command, deps, kind => stopNow(kind, at), shown ?? null);
      if (command === 'restore') control.update({ held: false });
      if (view) control.update({ view });
    },
    failed: () => control.end(generation, 'widget-failed'),
    closed: () => control.end(generation, 'widget-closed'),
    draft: text => { if (mine()?.ready) deps.dictation.edit(text); },
  };
}

export function createModeWidget(deps: ModeWidgetDeps): ModeWidget {
  const readyMs = deps.readyMs ?? WIDGET_READY_MS;
  const defer = deps.defer ?? (run => { setImmediate(run); });
  let current: OpenWidget | null = null;

  const update = (patch: Partial<WidgetState>) => {
    if (!current) return;
    current.state = { ...current.state, ...patch };
    if (current.ready) current.window?.show(current.state);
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
    toolsChanged: () => update({ share: deps.share.kind(), pilot: deps.pilot.kind() }),
    dictationChanged: () => update({ dictation: deps.dictation.view() }),
    reveal() {
      if (!current) return false;
      if (current.state.view === 'icon') update({ view: 'bar' });
      current.window?.reveal();
      return true;
    },
    quit() {
      if (!current) return false;
      stopNow('quit');
      return true;
    },
    state: () => current?.state ?? null,
  };
}

/** What the widget page draws: plain text and flags, so its preload holds no wording of its own. */
export type WidgetDrawing = {
  view: WidgetView;
  botName: string;
  threadTitle: string;
  activity: Activity;
  status: string;
  reply: string;
  details: { label: string; value: string }[];
  shareStart: boolean;
  shareStop: boolean;
  interrupt: boolean;
  takeover: boolean;
  restore: boolean;
  stopPilot: boolean;
  stopping: boolean;
  /** Shown by the page itself on a stop, before main answers: the person sees the stop at once. */
  stoppingLabel: string;
  draft: DraftDrawing;
};

/** What the widget says before the activity: a stop in progress, then the hand the person holds. */
export const STOP_LABELS = { stopping: 'Arrêt demandé', held: 'Vous avez la main' } as const;

function statusOf(state: WidgetState): string {
  if (state.stopping) return STOP_LABELS.stopping;
  if (state.held) return STOP_LABELS.held;
  return ACTIVITY_LABELS[activityOf(state)];
}

/** « Écoute… » only while the microphone is open, then « Agit… » only while the pilot acts, whatever the thread does. */
function activityOf(state: WidgetState): Activity {
  if (state.dictation.listening) return 'listening';
  return state.pilot === 'acting' ? 'acting' : state.activity;
}

export function widgetDrawing(state: WidgetState): WidgetDrawing {
  return {
    view: state.view,
    botName: state.botName,
    threadTitle: state.threadTitle,
    activity: activityOf(state),
    status: statusOf(state),
    reply: state.reply,
    details: widgetDetails(state),
    shareStart: commandAllowed(state, 'share-start'),
    shareStop: commandAllowed(state, 'share-stop'),
    interrupt: commandAllowed(state, 'interrupt'),
    takeover: commandAllowed(state, 'takeover'),
    restore: commandAllowed(state, 'restore'),
    stopPilot: commandAllowed(state, 'stop-pilot'),
    stopping: state.stopping,
    stoppingLabel: STOP_LABELS.stopping,
    draft: draftDrawing(state.dictation),
  };
}
