import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { AGENT_LIMITS } from './agent-protocol.js';
import type { AgentSandbox, ExecInput, ExecOutcome } from './agent-engine.js';
import { childEnv } from './child-env.js';

export type SandboxStatus = { state: 'ready'; image: string } | { state: 'unavailable'; reason: string };
/** `dead`: Podman listed zero containers of this instance after the removal. */
export type SandboxLiveness = 'dead' | 'unknown';
export type FreezeState = 'frozen' | 'thawed' | 'unknown';

export type SandboxRuntime = {
  /** Never pulls: an absent image or a Podman that is not rootless leaves the sandbox unavailable. */
  status(): Promise<SandboxStatus>;
  /** `cancelled` and the timeout's exit 124 only once Podman confirms the container is gone; otherwise `unknown`. */
  exec(input: ExecInput): Promise<ExecOutcome>;
  /** Removes every container that carries this instance's label, including orphans of an earlier run. */
  sweep(): Promise<SandboxLiveness>;
  freezeState?(containerName: string): Promise<FreezeState>;
  close(): Promise<void>;
};

export type SandboxSpec = {
  name: string;
  instanceId: string;
  image: string;
  workspace: string;
  mode: AgentSandbox;
  argv: readonly string[];
  env?: Record<string, string | null>;
  /** SELinux hosts only: a private label on the workspace. */
  relabel?: boolean;
};

export const SANDBOX_LABEL = 'mino.sandbox';
const TIMEOUT_EXIT = 124;
const OUTPUT_CAP = 200_000;
const ADMIN_TIMEOUT_MS = 30_000;

/** The container sees only the workspace, no network, no host variable or proxy, no image volume, and no writable path outside the workspace but a noexec /tmp. */
export function podmanArgs(spec: SandboxSpec): string[] {
  const mount = `${spec.workspace}:/workspace:${spec.mode === 'read-only' ? 'ro' : 'rw'}${spec.relabel ? ',Z' : ''}`;
  const env = Object.entries(spec.env ?? {}).flatMap(([name, value]) => value === null ? [] : ['-e', `${name}=${value}`]);
  return [
    'run', '--rm', '--pull=never', '--name', spec.name, '--label', `${SANDBOX_LABEL}=${spec.instanceId}`,
    '--network=none', '--read-only', '--read-only-tmpfs=false', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128', '--memory=512m', '--userns=keep-id',
    '--http-proxy=false', '--image-volume=ignore',
    '-v', mount, '--workdir', '/workspace', ...env, '--', spec.image, ...spec.argv,
  ];
}

/** The `cgroup.freeze` of the cgroup the process sits in (crun's `container` child, not the outer libpod scope), from `/proc/<pid>/cgroup`. */
export function freezeFile(procCgroup: string, cgroupRoot = '/sys/fs/cgroup'): string | null {
  const path = procCgroup.split('\n').find(line => line.startsWith('0::'))?.slice(3).trim();
  if (!path?.startsWith('/')) return null;
  const root = resolve(cgroupRoot);
  const file = join(root, path, 'cgroup.freeze');
  return file.startsWith(root + sep) ? file : null;
}

/** One per data folder: restarts of an installation share it, two installations on one host never do. */
export function sandboxInstanceId(dataDir: string): string {
  return `mino-${createHash('sha256').update(resolve(dataDir)).digest('hex').slice(0, 16)}`;
}

/** `truncated`: stdout reached its cap and lost its end. */
export type PodmanResult = { exitCode: number | null; stdout: string; stderr: string; truncated?: boolean };
/** Two extra pipes to the process in the container, its file descriptors 3 (it reads) and 4 (it writes). */
export type PodmanChannel = { send: Writable; receive: Readable };
/**
 * `kill` and `timeoutMs` end the Podman client with SIGKILL; the exit code is then null. `outputCap` counts UTF-16 units per stream.
 * `channel` opens descriptors 3 and 4 to the client, which `--preserve-fds=2` hands to the container.
 */
export type Podman = (args: string[], options?: { kill?: AbortSignal; timeoutMs?: number; outputCap?: number; channel?: (io: PodmanChannel) => void }) => Promise<PodmanResult>;

/** Starts the Podman client, with descriptors 3 and 4 as pipes when `channel` is set; a seam for tests. */
export type StartPodman = (args: string[], channel: boolean) => ChildProcessByStdio<null, Readable, Readable>;

/**
 * Settles once the client has closed, or failed to start. After a `kill` abort, a failed SIGKILL (EPERM) leaves it unsettled,
 * so the caller never takes a live client for an ended one. After `timeoutMs`, it settles with a null exit code at most
 * `killGraceMs` after the SIGKILL, closed or not: a helper command must never hang its caller.
 */
export function podmanClient(start: StartPodman, killGraceMs = 500): Podman {
  return (args, options = {}) => new Promise(resolve => {
    const child = start(args, options.channel !== undefined);
    if (options.channel) {
      const [send, receive] = [child.stdio[3], child.stdio[4]];
      for (const stream of [send, receive]) stream?.on('error', () => {});
      options.channel({ send: send as Writable, receive: receive as Readable });
    }
    const out = { stdout: '', stderr: '' };
    const cap = options.outputCap ?? OUTPUT_CAP;
    let truncated = false;
    const take = (key: keyof typeof out) => (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (key === 'stdout' && out.stdout.length + text.length > cap) truncated = true;
      if (out[key].length < cap) out[key] += text.slice(0, cap - out[key].length);
    };
    child.stdout.on('data', take('stdout'));
    child.stderr.on('data', take('stderr'));
    const errors: string[] = [];
    const kill = () => { try { child.kill('SIGKILL'); } catch (error) { errors.push(String(error)); } };
    let grace: NodeJS.Timeout | undefined;
    const expire = () => { kill(); grace = setTimeout(() => settle(null), killGraceMs); grace.unref(); };
    const timer = options.timeoutMs === undefined ? null : setTimeout(expire, options.timeoutMs);
    options.kill?.addEventListener('abort', kill, { once: true });
    if (options.kill?.aborted) kill();
    let settled = false;
    const settle = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      clearTimeout(grace);
      options.kill?.removeEventListener('abort', kill);
      resolve({ exitCode, stdout: out.stdout, stderr: `${out.stderr}${errors.join('\n')}`, ...(truncated ? { truncated } : {}) });
    };
    child.on('error', error => {
      errors.push(error.message);
      // Without a pid the client never started, so no `close` follows; with one, only `close` proves it ended.
      if (child.pid === undefined) settle(null);
    });
    child.on('close', code => settle(code));
  });
}

/** The Podman client of the binary `command`: a name looked up in `PATH`, or an absolute path. */
export function podmanAt(command: string): Podman {
  return podmanClient((args, channel) => spawn(command, args, {
    stdio: channel ? ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'], env: childEnv(process.env),
  }) as ChildProcessByStdio<null, Readable, Readable>);
}

export const runPodman: Podman = podmanAt('podman');

/** The Podman binary the host trusts: `MINO_PODMAN_BIN`, else `podman` in `PATH`. Never a path from the PC page or a settings file. */
export function hostPodmanBin(env: NodeJS.ProcessEnv): string {
  return env.MINO_PODMAN_BIN?.trim() || 'podman';
}

const PODMAN_CHECK_MS = 3_000;

/** True when the binary answers `--version` within 3 s. Run only when the person asks, never at start-up. */
export async function checkPodmanBinary(podman: Podman): Promise<boolean> {
  const result = await podman(['--version'], { timeoutMs: PODMAN_CHECK_MS, outputCap: 1024 });
  return result.exitCode === 0 && /podman/i.test(result.stdout);
}

export type PodmanSandboxOptions = {
  image: string;
  /** Stable across restarts, so the startup sweep finds the containers a crashed run left; distinct per installation. */
  instanceId: string;
  relabel?: boolean;
  podman?: Podman;
  stopGraceMs?: number;
  /** Time limit of each helper command (`info`, `rm`, `ps`…). */
  adminTimeoutMs?: number;
  procRoot?: string;
  cgroupRoot?: string;
};

function mountedWorkspace(cwd: string): { workspace: string } | Extract<ExecOutcome, { kind: 'refused' }> {
  let workspace: string;
  try { workspace = realpathSync(cwd); } catch { return { kind: 'refused', message: `Le dossier ${cwd} est introuvable.` }; }
  if (/[:,\n]/.test(workspace)) return { kind: 'refused', message: 'Podman ne peut pas monter un dossier dont le chemin contient « : », « , » ou un saut de ligne.' };
  return { workspace };
}

export function createPodmanSandbox(options: PodmanSandboxOptions): SandboxRuntime {
  const { image, instanceId, relabel = false, podman = runPodman, stopGraceMs = 5_000, adminTimeoutMs = ADMIN_TIMEOUT_MS, procRoot = '/proc', cgroupRoot = '/sys/fs/cgroup' } = options;
  if (!/^[A-Za-z0-9_.-]+$/.test(instanceId)) throw new Error('L’identifiant du bac à sable ne peut contenir que des lettres, chiffres, « _ », « . » ou « - ».');
  const admin = (args: string[]) => podman(args, { timeoutMs: adminTimeoutMs });
  let ready: SandboxStatus | null = null;
  let closed = false;

  async function rootlessProblem(): Promise<string | null> {
    const info = await admin(['info', '--format', '{{.Host.Security.Rootless}}']);
    if (info.exitCode !== 0) return 'Podman est introuvable ou ne répond pas.';
    return info.stdout.trim() === 'true' ? null : 'Podman ne tourne pas en mode rootless.';
  }

  async function status(): Promise<SandboxStatus> {
    if (ready) return ready;
    const problem = await rootlessProblem();
    if (problem) return { state: 'unavailable', reason: problem };
    const present = await admin(['image', 'exists', image]);
    if (present.exitCode !== 0) return { state: 'unavailable', reason: `L’image ${image} est absente. Mino ne la télécharge pas : lancez « podman pull ${image} ».` };
    ready = { state: 'ready', image };
    return ready;
  }

  /** True only when Podman says the container does not exist, after the client that started it has ended. */
  async function remove(name: string, running: Promise<PodmanResult>, kill: AbortController): Promise<boolean> {
    await admin(['rm', '-f', '-t', '0', name]);
    if (!(await settles(running, stopGraceMs))) {
      kill.abort();
      // A live client may still create the container after any check below.
      if (!(await settles(running, stopGraceMs))) return false;
    }
    // A client stopped mid-start may have created the container after the first removal.
    await admin(['rm', '-f', '-t', '0', name]);
    return (await admin(['container', 'exists', name])).exitCode === 1;
  }

  async function sweep(): Promise<SandboxLiveness> {
    if (await rootlessProblem()) return 'unknown';
    const list = () => admin(['ps', '-a', '-q', '--filter', `label=${SANDBOX_LABEL}=${instanceId}`]);
    const before = await list();
    if (before.exitCode !== 0) return 'unknown';
    const ids = before.stdout.split('\n').map(id => id.trim()).filter(Boolean);
    if (ids.length > 0) await admin(['rm', '-f', '-t', '0', ...ids]);
    const after = await list();
    return after.exitCode === 0 && after.stdout.trim() === '' ? 'dead' : 'unknown';
  }

  return {
    status,
    sweep,
    async exec({ cwd, argv, sandbox: mode, signal, env, timeoutMs = AGENT_LIMITS.checkTimeoutMs }) {
      if (closed) return { kind: 'refused', message: 'Le bac à sable Podman est fermé.' };
      if (signal.aborted) return { kind: 'cancelled', beforeStart: true };
      const state = await status();
      if (signal.aborted) return { kind: 'cancelled', beforeStart: true };
      if (state.state !== 'ready') return { kind: 'refused', message: state.reason };
      const mount = mountedWorkspace(cwd);
      if ('kind' in mount) return mount;
      const { workspace } = mount;
      const name = `mino-sbx-${randomUUID()}`;
      const kill = new AbortController();
      const running = podman(podmanArgs({ name, instanceId, image, workspace, mode, argv, ...(env ? { env } : {}), relabel }), { kill: kill.signal });
      let timer: NodeJS.Timeout | undefined;
      let onAbort = () => {};
      const ending = await Promise.race([
        running.then(() => 'done' as const),
        new Promise<'stop'>(resolve => { onAbort = () => resolve('stop'); signal.addEventListener('abort', onAbort, { once: true }); if (signal.aborted) onAbort(); }),
        new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), timeoutMs); }),
      ]);
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (ending === 'done') {
        const result = await running;
        if (result.exitCode === 125) return { kind: 'refused', message: `Podman n’a pas lancé la commande. ${result.stderr.trim()}`.trim() };
        if (result.exitCode !== null) return { kind: 'exited', exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      }
      const gone = await remove(name, running, kill);
      if (!gone) return { kind: 'unknown', message: `Podman n’a pas confirmé la suppression du conteneur ${name}, ou le client Podman qui le lance ne s’est pas arrêté. La commande a pu continuer.` };
      if (ending === 'stop') return { kind: 'cancelled' };
      const result = await running;
      if (ending === 'done') return { kind: 'refused', message: `Le client Podman s’est arrêté sans code de sortie. ${result.stderr.trim()}`.trim() };
      return { kind: 'exited', exitCode: TIMEOUT_EXIT, stdout: result.stdout, stderr: `${result.stderr}${result.stderr ? '\n' : ''}La commande a dépassé ${timeoutMs} ms. Mino a supprimé son conteneur.` };
    },
    freezeState: containerName => containerFreezeState(admin, containerName, SANDBOX_LABEL, instanceId, procRoot, cgroupRoot),
    async close() {
      closed = true;
      await sweep();
    },
  };
}

/** Reads `cgroup.freeze` of a container, only when it carries `label` set to `instanceId`. */
export async function containerFreezeState(
  admin: (args: string[]) => Promise<PodmanResult>, containerName: string, label: string, instanceId: string, procRoot = '/proc', cgroupRoot = '/sys/fs/cgroup',
): Promise<FreezeState> {
  const inspected = await admin(['inspect', '--format', `{{.State.Pid}} {{index .Config.Labels "${label}"}}`, containerName]);
  const [pidText, owner] = inspected.stdout.trim().split(/\s+/);
  const pid = Number(pidText);
  if (inspected.exitCode !== 0 || owner !== instanceId || !Number.isInteger(pid) || pid <= 0) return 'unknown';
  try {
    const file = freezeFile(readFileSync(join(procRoot, String(pid), 'cgroup'), 'utf8'), cgroupRoot);
    const value = file ? readFileSync(file, 'utf8').trim() : '';
    return value === '1' ? 'frozen' : value === '0' ? 'thawed' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** The Podman sandbox when `MINO_SANDBOX_IMAGE` names an image; null keeps the Codex sandbox. The data folder defaults like `main.ts`. */
export function sandboxFromEnv(env: NodeJS.ProcessEnv, podman: Podman = podmanAt(hostPodmanBin(env))): SandboxRuntime | null {
  const image = env.MINO_SANDBOX_IMAGE?.trim();
  if (!image) return null;
  const dataDir = env.MINO_DATA_DIR ?? fileURLToPath(new URL('../../data', import.meta.url));
  return createPodmanSandbox({ image, instanceId: sandboxInstanceId(dataDir), podman });
}

function settles(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.then(() => true),
    new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); }),
  ]).finally(() => clearTimeout(timer));
}
