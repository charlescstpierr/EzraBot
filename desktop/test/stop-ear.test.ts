// The ear of the spoken stop (docs/desktop.md#arrêter-le-bot-à-la-voix), on synthetic sound and a scripted engine.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Engine } from '../src/dictation-engine';
import { BLOCK_MS, createSegmenter, SAMPLE_RATE, type Segmenter } from '../src/dictation-segmenter';
import { STOP_CUT, StopEar, type Dictated } from '../src/stop-ear';
import { createOrderReader } from '../src/stop-order';
import { STOP_LATE, VoiceReadings } from '../src/voice-readings';
import { sound, wordsIn, type Part } from './dictation-audio';

const LEAD = new Int16Array(100).fill(1);
const said = (voiceStart: number, voiceEnd: number, joinsCut = false) => ({ voiceStart, voiceEnd, joinsCut });

test('a sentence cut by a short pause stays one sentence; after a long one, « arrête » is an order again', () => {
  const judge = createOrderReader();
  assert.equal(judge('il ne faut pas.', said(0, 40)).order, false);
  assert.equal(judge('arrêtez.', said(55, 80)).order, false, '« il ne faut pas… arrêter »');
  assert.equal(judge('Arrête.', said(200, 220)).order, true, 'the word before is seconds old');
});

test('a cut inside speech is read with what comes before it: a long sentence does not become a short order', () => {
  const judge = createOrderReader();
  judge('tourne à gauche après le panneau.', said(0, 150));
  assert.equal(judge('Stop là.', said(151, 200, true)).order, false);
});

test('the rest of a text is what was said around its order; the end of an order cut in two leaves nothing', () => {
  const judge = createOrderReader();
  assert.deepEqual(judge('Bonjour. Arrête.', said(0, 40)), { order: true, rest: 'Bonjour.' });
  assert.deepEqual(judge('Bonjour, je voudrais un rendez-vous.', said(200, 240)), { order: false, rest: 'Bonjour, je voudrais un rendez-vous.' });
  judge('Arrête', said(400, 440));
  assert.deepEqual(judge('de cliquer.', said(441, 480, true)), { order: true, rest: '' });
});

/** An ear whose engine answers the given texts in order, after `answerMs`. `asked`: the length of each sound it was asked. */
function listening(texts: string[], answerMs = 0) {
  const asked: number[] = [];
  const orders: string[] = [];
  const drafted: string[] = [];
  const state = { session: {} as object | null, dictation: null as Dictated | null, late: 0 };
  const engine: Engine = {
    ready: Promise.resolve(), close: () => {},
    transcribe: async pcm => {
      asked.push(pcm.length);
      await sleep(answerMs);
      return texts.shift() ?? '';
    },
  };
  const readings = new VoiceReadings(engine, {
    acts: session => session === state.session, late: () => { state.late++; }, failed: () => assert.fail('the engine works'), changed: () => {},
  });
  const ear = new StopEar({
    readings, lead: LEAD, acting: () => state.session, dictating: () => state.dictation, now: () => performance.now(), changed: () => {},
    order: session => { orders.push(session === state.session ? 'now' : 'before'); }, words: text => { drafted.push(text); },
  });
  const hear = (parts: readonly Part[]) => { for (const block of sound(parts).blocks) ear.push(block); };
  return { state, asked, orders, drafted, hear, settled: () => new Promise<void>(resolve => { readings.whenEmpty(resolve); }) };
}
const WORD = [{ silence: 200 }, { word: 'oui' }, { silence: 200 }] as const;

test('a quick word the engine does not hear is asked once more, said twice; a longer sound is not', async () => {
  const quick = listening(['Attention.', 'Attention. Arrête. Arrête.']);
  quick.hear(WORD);
  await quick.settled();
  assert.deepEqual(quick.orders, ['now']);
  const [once, twice] = quick.asked as [number, number];
  assert.equal(twice - once, once - LEAD.length, 'the word again, after a silence');
  const long = listening(['Attention.', 'Arrête.']);
  long.hear([{ silence: 200 }, { word: 'oui', ms: 1_400 }, { silence: 200 }]);
  await long.settled();
  assert.deepEqual([long.orders, long.asked.length], [[], 1]);
});

test('the phrases are judged in the order they were said, even when the first one is asked twice', async () => {
  const h = listening(['', 'Attention, il ne faut pas', 'Attention, arrêter']);
  h.hear([...WORD, ...WORD]);
  await h.settled();
  assert.deepEqual([h.orders, h.asked.length], [[], 3]);
});

test('speech outside the pilot’s sessions never reaches the engine for a stop; a dictated phrase belongs to the session of its voice', async () => {
  const h = listening(['Arrête.']);
  h.state.session = null;
  h.hear(WORD);
  await h.settled();
  assert.deepEqual(h.asked, []);
  h.state.dictation = { from: 0, voiceAt: 0, spoke: false };
  h.state.session = {};
  h.hear([{ silence: 200 }, { word: 'oui' }]);
  h.state.session = {};
  h.hear([{ silence: 200 }]);
  await h.settled();
  assert.deepEqual([h.orders, h.drafted], [['before'], []], 'an order for a session that is over: kept out of the draft all the same');
});

test('an engine that falls behind: an order can no longer be excluded after `ageMs`, or once too many phrases wait; noise alone never counts', async () => {
  const slow = listening([], STOP_LATE.ageMs * 2);
  slow.hear(WORD);
  await sleep(STOP_LATE.ageMs - 200);
  assert.equal(slow.state.late, 0);
  await sleep(300);
  assert.equal(slow.state.late, 1);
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

test('the test engine reads the words of a synthetic sound', () => {
  const { blocks } = sound([{ silence: 200 }, { word: 'bonjour' }, { silence: 100 }, { word: 'oui' }, { word: 'merci' }]);
  const pcm = new Int16Array(blocks.length * SAMPLE_RATE / 50);
  blocks.forEach((block, i) => pcm.set(block, i * block.length));
  assert.deepEqual(wordsIn(pcm), ['bonjour', 'oui', 'merci']);
});
