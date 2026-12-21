import { dialog, nativeTheme, powerMonitor, type MenuItemConstructorOptions } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { openSharePreview, STAGE } from './share-preview';
import { spawnShareHelper } from './share-helper';
import { createWindowShare, endedMessage, shareUnsupported, type ShareKind, type StopReason, type WindowShare } from './window-share';

const PYTHON = '/usr/bin/python3';

export type DesktopShareOptions = {
  icon: string;
  env: NodeJS.ProcessEnv;
  headless: boolean;
  log: (event: Record<string, unknown>) => void;
  onChange: (kind: ShareKind) => void;
};

/** The helper runs on the system Python, isolated (-I): a virtual environment on PATH has no GStreamer bindings. */
const SCRIPT = join(__dirname, '../../helper/window-share.py');

/** Also in the window's menu bar: without AppIndicator, GNOME shows no tray icon. */
export function shareMenuItems(kind: ShareKind, share: Pick<WindowShare, 'start' | 'stop'>): MenuItemConstructorOptions[] {
  return [
    { label: '&Partager une fenêtre avec Ezra', accelerator: 'Ctrl+Alt+P', enabled: kind === 'idle', click: () => share.start() },
    { label: '&Arrêter le partage', accelerator: 'Ctrl+Alt+A', enabled: kind === 'selecting' || kind === 'previewing', click: () => share.stop('user') },
  ];
}

/** Why sharing cannot start here, or null. The widget hides its share button when it cannot. */
export function shareUnavailable(headless: boolean, env: NodeJS.ProcessEnv): StopReason | null {
  if (headless) return 'no-preview';
  return shareUnsupported(process.platform, env) ?? (existsSync(PYTHON) && existsSync(SCRIPT) ? null : 'missing-dependency');
}

/** The application menu is main's: it holds « Partage » and « Mode bureau » and follows `onChange`. */
export function createDesktopShare(options: DesktopShareOptions): WindowShare {
  const share: WindowShare = createWindowShare({
    unsupported: () => shareUnavailable(options.headless, options.env),
    openPreview: events => openSharePreview(options.icon, events),
    spawnHelper: callbacks =>
      spawnShareHelper({ file: PYTHON, args: ['-I', SCRIPT, nativeTheme.shouldUseDarkColors ? STAGE.dark : STAGE.light] }, options.env, callbacks),
    onChange: options.onChange,
    onEnded: reason => {
      const message = endedMessage(reason);
      if (message) void dialog.showMessageBox({ type: 'info', title: 'EzraBot', message: 'Partage de fenêtre arrêté', detail: message });
    },
    log: options.log,
  });
  powerMonitor.on('lock-screen', () => share.stop('locked'));
  powerMonitor.on('suspend', () => share.stop('suspend'));
  return share;
}
