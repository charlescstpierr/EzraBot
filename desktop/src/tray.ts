import { Menu, nativeImage, Tray, type MenuItemConstructorOptions } from 'electron';
import type { DesktopSettings } from './desktop-settings';
import { pilotMenuItems } from './desktop-pilot-app';
import type { DesktopPilot, PilotKind } from './desktop-pilot';
import { shareMenuItems } from './desktop-share';
import { widgetMenuItems } from './desktop-widget';
import type { ShareKind, WindowShare } from './window-share';

export type ServerStatus = { kind: 'starting' } | { kind: 'ready'; port: number } | { kind: 'restarting' } | { kind: 'stopped' };
export type TrayState = { status: ServerStatus; settings: DesktopSettings; share: ShareKind; mode: boolean; pilot: PilotKind };

export type TrayHandlers = {
  onOpen(): void;
  onToggle(key: keyof DesktopSettings, value: boolean): void;
  onOpenLogs(): void;
  onQuit(): void;
  share: Pick<WindowShare, 'start' | 'stop'>;
  widget: { show(): void; stop(): void };
  pilot: Pick<DesktopPilot, 'start' | 'stop' | 'kind'>;
};

export type DesktopTray = { update(state: TrayState): void; destroy(): void };

function statusLabel(status: ServerStatus): string {
  switch (status.kind) {
    case 'starting': return 'Démarrage…';
    case 'ready': return `Serveur prêt (port ${status.port})`;
    case 'restarting': return 'Redémarrage…';
    case 'stopped': return 'Serveur arrêté';
  }
}

const TOGGLES: [keyof DesktopSettings, string][] = [
  ['keepInBackground', 'Rester en arrière-plan à la fermeture'],
  ['notifications', 'Notifications système'],
  ['startAtLogin', 'Démarrer à la connexion'],
];

/**
 * The checkboxes of the desktop settings. `/api/desktop/settings` refuses the same changes while the desktop pilot may click
 * (#443): the click may be the Bot's. Electron flips a checkbox on click, so a refused click rebuilds the menu with the saved value.
 */
export function settingItems(settings: DesktopSettings, handlers: Pick<TrayHandlers, 'onToggle' | 'pilot'>, rebuild: () => void): MenuItemConstructorOptions[] {
  return TOGGLES.map(([key, label]) => ({
    label,
    type: 'checkbox' as const,
    checked: settings[key],
    click: (item: Electron.MenuItem) => {
      if (handlers.pilot.kind() === 'idle') handlers.onToggle(key, item.checked);
      else rebuild();
    },
  }));
}

export function createTray(iconPath: string, handlers: TrayHandlers, initial: TrayState): DesktopTray {
  const tray = new Tray(nativeImage.createFromPath(iconPath).resize({ width: 22, height: 22 }));
  tray.setToolTip('EzraBot');
  tray.on('click', () => handlers.onOpen());

  let shown = initial;
  function update(state: TrayState): void {
    shown = state;
    const { status, settings, share, mode, pilot } = state;
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Ouvrir EzraBot', click: () => handlers.onOpen() },
      { label: statusLabel(status), enabled: false },
      { type: 'separator' },
      ...shareMenuItems(share, handlers.share),
      { type: 'separator' },
      ...widgetMenuItems(mode, handlers.widget),
      ...pilotMenuItems(pilot, handlers.pilot),
      { type: 'separator' },
      ...settingItems(settings, handlers, () => update(shown)),
      { type: 'separator' },
      { label: 'Ouvrir le dossier des journaux', click: () => handlers.onOpenLogs() },
      { label: 'Quitter EzraBot', click: () => handlers.onQuit() },
    ]));
  }

  update(initial);
  return {
    update,
    destroy() {
      if (!tray.isDestroyed()) tray.destroy();
    },
  };
}
