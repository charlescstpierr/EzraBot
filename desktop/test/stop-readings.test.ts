// What was said reaches the right session, engine and draft, in time (docs/desktop.md#arrêter-le-bot-à-la-voix). The engine
// reads the synthetic words from their tones: « oui » stands for « arrête ». No real microphone, engine or desktop.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDictation } from '../src/dictation';
import { EngineError } from '../src/dictation-engine';
import { NOTICES } from '../src/dictation-notices';
import { fakeMic, sound, wordsIn, type Part } from './dictation-audio';
import { app, gesturesOf, press, SEND, until } from './mode-app';
import stopWords = require('../src/stop-words');

type App = ReturnType<typeof app>;
const hear = (a: App, ...parts: Part[]) => a.mic.feed(sound(parts).blocks);
/** The same sound at the pace of a microphone. */
async function live(a: App, ...parts: Part[]) {
  for (const block of sound(parts).blocks) { a.mic.feed([block]); await sleep(20); }
}
const WORD = { word: 'bonjour' } as const;
const ORDER = { word: 'oui' } as const;
const PAUSE = { silence: 240 } as const;
/** The longest wait for a verdict (docs/desktop.md). */
const DEADLINE_MS = 2_500;
const said = (pcm: Int16Array) => wordsIn(pcm).map(word => (word === 'oui' ? 'Arrête.' : `${word[0]!.toUpperCase()}${word.slice(1)}.`)).join(' ');

/** The person dictates, then the Bot acts. The noise floor is known. */
async function dictating() {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  hear(a, { silence: 240 });
  a.voice.hear = (asked, pcm) => Promise.resolve((asked ? 'Attention, ' : '') + said(pcm));
  a.desk.consent();
  return { a, instance: a.desk.acting() };
}
const stopped = (a: App) => until(() => a.desk.pilot.kind() === 'idle').catch(() => assert.fail('the Bot still acts after two seconds'));
const nextSession = async (a: App) => {
  a.desk.pilot.stop('user');
  await stopped(a);
  a.desk.consent();
  a.desk.acting();
};
const drafted = async (a: App) => {
  await until(() => !a.dictation.view().pending);
  return a.drawing().draft.text;
};

test('an order that only the draft’s reading finds does not wait for the phrases said after it', async () => {
  const { a, instance } = await dictating();
  let judged = 0;
  a.voice.hear = async asked => {
    if (!asked) return 'Arrête.';
    await sleep(++judged === 1 ? 650 : 403);
    return 'Attention, bonjour.';
  };
  const began = performance.now();
  for (let phrase = 0; phrase < 11 && a.desk.pilot.kind() === 'acting'; phrase++) {
    await live(a, { word: 'bonjour', ms: 180 }, { silence: 220 });
    const gesture = a.desk.pilot.gesture(instance, SEND);
    a.desk.done();
    await gesture;
  }
  await stopped(a);
  const took = Math.round(performance.now() - began);
  assert.ok(took < DEADLINE_MS, `stopped after ${took} ms, ${gesturesOf(a).length} gestures left`);
  a.widget.quit();
});

test('the draft’s reading has the deadline of an order: an engine that never gives it stops the Bot', async () => {
  const { a } = await dictating();
  a.voice.hear = asked => (asked ? Promise.resolve('Attention, bonjour.') : new Promise(() => {}));
  hear(a, WORD, PAUSE);
  await sleep(DEADLINE_MS - 300);
  assert.equal(a.desk.pilot.kind(), 'acting');
  await sleep(450);
  assert.deepEqual([a.desk.seen.ended, a.drawing().draft.notice], [['interrupt'], NOTICES.late]);
  a.widget.quit();
});

test('a phrase that waits since the session before does not stop this one', async () => {
  const { a } = await dictating();
  let reads = 0;
  a.voice.hear = async () => { if (++reads === 1) await sleep(DEADLINE_MS + 150); return 'Bonjour.'; };
  hear(a, WORD, PAUSE);
  for (let i = 0; i < 4; i++) { await sleep(500); hear(a, { silence: 500 }); }
  await nextSession(a);
  await live(a, { word: 'bonjour', ms: 140 }, { silence: 140 });
  await sleep(500);
  assert.deepEqual([a.desk.pilot.kind(), a.desk.seen.ended], ['acting', ['user']]);
  a.widget.quit();
});

test('a noise of one block before the pilot starts does not date the « arrête » said after it', async () => {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  a.voice.hear = () => Promise.resolve('Arrête.');
  hear(a, { silence: 240 }, { noise: 20, db: -10 }, { silence: 120 });
  a.desk.consent();
  a.desk.acting();
  hear(a, ORDER, PAUSE);
  await stopped(a);
  assert.deepEqual([a.desk.seen.ended, a.drawing().draft.text], [['interrupt'], '']);
  a.widget.quit();
});

for (const reopens of [false, true]) {
  test(`at the end of the mode, the phrases that wait are read by its own engine, for its own draft${reopens ? ', even if another mode opens' : ''}`, async () => {
    const mic = fakeMic();
    const read: string[] = [];
    const returned: string[] = [];
    let engines = 0;
    let release = () => {};
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const dictation = createDictation({
      consent: () => true, engineCommand: () => ({ file: 'parakeet', modelDir: 'modele' }), startCapture: mic.start, stopLead: Int16Array.of(32_767),
      onChange: () => {}, log: () => {}, stopOrder: () => {}, send: () => true, returnDraft: (_place, text) => { returned.push(text); },
      startEngine: () => {
        const engine = ++engines;
        return {
          ready: Promise.resolve(), close: () => { read.push(`${engine} closed`); },
          transcribe: async pcm => {
            await blocked;
            read.push(`${engine} ${pcm[0] === 32_767 ? 'order' : 'draft'} ${wordsIn(pcm).join(' ')}`);
            return said(pcm);
          },
        };
      },
    });
    const open = (generation: number) => dictation.modeOpened({ generation, botId: 'nova', threadId: 'nova', botName: 'Nova' });
    open(1);
    dictation.dictate();
    mic.feed(sound([{ silence: 240 }]).blocks);
    dictation.pilotIs('acting');
    mic.feed(sound([WORD, PAUSE, ORDER, PAUSE]).blocks);
    dictation.pilotIs('stopping');
    dictation.modeEnded(1);
    if (reopens) open(2);
    release();
    await until(() => returned.length > 0);
    assert.deepEqual([read, returned], [['1 order bonjour', '1 draft bonjour', '1 order oui', '1 closed'], ['Bonjour.']]);
    dictation.modeEnded(2);
  });
}

test('an engine that dies before its answer is not a « no »: the Bot stops', async () => {
  const { a } = await dictating();
  a.voice.hear = () => Promise.reject(new EngineError('stopped'));
  hear(a, ORDER, PAUSE);
  await stopped(a);
  assert.deepEqual([a.desk.seen.ended, a.drawing().draft.text, a.drawing().draft.notice], [['interrupt'], '', NOTICES.late]);
  a.widget.quit();
});

test('the words next to an order stay in the draft, before and after it, after a short pause as after a long one', async () => {
  for (const silence of [160, 180, 240, 400]) {
    const { a } = await dictating();
    const pause = { silence } as const;
    hear(a, { silence: 100 }, WORD, pause, ORDER, pause, { word: 'merci' }, { silence: 300 });
    assert.equal(await drafted(a), 'Bonjour. Merci.', `${silence} ms`);
    await stopped(a);
    a.widget.quit();
  }
});

test('a sound from before « Dicter » never reaches the draft, even in the silence kept before the next word', async () => {
  for (const silence of [0, 60, 160, 200]) {
    const { a } = await dictating();
    hear(a, { silence: 6_000 });
    const drafts: string[] = [];
    a.voice.hear = (asked, pcm) => { if (!asked) drafts.push(wordsIn(pcm).join(' ')); return Promise.resolve(said(pcm)); };
    hear(a, { word: 'note', ms: 40 }, ...(silence ? [{ silence }] : []));
    press(a, 'dictate');
    hear(a, { word: 'merci' }, PAUSE);
    assert.deepEqual([await drafted(a), drafts], ['Merci.', ['merci']], `${silence} ms`);
    a.widget.quit();
  }
});

test('a short word after a noise is dictated whole', async () => {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  a.voice.hear = (_asked, pcm) => Promise.resolve(wordsIn(pcm).includes('merci') ? 'Merci.' : '');
  hear(a, { silence: 300 }, { noise: 20, db: -34 }, { silence: 60 }, { word: 'merci', ms: 80 }, { silence: 300 });
  assert.equal(await drafted(a), 'Merci.');
  a.widget.quit();
});

test('blocks captured before « Dicter » that EzraBot reads after it stay out of the draft', async () => {
  const { a } = await dictating();
  hear(a, { silence: 6_000 });
  a.voice.hear = (_asked, pcm) => Promise.resolve(said(pcm));
  a.mic.mic.marks = false;
  press(a, 'dictate');
  hear(a, { word: 'note' }, { silence: 200 });
  a.mic.mic.listener?.({ event: 'mark' });
  hear(a, { silence: 100 }, { word: 'merci' }, PAUSE);
  assert.equal(await drafted(a), 'Merci.');
  a.widget.quit();
});

const SPOKEN = { oui: 'Arrête.', merci: 'Merci.', bonjour: 'Bonjour.' } as Record<string, string>;
const heardIn = (pcm: Int16Array) => wordsIn(pcm).map(word => SPOKEN[word] ?? '').join(' ');

test('words and an order heard as one phrase: the Bot stops, and the words stay in the draft once, at their place', async () => {
  for (const [name, hearing, draft] of [
    ['words', (_asked: boolean, text: string) => text, 'Merci. Bonjour. Merci.'],
    ['heard only when said twice', (asked: boolean, text: string) => (asked && text === 'Bonjour. Arrête.' ? '' : text), 'Merci. Bonjour. Merci.'],
    ['a politeness', (_asked: boolean, text: string) => text.replace('Bonjour. Arrête.', 'Arrête, s’il vous plaît.'), 'Merci. Merci.'],
    ['an order the second reading misses', (asked: boolean, text: string) => (asked ? text : text.replace('Arrête.', 'Arette.')), 'Merci. Merci.'],
  ] as const) {
    const { a } = await dictating();
    a.voice.hear = (asked, pcm) => Promise.resolve(hearing(asked, heardIn(pcm)));
    hear(a, { word: 'merci' }, { silence: 160 }, WORD, { silence: 80 }, ORDER, { silence: 160 }, { word: 'merci' }, PAUSE);
    assert.equal(await drafted(a), draft, name);
    await stopped(a);
    assert.deepEqual(a.desk.seen.ended, ['interrupt'], name);
    a.widget.quit();
  }
});

test('an engine that fails on the end of a sentence loses only that end', async () => {
  const { a } = await dictating();
  a.voice.hear = (asked, pcm) => (!asked && wordsIn(pcm).join() === 'merci' ? Promise.reject(new EngineError('stopped')) : Promise.resolve(heardIn(pcm)));
  hear(a, WORD, { silence: 80 }, ORDER, { silence: 160 }, { word: 'merci' }, PAUSE);
  assert.equal(await drafted(a), 'Bonjour.');
  assert.equal(a.drawing().draft.notice, NOTICES.stopped);
  a.widget.quit();
});

test('an engine that fails on the last words, once the microphone is closed, says so', async () => {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  let fail = () => {};
  a.voice.hear = () => new Promise((_resolve, reject) => { fail = () => reject(new EngineError('stopped')); });
  hear(a, { silence: 240 }, WORD);
  press(a, 'mute');
  await until(() => !a.dictation.view().closing);
  fail();
  assert.equal(await drafted(a), '');
  assert.equal(a.drawing().draft.notice, NOTICES.stopped);
  a.widget.quit();
});

test('an order found after the deadline still stays out of the draft', async () => {
  const { a } = await dictating();
  a.voice.hear = async asked => { await sleep(asked ? DEADLINE_MS + 200 : 0); return asked ? 'Attention, arrête.' : 'Arette.'; };
  hear(a, ORDER, PAUSE);
  for (let i = 0; i < 5; i++) { await sleep(500); hear(a, { silence: 500 }); }
  await stopped(a);
  assert.deepEqual([await drafted(a), a.desk.seen.ended], ['', ['interrupt']]);
  a.widget.quit();
});

test('what was said during one session is no context for the next', async () => {
  const { a } = await dictating();
  a.voice.hear = () => Promise.resolve('Je ne veux pas.');
  hear(a, WORD, { silence: 220 });
  await drafted(a);
  await nextSession(a);
  a.voice.hear = () => Promise.resolve('Arrête.');
  hear(a, { silence: 440 }, WORD, { silence: 220 });
  await stopped(a);
  assert.deepEqual(a.desk.seen.ended, ['user', 'interrupt']);
  a.widget.quit();
});

test('five minutes of speech without a pause keep a few words of context, not all of them', async () => {
  let longest = 0;
  const isStopOrder = stopWords.isStopOrder;
  const spy = mock.method(stopWords, 'isStopOrder', (text: string, before?: string) => {
    longest = Math.max(longest, text.length);
    return isStopOrder(text, before);
  });
  const { a } = await dictating();
  let phrase = 0;
  a.voice.hear = () => Promise.resolve(`le texte de la réunion ${++phrase}`);
  for (let second = 0; second < 300; second += 3) {
    hear(a, { word: 'bonjour', ms: 3_000 });
    await new Promise(resolve => setImmediate(resolve));
  }
  hear(a, PAUSE);
  await drafted(a);
  spy.mock.restore();
  assert.ok(phrase >= 100 && longest < 200, `${longest} characters after ${phrase} readings`);
  a.widget.quit();
});
