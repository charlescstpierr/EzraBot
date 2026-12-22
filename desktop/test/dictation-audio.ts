/**
 * Synthetic sound for the dictation tests: each word is a tone that fake-parakeet.py reads back as that word.
 * Nothing here comes from a microphone or from a real person.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BLOCK_SAMPLES, SAMPLE_RATE } from '../src/dictation-segmenter';
import type { Capture, CaptureMessage } from '../src/dictation-capture';
import { ENGINE_BINARY, ENGINE_FILES, ENGINE_MODEL } from '../src/dictation-engine';

export const WORDS = [
  'bonjour', 'je', 'voudrais', 'un', 'rendez-vous', 'avec', 'Maëlle', 'demain', 'euh', 'à', 'dix', 'heures',
  'merci', 'oui', 'le', 'rapport', 'est', 'prêt', 'Pixel', 'note', 'ceci',
] as const;
export type Word = (typeof WORDS)[number];

/** One part of a test sound: a word for `ms`, a silence, or a noise. Times are multiples of 20 ms. */
export type Part = { word: Word; ms?: number } | { silence: number } | { noise: number; db?: number };

const AMPLITUDE = 8000;

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** The sound as 20 ms blocks, and the index of the block after the last word: the end of speech. */
export function sound(parts: readonly Part[], options: { floorDb?: number; seed?: number } = {}): { blocks: Int16Array[]; speechEnd: number } {
  const random = seeded(options.seed ?? 7);
  const floor = 32768 * 10 ** ((options.floorDb ?? -70) / 20);
  const blocks: Int16Array[] = [];
  let speechEnd = 0;
  let phase = 0;
  for (const part of parts) {
    const ms = 'word' in part ? part.ms ?? 300 : 'silence' in part ? part.silence : part.noise;
    for (let b = 0; b < ms / 20; b++) {
      const block = new Int16Array(BLOCK_SAMPLES);
      const noise = 'noise' in part ? 32768 * 10 ** ((part.db ?? -30) / 20) : floor;
      const hz = 'word' in part ? 300 + 100 * WORDS.indexOf(part.word) : 0;
      for (let i = 0; i < BLOCK_SAMPLES; i++) {
        phase += (2 * Math.PI * hz) / SAMPLE_RATE;
        const tone = hz ? AMPLITUDE * Math.sin(phase) : 0;
        block[i] = Math.max(-32768, Math.min(32767, Math.round(tone + (random() * 2 - 1) * noise)));
      }
      blocks.push(block);
      if ('word' in part) speechEnd = blocks.length;
    }
  }
  return { blocks, speechEnd };
}

/** The words of a sound, read block by block from their tones. A first sample alone, as a mark, changes nothing. */
export function wordsIn(pcm: Int16Array): Word[] {
  const words: Word[] = [];
  let last: Word | undefined;
  for (let at = pcm.length % BLOCK_SAMPLES; at < pcm.length; at += BLOCK_SAMPLES) {
    const block = pcm.subarray(at, at + BLOCK_SAMPLES);
    const rises = block.filter((x, i) => x >= 0 && (block[i - 1] ?? 0) < 0).length;
    const word = block.some(x => x > AMPLITUDE / 4) ? WORDS[Math.round((rises - 6) / 2)] : undefined;
    if (word && word !== last) words.push(word);
    last = word;
  }
  return words;
}

/** The same sound as raw bytes, for the capture helper's test source. */
export function rawBytes(blocks: readonly Int16Array[]): Buffer {
  return Buffer.concat(blocks.map(block => Buffer.from(block.buffer, block.byteOffset, block.byteLength)));
}

/**
 * A runtime laid out like Baruch's, with fake-parakeet.py as its engine and empty model files.
 * `mode` goes to fake-mode.json: readyMs, answerMs, dieAfter, neverReady.
 */
export function fakeRuntime(root: string, mode: Record<string, unknown> = {}): string {
  const runtime = join(root, 'runtime');
  const binary = join(runtime, ENGINE_BINARY);
  const model = join(runtime, ENGINE_MODEL);
  mkdirSync(join(binary, '..'), { recursive: true });
  mkdirSync(model, { recursive: true });
  const fake = resolve(__dirname, '../../test/fake-parakeet.py');
  writeFileSync(binary, `#!/bin/sh\nexec /usr/bin/python3 -I ${JSON.stringify(fake)} "$@"\n`);
  chmodSync(binary, 0o755);
  for (const file of ENGINE_FILES) writeFileSync(join(model, file), '');
  writeFileSync(join(model, 'fake-mode.json'), JSON.stringify(mode));
  return runtime;
}

/** A microphone the test feeds. `open` answers like the helper: opened, or refused, or nothing at all. */
export function fakeMic(answer: 'opened' | 'refused' | 'silent' = 'opened') {
  const mic = {
    opens: 0, closes: 0, stops: 0, kills: 0, answer, listener: null as ((message: CaptureMessage) => void) | null, onExit: () => {},
    /** False: the helper never confirms a close, as a GStreamer pipeline stuck on its way to NULL. */
    confirms: true,
    /** False: the helper's marks wait, as behind blocks that EzraBot has not read yet. */
    marks: true,
  };
  const capture: Capture = {
    open() {
      mic.opens++;
      if (mic.answer !== 'silent') mic.listener?.({ event: mic.answer });
    },
    mark() { if (mic.marks) mic.listener?.({ event: 'mark' }); },
    close() {
      mic.closes++;
      if (mic.confirms) queueMicrotask(() => mic.listener?.({ event: 'closed', blocks: 0 }));
    },
    stop() { mic.stops++; },
    kill() {
      mic.kills++;
      queueMicrotask(() => mic.onExit());
    },
  };
  return {
    mic,
    start: (callbacks: { onMessage(message: CaptureMessage): void; onExit(): void }) => {
      mic.listener = callbacks.onMessage;
      mic.onExit = callbacks.onExit;
      return capture;
    },
    feed: (blocks: Int16Array[]) => { for (const pcm of blocks) mic.listener?.({ event: 'block', pcm }); },
  };
}
