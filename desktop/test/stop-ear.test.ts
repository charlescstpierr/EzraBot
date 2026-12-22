// The ear of the spoken stop (docs/desktop.md#arrêter-le-bot-à-la-voix), on synthetic sound and a scripted engine.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Engine } from '../src/dictation-engine';
import { BLOCK_MS, createSegmenter, SAMPLE_RATE, type Segmenter } from '../src/dictation-segmenter';
import { createOrderReader, STOP_CUT, STOP_LATE, StopEar } from '../src/stop-ear';
import { sound, type Part } from './dictation-audio';

const LEAD = new Int16Array(100).fill(1);
const said = (voiceStart: number, voiceEnd: number, joinsCut = false) => ({ voiceStart, voiceEnd, joinsCut });

test('a sentence cut by a short pause stays one sentence; after a long one, « arrête » is an order again', () => {
  const isOrder = createOrderReader();
  assert.equal(isOrder('il ne faut pas.', said(0, 40)), false);
  assert.equal(isOrder('arrêtez.', said(55, 80)), false, '« il ne faut pas… arrêter »');
  assert.equal(isOrder('Arrête.', said(200, 220)), true, 'the word before is seconds old');
});

test('a cut inside speech is read with what comes before it: a long sentence does not become a short order', () => {
  const isOrder = createOrderReader();
  isOrder('tourne à gauche après le panneau.', said(0, 150));
  assert.equal(isOrder('Stop là.', said(151, 200, true)), false);
});

/** An ear whose engine answers the given texts in order, after `answerMs`. `asked`: the length of each sound it was asked. */
function listening(texts: string[], answerMs = 0) {
  const asked: number[] = [];
  const heard: string[] = [];
  const state = { session: {} as object | null, late: 0 };
  const engine: Engine = {
    ready: Promise.resolve(), close: () => {},
    transcribe: async pcm => {
      asked.push(pcm.length);
      await sleep(answerMs);
      return texts.shift() ?? '';
    },
  };
  const ear = new StopEar({
    lead: LEAD, acting: () => state.session, engine: () => engine, order: (session, at) => { heard.push(session === state.session ? 'now' : 'before'); void at; },
    late: () => { state.late++; }, failed: () => assert.fail('the engine works'), now: () => performance.now(),
  });
  const hear = (parts: readonly Part[]) => { for (const block of sound(parts).blocks) ear.push(block); };
  return { ear, state, asked, heard, hear, settled: () => ear.orderIn(0, ear.blocks) };
}
const WORD = [{ silence: 200 }, { word: 'oui' }, { silence: 200 }] as const;

test('a quick word the engine does not hear is asked once more, said twice; a longer sound is not', async () => {
  const quick = listening(['Attention.', 'Attention. Arrête. Arrête.']);
  quick.hear(WORD);
  assert.equal(await quick.settled(), true);
  const [once, twice] = quick.asked as [number, number];
  assert.equal(twice - once, once - LEAD.length, 'the word again, after a silence');
  const long = listening(['Attention.', 'Arrête.']);
  long.hear([{ silence: 200 }, { word: 'oui', ms: 1_400 }, { silence: 200 }]);
  assert.equal(await long.settled(), false);
  assert.equal(long.asked.length, 1);
});

test('the phrases are judged in the order they were said, even when the first one is asked twice', async () => {
  const h = listening(['', 'Attention, il ne faut pas', 'Attention, arrêter']);
  h.hear([...WORD, ...WORD]);
  assert.equal(await h.settled(), false);
  assert.equal(h.asked.length, 3);
});

test('speech outside the pilot’s sessions never reaches the engine for a stop; a phrase belongs to the session of its first sound', async () => {
  const h = listening(['Arrête.', 'Arrête.']);
  h.state.session = null;
  h.hear(WORD);
  assert.equal(await h.settled(), false);
  assert.deepEqual(h.asked, []);
  h.state.session = {};
  h.hear([{ silence: 200 }, { word: 'oui' }]);
  h.state.session = {};
  h.hear([{ silence: 200 }]);
  assert.equal(await h.settled(), true, 'an order, for who must keep it out of a draft');
  assert.deepEqual(h.heard, ['before']);
});

test('an engine that falls behind is given up after `ageMs`, or once too many phrases wait; noise alone never is', async () => {
  const slow = listening([], STOP_LATE.ageMs * 2);
  slow.hear(WORD);
  await sleep(STOP_LATE.ageMs - 200);
  assert.equal(slow.state.late, 0);
  await sleep(300);
  assert.equal(slow.state.late, 1);
  assert.equal(await slow.settled(), false, 'nothing waits any more');
  const many = listening([], 1_000);
  for (let i = 0; i < STOP_LATE.phrases; i++) many.hear(WORD);
  assert.equal(many.state.late, 0);
  many.hear(WORD);
  assert.equal(many.state.late, 1);
  const quiet = listening([]);
  quiet.hear([{ noise: 6_000, db: -35 }]);
  assert.deepEqual([quiet.asked, quiet.state.late], [[], 0]);
});

test('a voice that fades far below its loudest block is over, even above the noise; the dictation still waits for it', () => {
  const { blocks } = sound([{ silence: 200 }, { word: 'oui' }, { noise: 1_000, db: -45 }]);
  const cutAfter = (segmenter: Segmenter) => blocks.findIndex(block => segmenter.push(block).some(event => event.kind === 'segment'));
  assert.equal(cutAfter(createSegmenter(STOP_CUT)) + 1, (200 + 300 + STOP_CUT.pauseMs) / BLOCK_MS);
  assert.equal(cutAfter(createSegmenter()), -1);
});
