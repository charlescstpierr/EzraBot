// docs/desktop.md#widget-du-mode-bureau
import { app, Menu, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDesktopMode, MODE_CHANNELS, type DesktopMode } from './desktop-mode';
import { shareMenuItems, shareUnavailable } from './desktop-share';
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

/** The desktop mode of the main window and its widget: the widget opens with each session and closes with it. */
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
}): { mode: DesktopMode; widget: DesktopWidget } {
  const { log } = options;
  const mode = createDesktopMode({
    log,
    onEntered: session => {
      widget.entered(session);
      options.onChange();
    },
    onEnded: (generation, reason) => {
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
    stop: () => mode.leave(),
  };
  return { mode, widget: {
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
