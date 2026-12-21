/** Starts helper/window-share.py and reads its framed output. Kept free of Electron so the tests can run it. */
import { spawn } from 'node:child_process';

/** Why the helper ended, as it reports it. Anything else is a protocol error. */
export const HELPER_END_REASONS = [
  'stopped', 'cancelled', 'refused', 'portal-closed', 'portal-error', 'stream-ended', 'locked', 'idle', 'gnome-lost', 'invalid-source',
  'missing-dependency', 'not-gnome-wayland', 'missing-portal', 'no-window-source', 'no-independent-stop', 'no-idle-monitor',
] as const;
export type HelperEndReason = (typeof HELPER_END_REASONS)[number];

export type HelperMessage =
  | { event: 'selecting' }
  | { event: 'started' }
  | { event: 'empty' }
  | { event: 'ended'; reason: HelperEndReason }
  | { event: 'frame'; jpeg: Buffer };

export type ShareHelper = {
  /** Asks for a clean stop: closes standard input and sends SIGTERM. The helper then ends the portal session. */
  stop(): void;
  /** Ends it at once. The kernel closes its PipeWire descriptor and the portal drops its D-Bus session. */
  kill(): void;
};

export type HelperCallbacks = {
  onMessage(message: HelperMessage): void;
  /** Called once. `protocol` is true when the output broke the framing, the process is then killed. */
  onExit(outcome: { code: number | null; protocol: boolean }): void;
};

export type HelperCommand = { file: string; args: string[] };

export const KIND_EVENT = 0x4a;
export const KIND_FRAME = 0x46;
const HEADER = 5;
const MAX_EVENT = 4096;
/** A 4K window in JPEG stays well under this. */
const MAX_FRAME = 16 * 1024 * 1024;

function parseEvent(payload: Buffer): HelperMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(payload.toString('utf8'));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { event, reason, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return null;
  if ((event === 'selecting' || event === 'started' || event === 'empty') && reason === undefined) return { event };
  if (event === 'ended' && HELPER_END_REASONS.includes(reason as HelperEndReason)) return { event, reason: reason as HelperEndReason };
  return null;
}

export function isJpeg(payload: Buffer): boolean {
  return payload.length > 4 && payload[0] === 0xff && payload[1] === 0xd8 && payload[payload.length - 2] === 0xff && payload[payload.length - 1] === 0xd9;
}

/** The largest payload of each kind a helper may send. */
const SHARE_SIZES: Readonly<Record<number, number>> = { [KIND_EVENT]: MAX_EVENT, [KIND_FRAME]: MAX_FRAME };

function parseMessage(kind: number | undefined, payload: Buffer): HelperMessage | null {
  if (kind === KIND_EVENT) return parseEvent(payload);
  return isJpeg(payload) ? { event: 'frame', jpeg: payload } : null;
}

/** Splits the helper's output into messages. Returns false, and keeps refusing, once the stream is malformed. */
export function createMessageReader(onMessage: (message: HelperMessage) => void): (chunk: Buffer) => boolean {
  return createFrameReader(parseMessage, onMessage);
}

/**
 * Splits a helper's framed output: a 4-byte big-endian length, a kind byte (J for a JSON event, F for a JPEG image;
 * `sizes` names the kinds a helper may send and their largest payload), then the payload. `parse` turns one payload
 * into a message, or null to refuse it. Returns false, and keeps refusing,
 * once the stream is malformed.
 */
export function createFrameReader<T>(
  parse: (kind: number | undefined, payload: Buffer) => T | null,
  onMessage: (message: T) => void,
  sizes: Readonly<Record<number, number>> = SHARE_SIZES,
): (chunk: Buffer) => boolean {
  let pending: Buffer = Buffer.alloc(0);
  let broken = false;
  return chunk => {
    if (broken) return false;
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    while (pending.length >= HEADER) {
      const length = pending.readUInt32BE(0);
      const kind = pending[4];
      broken = kind === undefined || length > (sizes[kind] ?? -1);
      if (broken || pending.length < HEADER + length) break;
      const message = parse(kind, Buffer.from(pending.subarray(HEADER, HEADER + length)));
      pending = pending.subarray(HEADER + length);
      broken = message === null;
      if (!message) break;
      onMessage(message);
    }
    return !broken;
  };
}

/** The helper gets the session bus and the desktop identity, nothing that could load other code (PYTHONPATH, GST_PLUGIN_PATH, LD_PRELOAD). */
const PASSED = ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'WAYLAND_DISPLAY', 'HOME', 'LANG'];

export function helperEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };
  for (const key of PASSED) if (env[key] !== undefined) out[key] = env[key];
  return out;
}

export function spawnShareHelper(command: HelperCommand, env: NodeJS.ProcessEnv, callbacks: HelperCallbacks): ShareHelper {
  const child = spawn(command.file, command.args, { env: helperEnvironment(env), stdio: ['pipe', 'pipe', 'ignore'] });
  let protocol = false;
  let exited = false;
  const read = createMessageReader(message => callbacks.onMessage(message));
  child.stdout.on('data', (chunk: Buffer) => {
    if (read(chunk) || protocol) return;
    protocol = true;
    child.kill('SIGKILL');
  });
  // EPIPE when the helper is already gone: its exit says the rest.
  child.stdin.on('error', () => undefined);
  const finish = (code: number | null) => {
    if (exited) return;
    exited = true;
    callbacks.onExit({ code, protocol });
  };
  child.once('error', () => finish(null));
  child.once('close', code => finish(code));
  return {
    stop() {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    },
    kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    },
  };
}
