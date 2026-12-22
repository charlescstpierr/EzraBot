// docs/desktop.md#widget-du-mode-bureau
import { app, ipcMain, Menu, type IpcMainEvent, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MODE_CHANNELS } from './desktop-mode';
import type { DesktopPilot } from './desktop-pilot';
import { dictationElectron } from './desktop-dictation';
import { shareMenuItems, shareUnavailable } from './desktop-share';
import { createModeStops, type ModeStops } from './mode-stops';
import type { ModeWidget } from './mode-widget';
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

export type DesktopWidget = ModeWidget & {
  /** For the tray and the menu bar: « Afficher le widget » and « Arrêter le mode bureau ». */
  menu: { show(): void; stop(): void };
  /** The window's menu bar: « Partage », then « Mode bureau » with the widget and the pilot's items. Built again when one changes. */
  setMenu(share: WindowShare, pilot: MenuItemConstructorOptions[]): void;
};

/** The desktop mode of the main window (mode-stops.ts), with Electron: the widget's window, the menus and the page. */
export function createModeAndWidget(options: {
  icon: string;
  env: NodeJS.ProcessEnv;
  headless: boolean;
  /** The window share and the desktop pilot, once they exist. */
  tools(): { share: WindowShare; pilot: DesktopPilot } | null;
  /** The main window's page, while it exists. */
  page(): WebContents | null;
  showWindow(via: string): void;
  /** The mode opened or closed: the menus follow. */
  onChange(): void;
  /** The person's consent to the local dictation, from the settings. */
  consent(): boolean;
  /** Only the application's own page sends the result of « Envoyer » and takes a returned draft. */
  trusted(event: IpcMainEvent): boolean;
  log: (event: Record<string, unknown>) => void;
}): Omit<ModeStops, 'widget'> & { widget: DesktopWidget } {
  const electron = dictationElectron({
    env: options.env, packaged: app.isPackaged, desktopDir: resolve(__dirname, '../..'), consent: () => options.consent(),
    page: () => options.page(), trusted: event => options.trusted(event), ipcMain, log: options.log,
  });
  const tools = () => options.tools();
  const { mode, widget, stops, dictation } = createModeStops({
    log: options.log,
    dictation: electron.deps,
    widget: {
      open: (face, events) => openWidgetWindow({ icon: options.icon, symbols: symbols(), face, events }),
      share: { kind: () => tools()?.share.kind() ?? 'idle', start: () => tools()?.share.start(), stop: reason => tools()?.share.stop(reason) },
      pilot: {
        kind: () => tools()?.pilot.kind() ?? 'idle',
        session: () => tools()?.pilot.session() ?? null,
        stop: reason => tools()?.pilot.stop(reason),
        question: {
          view: () => tools()?.pilot.question.view() ?? null,
          shown: id => tools()?.pilot.question.shown(id),
          hidden: id => tools()?.pilot.question.hidden(id),
          decide: (id, confirm) => tools()?.pilot.question.decide(id, confirm),
        },
      },
      shareAvailable: () => shareUnavailable(options.headless, options.env) === null,
      openThread: () => options.showWindow('widget'),
    },
    onEntered: () => options.onChange(),
    onEnded: (generation, reason) => {
      options.onChange();
      options.page()?.send(MODE_CHANNELS.ended, { generation, reason });
    },
  });
  electron.serve(result => dictation.sent(result));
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
  return { stops, mode, dictation, widget: {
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
