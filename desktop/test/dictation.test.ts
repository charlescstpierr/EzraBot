// The widget's dictation (docs/desktop.md#dictée-locale-dans-le-widget) on synthetic sound: a scripted engine that
// speaks Baruch's protocol, and a microphone the test feeds block by block. No real microphone, no real engine.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { engineCommand, startEngine, type EngineCommand } from '../src/dictation-engine';
import { createSegmenter, type SegmenterEvent } from '../src/dictation-segmenter';
import { stitch, withoutFillers } from '../src/dictation-text';
import { DICTATION_LIMITS, NOTICES } from '../src/dictation-notices';
import { createDictation, type DictatedSend, type DictationDeps } from '../src/dictation';
import { micDetail } from '../src/widget-dictation';
import { fakeMic, fakeRuntime, sound, type Part } from './dictation-audio';
import { tempDir } from './support';

const PLACE = { generation: 1, botId: 'pixel', threadId: 'fil-agenda', botName: 'Pixel' };

function segments(parts: readonly Part[], options: { floorDb?: number } = {}): SegmenterEvent[] {
  const segmenter = createSegmenter();
  return sound(parts, options).blocks.flatMap(block => segmenter.push(block));
}

test('the segmenter sends each phrase at its pause, never ends the listening, and ignores clicks and steady noise', () => {
  const phrases = segments([
    { silence: 200 }, { word: 'bonjour' }, { silence: 40 }, { word: 'je' }, { silence: 300 }, { word: 'voudrais' }, { word: 'un' },
    { silence: 3_000 },
  ]);
  assert.deepEqual(phrases.map(event => event.kind), ['speech', 'segment', 'speech', 'segment'], 'two phrases, two segments, and no end of its own');
  assert.ok(phrases.every(event => event.kind !== 'segment' || !event.joinsCut), 'cut in pauses only');
  const clicks = segments([{ silence: 300 }, { noise: 40, db: -10 }, { silence: 300 }, { noise: 20, db: -10 }, { silence: 400 }]);
  assert.deepEqual(clicks, [], 'a click shorter than three blocks starts nothing');
  const steady = segments([{ noise: 6_400, db: -35 }]);
  assert.deepEqual(steady, [], 'a steady fan is no speech');
  const flushed = createSegmenter();
  for (const block of sound([{ silence: 100 }, { word: 'oui' }]).blocks) flushed.push(block);
  assert.equal(flushed.pending, true, 'speech started, its segment is not cut yet');
  assert.deepEqual(flushed.flush().map(event => event.kind), ['segment'], 'a stop sends what was said');
  assert.equal(flushed.pending, false);
});

test('noise that flickers at the threshold after the last word cuts the phrase at its pause and starts nothing more', () => {
  // After the voice, the room's noise crosses the threshold one block at a time, as in a quiet recording near -55 dB.
  const flicker = Array.from({ length: 40 }, () => [{ silence: 80 }, { noise: 20, db: -20 }] as const).flat();
  const { blocks, speechEnd } = sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Pixel' }, ...flicker]);
  const segmenter = createSegmenter();
  const cuts = blocks.flatMap((block, i) => segmenter.push(block).filter(event => event.kind === 'segment').map(event => ({ i, event })));
  assert.equal(cuts.length, 1, 'one phrase');
  assert.ok(cuts[0]!.i - speechEnd < 200 / 20 + 3, `the phrase leaves at its pause, not after the noise: ${(cuts[0]!.i - speechEnd) * 20} ms`);
  assert.equal(cuts[0]!.event.kind === 'segment' && cuts[0]!.event.voiceEnd, speechEnd, 'the segment says where the voice ended');
  assert.equal(segmenter.pending, false, 'the noise is no speech: nothing is pending');
  const resumed = sound([{ silence: 200 }, { word: 'bonjour' }, { silence: 300 }, { word: 'Pixel' }, { silence: 700 }]).blocks;
  const again = createSegmenter();
  const kinds = resumed.flatMap(block => again.push(block)).map(event => event.kind);
  assert.deepEqual(kinds, ['speech', 'segment', 'speech', 'segment'], 'a real word after a pause starts the next phrase');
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
  assert.equal(stitch('demain nous', 'nous sommes chez Maëlle', true), 'demain nous nous sommes chez Maëlle',
    'French says « nous nous » and « vous vous »: alone at a cut, they were said twice');
  assert.equal(stitch('vous', 'Vous trompez', true), 'vous Vous trompez');
  assert.equal(stitch('demain nous nous', 'nous nous voyons', true), 'demain nous nous voyons', 'two words heard twice are still one sound');
  assert.equal(stitch('je', 'euh, voudrais Euh hum', false), 'je voudrais', 'hesitations never reach the draft');
  assert.equal(withoutFillers('Coupe la planche à 5 mm de plus'), 'Coupe la planche à 5 mm de plus', 'a unit is no hesitation');
  assert.equal(withoutFillers('Mmh, hmm, je note'), 'je note');
});

function harness(t: TestContext, options: { consent?: boolean; engine?: Record<string, unknown> | 'absent'; mic?: 'opened' | 'refused' | 'silent' } = {}) {
  const root = tempDir(t);
  const command: EngineCommand | null = options.engine === 'absent' ? null : engineCommand(fakeRuntime(root, options.engine ?? {}));
  const fake = fakeMic(options.mic);
  const sends: DictatedSend[] = [];
  const returned: [string, string, string, string | null][] = [];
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
    returnDraft: (place, text, requestId) => returned.push([place.botId, place.threadId, text, requestId]),
    stopLead: new Int16Array(0),
    stopOrder: () => {},
    onChange: () => {},
    log: event => logs.push(event),
  };
  const dictation = createDictation(deps);
  const settled = async () => {
    for (let i = 0; i < 400 && dictation.view().busy; i++) await sleep(25);
    assert.equal(dictation.view().busy, false, 'the dictation settles');
  };
  /** Every word heard is in the draft; the microphone may still listen. */
  const final = async () => {
    for (let i = 0; i < 400 && dictation.view().pending; i++) await sleep(25);
    assert.equal(dictation.view().pending, false, 'the draft is final');
  };
  const draftIs = async (text: string) => {
    for (let i = 0; i < 400 && dictation.view().draft !== text; i++) await sleep(25);
    assert.equal(dictation.view().draft, text);
  };
  /** « Terminer »: the widget's mute. */
  const finish = async () => {
    dictation.cut('mute', performance.now());
    await settled();
  };
  return { dictation, fake, sends, returned, logs, engines, settled, final, draftIs, finish, setConsent: (on: boolean) => { consent = on; } };
}

test('Dicter opens the microphone, « Écoute… » shows while it is open, and the draft is final at each pause while it listens', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  assert.equal(h.fake.mic.opens, 0, 'no microphone when the mode opens');
  h.dictation.dictate();
  assert.equal(h.fake.mic.opens, 1);
  assert.equal(h.dictation.view().listening, true, '« Écoute… »');
  const { blocks } = sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Pixel' }, { silence: 300 }, { word: 'note' }, { word: 'ceci' }, { silence: 700 }]);
  h.fake.feed(blocks);
  assert.equal(h.dictation.view().pending, true, 'the phrases wait for their text');
  h.dictation.send(h.dictation.view().draft);
  assert.deepEqual(h.sends, [], 'a partial transcription never leaves: « Envoyer » waits for the last text');
  await h.final();
  assert.deepEqual([h.dictation.view().draft, h.dictation.view().listening, h.dictation.view().canSend], ['bonjour Pixel note ceci', true, true],
    'the draft is final and « Envoyer » is ready while the microphone still listens');
  assert.equal(h.fake.mic.closes, 0);
  assert.deepEqual(h.sends, [], 'nothing leaves by voice alone');
  await h.finish();
  h.dictation.dictate();
  h.fake.feed(sound([{ silence: 200 }, { word: 'merci' }, { silence: 300 }]).blocks);
  await h.final();
  assert.equal(h.dictation.view().draft, 'bonjour Pixel note ceci merci', 'a new « Dicter » adds to the draft, never replaces it');
  await h.finish();
});

test('a silent pause of 1 to 1.8 s inside speech keeps the microphone open: every word of both parts reaches the draft', async t => {
  for (const pause of [1_000, 1_800]) {
    const h = harness(t);
    h.dictation.modeOpened(PLACE);
    h.dictation.dictate();
    // The engine answers during the pause, as it does at the real pace of the microphone.
    h.fake.feed(sound([{ silence: 200 }, { word: 'je' }, { word: 'voudrais' }, { word: 'un' }, { silence: 200 }]).blocks);
    await h.draftIs('je voudrais un');
    h.fake.feed(sound([{ silence: pause }]).blocks);
    assert.equal(h.dictation.view().listening, true, `${pause} ms: the microphone still listens`);
    h.fake.feed(sound([{ word: 'rendez-vous' }, { word: 'demain' }, { silence: 200 }]).blocks);
    await h.final();
    assert.equal(h.dictation.view().draft, 'je voudrais un rendez-vous demain', `${pause} ms`);
    await h.finish();
  }
});

test('a hesitation keeps the dictation open and leaves no « euh »', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  h.fake.feed(sound([{ silence: 200 }, { word: 'je' }, { word: 'euh', ms: 400 }, { silence: 400 }, { word: 'voudrais' }, { word: 'un' }, { word: 'rendez-vous' },
    { silence: 1_000 }, { word: 'euh' }, { silence: 1_500 }, { word: 'merci' }, { silence: 200 }]).blocks);
  await h.final();
  assert.equal(h.dictation.view().draft, 'je voudrais un rendez-vous merci');
  await h.finish();
});

test('a breath before the first phrase, then 1 s of silence, closes nothing: the speech after it is heard', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  // Loud enough to start speech and to reach the engine, which hears no word in it.
  h.fake.feed(sound([{ silence: 300 }, { noise: 160, db: -25 }, { silence: 200 }]).blocks);
  await h.final();
  assert.equal(h.engines[0]?.requests, 1, 'the breath went to the engine');
  h.fake.feed(sound([{ silence: 1_000 }]).blocks);
  assert.equal(h.dictation.view().listening, true, 'a breath is no word: the silence after it closes nothing');
  h.fake.feed(sound([{ word: 'bonjour' }, { word: 'Pixel' }, { silence: 200 }]).blocks);
  await h.final();
  assert.deepEqual([h.dictation.view().draft, h.dictation.view().notice], ['bonjour Pixel', '']);
  await h.finish();
});

test('voice without words, as a quiet reader the engine cannot follow, keeps the microphone open; six seconds of silence after it close it', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  for (let i = 0; i < 3; i++) {
    h.fake.feed(sound([{ silence: 3_800 }, { noise: 160, db: -25 }, { silence: 200 }]).blocks);
    await h.final();
  }
  assert.equal(h.dictation.view().listening, true, 'voice came less than six seconds apart for 12 s');
  h.fake.feed(sound([{ silence: 5_700 }]).blocks);
  assert.equal(h.dictation.view().listening, true);
  h.fake.feed(sound([{ silence: 200 }]).blocks);
  assert.equal(h.dictation.view().listening, false, 'six seconds after the last voice');
  await h.final();
  assert.equal(h.dictation.view().notice, NOTICES.nothing);
  await h.settled();
});

test('the microphone closes by itself after `closeMs` of silence after the last words, even with noise flickering at the threshold', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  const { blocks, speechEnd } = sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Pixel' }, { silence: 200 }]);
  h.fake.feed(blocks);
  await h.final();
  const flicker = Array.from({ length: 200 }, () => [{ silence: 80 }, { noise: 20, db: -20 }] as const).flat();
  const rest = sound(flicker).blocks;
  const closeBlocks = DICTATION_LIMITS.closeMs / 20;
  const open = closeBlocks - (blocks.length - speechEnd) - 1;
  h.fake.feed(rest.slice(0, open));
  assert.equal(h.dictation.view().listening, true, 'one block short of closeMs: still listening');
  h.fake.feed(rest.slice(open, open + 1));
  assert.equal(h.dictation.view().listening, false, 'closeMs after the voice, the noise holds nothing open');
  await h.settled();
  assert.equal(h.logs.find(event => event.event === 'dictation-closed')?.reason, 'quiet');
  assert.deepEqual([h.dictation.view().draft, h.dictation.view().notice], ['bonjour Pixel', '']);
});

test('« Envoyer » leaves only a final draft, the one the widget showed: it waits for pending speech, refuses newer text, then closes the microphone first', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  h.fake.feed(sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Pixel' }, { silence: 200 }]).blocks);
  await h.final();
  const seen = h.dictation.view().draft;
  assert.equal(h.dictation.view().canSend, true, '« Envoyer » is ready while the microphone listens');
  // The person speaks on: an onset whose segment is not cut yet.
  h.fake.feed(sound([{ word: 'note' }, { word: 'ceci' }]).blocks);
  assert.deepEqual([h.dictation.view().pending, h.dictation.view().canSend], [true, false]);
  h.dictation.send(seen);
  assert.deepEqual([h.sends.length, h.dictation.view().notice], [0, NOTICES.changed], 'speech pending at receipt: refused, whatever the button showed');
  h.fake.feed(sound([{ silence: 200 }]).blocks);
  await h.final();
  h.dictation.send(seen);
  assert.deepEqual([h.sends.length, h.dictation.view().listening], [0, true], 'text came after that view: refused, the draft shows again');
  assert.equal(h.dictation.view().draft, 'bonjour Pixel note ceci');
  h.dictation.send(null);
  assert.equal(h.sends.length, 0, 'no view, no send');
  h.dictation.send(h.dictation.view().draft);
  assert.deepEqual(h.sends.map(send => send.text), ['bonjour Pixel note ceci'], 'what the person saw');
  assert.deepEqual([h.dictation.view().listening, h.fake.mic.closes], [false, 1], 'the microphone closed first');
  await h.settled();
  assert.equal(h.logs.find(event => event.event === 'dictation-closed')?.reason, 'send');
  h.fake.feed(sound([{ word: 'merci' }, { silence: 300 }]).blocks);
  assert.equal(h.engines[0]?.requests, 2, 'nothing heard after « Envoyer » reaches the engine');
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
  await h.final();
  assert.equal(h.dictation.view().draft, 'rendez-vous demain');
  await h.finish();
});

test('the assistant’s own voice played back is only text in the draft: nothing leaves without « Envoyer »', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  // The Bot's synthetic reply, read aloud by the chat while the microphone listens.
  h.fake.feed(sound([{ silence: 200 }, { word: 'le' }, { word: 'rapport' }, { word: 'est' }, { word: 'prêt' }, { silence: 700 }]).blocks);
  await h.final();
  assert.equal(h.dictation.view().draft, 'le rapport est prêt');
  await sleep(200);
  assert.deepEqual(h.sends, [], 'no send without the person’s « Envoyer »');
  await h.finish();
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

test('a capture helper that dies while the microphone is open says the microphone went away, and keeps the words', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  h.fake.feed(sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Maëlle' }]).blocks);
  h.fake.mic.onExit();
  await h.settled();
  assert.deepEqual([h.dictation.view().listening, h.dictation.view().notice, h.dictation.view().draft], [false, NOTICES.lost, 'bonjour Maëlle']);
});

test('a close the helper never confirms says « Fermeture du micro… », then the helper is killed and the draft is free again', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  h.fake.feed(sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Maëlle' }, { silence: 200 }]).blocks);
  await h.final();
  h.fake.mic.confirms = false;
  const askedAt = performance.now();
  h.dictation.cut('mute', askedAt);
  assert.deepEqual([h.dictation.view().listening, h.dictation.view().closing, micDetail(h.dictation.view())], [false, true, 'Fermeture du micro…'],
    'never « Coupé » before the helper confirms');
  await h.settled();
  const waited = performance.now() - askedAt;
  assert.equal(h.fake.mic.kills, 1, 'the helper is killed');
  assert.ok(waited >= DICTATION_LIMITS.closeConfirmMs - 5 && waited < DICTATION_LIMITS.closeConfirmMs + 500, `closed after ${Math.round(waited)} ms`);
  assert.deepEqual([h.dictation.view().closing, micDetail(h.dictation.view()), h.dictation.view().editable], [false, 'Coupé', true]);
  assert.deepEqual([h.dictation.view().draft, h.dictation.view().notice], ['bonjour Maëlle', ''], 'a closing asked for is no lost microphone');
  assert.equal(h.logs.find(event => event.event === 'dictation-closed')?.reason, 'mute');
  assert.ok(h.logs.some(event => event.event === 'dictation-close-unconfirmed'));
  h.fake.mic.confirms = true;
  h.dictation.dictate();
  assert.equal(h.dictation.view().listening, true, 'a new « Dicter » starts a new helper');
  await h.finish();
});

test('words of one dictation are neither doubled nor dropped at a cut, even in speech without pauses', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  const words = ['bonjour', 'je', 'voudrais', 'un', 'rendez-vous', 'avec', 'Maëlle', 'demain', 'à', 'dix', 'heures', 'merci'] as const;
  // Words touch each other: the quietest block of a long run falls inside a word, which both segments then hear.
  h.fake.feed(sound([{ silence: 200 }, ...words.map(word => ({ word, ms: 380 })), { silence: 700 }]).blocks);
  await h.final();
  assert.ok(h.engines[0] && h.engines[0].requests >= 2, 'cut at least once');
  assert.equal(h.dictation.view().draft, words.join(' '));
  await h.finish();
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

test('a helper that never says « opened » shows « Ouverture du micro… », then gives up with a reason and frees the draft', async t => {
  const h = harness(t, { mic: 'silent' });
  h.dictation.modeOpened(PLACE);
  h.dictation.dictate();
  assert.deepEqual([h.dictation.view().listening, micDetail(h.dictation.view())], [false, 'Ouverture du micro…'], 'never « Coupé » while it opens');
  await sleep(DICTATION_LIMITS.openMs + 200);
  assert.deepEqual([h.fake.mic.closes, h.dictation.view().notice], [1, NOTICES.silent], 'the opening is given up, with the reason');
  await h.settled();
  assert.deepEqual([micDetail(h.dictation.view()), h.dictation.view().editable, h.dictation.view().canDictate], ['Coupé', true, true]);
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
  await h.final();
  await h.finish();
  h.dictation.edit('rendez-vous avec Maël');
  h.dictation.send('rendez-vous avec Maël');
  h.dictation.send('rendez-vous avec Maël');
  assert.equal(h.sends.length, 1, 'one send while the first waits');
  const first = h.sends[0]!;
  assert.deepEqual([first.generation, first.text], [1, 'rendez-vous avec Maël']);
  h.dictation.sent({ ...first, outcome: 'unknown', message: 'Résultat inconnu' });
  h.dictation.send('rendez-vous avec Maël');
  assert.equal(h.sends[1]?.requestId, first.requestId, 'an unknown result is retried with the same requestId');
  h.dictation.sent({ ...first, outcome: 'accepted', message: '' });
  assert.deepEqual([h.dictation.view().draft, h.dictation.view().notice], ['', 'Envoyé à Pixel.']);

  h.dictation.edit('Note pour demain');
  h.dictation.modeEnded(PLACE.generation);
  assert.deepEqual(h.returned, [['pixel', 'fil-agenda', 'Note pour demain', null]], 'the text joins the thread’s composer; nothing is sent');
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
  assert.deepEqual(h.returned, [['pixel', 'fil-agenda', 'bonjour Maëlle', null]], 'the last segment is transcribed, then joins the composer; nothing is sent');
  assert.deepEqual(h.sends, []);
});

test('the mode ends while « Envoyer » waits for the page: the draft goes back with its requestId, and the page keeps it only if nothing left', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.edit('rappeler Zoé demain');
  h.dictation.send('rappeler Zoé demain');
  const [sent] = h.sends;
  assert.ok(sent);
  // The page reloads, or switches thread, before it handles the send: no result ever comes.
  h.dictation.modeEnded(PLACE.generation);
  assert.deepEqual(h.returned, [['pixel', 'fil-agenda', 'rappeler Zoé demain', sent.requestId]]);
  h.dictation.sent({ ...sent, outcome: 'accepted', message: '' });
  assert.equal(h.returned.length, 1, 'a late result changes nothing');

  // An unknown result keeps the requestId: the page's send book still holds that send, and shows it in the thread.
  const unknown = harness(t);
  unknown.dictation.modeOpened(PLACE);
  unknown.dictation.edit('Note');
  unknown.dictation.send('Note');
  unknown.dictation.sent({ ...unknown.sends[0]!, outcome: 'unknown', message: 'Résultat inconnu' });
  unknown.dictation.modeEnded(PLACE.generation);
  assert.deepEqual(unknown.returned, [['pixel', 'fil-agenda', 'Note', unknown.sends[0]!.requestId]]);
});

test('a send the page blocked before it left keeps its requestId for the retry, and shows the page’s reason', async t => {
  const h = harness(t);
  h.dictation.modeOpened(PLACE);
  h.dictation.edit('rappeler Zoé demain');
  h.dictation.send('rappeler Zoé demain');
  const first = h.sends[0]!;
  const reason = 'Le stockage local est plein ou en erreur : le message n’est pas parti. Libérez de l’espace puis réessayez.';
  h.dictation.sent({ ...first, outcome: 'blocked', message: reason });
  assert.deepEqual([h.dictation.view().notice, h.dictation.view().draft, h.dictation.view().canSend], [reason, 'rappeler Zoé demain', true]);
  h.dictation.send('rappeler Zoé demain');
  assert.equal(h.sends[1]?.requestId, first.requestId, 'the send book keeps a frozen copy under this requestId: the retry uses it');
  h.dictation.sent({ ...first, outcome: 'refused', message: 'Refusé.' });
  h.dictation.send('rappeler Zoé demain');
  assert.notEqual(h.sends[2]?.requestId, first.requestId, 'after a refusal, a new request');
});
