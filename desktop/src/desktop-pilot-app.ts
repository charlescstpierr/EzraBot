import { dialog, Menu, powerMonitor, type MenuItemConstructorOptions } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createDesktopPilot, pilotEndedMessage, pilotUnsupported, type DesktopPilot, type PilotKind } from './desktop-pilot';
import { createDesktopShare, shareMenuItems } from './desktop-share';
import { spawnPilotHelper } from './pilot-helper';
import { openPilotIndicator } from './pilot-indicator';
import { pilotState, servePilotLink, type PilotLink } from './pilot-link';
import type { WindowShare } from './window-share';

const PYTHON = '/usr/bin/python3';
/** The helper runs on the system Python, isolated (-I): a virtual environment on PATH has no GObject bindings. */
const SCRIPT = join(__dirname, '../../helper/desktop-pilot.py');

export type DesktopToolsOptions = {
  icon: string;
  env: NodeJS.ProcessEnv;
  headless: boolean;
  log: (event: Record<string, unknown>) => void;
  /** The server's private channel, when it already runs. */
  link: PilotLink | null;
  /** The share or the pilot changed: the tray shows it. */
  onChange: () => void;
};

/** Window sharing and « Agir sur mon bureau », with the window's menu bar and the pilot's link to the server. */
export type DesktopTools = {
  share: WindowShare;
  pilot: DesktopPilot;
  /** The server's channel, or null once it is gone. Without the server, no gesture has a right to act or a receipt: the Bot stops. */
  attach(link: PilotLink | null): void;
  dispose(): Promise<void>;
};

/** In the window's menu bar and the tray. Starting always goes through GNOME's dialog. */
export function pilotMenuItems(kind: PilotKind, pilot: Pick<DesktopPilot, 'start' | 'stop'>): MenuItemConstructorOptions[] {
  return [
    { label: 'Agir sur &mon bureau…', enabled: kind === 'idle', click: () => pilot.start() },
    { label: 'Arrêter le &Bot', accelerator: 'Ctrl+Alt+B', enabled: kind === 'consenting' || kind === 'acting', click: () => pilot.stop('user') },
  ];
}

function createDesktopPilotApp(options: DesktopToolsOptions, onChange: () => void, link: () => PilotLink | null): DesktopPilot {
  const pilot = createDesktopPilot({
    unsupported: () => {
      if (options.headless) return 'no-indicator';
      return pilotUnsupported(process.platform, options.env) ?? (existsSync(PYTHON) && existsSync(SCRIPT) ? null : 'missing-dependency');
    },
    openIndicator: events => openPilotIndicator(options.icon, events),
    spawnHelper: callbacks => spawnPilotHelper({ file: PYTHON, args: ['-I', SCRIPT] }, options.env, callbacks),
    onChange: (_kind, session) => {
      onChange();
      link()?.send(pilotState(session));
    },
    onEnded: reason => {
      const message = pilotEndedMessage(reason);
      if (message) void dialog.showMessageBox({ type: 'info', title: 'EzraBot', message: 'Le Bot a cessé d’agir sur le bureau', detail: message });
    },
    log: options.log,
  });
  powerMonitor.on('lock-screen', () => pilot.stop('locked'));
  powerMonitor.on('suspend', () => pilot.stop('suspend'));
  return pilot;
}

export function createDesktopTools(options: DesktopToolsOptions): DesktopTools {
  let link: PilotLink | null = null;
  let detach: (() => void) | null = null;
  let share: WindowShare | null = null;
  let pilot: DesktopPilot | null = null;
  // Without AppIndicator, GNOME shows no tray icon: the window's menu bar always offers both.
  const changed = () => {
    if (share && pilot) {
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { label: '&Partage', submenu: shareMenuItems(share.kind(), share) },
        { label: 'B&ureau', submenu: pilotMenuItems(pilot.kind(), pilot) },
      ]));
    }
    options.onChange();
  };
  share = createDesktopShare({ ...options, onChange: changed });
  pilot = createDesktopPilotApp(options, changed, () => link);
  changed();
  const tools: DesktopTools = {
    share, pilot,
    attach(next) {
      detach?.();
      link = next;
      detach = next ? servePilotLink(tools.pilot, next, options.log) : null;
      if (!next) tools.pilot.stop('server-lost');
    },
    async dispose() {
      await tools.pilot.dispose();
      await tools.share.dispose();
      detach?.();
      detach = null;
      link = null;
    },
  };
  tools.attach(options.link);
  return tools;
}
