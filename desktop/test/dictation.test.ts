// The widget's dictation (docs/desktop.md#dictée-locale-dans-le-widget) on synthetic sound: a scripted engine that
// speaks Baruch's protocol, and a microphone the test feeds block by block. No real microphone, no real engine.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { engineCommand, startEngine, type EngineCommand } from '../src/dictation-engine';
import { createSegmenter, type SegmenterEvent } from '../src/dictation-segmenter';
import { stitch } from '../src/dictation-text';
import { createDictation, NOTICES, type DictatedSend, type DictationDeps } from '../src/dictation';
import { fakeMic, fakeRuntime, sound, type Part } from './dictation-audio';
import { tempDir } from './support';

const PLACE = { generation: 1, botId: 'pixel', threadId: 'fil-agenda', botName: 'Pixel' };

function segments(parts: readonly Part[], options: { floorDb?: number } = {}): SegmenterEvent[] {
  const segmenter = createSegmenter();
  return sound(parts, options).blocks.flatMap(block => segmenter.push(block));
}

test('the segmenter sends each phrase at its pause, ends the utterance after the silence, and ignores clicks and steady noise', () => {
  const phrases = segments([
    { silence: 200 }, { word: 'bonjour' }, { silence: 40 }, { word: 'je' }, { silence: 300 }, { word: 'voudrais' }, { word: 'un' },
    { silence: 700 },
  ]);
  assert.deepEqual(phrases.map(event => event.kind), ['speech', 'segment', 'segment', 'end'], 'two phrases, two segments, then the end');
  assert.ok(phrases.every(event => event.kind !== 'segment' || !event.joinsCut), 'cut in pauses only');
  const clicks = segments([{ silence: 300 }, { noise: 40, db: -10 }, { silence: 300 }, { noise: 20, db: -10 }, { silence: 400 }]);
  assert.deepEqual(clicks, [], 'a click shorter than three blocks starts nothing');
  const steady = segments([{ noise: 6_400, db: -35 }]);
  assert.deepEqual(steady.map(event => event.kind), ['silence'], 'a steady fan is no speech: after six seconds, nothing was said');
  const flushed = createSegmenter();
  for (const block of sound([{ silence: 100 }, { word: 'oui' }]).blocks) flushed.push(block);
  assert.deepEqual(flushed.flush().map(event => event.kind), ['segment', 'end'], 'a stop sends what was said');
});

test('noise that flickers at the threshold after the last word does not hold the microphone open: the utterance ends 600 ms after speech', () => {
  // After the voice, the room's noise crosses the threshold one block at a time, as in a quiet recording near -55 dB.
  const flicker = Array.from({ length: 40 }, () => [{ silence: 80 }, { noise: 20, db: -20 }] as const).flat();
  const { blocks, speechEnd } = sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Pixel' }, ...flicker]);
  const segmenter = createSegmenter();
  const ends = blocks.flatMap((block, i) => segmenter.push(block).filter(event => event.kind === 'end').map(() => i));
  assert.equal(ends.length, 1, 'one utterance');
  assert.ok(ends[0]! - speechEnd < 600 / 20 + 2, `the end comes 600 ms after the voice, not after the noise: ${(ends[0]! - speechEnd) * 20} ms`);
  const resumed = sound([{ silence: 200 }, { word: 'bonjour' }, { silence: 300 }, { word: 'Pixel' }, { silence: 700 }]).blocks;
  const again = createSegmenter();
  const kinds = resumed.flatMap(block => again.push(block)).map(event => event.kind);
  assert.deepEqual(kinds, ['speech', 'segment', 'segment', 'end'], 'a real word after a pause still resumes the utterance');
});

test('a long run of speech is cut at its quietest block, and the words at a cut inside speech are kept once', () => {
  const run = segments([{ silence: 200 }, ...Array.from({ length: 12 }, (_, i) => ({ word: (['bonjour', 'je', 'voudrais'] as const)[i % 3]!, ms: 300 })), { silence: 700 }]);
  const cuts = run.filter(event => event.kind === 'segment');
  assert.ok(cuts.length >= 2, 'more than one segment');
  assert.ok(cuts.slice(1).every(event => event.kind === 'segment' && event.joinsCut), 'each next segment starts at a cut inside speech');
  assert.equal(cuts[0]?.kind === 'segment' && cuts[0].joinsCut, false, 'the first one starts after a silence');
  assert.equal(stitch('je voudrais un rendez', 'rendez-vous avec Maëlle', true), 'je voudrais un rendez rendez-vous avec Maëlle',
    'only the same words are the same sound');
  assert.equal(stitch('je voudrais un', 'un rendez-vous', true), 'je voudrais un rendez-vous');
  assert.equal(stitch('je voudrais un rendez-vous,', 'Rendez-vous avec', true), 'je voudrais un rendez-vous, avec');
  assert.equal(stitch('non', 'non merci', false), 'non non merci', 'after a pause, a word said twice stays twice');
  assert.equal(stitch('je', 'euh, voudrais Euh hum', false), 'je voudrais', 'hesitations never reach the draft');
});

function harness(t: TestContext, options: { consent?: boolean; engine?: Record<string, unknown> | 'absent'; mic?: 'opened' | 'refused' | 'silent' } = {}) {
  const root = tempDir(t);
  const command: EngineCommand | null = options.engine === 'absent' ? null : engineCommand(fakeRuntime(root, options.engine ?? {}));
  const fake = fakeMic(options.mic);
  const sends: DictatedSend[] = [];
  const returned: [string, string, string][] = [];
  const logs: Record<string, unknown>[] = [];
  const engines: { requests: number }[] = [];
  let consent = options.consent ?? true;
  const deps: DictationDeps = {
    consent: () => consent,
    engineCommand: () => command,
    startEngine(cmd, onExit) {
      const engine = startEngine(cmd, { parentPid: process.pid, onExit, readyMs: 10_000 });
      const counted = { requests: 0 };
      engines.push(counted);
      t.after(() => engine.close());
      return { ready: engine.ready, close: engine.close, transcribe: pcm => { counted.requests++; return engine.transcribe(pcm); } };
    },
    startCapture: fake.start,
    send: send => { sends.push(send); return true; },
    returnDraft: (place, text) => returned.push([place.botId, place.threadId, text]),
    onChange: () => {},
    log: event => logs.push(event),
  };
  const dictation = createDictation(deps);
  const settled = async () => {
    for (let i = 0; i < 400 && dictation.view().busy; i++) await sleep(25);
    assert.equal(dictation.view().busy, false, 'the dictation settles');
  };
  return { dictation, fake, sends, returned, logs, engines, settled, setConsent: (on: boolean) => { consent = on; } };
}

test('Dicter opens the microphone, « Écoute… » shows only while it is open, and the draft is final once the silence ended the utterance', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  assert.equal(h.fake.mic.opens, 0, 'no microphone when the mode opens');
  h.dictation.dictate();
  assert.equal(h.fake.mic.opens, 1);
  assert.equal(h.dictation.view().listening, true, '« Écoute… »');
  const { blocks } = sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Pixel' }, { silence: 300 }, { word: 'note' }, { word: 'ceci' }, { silence: 700 }]);
  h.fake.feed(blocks);
  assert.equal(h.dictation.view().listening, false, 'the silence closed the microphone by itself');
  assert.equal(h.fake.mic.closes, 1);
  h.dictation.send();
  assert.deepEqual(h.sends, [], 'a partial transcription never leaves: « Envoyer » waits for the last text');
  await h.settled();
  assert.equal(h.dictation.view().draft, 'bonjour Pixel note ceci');
  assert.equal(h.dictation.view().canSend, true);
  assert.deepEqual(h.sends, [], 'nothing leaves by voice alone');
});

test('a hesitation keeps the utterance and leaves no « euh »; a pause longer than the silence ends it', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  h.fake.feed(sound([{ silence: 200 }, { word: 'je' }, { word: 'euh', ms: 400 }, { silence: 400 }, { word: 'voudrais' }, { word: 'un' }, { word: 'rendez-vous' },
    { silence: 1_000 }, { word: 'merci' }]).blocks);
  await h.settled();
  assert.equal(h.dictation.view().draft, 'je voudrais un rendez-vous', 'the word after the long pause came once the microphone was closed');
});

test('noise alone gives no draft and reaches no engine; speech over a steady noise is heard', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  h.fake.feed(sound([{ noise: 6_400, db: -38 }]).blocks);
  await h.settled();
  assert.deepEqual([h.dictation.view().draft, h.dictation.view().notice], ['', NOTICES.nothing]);
  assert.equal(h.engines[0]?.requests, 0, 'no sound went to the engine');
  h.dictation.dictate();
  h.fake.feed(sound([{ silence: 300 }, { word: 'rendez-vous' }, { word: 'demain' }, { silence: 700 }], { floorDb: -45 }).blocks);
  await h.settled();
  assert.equal(h.dictation.view().draft, 'rendez-vous demain');
});

test('the assistant’s own voice played back is only text in the draft: nothing leaves without « Envoyer »', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  // The Bot's synthetic reply, read aloud by the chat while the microphone listens.
  h.fake.feed(sound([{ silence: 200 }, { word: 'le' }, { word: 'rapport' }, { word: 'est' }, { word: 'prêt' }, { silence: 700 }]).blocks);
  await h.settled();
  assert.equal(h.dictation.view().draft, 'le rapport est prêt');
  await sleep(200);
  assert.deepEqual(h.sends, [], 'no send without the person’s « Envoyer »');
  h.dictation.clear();
  assert.equal(h.dictation.view().draft, '');
});

test('the microphone unplugged mid-dictation keeps the words already said and offers the keyboard', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  h.fake.feed(sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Maëlle' }]).blocks);
  h.fake.mic.listener?.({ event: 'lost' });
  h.fake.feed(sound([{ word: 'merci' }]).blocks);
  await h.settled();
  assert.deepEqual([h.dictation.view().draft, h.dictation.view().notice, h.dictation.view().editable], ['bonjour Maëlle', NOTICES.lost, true]);
});

test('words of one dictation are neither doubled nor dropped at a cut, even in speech without pauses', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  const words = ['bonjour', 'je', 'voudrais', 'un', 'rendez-vous', 'avec', 'Maëlle', 'demain', 'à', 'dix', 'heures', 'merci'] as const;
  // Words touch each other: the quietest block of a long run falls inside a word, which both segments then hear.
  h.fake.feed(sound([{ silence: 200 }, ...words.map(word => ({ word, ms: 380 })), { silence: 700 }]).blocks);
  await h.settled();
  assert.ok(h.engines[0] && h.engines[0].requests >= 2, 'cut at least once');
  assert.equal(h.dictation.view().draft, words.join(' '));
});

test('consent off, a missing engine, a refused or silent microphone: no dictation, a French reason, and the keyboard', async t => {
  const off = harness(t, { consent: false });
  off.dictation.modeOpened(PLACE);
  off.dictation.dictate();
  assert.deepEqual([off.fake.mic.opens, off.engines.length, off.dictation.view().notice], [0, 0, NOTICES.consent], 'no engine, no microphone');
  assert.equal(off.dictation.view().editable, true, 'the field takes the keyboard');

  const absent = harness(t, { engine: 'absent' });
  absent.dictation.modeOpened(PLACE);
  absent.dictation.dictate();
  assert.deepEqual([absent.fake.mic.opens, absent.dictation.view().notice], [0, NOTICES.absent], 'never another engine');

  const refused = harness(t, { mic: 'refused' });
  refused.dictation.modeOpened(PLACE);
  refused.dictation.dictate();
  assert.deepEqual([refused.dictation.view().listening, refused.dictation.view().notice], [false, NOTICES.refused]);

  const silent = harness(t, { mic: 'silent' });
  silent.dictation.modeOpened(PLACE);
  silent.dictation.dictate();
  silent.fake.mic.listener?.({ event: 'opened' });
  await sleep(1_700);
  assert.deepEqual([silent.dictation.view().listening, silent.dictation.view().notice], [false, NOTICES.silent]);
});

test('an engine that dies mid-dictation closes the microphone and says so; turning the consent off stops both', async t => {
  const h = harness(t, { engine: { dieAfter: 1 } });
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  h.fake.feed(sound([{ silence: 200 }, { word: 'bonjour' }, { silence: 300 }, { word: 'merci' }, { silence: 300 }, { word: 'oui' }]).blocks);
  await h.settled();
  assert.deepEqual([h.dictation.view().draft, h.dictation.view().notice, h.dictation.view().listening], ['bonjour', NOTICES.stopped, false]);
  h.setConsent(false);
  h.dictation.consentChanged();
  assert.ok(h.fake.mic.stops >= 1, 'the capture helper is stopped');
});

test('mute closes the microphone at once and keeps what was said; a block after the stop is never used', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  h.fake.feed(sound([{ silence: 200 }, { word: 'rendez-vous' }, { word: 'demain' }]).blocks);
  h.dictation.cut('mute', performance.now());
  assert.equal(h.dictation.view().listening, false);
  h.fake.feed(sound([{ word: 'merci' }]).blocks);
  await h.settled();
  assert.equal(h.dictation.view().draft, 'rendez-vous demain');
  assert.ok(h.logs.some(event => event.event === 'dictation-closed' && typeof event.cutMs === 'number'), 'the delay to the confirmation is logged');
});

test('Envoyer hands one reviewed draft with a stable requestId; an edit is a new request; the end of the mode returns a draft to the thread', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  h.fake.feed(sound([{ silence: 200 }, { word: 'rendez-vous' }, { word: 'avec' }, { word: 'Maëlle' }, { silence: 700 }]).blocks);
  await h.settled();
  h.dictation.edit('rendez-vous avec Maël');
  h.dictation.send();
  h.dictation.send();
  assert.equal(h.sends.length, 1, 'one send while the first waits');
  const first = h.sends[0]!;
  assert.deepEqual([first.generation, first.text], [1, 'rendez-vous avec Maël']);
  h.dictation.sent({ ...first, outcome: 'unknown', message: 'Résultat inconnu' });
  h.dictation.send();
  assert.equal(h.sends[1]?.requestId, first.requestId, 'an unknown result is retried with the same requestId');
  h.dictation.sent({ ...first, outcome: 'accepted', message: '' });
  assert.deepEqual([h.dictation.view().draft, h.dictation.view().notice], ['', 'Envoyé à Pixel.']);

  h.dictation.edit('Note pour demain');
  h.dictation.modeEnded(PLACE.generation);
  assert.deepEqual(h.returned, [['pixel', 'fil-agenda', 'Note pour demain']], 'the text joins the thread’s composer; nothing is sent');
  assert.equal(h.sends.length, 2);
});

test('a lock or a sleep ends the mode: the microphone closes at once, the helper stops, and the words said go back to the thread', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  h.fake.feed(sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Maëlle' }]).blocks);
  h.dictation.cut('quit', performance.now());
  h.dictation.modeEnded(PLACE.generation);
  assert.deepEqual([h.dictation.view().listening, h.fake.mic.stops], [false, 1]);
  h.dictation.dictate();
  assert.equal(h.fake.mic.opens, 1, 'no mode, no microphone');
  for (let i = 0; i < 200 && !h.returned.length; i++) await sleep(25);
  assert.deepEqual(h.returned, [['pixel', 'fil-agenda', 'bonjour Maëlle']], 'the last segment is transcribed, then joins the composer; nothing is sent');
  assert.deepEqual(h.sends, []);
});
