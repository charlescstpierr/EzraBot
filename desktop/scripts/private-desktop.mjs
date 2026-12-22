// A private stand-in for a GNOME desktop, for the sharing and pilot tests: its own session bus, the fake ScreenCast
// portal or the fake RemoteDesktop portal (fake-pilot-portal.py), and, when asked, its own PipeWire with synthetic windows. Nothing reaches the person's session:
// every process gets a new XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS, WirePlumber runs its `policy`
// profile, which opens no audio, video or Bluetooth device.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Colours the tests look for: the chosen window is green, the private one purple, the still one blue. */
export const DEMO_COLOR = 0xff2e7d32;
export const PRIVATE_COLOR = 0xff8e24aa;
export const STATIC_COLOR = 0xff1565c0;

/** gst-launch arguments of the synthetic windows, one element per argument. */
const source = (pattern, text, name, framerate = '10/1') => [
  '-q', 'videotestsrc', 'is-live=true', ...pattern, '!', `video/x-raw,width=640,height=360,framerate=${framerate}`,
  '!', 'textoverlay', `text=${text}`, 'font-desc=Sans 22', '!', 'videoconvert', '!', 'video/x-raw,format=BGRx', '!', 'pipewiresink', 'mode=provide',
  `stream-properties=p,media.class=Video/Source,node.name=${name}`,
];
const SOURCES = [
  source(['pattern=ball', `background-color=${DEMO_COLOR}`], 'Fenêtre de démonstration', 'ezrabot-demo'),
  source(['pattern=solid-color', `foreground-color=${PRIVATE_COLOR}`], 'PRIVÉ', 'ezrabot-private'),
  // A still GNOME window sends an image only when it changes: one every 2 s here.
  source(['pattern=solid-color', `foreground-color=${STATIC_COLOR}`], 'Fenêtre immobile', 'ezrabot-static', '1/2'),
];

/** Why the private desktop cannot run here, or null. */
export function missingTools({ pipewire }) {
  const tools = ['dbus-daemon', 'python3', ...(pipewire ? ['pipewire', 'wireplumber', 'pw-dump', 'gst-launch-1.0'] : [])];
  const missing = tools.filter(tool => !['/usr/bin', '/bin'].some(dir => existsSync(join(dir, tool))));
  if (missing.length) return `outils absents : ${missing.join(', ')}`;
  const gi = spawnSync('/usr/bin/python3', ['-I', '-c', "import gi; gi.require_version('Gio','2.0'); gi.require_version('Gst','1.0'); from gi.repository import Gio, Gst; from PIL import Image"]);
  return gi.status === 0 ? null : 'python3-gi, python3-pil ou gir1.2-gstreamer-1.0 absent';
}

function waitFor(test, ms, label) {
  const deadline = Date.now() + ms;
  return (async () => {
    while (Date.now() < deadline) {
      const value = test();
      if (value) return value;
      await sleep(50);
    }
    throw new Error(`${label} : pas prêt en ${ms} ms`);
  })();
}

/** Node ids of the synthetic windows, by name. */
function nodes(env) {
  try {
    const dump = JSON.parse(execFileSync('pw-dump', { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    const found = Object.fromEntries(dump.filter(o => o.type?.endsWith('Node')).map(o => [o.info?.props?.['node.name'], o.id]));
    const ids = { demo: found['ezrabot-demo'], private: found['ezrabot-private'], static: found['ezrabot-static'] };
    return Object.values(ids).every(id => id !== undefined) ? ids : null;
  } catch {
    return null;
  }
}

function runtimeDirectory(windows) {
  if (!windows) {
    try {
      return mkdtempSync('/dev/shm/ezshare-');
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT'].includes(error.code)) throw error;
    }
  }
  return mkdtempSync(join(tmpdir(), 'ezshare-'));
}

/**
 * Starts the private desktop. `env` is the environment the share helper (or Electron) gets: private bus,
 * GNOME Wayland identity, private runtime folder. `portal(scenario)` (re)starts the fake portal.
 */
export async function startPrivateDesktop({ pipewire, windows = true }) {
  // A socket path must stay under 108 bytes: keep the runtime folder short.
  const runtime = runtimeDirectory(windows);
  const env = {
    PATH: '/usr/bin:/bin', HOME: join(runtime, 'home'), LANG: 'C.UTF-8', GIO_USE_VFS: 'local',
    XDG_RUNTIME_DIR: runtime, XDG_CONFIG_HOME: join(runtime, 'config'), XDG_STATE_HOME: join(runtime, 'state'),
    XDG_DATA_HOME: join(runtime, 'data'), XDG_CACHE_HOME: join(runtime, 'cache'),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(runtime, 'bus')}`, XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME',
  };
  const children = [];
  const start = (file, args, input = 'ignore') => {
    const child = spawn(file, args, { env, stdio: [input, 'pipe', 'ignore'], detached: true });
    children.push(child);
    return child;
  };
  let ids = null;
  try {
    // No <servicedir>: nothing is started on demand on this bus (gvfs, permission store).
    writeFileSync(join(runtime, 'bus.conf'), `<busconfig><type>session</type><listen>${env.DBUS_SESSION_BUS_ADDRESS}</listen>
<auth>EXTERNAL</auth><policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`);
    start('dbus-daemon', ['--nofork', `--config-file=${join(runtime, 'bus.conf')}`]);
    await waitFor(() => existsSync(join(runtime, 'bus')), 5000, 'bus privé');
    if (pipewire) {
      start('pipewire', []);
      await waitFor(() => existsSync(join(runtime, 'pipewire-0')), 5000, 'PipeWire privé');
      if (!windows) {
        const profile = join(env.XDG_CONFIG_HOME, 'wireplumber', 'wireplumber.conf.d');
        mkdirSync(profile, { recursive: true });
        writeFileSync(join(profile, 'no-stream-state.conf'), 'wireplumber.profiles = { policy = { hooks.stream.state = disabled } }\n');
      }
      start('wireplumber', ['-p', 'policy']);
      if (windows) {
        for (const args of SOURCES) start('gst-launch-1.0', args);
        ids = await waitFor(() => nodes(env), 10_000, 'fenêtres synthétiques');
      }
    }
  } catch (error) {
    await stopAll(runtime, children);
    throw error;
  }
  let portal = null;
  let lines = 0;
  const log = join(runtime, 'portal.jsonl');
  return {
    env, runtime, nodes: ids, log,
    /** The portal calls seen so far. */
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []),
    async portal(scenario) {
      await replace(['fake-portal.py', scenario, log, String((scenario === 'static' ? ids?.static : ids?.demo) ?? 42)]);
    },
    /** (Re)starts the fake RemoteDesktop portal. `act(line)` plays a person or GNOME: `human X Y`, `shortcut`, `gnome-stop`…, and returns the number of this line: the portal logs each action as it takes effect. */
    async pilotPortal(scenario) {
      lines = 0;
      await replace(['fake-pilot-portal.py', scenario, log], 'pipe');
    },
    act(line) {
      portal?.stdin?.write(`${line}\n`);
      return ++lines;
    },
    /** Processes still using this runtime folder: none must outlive stop(). */
    census: () => census(runtime),
    stop: () => stopAll(runtime, children),
  };

  async function replace([script, ...args], input = 'ignore') {
    if (portal && portal.exitCode === null) {
      portal.kill('SIGKILL');
      await new Promise(resolve => portal.once('exit', resolve));
    }
    rmSync(log, { force: true });
    portal = start('/usr/bin/python3', ['-I', '-W', 'ignore::DeprecationWarning', join(here, script), ...args], input);
    let ready = '';
    portal.stdout.on('data', chunk => { ready += chunk; });
    const current = portal;
    const readyMs = script === 'fake-pilot-portal.py' ? 10_000 : 5000;
    await waitFor(() => ready.includes('ready') || current.exitCode !== null, readyMs, 'faux portail');
    if (current.exitCode !== null) throw new Error(`faux portail sorti (${current.exitCode})`);
  }
}

async function stopAll(runtime, children) {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGTERM');
  await waitFor(() => census(runtime).length === 0 || null, 5000, 'arrêt du bureau privé').catch(() => {
    for (const pid of census(runtime)) process.kill(pid, 'SIGKILL');
  });
  rmSync(runtime, { recursive: true, force: true });
}

export function census(runtime) {
  const needle = `\0XDG_RUNTIME_DIR=${runtime}\0`;
  const found = [];
  for (const pid of spawnSync('pgrep', ['-u', String(process.getuid())], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean)) {
    try {
      if (`\0${readFileSync(`/proc/${pid}/environ`, 'latin1')}`.includes(needle)) found.push(Number(pid));
    } catch {
      continue;
    }
  }
  return found;
}
