// docs/desktop.md#dictée-locale-dans-le-widget
/**
 * Starts helper/dictation-capture.py and reads its framed output: events, then 20 ms blocks of sound while the
 * microphone is open. The microphone is only ever captured there: never in a page of EzraBot.
 * Kept free of Electron so the tests run the real helper on a file of synthetic sound.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { BLOCK_SAMPLES } from './dictation-segmenter';
import { createFrameReader, helperEnvironment, KIND_EVENT, type HelperCommand } from './share-helper';

const KIND_PCM = 0x50;
const BLOCK_BYTES = BLOCK_SAMPLES * 2;
const MAX_EVENT = 1024;
const PYTHON = '/usr/bin/python3';
/**
 * After SIGTERM, the time the helper has before SIGKILL. Its handler exits at once; only a call into GStreamer that
 * never returns, where no Python handler runs, outlives it.
 */
const STOP_GRACE_MS = 1_000;

export const CAPTURE_END_REASONS = ['stopped', 'missing-dependency', 'protocol'] as const;
export type CaptureEndReason = (typeof CAPTURE_END_REASONS)[number];

export type CaptureMessage =
  | { event: 'idle' | 'opened' | 'mark' | 'lost' | 'refused' }
  | { event: 'closed'; blocks: number }
  | { event: 'ended'; reason: CaptureEndReason }
  | { event: 'block'; pcm: Int16Array };

export type Capture = {
  /** Opens the microphone. Only on the person's « Dicter ». */
  open(): void;
  /** While open, the helper answers `mark` among the blocks: those captured before it come before it, however late they are. */
  mark(): void;
  /** Closes the microphone: `closed` confirms it, and no block comes after. */
  close(): void;
  /** Ends the helper, and the microphone with it: SIGTERM, then SIGKILL if it still runs after a short grace. */
  stop(): void;
  /** Kills the helper now, for a close it never confirmed. `onExit` follows once the process is gone. */
  kill(): void;
};

/**
 * The helper's command. `testSource` replaces the microphone with a file of raw sound: only the tests and the
 * development build pass it, never the packaged application.
 */
export function captureCommand(desktopDir: string, testSource?: string): HelperCommand {
  return { file: PYTHON, args: ['-I', join(desktopDir, 'helper/dictation-capture.py'), ...(testSource ? ['--test-source', testSource] : [])] };
}

const SIMPLE = ['idle', 'opened', 'mark', 'lost', 'refused'] as const;

function parseEvent(payload: Buffer): CaptureMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(payload.toString('utf8'));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { event, ...rest } = value as Record<string, unknown>;
  const keys = Object.keys(rest);
  const simple = SIMPLE.find(name => name === event);
  if (simple && keys.length === 0) return { event: simple };
  if (event === 'closed' && keys.length === 1 && Number.isSafeInteger(rest.blocks) && (rest.blocks as number) >= 0) {
    return { event, blocks: rest.blocks as number };
  }
  const reason = CAPTURE_END_REASONS.find(known => known === rest.reason);
  return event === 'ended' && keys.length === 1 && reason ? { event, reason } : null;
}

/** Splits the helper's output. A block of any other size than 20 ms, or after `closed`, breaks the protocol. */
export function createCaptureReader(onMessage: (message: CaptureMessage) => void): (chunk: Buffer) => boolean {
  let open = false;
  return createFrameReader<CaptureMessage>((kind, payload) => {
    if (kind === KIND_PCM) {
      if (!open || payload.length !== BLOCK_BYTES) return null;
      const pcm = new Int16Array(BLOCK_SAMPLES);
      for (let i = 0; i < BLOCK_SAMPLES; i++) pcm[i] = payload.readInt16LE(2 * i);
      return { event: 'block', pcm };
    }
    const message = parseEvent(payload);
    if (message?.event === 'opened') open = true;
    if (message?.event === 'closed') open = false;
    return message;
  }, onMessage, { [KIND_EVENT]: MAX_EVENT, [KIND_PCM]: BLOCK_BYTES });
}

export function spawnCapture(command: HelperCommand, env: NodeJS.ProcessEnv, callbacks: {
  onMessage(message: CaptureMessage): void;
  /** Called once. `protocol`: the output broke the protocol and the helper was killed. */
  onExit(outcome: { code: number | null; protocol: boolean }): void;
}): Capture {
  const child = spawn(command.file, command.args, { env: helperEnvironment(env), stdio: ['pipe', 'pipe', 'ignore'] });
  let protocol = false;
  let exited = false;
  const read = createCaptureReader(message => callbacks.onMessage(message));
  child.stdout.on('data', (chunk: Buffer) => {
    if (read(chunk) || protocol) return;
    protocol = true;
    child.kill('SIGKILL');
  });
  child.stdin.on('error', () => undefined);
  const finish = (code: number | null) => {
    if (exited) return;
    exited = true;
    callbacks.onExit({ code, protocol });
  };
  const alive = () => child.exitCode === null && child.signalCode === null;
  const write = (op: string) => { if (child.stdin.writable) child.stdin.write(`{"op":"${op}"}\n`); };
  const kill = () => { if (alive()) child.kill('SIGKILL'); };
  child.once('error', () => finish(null));
  child.once('close', code => finish(code));
  return {
    open: () => write('open'),
    mark: () => write('mark'),
    close: () => write('close'),
    stop() {
      if (child.stdin.writable) child.stdin.end('{"op":"stop"}\n');
      if (!alive()) return;
      child.kill('SIGTERM');
      const grace = setTimeout(kill, STOP_GRACE_MS);
      grace.unref();
      child.once('close', () => clearTimeout(grace));
    },
    kill,
  };
}
