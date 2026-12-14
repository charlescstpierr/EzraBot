/**
 * Where the updater runs and what it touches on Ubuntu: dpkg for the installed version and the package's
 * control fields, xdg-open for the system installer. Nothing here runs with privileges; Ubuntu's installer
 * asks for them itself.
 */
import { execFile, spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import type { KeyObject } from 'node:crypto';
import { loadPublicKey } from './update-release';
import { GITHUB_FEED, type DebControl, type UpdateFeed } from './updater';

type UpdateTools = { dpkgQuery: string; dpkgDeb: string; xdgOpen: string };

type UpdateSupport =
  | { enabled: true; feed: UpdateFeed; publicKey: KeyObject; tools: UpdateTools }
  | { enabled: false; reason: string };

export type SupportInput = {
  isPackaged: boolean;
  platform: string;
  arch: string;
  env: NodeJS.ProcessEnv;
  /** The public key the package carries, written at packaging time. */
  packagedKeyFile: string;
  /** The running executable, and where dpkg installs it: an extracted copy elsewhere gets no updates. */
  execPath: string;
  installedExecutable: string;
};

/** Only a loopback origin may stand in for GitHub, so a test feed never reaches the network. */
function loopbackFeed(raw: string): UpdateFeed | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.origin !== raw.replace(/\/$/, '')) return null;
    return { api: url.origin, downloads: url.origin };
  } catch {
    return null;
  }
}

/**
 * The package carries its key: a key from the environment counts only in development. The feed may be
 * a loopback stand-in in both cases; the pinned key still decides what installs.
 */
export function updateSupport(input: SupportInput): UpdateSupport {
  if (input.platform !== 'linux' || input.arch !== 'x64') return { enabled: false, reason: 'platform' };
  if (input.isPackaged && !isInstalledCopy(input.execPath, input.installedExecutable)) return { enabled: false, reason: 'not-installed-copy' };
  const keyFile = input.isPackaged ? input.packagedKeyFile : input.env.EZRABOT_UPDATE_PUBLIC_KEY_FILE;
  if (!keyFile) return { enabled: false, reason: input.isPackaged ? 'no-key' : 'development' };
  let publicKey: KeyObject;
  try {
    publicKey = loadPublicKey(readFileSync(keyFile, 'utf8'));
  } catch {
    return { enabled: false, reason: 'no-key' };
  }
  const override = input.env.EZRABOT_UPDATE_FEED;
  const feed = override ? loopbackFeed(override) : GITHUB_FEED;
  if (!feed) return { enabled: false, reason: 'feed' };
  // The package calls the system tools by full path; development finds them on PATH, so a test can stand in for them.
  const tools = input.isPackaged
    ? { dpkgQuery: '/usr/bin/dpkg-query', dpkgDeb: '/usr/bin/dpkg-deb', xdgOpen: '/usr/bin/xdg-open' }
    : { dpkgQuery: 'dpkg-query', dpkgDeb: 'dpkg-deb', xdgOpen: 'xdg-open' };
  return { enabled: true, feed, publicKey, tools };
}

function isInstalledCopy(execPath: string, installed: string): boolean {
  try {
    return realpathSync(execPath) === realpathSync(installed);
  } catch {
    return false;
  }
}

/** The `ezrabot` version dpkg reports as fully installed, or null. */
export function installedVersion(dpkgQuery: string): Promise<string | null> {
  return new Promise(resolve => {
    execFile(dpkgQuery, ['-W', '-f=${db:Status-Abbrev}${Version}', 'ezrabot'], { timeout: 10_000, encoding: 'utf8' }, (error, stdout) => {
      const match = /^ii\s+(\S+)$/.exec(stdout.trim());
      resolve(!error && match ? match[1]! : null);
    });
  });
}

const CONTROL_LINE = /^(Package|Version|Architecture): (\S+)$/;

/** The control fields dpkg-deb reads in `file`. Throws when it cannot read all three. */
export function debControl(dpkgDeb: string, file: string): Promise<DebControl> {
  return new Promise((resolve, reject) => {
    execFile(dpkgDeb, ['--field', file, 'Package', 'Version', 'Architecture'], { timeout: 10_000, maxBuffer: 4096, encoding: 'utf8' }, (error, stdout) => {
      if (error) return reject(error);
      const fields = new Map<string, string>();
      for (const line of stdout.trimEnd().split('\n')) {
        const match = CONTROL_LINE.exec(line);
        if (!match || fields.has(match[1]!)) return reject(new Error(`dpkg-deb: ${JSON.stringify(stdout.slice(0, 200))}`));
        fields.set(match[1]!, match[2]!);
      }
      const [name, version, architecture] = [fields.get('Package'), fields.get('Version'), fields.get('Architecture')];
      if (!name || !version || !architecture) return reject(new Error(`dpkg-deb: ${JSON.stringify(stdout.slice(0, 200))}`));
      resolve({ package: name, version, architecture });
    });
  });
}

/** Hands the package to the desktop's handler for .deb files: on Ubuntu, App Center asks for the password. */
export function openInstaller(xdgOpen: string, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(xdgOpen, [file], { stdio: 'ignore' });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('xdg-open timeout'));
    }, 30_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`xdg-open exit ${code}`));
    });
  });
}
