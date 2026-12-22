import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Engine } from '../src/dictation-engine';
import { BLOCK_MS, createSegmenter, SAMPLE_RATE, type Segment, type Segmenter } from '../src/dictation-segmenter';
import { createStopEar, STOP_CUT } from '../src/stop-ear';
import { sound } from './dictation-audio';

const LEAD = new Int16Array(100).fill(1);
const segment = (voiceStart: number, voiceEnd: number, patch: Partial<Segment> = {}): Segment =>
  ({ kind: 'segment', pcm: new Int16Array(SAMPLE_RATE / 2).fill(500), joinsCut: false, voiceStart, voiceEnd, ...patch });

/** An engine that answers the given texts in order, and keeps the length of each sound it was asked. */
function scripted(...texts: string[]): Engine & { asked: number[] } {
  const asked: number[] = [];
  return { asked, ready: Promise.resolve(), close: () => {}, transcribe: pcm => { asked.push(pcm.length); return Promise.resolve(texts.shift() ?? ''); } };
}

test('a sentence cut by a short pause stays one sentence; after a long one, « arrête » is an order again', async () => {
  const engine = scripted('Attention, il ne faut pas.', 'Attention, arrêtez.', 'Attention. Arrête.');
  const ear = createStopEar(LEAD);
  assert.equal(await ear.hears(engine, segment(0, 40)), false);
  assert.equal(await ear.hears(engine, segment(55, 80)), false, '« il ne faut pas… arrêter »');
  assert.equal(await ear.hears(engine, segment(200, 220)), true, 'the word before is seconds old');
});

test('a cut inside speech is read with what comes before it: a long sentence does not become a short order', async () => {
  const engine = scripted('Attention, tourne à gauche après le panneau.', 'Attention. Stop est rouge.');
  const ear = createStopEar(LEAD);
  await ear.hears(engine, segment(0, 150));
  assert.equal(await ear.hears(engine, segment(151, 200, { joinsCut: true })), false);
});

test('a quick word the engine does not hear is asked once more, said twice; a longer sound is not', async () => {
  const engine = scripted('Attention.', 'Attention. Arrête. Arrête.', 'Attention.');
  const ear = createStopEar(LEAD);
  assert.equal(await ear.hears(engine, segment(0, 20)), true);
  assert.equal(engine.asked[1]! - engine.asked[0]!, SAMPLE_RATE / 2 + SAMPLE_RATE / 10, 'the word again, after a silence');
  assert.equal(await ear.hears(engine, segment(100, 200, { pcm: new Int16Array(SAMPLE_RATE * 2).fill(500) })), false);
  assert.equal(engine.asked.length, 3);
});

test('the phrases answer in the order they were said, even when the first one is asked twice', async () => {
  const engine = scripted('', 'Attention, il ne faut pas', 'Attention, arrêter');
  const ear = createStopEar(LEAD);
  const answers: number[] = [];
  const both = [segment(0, 20), segment(30, 50)].map((part, i) => ear.hears(engine, part).then(order => { answers.push(i); return order; }));
  assert.deepEqual([await Promise.all(both), answers], [[false, false], [0, 1]]);
});

test('a voice that fades far below its loudest block is over, even above the noise; the dictation still waits for it', () => {
  const { blocks } = sound([{ silence: 200 }, { word: 'oui' }, { noise: 1_000, db: -45 }]);
  const cutAfter = (segmenter: Segmenter) => blocks.findIndex(block => segmenter.push(block).some(event => event.kind === 'segment'));
  assert.equal(cutAfter(createSegmenter(STOP_CUT)) + 1, (200 + 300 + STOP_CUT.pauseMs) / BLOCK_MS);
  assert.equal(cutAfter(createSegmenter()), -1);
});
