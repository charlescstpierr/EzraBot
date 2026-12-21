// docs/desktop.md#arrêt-et-reprise-de-la-main
import { createDesktopMode, type DesktopMode, type ModeEnd, type ModeLink, type ModeSession } from './desktop-mode';
import { createDesktopStops, type DesktopStops, type StopLink } from './desktop-stop';
import { createModeWidget, type ModeWidget, type ModeWidgetDeps } from './mode-widget';

export type ModeStops = {
  mode: Omit<DesktopMode, 'attach'> & { attach(link: (ModeLink & StopLink) | null): void };
  widget: ModeWidget;
  stops: DesktopStops;
};

/**
 * The desktop mode, its widget and the person's stop point, wired without Electron: the widget opens with each session
 * and closes with it, and its stops revoke every driver before anything else.
 */
export function createModeStops(options: {
  widget: Omit<ModeWidgetDeps, 'stop' | 'restore' | 'leave' | 'log'>;
  onEntered(session: ModeSession): void;
  onEnded(generation: number, reason: ModeEnd): void;
  log(event: Record<string, unknown>): void;
}): ModeStops {
  const { log } = options;
  const stops = createDesktopStops({ log });
  /** The mode whose turn a stop of the widget ends: the server checks it again before cancelling anything. */
  let ref: string | null = null;
  const mode = createDesktopMode({
    log,
    onEntered: session => {
      ref = session.ref;
      widget.entered(session);
      options.onEntered(session);
    },
    onEnded: (generation, reason) => {
      ref = null;
      log({ event: 'desktop-mode-ended', generation, reason });
      widget.ended(generation);
      options.onEnded(generation, reason);
    },
  });
  const widget = createModeWidget({
    ...options.widget,
    stop: (kind, requestedAt) => stops.stop(kind, { ref, ...(requestedAt === undefined ? {} : { requestedAt }) }),
    restore: () => { stops.restore(); },
    leave: generation => mode.leave({ generation }),
    log,
  });
  return { stops, widget, mode: { ...mode, attach: link => { stops.attach(link); mode.attach(link); } } };
}
