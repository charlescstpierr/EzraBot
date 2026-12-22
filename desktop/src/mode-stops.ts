// docs/desktop.md#arrêt-et-reprise-de-la-main
import { createDesktopMode, type DesktopMode, type ModeEnd, type ModeLink, type ModeSession } from './desktop-mode';
import { createDesktopStops, type DesktopStops, type StopLink } from './desktop-stop';
import { createDictation, type Dictation, type DictationDeps } from './dictation';
import type { StopCause, StopKind } from './driver-lease';
import { createModeWidget, type ModeWidget, type ModeWidgetDeps } from './mode-widget';

export type ModeStops = {
  mode: Omit<DesktopMode, 'attach'> & { attach(link: (ModeLink & StopLink) | null): void };
  widget: ModeWidget;
  stops: DesktopStops;
  dictation: Dictation;
};

/**
 * The desktop mode, its widget and the person's stop point, wired without Electron: the widget opens with each session
 * and closes with it, and its stops revoke every driver before anything else. Each end of the mode is one `quit`, whatever
 * ends it: the widget, a lock, sleep, the chat, the server or the loss of its channel. The drivers are revoked, the turn
 * stops, the task's authorization ends and the hand goes back to the Bot, as the next widget shows it. A quit already
 * asked for the mode, by the widget, covers its end: never a second stop.
 *
 * The dictation follows the same session: its engine warms when the mode opens, and its draft goes back to the thread when
 * the mode ends. A `mute` or a `quit` closes its microphone first, before any driver hears of the stop. An order to stop
 * that it hears while the pilot acts is an `interrupt`.
 */
export function createModeStops(options: {
  widget: Omit<ModeWidgetDeps, 'stop' | 'restore' | 'leave' | 'log' | 'dictation'>;
  dictation: Omit<DictationDeps, 'onChange' | 'log' | 'stopOrder'>;
  onEntered(session: ModeSession): void;
  onEnded(generation: number, reason: ModeEnd): void;
  log: (event: Record<string, unknown>) => void;
}): ModeStops {
  const { log } = options;
  const stops = createDesktopStops({ log });
  /** The open mode, whose turn a stop ends: the server checks its ref again before cancelling anything. */
  let open: { generation: number; ref: string; quit: boolean } | null = null;
  const dictation = createDictation({
    ...options.dictation, log, onChange: () => widget.dictationChanged(),
    stopOrder: (at, cause) => widget.interrupt(performance.timeOrigin + at, cause),
  });
  const stop = (kind: StopKind, requestedAt?: number, cause?: StopCause) => {
    // `requestedAt` is wall-clock time; the dictation counts from this process's time origin.
    if (kind === 'mute' || kind === 'quit') dictation.cut(kind, requestedAt === undefined ? undefined : requestedAt - performance.timeOrigin);
    if (kind === 'quit' && open) open.quit = true;
    return stops.stop(kind, { ref: open?.ref ?? null, requestedAt, cause });
  };
  const mode = createDesktopMode({
    log,
    onEntered: session => {
      open = { generation: session.generation, ref: session.ref, quit: false };
      widget.entered(session);
      dictation.modeOpened({ generation: session.generation, botId: session.botId, threadId: session.threadId, botName: session.botName });
      options.onEntered(session);
    },
    onEnded: (generation, reason) => {
      if (open?.generation === generation) {
        if (!open.quit) void stop('quit');
        open = null;
      }
      log({ event: 'desktop-mode-ended', generation, reason });
      widget.ended(generation);
      dictation.modeEnded(generation);
      options.onEnded(generation, reason);
    },
  });
  const widget = createModeWidget({
    ...options.widget,
    stop,
    restore: () => { stops.restore(); },
    leave: generation => mode.leave({ generation }),
    dictation,
    log,
  });
  const toolsChanged = () => {
    dictation.pilotIs(options.widget.pilot.kind());
    widget.toolsChanged();
  };
  return { stops, widget: { ...widget, toolsChanged }, dictation, mode: { ...mode, attach: link => { stops.attach(link); mode.attach(link); } } };
}
