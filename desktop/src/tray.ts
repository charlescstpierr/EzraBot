import { Menu, nativeImage, Tray } from 'electron';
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
  pilot: Pick<DesktopPilot, 'start' | 'stop'>;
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

export function createTray(iconPath: string, handlers: TrayHandlers, initial: TrayState): DesktopTray {
  const tray = new Tray(nativeImage.createFromPath(iconPath).resize({ width: 22, height: 22 }));
  tray.setToolTip('EzraBot');
  tray.on('click', () => handlers.onOpen());

  function update({ status, settings, share, mode, pilot }: TrayState): void {
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Ouvrir EzraBot', click: () => handlers.onOpen() },
      { label: statusLabel(status), enabled: false },
      { type: 'separator' },
      ...shareMenuItems(share, handlers.share),
      { type: 'separator' },
      ...widgetMenuItems(mode, handlers.widget),
      ...pilotMenuItems(pilot, handlers.pilot),
      { type: 'separator' },
      ...TOGGLES.map(([key, label]) => ({
        label,
        type: 'checkbox' as const,
        checked: settings[key],
        click: (item: Electron.MenuItem) => handlers.onToggle(key, item.checked),
      })),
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
