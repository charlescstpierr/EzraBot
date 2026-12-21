// docs/desktop.md#widget-du-mode-bureau
import { app, Menu, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDesktopMode, MODE_CHANNELS, type DesktopMode, type ModeLink } from './desktop-mode';
import { shareMenuItems, shareUnavailable } from './desktop-share';
import { createDesktopStops, type DesktopStops, type StopLink } from './desktop-stop';
import { createModeWidget, widgetMenuItems, type ModeWidget } from './mode-widget';
import { openWidgetWindow } from './widget-window';
import type { WindowShare } from './window-share';

/** The profile symbols of the mascots, read once: the widget draws the Bot's face without any request. */
let symbolSheet: string | null = null;
function symbols(): string {
  const file = app.isPackaged
    ? join(process.resourcesPath, 'server/assets/symbols.svg')
    : resolve(__dirname, '../../../server/assets/symbols.svg');
  symbolSheet ??= readFileSync(file, 'utf8');
  return symbolSheet;
}

export type DesktopWidget = ModeWidget & {
  /** For the tray and the menu bar: « Afficher le widget » and « Arrêter le mode bureau ». */
  menu: { show(): void; stop(): void };
  /** The window's menu bar: « Partage », then « Mode bureau » with the widget and the pilot's items. Built again when one changes. */
  setMenu(share: WindowShare, pilot: MenuItemConstructorOptions[]): void;
};

/**
 * The desktop mode of the main window, its widget and the person's stop point: the widget opens with each session and
 * closes with it, and its stops revoke every driver before anything else.
 */
export function createModeAndWidget(options: {
  icon: string;
  env: NodeJS.ProcessEnv;
  headless: boolean;
  share(): WindowShare | null;
  /** The main window's page, while it exists. */
  page(): WebContents | null;
  showWindow(via: string): void;
  /** The mode opened or closed: the menus follow. */
  onChange(): void;
  log: (event: Record<string, unknown>) => void;
}): { mode: Omit<DesktopMode, 'attach'> & { attach(link: (ModeLink & StopLink) | null): void }; widget: DesktopWidget; stops: DesktopStops } {
  const { log } = options;
  const stops = createDesktopStops({ log });
  /** The mode whose turn a stop of the widget ends: the server checks it again before cancelling anything. */
  let ref: string | null = null;
  const mode = createDesktopMode({
    log,
    onEntered: session => {
      ref = session.ref;
      widget.entered(session);
      options.onChange();
    },
    onEnded: (generation, reason) => {
      ref = null;
      log({ event: 'desktop-mode-ended', generation, reason });
      widget.ended(generation);
      options.onChange();
      options.page()?.send(MODE_CHANNELS.ended, { generation, reason });
    },
  });
  const widget = createModeWidget({
    open: (face, events) => openWidgetWindow({ icon: options.icon, symbols: symbols(), face, events }),
    share: { kind: () => options.share()?.kind() ?? 'idle', start: () => options.share()?.start(), stop: reason => options.share()?.stop(reason) },
    shareAvailable: () => shareUnavailable(options.headless, options.env) === null,
    stop: (kind, requestedAt) => stops.stop(kind, { ref, ...(requestedAt === undefined ? {} : { requestedAt }) }),
    restore: () => { stops.restore(); },
    leave: generation => mode.leave({ generation }),
    openThread: () => options.showWindow('widget'),
    log,
  });
  /** The open widget comes back to the corner; with no mode, the thread shown in the window opens one. */
  const menu = {
    show() {
      if (widget.reveal()) {
        options.log({ event: 'widget-revealed' });
        return;
      }
      options.showWindow('widget-menu');
      options.page()?.send(MODE_CHANNELS.summon);
    },
    stop: () => { if (!widget.quit()) mode.leave(); },
  };
  return { stops, mode: { ...mode, attach: link => { stops.attach(link); mode.attach(link); } }, widget: {
    ...widget,
    menu,
    setMenu(share, pilot) {
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { label: '&Partage', submenu: shareMenuItems(share.kind(), share) },
        { label: '&Mode bureau', submenu: [...widgetMenuItems(widget.state() !== null, menu), { type: 'separator' }, ...pilot] },
      ]));
    },
  } };
}
