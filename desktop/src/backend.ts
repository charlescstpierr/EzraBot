import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';

export type BackendFailure = 'missing_server' | 'port_busy' | 'locked' | 'crashed' | 'timeout';

export class BackendError extends Error {
  constructor(readonly code: BackendFailure, message: string, readonly detail = '') {
    super(message);
  }
}

export type BackendOptions = {
  /** A Node-capable runtime: Electron's own binary, run with ELECTRON_RUN_AS_NODE=1 in `env`. */
  runtime: string;
  serverEntry: string;
  /** Loaded with `--require` before the server: see server-guard.ts. */
  guard: string;
  env: Record<string, string>;
  port: number;
  dataDir: string;
  readyTimeoutMs?: number;
  stopTimeoutMs?: number;
};

export type Backend = {
  url: string;
  port: number;
  dataDir: string;
  pid: number;
  /** Resolves with the exit code once the server is gone, whoever stopped it. */
  exited: Promise<number | null>;
  /** Work the server is running now, as reported by `/api/diagnostics`. */
  activeWork(): Promise<number>;
  /** True when the server announced its orderly `stopped` event before it exited. */
  stop(): Promise<boolean>;
};

/**
 * Every process of the server tree inherits this variable, including engines started in their own
 * process group. It names the data folder, so a census finds this tree and nothing else.
 */
export const MARKER = 'EZRABOT_DESKTOP_SERVER';
const STDERR_TAIL = 4000;

export async function startBackend(options: BackendOptions): Promise<Backend> {
  for (const file of [options.serverEntry, options.guard]) {
    if (!existsSync(file)) throw new BackendError('missing_server', 'Le serveur d’EzraBot est introuvable dans l’installation. Réinstallez l’application.', file);
  }
  const stopTimeout = options.stopTimeoutMs ?? 15_000;
  await sweep(options.dataDir, stopTimeout);
  if (!(await portFree(options.port))) throw portBusy(options.port);

  const child = spawn(options.runtime, ['--require', options.guard, options.serverEntry], {
    env: { ...options.env, [MARKER]: options.dataDir },
    cwd: options.dataDir,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  });
  const pid = child.pid;
  if (pid === undefined) throw new BackendError('crashed', 'Le serveur d’EzraBot n’a pas pu être lancé.', options.runtime);

  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-STDERR_TAIL); });

  let stoppedCleanly = false;
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));

  const ready = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new BackendError('timeout',
      'Le serveur d’EzraBot ne répond pas. Réessayez ; si le problème continue, redémarrez l’ordinateur.', stderr)), options.readyTimeoutMs ?? 30_000);
    createInterface({ input: child.stdout! }).on('line', line => {
      const event = parseEvent(line);
      if (event?.event === 'ready' && typeof event.url === 'string') {
        clearTimeout(timer);
        resolve(event.url);
      }
      if (event?.event === 'stopped') stoppedCleanly = true;
    });
    void exited.then(code => {
      clearTimeout(timer);
      reject(exitFailure(code, stderr, options.port));
    });
  });

  const terminate = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    if (await within(exited, stopTimeout) === 'late') killGroup(pid);
    await exited;
    await sweep(options.dataDir, 0);
  };

  let url: string;
  try {
    url = await ready;
  } catch (error) {
    await terminate();
    throw error;
  }
  if (url !== `http://127.0.0.1:${options.port}`) {
    await terminate();
    throw new BackendError('crashed', 'Le serveur d’EzraBot a annoncé une adresse inattendue.', url);
  }

  let stopping: Promise<boolean> | null = null;
  return {
    url, port: options.port, dataDir: options.dataDir, pid, exited,
    async activeWork() {
      const reply = await fetch(`${url}/api/diagnostics`, { signal: AbortSignal.timeout(3000) });
      const body = await reply.json() as { activeWorkIds?: unknown };
      return Array.isArray(body.activeWorkIds) ? body.activeWorkIds.length : 0;
    },
    stop() {
      stopping ??= terminate().then(() => stoppedCleanly);
      return stopping;
    },
  };
}

function parseEvent(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function portBusy(port: number): BackendError {
  return new BackendError('port_busy', `Le port ${port} est déjà utilisé par un autre programme. `
    + 'Fermez ce programme, ou lancez EzraBot avec EZRABOT_DESKTOP_PORT réglé sur un autre port.');
}

function exitFailure(code: number | null, stderr: string, port: number): BackendError {
  if (/EADDRINUSE/.test(stderr)) return portBusy(port);
  if (/Une autre instance de Mino utilise déjà/.test(stderr)) {
    return new BackendError('locked', 'Les données d’EzraBot sont déjà ouvertes par un autre serveur. Fermez-le, puis réessayez.', stderr);
  }
  return new BackendError('crashed', `Le serveur d’EzraBot s’est arrêté au démarrage (code ${code ?? 'signal'}).`, stderr);
}

function portFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

function within<T>(promise: Promise<T>, ms: number): Promise<T | 'late'> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // ESRCH: the group is already empty.
  }
}

/** Live processes of this user that carry the marker for `dataDir`. Zombies are left to their parent. */
export function census(dataDir: string): number[] {
  const needle = `\0${MARKER}=${dataDir}\0`;
  const found: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (!`\0${readFileSync(`/proc/${name}/environ`, 'latin1')}`.includes(needle)) continue;
      const stat = readFileSync(`/proc/${name}/stat`, 'latin1');
      if (stat[stat.lastIndexOf(')') + 2] !== 'Z') found.push(Number(name));
    } catch {
      continue;
    }
  }
  return found;
}

/**
 * Stops what is left of a server tree for `dataDir`: a server whose desktop process died before it,
 * or an engine that outlived its server. SIGTERM first when there is time, then SIGKILL.
 */
async function sweep(dataDir: string, graceMs: number): Promise<void> {
  let left = census(dataDir);
  if (left.length === 0) return;
  if (graceMs > 0) {
    signal(left, 'SIGTERM');
    const deadline = Date.now() + graceMs;
    while ((left = census(dataDir)).length > 0 && Date.now() < deadline) await pause(100);
  }
  for (let round = 0; round < 50 && left.length > 0; round++) {
    signal(left, 'SIGKILL');
    await pause(50);
    left = census(dataDir);
  }
}

function signal(pids: readonly number[], name: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, name);
    } catch {
      continue;
    }
  }
}

function pause(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
