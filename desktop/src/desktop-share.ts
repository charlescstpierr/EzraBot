import { dialog, Menu, powerMonitor, type MenuItemConstructorOptions } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { openSharePreview } from './share-preview';
import { spawnShareHelper, type HelperCommand } from './share-helper';
import { createWindowShare, endedMessage, IDLE_LIMIT_S, shareUnsupported, type ShareKind, type WindowShare } from './window-share';

const PYTHON = '/usr/bin/python3';

export type DesktopShareOptions = {
  icon: string;
  env: NodeJS.ProcessEnv;
  /** Ozone headless has no window to show the preview in. */
  headless: boolean;
  log: (event: Record<string, unknown>) => void;
  onChange: (kind: ShareKind) => void;
};

/** The helper runs on the system Python, isolated (-I): a virtual environment on PATH has no GStreamer bindings. */
const SCRIPT = join(__dirname, '../../helper/window-share.py');
const HELPER: HelperCommand = { file: PYTHON, args: ['-I', SCRIPT] };

/** The two menu entries, in the tray menu and in the window's menu bar (Alt), which works without AppIndicator. */
export function shareMenuItems(kind: ShareKind, share: Pick<WindowShare, 'start' | 'stop'>): MenuItemConstructorOptions[] {
  return [
    { label: 'Partager une fenêtre avec Ezra', enabled: kind === 'idle', click: () => share.start() },
    { label: 'Arrêter le partage', enabled: kind === 'selecting' || kind === 'previewing', click: () => share.stop('user') },
  ];
}

export function createDesktopShare(options: DesktopShareOptions): WindowShare {
  const share: WindowShare = createWindowShare({
    unsupported: () => {
      if (options.headless) return 'no-preview';
      return shareUnsupported(process.platform, options.env) ?? (existsSync(PYTHON) && existsSync(SCRIPT) ? null : 'missing-dependency');
    },
    openPreview: onStop => openSharePreview(options.icon, onStop),
    spawnHelper: callbacks => spawnShareHelper(HELPER, options.env, callbacks),
    idleState: () => powerMonitor.getSystemIdleState(IDLE_LIMIT_S),
    onChange: kind => {
      setMenu(kind);
      options.onChange(kind);
    },
    onEnded: reason => {
      const message = endedMessage(reason);
      if (message) void dialog.showMessageBox({ type: 'info', title: 'EzraBot', message: 'Partage de fenêtre arrêté', detail: message });
    },
    log: options.log,
  });
  function setMenu(kind: ShareKind): void {
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: 'Partage', submenu: shareMenuItems(kind, share) }]));
  }
  setMenu('idle');
  powerMonitor.on('lock-screen', () => share.stop('locked'));
  powerMonitor.on('suspend', () => share.stop('suspend'));
  return share;
}
