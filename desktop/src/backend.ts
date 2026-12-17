import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { parseSettingsPatch, type DesktopSettings, type DesktopSettingsPatch } from './desktop-settings';
import { DEFAULT_SLOT, isVaultSlot, type SecretVault, type VaultSlot } from './secret-vault';

export type BackendFailure = 'missing_server' | 'port_busy' | 'locked' | 'crashed' | 'timeout';

export class BackendError extends Error {
  constructor(readonly code: BackendFailure, message: string, readonly detail = '') {
    super(message);
  }
}

export type DesktopSettingsView = { settings: DesktopSettings; logsDir: string };

/** What the server may ask of the desktop app: the shape `server/src/desktop-bridge.ts` expects back. */
export type DesktopControl = {
  getSettings(): DesktopSettingsView;
  /** Throws when the settings cannot be saved; the message reaches the page. */
  updateSettings(patch: DesktopSettingsPatch): DesktopSettingsView;
  openLogs(): boolean | Promise<boolean>;
};

export type BackendOptions = {
  /** A Node-capable runtime: Electron's own binary, run with ELECTRON_RUN_AS_NODE=1 in `env`. */
  runtime: string;
  serverEntry: string;
  /** Loaded with `--require` before the server: see server-guard.ts. */
  guard: string;
  env: Record<string, string>;
  port: number;
  dataDir: string;
  /** Encrypted OS-keyring vault served to the backend over private parent-child IPC. Requests wait until it resolves. */
  vault?: Promise<SecretVault>;
  /** Maximum time a startup vault request may wait for `vault` before restarting once the vault is ready. Defaults below the server's 5 s IPC timeout. */
  vaultGraceMs?: number;
  /** Served on the vault's IPC channel, so it needs `vault` too. */
  desktopControl?: DesktopControl;
  /** Every stdout and stderr line of the server. */
  onServerLog?: (line: string) => void;
  /** Every stdout line of the server that is a JSON object. */
  onServerEvent?: (event: Record<string, unknown>) => void;
  readyTimeoutMs?: number;
  stopTimeoutMs?: number;
};

/** The PC session the server gives on its private IPC channel (`server/src/pc-session.ts`) in this message. */
export type PcSession = { name: string; value: string };
const PC_SESSION_MESSAGE = 'pc-session:open';

export type Backend = {
  url: string;
  port: number;
  /** Set in the window's cookie jar before it opens the page. Never logged, never in a URL or an argument. */
  session: PcSession;
  dataDir: string;
  pid: number;
  /**
   * Resolves with the exit code once the server is gone, whoever stopped it, and once every process
   * left with its marker has been stopped too: an engine in its own group does not outlive a crash.
   */
  exited: Promise<number | null>;
  /** Chat and document work (`/api/diagnostics`) plus queued or running missions (`/api/agents/view`); null when the server does not say. */
  activeWork(): Promise<number | null>;
  /** `/api/diagnostics` as JSON, or null when the server does not answer. */
  diagnostics(): Promise<unknown>;
  /** True when the server announced its orderly `stopped` event before it exited. */
  stop(): Promise<boolean>;
  /** Tells the server, unasked, that a setting changed from the tray. Nothing without the private IPC channel. */
  notifyDesktopSettingsChanged(): void;
};

/**
 * Every process of the server tree inherits this variable, including engines started in their own
 * process group. It names the data folder, so a census finds this tree and nothing else.
 */
export const MARKER = 'EZRABOT_DESKTOP_SERVER';
/** Names one launch, so the reap after a crash cannot reach a newer server of the same folder. */
export const RUN_MARKER = 'EZRABOT_DESKTOP_RUN';
const STDERR_TAIL = 4000;
/** An engine whose server died gets this long to end on SIGTERM before SIGKILL. */
const ORPHAN_GRACE_MS = 2000;
const ACTIVE_MISSIONS = new Set(['queued', 'running']);

export async function startBackend(options: BackendOptions): Promise<Backend> {
  for (const file of [options.serverEntry, options.guard]) {
    if (!existsSync(file)) throw new BackendError('missing_server', 'Le serveur d’EzraBot est introuvable dans l’installation. Réinstallez l’application.', file);
  }
  const stopTimeout = options.stopTimeoutMs ?? 15_000;
  await reapServerTree(options.dataDir, stopTimeout);
  if (!(await portFree(options.port))) throw portBusy(options.port);

  const run = randomUUID();
  const hasVault = Boolean(options.vault);
  const child = spawn(options.runtime, ['--require', options.guard, options.serverEntry], {
    env: {
      ...options.env,
      [MARKER]: options.dataDir,
      [RUN_MARKER]: run,
      ...(hasVault ? { EZRABOT_SECRET_BRIDGE: '1' } : {}),
    },
    cwd: options.dataDir,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'ipc'], // Always IPC: the server gives its PC session there, never on stdout.
  });
  const pid = child.pid;
  if (pid === undefined) throw new BackendError('crashed', 'Le serveur d’EzraBot n’a pas pu être lancé.', options.runtime);
  const vaultGraceMs = options.vaultGraceMs ?? 4_000;
  let resolvedVault: SecretVault | null = null;
  let vaultSettled = false;
  let vaultTimedOut = false;
  let vaultTimer: ReturnType<typeof setTimeout> | null = null;
  let onVaultLate: (() => void) | null = null;
  const clearVaultTimer = () => {
    if (vaultTimer !== null) {
      clearTimeout(vaultTimer);
      vaultTimer = null;
    }
  };
  const opened = options.vault?.then(
    vault => {
      resolvedVault = vault;
      vaultSettled = true;
      clearVaultTimer();
      return vault;
    },
    error => {
      vaultSettled = true;
      clearVaultTimer();
      throw error;
    },
  );
  opened?.catch(() => undefined);

  if (opened) {
    const reply: Reply = message => { if (child.connected) child.send(message); };
    // Concurrent startup `vault:load` requests arrive in one burst: share `vault.available()` within a single microtask turn.
    let tickAvailable: boolean | null = null;
    const checkAvailable = (vault: SecretVault): boolean => {
      if (tickAvailable === null) {
        tickAvailable = vault.available();
        queueMicrotask(() => { tickAvailable = null; });
      }
      return tickAvailable;
    };
    child.on('message', raw => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as Record<string, unknown>;
      const id = typeof msg.id === 'string' ? msg.id : null;
      if (!id) return;
      if (typeof msg.type === 'string' && msg.type.startsWith('desktop:')) {
        void serveDesktop(options.desktopControl, msg, id, reply);
        return;
      }
      if (resolvedVault) {
        serveVault(resolvedVault, msg, id, reply, checkAvailable);
        return;
      }
      if (!vaultSettled && vaultTimer === null) {
        vaultTimer = setTimeout(() => {
          vaultTimer = null;
          if (!vaultSettled) {
            vaultTimedOut = true;
            onVaultLate?.();
          }
        }, vaultGraceMs);
        vaultTimer.unref();
      }
      void opened.then(
        vault => { if (!vaultTimedOut) serveVault(vault, msg, id, reply, checkAvailable); },
        () => undefined,
      );
    });
  }

  const sessionGiven = new Promise<PcSession>(resolve => {
    const listen = (raw: unknown) => {
      const { type, cookie } = (raw ?? {}) as { type?: unknown; cookie?: { name?: unknown; value?: unknown } | null };
      if (type !== PC_SESSION_MESSAGE || typeof cookie?.name !== 'string' || typeof cookie.value !== 'string') return;
      child.off('message', listen);
      resolve({ name: cookie.name, value: cookie.value });
    };
    child.on('message', listen);
  });

  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-STDERR_TAIL); });
  if (options.onServerLog) createInterface({ input: child.stderr! }).on('line', options.onServerLog);

  let stoppedCleanly = false;
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  let stopping: Promise<boolean> | null = null;
  const reaped = exited.then(async code => {
    await reap(`${RUN_MARKER}=${run}`, stopping ? 0 : ORPHAN_GRACE_MS).catch(() => undefined);
    return code;
  });

  const announced = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new BackendError('timeout',
      'Le serveur d’EzraBot ne répond pas. Réessayez ; si le problème continue, redémarrez l’ordinateur.', stderr)), options.readyTimeoutMs ?? 30_000);
    onVaultLate = () => {
      clearTimeout(timer);
      resolve('');
    };
    createInterface({ input: child.stdout! }).on('line', line => {
      options.onServerLog?.(line);
      const event = parseEvent(line);
      if (event) options.onServerEvent?.(event);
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
    await reaped;
  };

  // Ready once the server listens and has given its session: a page opened before would meet the login page.
  const sessionWithin = (ms: number) => new Promise<PcSession>((resolve, reject) => {
    const timer = setTimeout(() => reject(new BackendError('timeout', 'Le serveur d’EzraBot n’a pas ouvert la session de la fenêtre.', stderr)), ms);
    void sessionGiven.then(value => { clearTimeout(timer); resolve(value); });
    void exited.then(code => { clearTimeout(timer); reject(exitFailure(code, stderr, options.port)); });
  });
  let url: string, pcSession: PcSession | null = null;
  try {
    url = await announced;
    if (url) pcSession = await sessionWithin(options.readyTimeoutMs ?? 30_000);
  } catch (error) {
    clearVaultTimer();
    await terminate();
    throw error;
  }
  if (opened && vaultTimedOut) {
    clearVaultTimer();
    await terminate();
    let vault: SecretVault;
    try {
      vault = await opened;
    } catch (error) {
      throw new BackendError('crashed', 'Le coffre de secrets d’EzraBot est indisponible.', String(error));
    }
    return startBackend({ ...options, vault: Promise.resolve(vault) });
  }
  if (url !== `http://127.0.0.1:${options.port}`) {
    clearVaultTimer();
    await terminate();
    throw new BackendError('crashed', 'Le serveur d’EzraBot a annoncé une adresse inattendue.', url);
  }

  const session = pcSession!, cookie = `${session.name}=${session.value}`;
  return {
    url, port: options.port, dataDir: options.dataDir, pid, exited: reaped, session,
    async activeWork() {
      const [diagnostics, agents] = await Promise.all([readJson(`${url}/api/diagnostics`, cookie), readJson(`${url}/api/agents/view`, cookie)]);
      return countActiveWork(diagnostics, agents);
    },
    diagnostics: () => readJson(`${url}/api/diagnostics`, cookie),
    stop() {
      stopping ??= terminate().then(() => stoppedCleanly);
      return stopping;
    },
    notifyDesktopSettingsChanged() {
      if (child.connected) child.send({ type: 'desktop:settings:changed' });
    },
  };
}

/** No slot names the Composio key. An unknown slot is null: it never becomes a file name. */
function parseSlot(value: unknown): VaultSlot | null {
  if (value === undefined) return DEFAULT_SLOT;
  return isVaultSlot(value) ? value : null;
}

type Reply = (message: Record<string, unknown>) => void;

function serveVault(
  vault: SecretVault,
  msg: Record<string, unknown>,
  id: string,
  reply: Reply,
  checkAvailable: (vault: SecretVault) => boolean = target => target.available(),
): void {
  const slot = parseSlot(msg.slot);
  if (msg.type === 'vault:load') {
    if (!slot) return reply({ type: 'vault:loaded', id, persistent: false, key: null });
    try {
      const persistent = checkAvailable(vault);
      const key = persistent ? vault.read(slot) : null;
      reply({ type: 'vault:loaded', id, persistent, key });
    } catch {
      reply({ type: 'vault:loaded', id, persistent: false, key: null });
    }
    return;
  }
  if (msg.type === 'vault:save' && typeof msg.key === 'string') {
    if (!slot) return reply({ type: 'vault:ack', id, ok: false });
    try {
      if (!vault.available()) {
        // Clear any stale encrypted file from an earlier unlocked session so an old key can never reappear on restart.
        vault.remove(slot);
        reply({ type: 'vault:ack', id, ok: true, source: 'session' });
        return;
      }
      vault.save(msg.key, slot);
      reply({ type: 'vault:ack', id, ok: true, source: 'vault' });
    } catch {
      reply({ type: 'vault:ack', id, ok: false });
    }
    return;
  }
  if (msg.type === 'vault:remove') {
    if (!slot) return reply({ type: 'vault:ack', id, ok: false });
    try {
      vault.remove(slot);
      reply({ type: 'vault:ack', id, ok: true });
    } catch {
      reply({ type: 'vault:ack', id, ok: false });
    }
  }
}

const DESKTOP_UNAVAILABLE = 'L’application de bureau ne gère pas ces réglages.';

/** Answers `desktop:*` requests with the replies `server/src/desktop-bridge.ts` parses. */
async function serveDesktop(control: DesktopControl | undefined, msg: Record<string, unknown>, id: string, reply: Reply): Promise<void> {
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

async function readJson(url: string, cookie: string): Promise<unknown> {
  try {
    const reply = await fetch(url, { signal: AbortSignal.timeout(3000), headers: { cookie } });
    return reply.ok ? await reply.json() : null;
  } catch {
    return null;
  }
}

/**
 * Counts `activeWorkIds` of `/api/diagnostics` and the queued or running missions of `/api/agents/view`.
 * Null when either reply is missing or malformed: unknown work is not zero work.
 */
export function countActiveWork(diagnostics: unknown, agents: unknown): number | null {
  const work = field(diagnostics, 'activeWorkIds');
  const missions = field(agents, 'missions');
  if (!Array.isArray(work) || !Array.isArray(missions)) return null;
  return work.length + missions.filter(mission => ACTIVE_MISSIONS.has(String(field(mission, 'status')))).length;
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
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

/**
 * Live processes of this user that carry the marker for `dataDir`. Zombies are left to their parent.
 * The environment is compared as bytes, so a data folder with accents matches its UTF-8 form.
 */
export function census(dataDir: string): number[] {
  return tagged(`${MARKER}=${dataDir}`);
}

function tagged(variable: string): number[] {
  const tag = Buffer.from(variable, 'utf8');
  const found: number[] = [];
  // Only our own processes can carry the tag, and only their `environ` is readable: skip the others without reading it.
  const uid = process.getuid?.();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (uid !== undefined && lstatSync(`/proc/${name}`).uid !== uid) continue;
      if (!entries(readFileSync(`/proc/${name}/environ`)).some(entry => entry.equals(tag))) continue;
      const stat = readFileSync(`/proc/${name}/stat`, 'latin1');
      if (stat[stat.lastIndexOf(')') + 2] !== 'Z') found.push(Number(name));
    } catch {
      continue;
    }
  }
  return found;
}

/** The NUL-separated `KEY=VALUE` entries of a `/proc/<pid>/environ` file. */
function entries(environ: Buffer): Buffer[] {
  const found: Buffer[] = [];
  for (let start = 0; start < environ.length;) {
    let end = environ.indexOf(0, start);
    if (end === -1) end = environ.length;
    found.push(environ.subarray(start, end));
    start = end + 1;
  }
  return found;
}

/**
 * Stops what is left of a server tree for `dataDir`: a server whose desktop process died before it,
 * or an engine that outlived its server. SIGTERM first when there is time, then SIGKILL.
 */
export function reapServerTree(dataDir: string, graceMs: number): Promise<void> {
  return reap(`${MARKER}=${dataDir}`, graceMs);
}

async function reap(variable: string, graceMs: number): Promise<void> {
  let left = tagged(variable);
  if (left.length === 0) return;
  if (graceMs > 0) {
    signal(left, 'SIGTERM');
    const deadline = Date.now() + graceMs;
    while ((left = tagged(variable)).length > 0 && Date.now() < deadline) await pause(100);
  }
  for (let round = 0; round < 50 && left.length > 0; round++) {
    signal(left, 'SIGKILL');
    await pause(50);
    left = tagged(variable);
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
