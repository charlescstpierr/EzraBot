// docs/desktop.md#dictée-locale-dans-le-widget
/**
 * Baruch's Parakeet engine, already installed in `~/Baruch/.runtime`. EzraBot downloads nothing and changes nothing
 * there: it starts the binary, waits for `R`, then sends 16 kHz mono int16 sound and reads text, one request at a time.
 * The last argument is this process: the engine ends when EzraBot ends. Kept free of Electron for the tests.
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';

export const ENGINE_BINARY = 'sherpa-onnx/bin/baruch-parakeet';
export const ENGINE_MODEL = 'models/parakeet-tdt-0.6b-v3-int8';
export const ENGINE_FILES = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'] as const;
/** Four threads: faster than eight on a busy 8-core PC in the probe of 2026-12-21. */
export const ENGINE_THREADS = 4;
const READY = 0x52;
const TEXT_MAX = 64 * 1024;

export type EngineCommand = { file: string; modelDir: string };

/** Why the engine cannot transcribe. Each one refuses the dictation and offers the keyboard; no other engine is tried. */
export type EngineFailure = 'absent' | 'not-ready' | 'stopped';

export class EngineError extends Error {
  constructor(readonly reason: EngineFailure) {
    super(reason);
  }
}

/** The engine's binary and model directory, or null when one of them is missing. Reads only file status. */
export function engineCommand(runtime: string): EngineCommand | null {
  const file = join(runtime, ENGINE_BINARY);
  const modelDir = join(runtime, ENGINE_MODEL);
  try {
    accessSync(file, constants.X_OK);
    if (!ENGINE_FILES.every(name => statSync(join(modelDir, name)).isFile())) return null;
  } catch {
    return null;
  }
  return { file, modelDir };
}

export type Engine = {
  /** Resolves once loaded: the first time is the cold start. Rejects with EngineError. */
  readonly ready: Promise<void>;
  /** The text of the sound, '' when it holds no letter or digit. Requests run in order. Rejects with EngineError. */
  transcribe(pcm: Int16Array): Promise<string>;
  close(): void;
};

type Waiter = { resolve(text: string): void; reject(error: EngineError): void };

/** Splits the engine's replies: each one is a 4-byte LE length, then UTF-8 text. Null when a length breaks the protocol. */
function takeReplies(input: Buffer): { texts: string[]; rest: Buffer } | null {
  const texts: string[] = [];
  let rest = input;
  while (rest.length >= 4) {
    const length = rest.readUInt32LE(0);
    if (length > TEXT_MAX) return null;
    if (rest.length < 4 + length) break;
    texts.push(rest.subarray(4, 4 + length).toString('utf8').trim());
    rest = rest.subarray(4 + length);
  }
  return { texts, rest };
}

/** One request: a 4-byte LE length, then 16 kHz mono int16 sound. */
function request(pcm: Int16Array): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(pcm.byteLength);
  return Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]);
}

export function startEngine(command: EngineCommand, options: {
  threads?: number;
  parentPid: number;
  readyMs?: number;
  answerMs?: number;
  onExit?: () => void;
}): Engine {
  const child = spawn(command.file, [command.modelDir, String(options.threads ?? ENGINE_THREADS), String(options.parentPid)], {
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const waiting: Waiter[] = [];
  let loaded = false;
  let failure: EngineError | null = null;
  let input: Buffer = Buffer.alloc(0);
  let markReady: () => void = () => {};
  let markFailed: (error: EngineError) => void = () => {};
  const ready = new Promise<void>((resolve, reject) => { markReady = resolve; markFailed = reject; });
  ready.catch(() => undefined);
  let answerTimer: ReturnType<typeof setTimeout> | undefined;
  const readyTimer = setTimeout(() => fail(new EngineError('not-ready')), options.readyMs ?? 20_000);

  function fail(error: EngineError) {
    if (failure) return;
    failure = error;
    clearTimeout(readyTimer);
    clearTimeout(answerTimer);
    markFailed(error);
    for (const waiter of waiting.splice(0)) waiter.reject(error);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  const armAnswer = () => {
    clearTimeout(answerTimer);
    // A request sent while the engine loads waits for the load: its own clock starts with the answer it waits for.
    if (waiting.length && loaded) answerTimer = setTimeout(() => fail(new EngineError('stopped')), options.answerMs ?? 10_000);
  };
  const read = () => {
    if (!loaded) {
      if (input[0] !== READY) return fail(new EngineError('not-ready'));
      loaded = true;
      input = input.subarray(1);
      clearTimeout(readyTimer);
      markReady();
      armAnswer();
    }
    const replies = takeReplies(input);
    if (!replies) return fail(new EngineError('stopped'));
    input = replies.rest;
    for (const text of replies.texts) {
      const waiter = waiting.shift();
      if (!waiter) return fail(new EngineError('stopped'));
      armAnswer();
      waiter.resolve(/[\p{L}\p{N}]/u.test(text) ? text : '');
    }
  };
  child.stdout.on('data', (chunk: Buffer) => {
    input = input.length ? Buffer.concat([input, chunk]) : chunk;
    read();
  });
  child.stdin.on('error', () => undefined);
  child.once('error', () => fail(new EngineError('not-ready')));
  child.once('close', () => {
    fail(new EngineError(loaded ? 'stopped' : 'not-ready'));
    options.onExit?.();
  });

  return {
    ready,
    transcribe(pcm) {
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        waiting.push({ resolve, reject });
        if (waiting.length === 1) armAnswer();
        child.stdin.write(request(pcm));
      });
    },
    close() {
      fail(new EngineError('stopped'));
    },
  };
}
