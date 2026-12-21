// docs/desktop.md#widget-du-mode-bureau
/**
 * What the desktop-mode widget shows, the commands it may send and where it sits. Kept free of Electron so the
 * tests call it directly. The widget mirrors one desktop-mode session: it opens with the session and closes with it.
 */
import type { MenuItemConstructorOptions } from 'electron';
import type { ShareKind } from './window-share';

export const WIDGET_VIEWS = ['icon', 'bar', 'panel'] as const;
export type WidgetView = (typeof WIDGET_VIEWS)[number];

/**
 * Every activity the widget can name. Listening waits for dictation (#286) and acting for the gestures (#317):
 * no driver reports them yet, and a report that claims them is refused.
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
};

export const WIDGET_COMMANDS = ['stop', 'open-thread', 'view:icon', 'view:bar', 'view:panel', 'share-start', 'share-stop'] as const;
export type WidgetCommand = (typeof WIDGET_COMMANDS)[number];

const VIEW_OF = { 'view:icon': 'icon', 'view:bar': 'bar', 'view:panel': 'panel' } as const satisfies Record<string, WidgetView>;

export const isWidgetCommand = (value: unknown): value is WidgetCommand => WIDGET_COMMANDS.some(command => command === value);

/** A command the widget shows now. A hidden button cannot act, even if a message names it. */
export function commandAllowed(state: WidgetState, command: WidgetCommand): boolean {
  switch (command) {
    case 'share-start': return state.shareAvailable && state.share === 'idle';
    case 'share-stop': return state.share === 'selecting' || state.share === 'previewing';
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
export function widgetDetails(state: Pick<WidgetState, 'botName' | 'share'>): { label: string; value: string }[] {
  return [
    { label: 'Observer', value: 'Fermé' },
    { label: 'Guider', value: 'Fermé' },
    { label: 'Agir', value: 'Fermé' },
    { label: 'Fenêtre', value: SHARE_LABELS[state.share] },
    { label: 'Micro', value: 'Coupé' },
    { label: 'Envois', value: `Vos messages écrits vont à ${state.botName}. Aucune image ni aucun son ne part.` },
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
  command(command: WidgetCommand): void;
  failed(): void;
  /** The person closed the window by other means than the stop button, such as Alt+F4. */
  closed(): void;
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
  share: { kind(): ShareKind; start(): void; stop(reason: 'user'): void };
  shareAvailable(): boolean;
  /** Ends the desktop mode of this generation. Its end then closes the widget. */
  leave(generation: number): void;
  openThread(): void;
  log(event: Record<string, unknown>): void;
  readyMs?: number;
  /** Runs the window's creation later, so the answer to the page goes first. Default: `setImmediate`. */
  defer?: (run: () => void) => void;
};

export type ModeWidget = {
  entered(session: { generation: number } & Record<'botName' | 'botShape' | 'botColor' | 'threadTitle', unknown>): void;
  ended(generation: number): void;
  report(raw: unknown): void;
  shareChanged(): void;
  /** Shows the open widget again at the corner. False when no mode is open. */
  reveal(): boolean;
  state(): WidgetState | null;
};

export const WIDGET_READY_MS = 5_000;

function firstState(face: WidgetFace, generation: number, deps: ModeWidgetDeps): WidgetState {
  return { ...face, generation, activity: 'idle', reply: '', share: deps.share.kind(), shareAvailable: deps.shareAvailable(), view: 'bar' };
}

/** Runs one command. Returns the view it asks for, or null when it acts elsewhere. */
function act(state: WidgetState, command: WidgetCommand, deps: ModeWidgetDeps): WidgetView | null {
  switch (command) {
    case 'stop':
      deps.log({ event: 'widget-ended', generation: state.generation, reason: 'stop' });
      deps.leave(state.generation);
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
export function createModeWidget(deps: ModeWidgetDeps): ModeWidget {
  const readyMs = deps.readyMs ?? WIDGET_READY_MS;
  const defer = deps.defer ?? (run => { setImmediate(run); });
  let current: { state: WidgetState; window: WidgetWindow | null; ready: boolean; timer: ReturnType<typeof setTimeout> } | null = null;

  const update = (patch: Partial<WidgetState>) => {
    if (!current) return;
    current.state = { ...current.state, ...patch };
    if (current.ready) current.window?.show(current.state);
  };
  const end = (generation: number, reason: WidgetEnd) => {
    if (current?.state.generation !== generation) return;
    deps.log({ event: 'widget-ended', generation, reason });
    deps.leave(generation);
  };
  const close = () => {
    const open = current;
    if (!open) return;
    current = null;
    clearTimeout(open.timer);
    open.window?.close();
  };
  const eventsFor = (generation: number): WidgetWindowEvents => {
    const mine = () => (current?.state.generation === generation ? current : null);
    return {
      ready: () => {
        const open = mine();
        if (!open || open.ready) return;
        open.ready = true;
        clearTimeout(open.timer);
        deps.log({ event: 'widget-shown', generation });
        update({});
      },
      command: command => {
        const open = mine();
        if (!open?.ready || !commandAllowed(open.state, command)) return;
        const view = act(open.state, command, deps);
        if (view) update({ view });
      },
      failed: () => end(generation, 'widget-failed'),
      closed: () => end(generation, 'widget-closed'),
    };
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
      const open = { state: firstState(face, generation, deps), window: null as WidgetWindow | null, ready: false, timer };
      current = open;
      defer(() => { if (current === open) open.window = openWindow(deps, face, eventsFor(generation)); });
    },
    ended(generation) {
      if (current?.state.generation === generation) close();
    },
    report(raw) {
      const report = parseReport(raw);
      if (!current || report?.generation !== current.state.generation) return;
      if (report.activity !== current.state.activity || report.reply !== current.state.reply) update({ activity: report.activity, reply: report.reply });
    },
    shareChanged: () => update({ share: deps.share.kind() }),
    reveal() {
      if (!current) return false;
      if (current.state.view === 'icon') update({ view: 'bar' });
      current.window?.reveal();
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
};

export function widgetDrawing(state: WidgetState): WidgetDrawing {
  return {
    view: state.view,
    botName: state.botName,
    threadTitle: state.threadTitle,
    activity: state.activity,
    status: ACTIVITY_LABELS[state.activity],
    reply: state.reply,
    details: widgetDetails(state),
    shareStart: commandAllowed(state, 'share-start'),
    shareStop: commandAllowed(state, 'share-stop'),
  };
}

/**
 * In the window's menu bar and the tray: without AppIndicator, GNOME shows no tray icon. With no mode open,
 * « Afficher le widget » opens the mode on the thread shown in the window, as its button would.
 */
export function widgetMenuItems(active: boolean, handlers: { show(): void; stop(): void }): MenuItemConstructorOptions[] {
  return [
    { label: '&Afficher le widget', accelerator: 'Ctrl+Alt+W', click: () => handlers.show() },
    { label: 'A&rrêter le mode bureau', enabled: active, click: () => handlers.stop() },
  ];
}
