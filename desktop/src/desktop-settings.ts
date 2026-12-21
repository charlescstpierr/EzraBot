import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** The same shape as `DesktopSettingsSchema` in server/src/integrations-config-protocol.ts. */
export type DesktopSettings = { keepInBackground: boolean; notifications: boolean; startAtLogin: boolean; localDictation: boolean };
export type DesktopSettingsPatch = Partial<DesktopSettings>;

export type DesktopSettingsView = { settings: DesktopSettings; logsDir: string };

/** What the server may ask of the desktop app: the shape `server/src/desktop-bridge.ts` expects back. */
export type DesktopControl = {
  getSettings(): DesktopSettingsView;
  /** Throws when the settings cannot be saved; the message reaches the page. */
  updateSettings(patch: DesktopSettingsPatch): DesktopSettingsView;
  openLogs(): boolean | Promise<boolean>;
};

/** `localDictation`: the person's consent to the widget's dictation (docs/desktop.md#dictée-locale-dans-le-widget). Off until they turn it on. */
export const DEFAULT_SETTINGS: Readonly<DesktopSettings> = Object.freeze({
  keepInBackground: true, notifications: true, startAtLogin: false, localDictation: false,
});
const KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof DesktopSettings)[];
export const SETTINGS_FILE = 'desktop-settings.json';
const MAX_BYTES = 4096;

export const settingsPath = (root: string): string => join(root, SETTINGS_FILE);

const isKey = (key: string): key is keyof DesktopSettings => (KEYS as string[]).includes(key);

/** A patch from the server. An `undefined` value is left out; an unknown key or a non-boolean value refuses the whole patch. */
export function parseSettingsPatch(raw: unknown): { ok: true; patch: DesktopSettingsPatch } | { ok: false; message: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'Réglages du bureau invalides.' };
  const patch: DesktopSettingsPatch = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (!isKey(key)) return { ok: false, message: `Réglage du bureau inconnu : ${key.slice(0, 40)}.` };
    if (typeof value !== 'boolean') return { ok: false, message: `Le réglage ${key} doit être vrai ou faux.` };
    patch[key] = value;
  }
  return { ok: true, patch };
}

/** A file saved before the dictation existed has no consent: it reads as off, and the other settings stay. */
function parseSettings(raw: unknown): DesktopSettings | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record: Record<string, unknown> = { localDictation: false, ...(raw as Record<string, unknown>) };
  if (Object.keys(record).length !== KEYS.length || !KEYS.every(key => typeof record[key] === 'boolean')) return null;
  return {
    keepInBackground: record.keepInBackground as boolean, notifications: record.notifications as boolean, startAtLogin: record.startAtLogin as boolean,
    localDictation: record.localDictation as boolean,
  };
}

/** The saved settings, or the defaults when the file is missing, a link, too large or not exactly the expected shape. */
export function readSettings(root: string): DesktopSettings {
  let fd: number;
  try {
    fd = openSync(settingsPath(root), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
  try {
    const found = fstatSync(fd);
    if (!found.isFile() || found.size > MAX_BYTES) return { ...DEFAULT_SETTINGS };
    return parseSettings(JSON.parse(readFileSync(fd, 'utf8'))) ?? { ...DEFAULT_SETTINGS };
  } catch {
    return { ...DEFAULT_SETTINGS };
  } finally {
    closeSync(fd);
  }
}

export function writeSettings(root: string, settings: DesktopSettings): void {
  writePrivateFile(settingsPath(root), `${JSON.stringify(settings, null, 2)}\n`);
}

/** Temporary file opened exclusively without following links, mode 0600, synced, then renamed over `path`. */
function writePrivateFile(path: string, text: string): void {
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(8).toString('hex')}.tmp`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {}
    throw error;
  }
}

export const autostartPath = (configHome: string): string => join(configHome, 'autostart', 'ezrabot.desktop');

/**
 * One argument of a desktop entry `Exec` key: quoted when it holds a reserved character, with the
 * quoting escapes and then the string escapes of the Desktop Entry Specification. `%` is doubled.
 */
export function execArg(arg: string): string {
  if (/[\n\r\t]/.test(arg)) throw new RangeError('Chemin de lancement invalide.');
  const literal = arg.replaceAll('%', '%%');
  if (/^[\w/.+,:@=%-]+$/.test(literal)) return literal;
  return `"${literal.replace(/["`$\\]/g, '\\$&').replaceAll('\\', '\\\\')}"`;
}

/** Writes or removes the XDG autostart entry. Calling it twice with the same arguments changes nothing. */
export function syncAutostart(enabled: boolean, configHome: string, execCommand: string): void {
  const path = autostartPath(configHome);
  if (!enabled) {
    rmSync(path, { force: true });
    return;
  }
  const entry = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=EzraBot',
    'Comment=Garde EzraBot prêt dans la zone de notification',
    `Exec=${execCommand} --hidden`,
    'Icon=ezrabot',
    'Terminal=false',
    'StartupNotify=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
  try {
    if (readFileSync(path, 'utf8') === entry) return;
  } catch {
    // Missing or unreadable: written below.
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writePrivateFile(path, entry);
}

const DESKTOP_UNAVAILABLE = 'L’application de bureau ne gère pas ces réglages.';

/** Answers `desktop:*` requests with the replies `server/src/desktop-bridge.ts` parses. */
export async function serveDesktop(
  control: DesktopControl | undefined, msg: Record<string, unknown>, id: string, reply: (message: Record<string, unknown>) => void,
): Promise<void> {
  const settingsReply = (view: DesktopSettingsView) => reply({ type: 'desktop:settings', id, ok: true, settings: view.settings, logsDir: view.logsDir });
  const refuse = (type: 'desktop:settings' | 'desktop:ack', message: string) => reply({ type, id, ok: false, message });
  const replyType = msg.type === 'desktop:logs:open' ? 'desktop:ack' : 'desktop:settings';
  if (!control) return refuse(replyType, DESKTOP_UNAVAILABLE);
  try {
    if (msg.type === 'desktop:settings:get') return settingsReply(control.getSettings());
    if (msg.type === 'desktop:settings:set') {
      const parsed = parseSettingsPatch(msg.patch);
      return parsed.ok ? settingsReply(control.updateSettings(parsed.patch)) : refuse(replyType, parsed.message);
    }
    if (msg.type === 'desktop:logs:open') {
      return await control.openLogs() ? reply({ type: 'desktop:ack', id, ok: true }) : refuse(replyType, 'Le dossier des journaux n’a pas pu être ouvert.');
    }
    refuse('desktop:ack', 'Demande inconnue de l’application de bureau.');
  } catch (error) {
    refuse(replyType, error instanceof Error && error.message ? error.message : 'L’application de bureau a refusé la demande.');
  }
}
