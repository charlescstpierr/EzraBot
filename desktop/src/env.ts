import { accessSync, chmodSync, constants, lstatSync, mkdirSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export const DEFAULT_PORT = 4318;

export class DesktopConfigError extends Error {}

/**
 * Where the application keeps its data. `MINO_DATA_DIR` is ignored on purpose: a development shell
 * can export it towards a personal database that the desktop application must never open.
 */
export function dataRoot(session: NodeJS.ProcessEnv, home: string): string {
  const explicit = session.EZRABOT_DESKTOP_DATA_DIR;
  if (explicit) {
    if (!isAbsolute(explicit)) throw new DesktopConfigError('EZRABOT_DESKTOP_DATA_DIR doit être un chemin absolu.');
    return resolve(explicit);
  }
  const xdg = session.XDG_DATA_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, '.local/share'), 'ezrabot');
}

/** `compileCache` holds Node's compiled server code, reused on the next launch. `logs` holds the rotating desktop and server log. */
export type DataLayout = { root: string; server: string; profile: string; compileCache: string; logs: string };

export function dataLayout(root: string): DataLayout {
  return { root, server: join(root, 'server'), profile: join(root, 'profile'), compileCache: join(root, 'compile-cache'), logs: join(root, 'logs') };
}

/** `EZRABOT_DESKTOP_BACKGROUND=0` turns off the tray: closing the window quits, as before. */
export function backgroundAllowed(session: NodeJS.ProcessEnv): boolean {
  return session.EZRABOT_DESKTOP_BACKGROUND !== '0';
}

export function xdgConfigHome(session: NodeJS.ProcessEnv, home: string): string {
  const xdg = session.XDG_CONFIG_HOME;
  return xdg && isAbsolute(xdg) ? xdg : join(home, '.config');
}

export function desktopPort(session: NodeJS.ProcessEnv): number {
  const raw = session.EZRABOT_DESKTOP_PORT;
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port < 1024 || port > 65535) throw new DesktopConfigError('EZRABOT_DESKTOP_PORT doit être un numéro de port entre 1024 et 65535.');
  return port;
}

/** A menu launch often gets a shorter PATH than a terminal: the usual user install folders are searched too. */
export function searchDirs(session: NodeJS.ProcessEnv, home: string): string[] {
  const fromPath = (session.PATH ?? '').split(delimiter).filter(dir => isAbsolute(dir));
  const user = ['.local/bin', 'bin', '.npm-global/bin', '.bun/bin', '.volta/bin'].map(dir => join(home, dir));
  return [...new Set([...fromPath, ...user, '/usr/local/bin', '/usr/bin'])];
}

export function findExecutable(name: string, dirs: readonly string[]): string | null {
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

export type Engines = { codex: string | null; claude: string | null };

export function findEngines(session: NodeJS.ProcessEnv, home: string): Engines {
  const dirs = searchDirs(session, home);
  return { codex: findExecutable('codex', dirs), claude: findExecutable('claude', dirs) };
}

export const ENGINES_NOTICE = 'Ni Codex ni Claude n’a été trouvé. EzraBot s’ouvre, mais les bots ne peuvent pas encore répondre. '
  + 'Deux choix : installez la commande « codex » (ou « claude ») et connectez-vous, puis relancez EzraBot ; '
  + 'ou ouvrez Préférences → Gouvernance → Fournisseurs IA et ajoutez une clé OpenAI, Anthropic ou Gemini, '
  + 'ou l’adresse d’Ollama ou de vLLM sur cet ordinateur. Aucun redémarrage n’est nécessaire.';

const API_ENGINES = new Set(['openai', 'anthropic', 'gemini', 'local', 'xai', 'compatible']);

/**
 * True when neither Codex nor Claude is installed and the running server answers with no AI provider configured
 * (`/api/diagnostics`). A key file the keyring could not open restores nothing, so it does not count.
 */
export function shouldWarnMissingEngines(engines: Engines, diagnostics: unknown): boolean {
  if (engines.codex || engines.claude) return false;
  const providers = diagnostics !== null && typeof diagnostics === 'object' ? (diagnostics as { providers?: unknown }).providers : undefined;
  if (!Array.isArray(providers)) return true;
  return !providers.some(entry => entry !== null && typeof entry === 'object'
    && API_ENGINES.has(String((entry as { engine?: unknown }).engine)) && (entry as { configured?: unknown }).configured === true);
}

/**
 * The server environment is built from a short list, never copied whole: a desktop session can carry
 * provider keys, budgets, a phone or an event setting meant for the command-line server.
 */
const SESSION = new Set([
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ',
  'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'TMPDIR',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'MINO_PODMAN_BIN',
]);

export function preparePrivateDir(parent: string, child: string): string | undefined {
  let parentStat;
  try {
    parentStat = lstatSync(parent);
  } catch {
    return undefined;
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) return undefined;
  if ((parentStat.mode & 0o777) !== 0o700) chmodSync(parent, 0o700);
  try {
    const childStat = lstatSync(child);
    if (childStat.isSymbolicLink() || !childStat.isDirectory()) return undefined;
    if ((childStat.mode & 0o777) !== 0o700) chmodSync(child, 0o700);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) return undefined;
    mkdirSync(child, { mode: 0o700 });
    chmodSync(child, 0o700);
  }
  return child;
}

export type ServerLaunch = { dataDir: string; port: number; engines: Engines; searchPath: readonly string[]; compileCache?: string };

export function serverEnvironment(session: NodeJS.ProcessEnv, launch: ServerLaunch): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(session)) {
    if (value !== undefined && (SESSION.has(name) || name.startsWith('LC_'))) env[name] = value;
  }
  const { codex, claude } = launch.engines;
  return {
    ...env,
    PATH: launch.searchPath.join(delimiter),
    ELECTRON_RUN_AS_NODE: '1',
    MINO_PORT: String(launch.port),
    MINO_DATA_DIR: launch.dataDir,
    ...(launch.compileCache ? { NODE_COMPILE_CACHE: launch.compileCache } : {}),
    ...(codex ? { MINO_CODEX_BIN: codex } : {}),
    ...(claude ? { MINO_CLAUDE_BIN: claude } : {}),
    ...(!codex && claude ? { MINO_CHAT_ENGINE: 'claude' } : {}),
  };
}
