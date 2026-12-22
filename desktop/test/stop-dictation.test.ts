// The spoken stop beside the dictation (docs/desktop.md#arrêter-le-bot-à-la-voix), through the app's desktop mode as main.ts
// wires it: one microphone, one ear, the pilot's sessions and the consent. No real microphone, engine or desktop.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { NOTICES } from '../src/dictation-notices';
import type { WidgetCommand } from '../src/mode-widget';
import { sound, type Part } from './dictation-audio';
import { app, gesturesOf, SEND, until } from './mode-app';

type App = ReturnType<typeof app>;
const LISTENS = 'Agit… · Micro ouvert';
const press = (a: App, command: WidgetCommand, shown?: string) => a.windows.at(-1)!.events.command(command, performance.timeOrigin + performance.now(), shown);
const hear = (a: App, ...parts: Part[]) => a.mic.feed(sound(parts).blocks);
/** Waits for what should happen, then lets the assertion say what did. */
const settles = (check: () => boolean) => until(check).catch(() => undefined);
const WORD = { word: 'bonjour' } as const;
const PAUSE = { silence: 220 } as const;
/** The longest wait for a verdict (docs/desktop.md). */
const DEADLINE_MS = 2_500;

/** The person dictates, then the Bot acts: they gave the listening. The noise floor is known. */
async function dictating() {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  hear(a, { silence: 240 });
  a.desk.consent();
  return { a, instance: a.desk.acting() };
}
const nextSession = async (a: App) => {
  a.desk.pilot.stop('user');
  await until(() => a.desk.pilot.kind() === 'idle');
  a.desk.consent();
  a.desk.acting();
};

test('« Terminer » during the microphone’s own close revokes the consent: it does not open again when the Bot acts', async () => {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  a.mic.mic.confirms = false;
  hear(a, { silence: 6_000 });
  assert.equal(a.dictation.view().closing, true);
  a.desk.consent();
  a.desk.acting();
  press(a, 'mute');
  a.mic.mic.listener?.({ event: 'closed', blocks: 300 });
  assert.deepEqual([a.mic.mic.opens, a.drawing().status], [1, 'Agit…']);
  a.widget.quit();
});

test('while the microphone closes and is about to open again for the Bot, its button stays', async () => {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  a.mic.mic.confirms = false;
  hear(a, { silence: 6_000 });
  a.desk.consent();
  a.desk.acting();
  assert.equal(a.drawing().draft.mute, true);
  press(a, 'mute');
  a.mic.mic.listener?.({ event: 'closed', blocks: 300 });
  assert.equal(a.drawing().draft.mute, false);
  a.widget.quit();
});

test('the Bot acted before the desktop mode opened: « arrête » stops it', async () => {
  const a = app();
  a.desk.consent();
  a.desk.acting();
  await a.enter();
  press(a, 'dictate');
  a.texts.push('Arrête.');
  hear(a, { silence: 200 }, WORD, PAUSE);
  await settles(() => a.desk.seen.ended.length > 0);
  assert.deepEqual([a.desk.seen.ended, a.drawing().draft.text], [['interrupt'], '']);
  a.widget.quit();
});

test('« arrête » begun during one session and ended in the next: it stops nothing, and stays out of the draft', async () => {
  const { a } = await dictating();
  a.texts.push('Arrête.');
  hear(a, WORD);
  await nextSession(a);
  hear(a, PAUSE);
  await until(() => !a.dictation.view().pending);
  assert.deepEqual([a.desk.pilot.kind(), a.desk.seen.ended, a.drawing().draft.text], ['acting', ['user'], '']);
  a.widget.quit();
});

const WHOLE_WORD_MS = 300;
/** How long the word is heard in a sound, block by block, whatever its silences and its level. A first sample alone is a mark. */
function voicedMs(pcm: Int16Array): number {
  let voiced = 0;
  for (let at = pcm.length % 320; at < pcm.length; at += 320) if (pcm.subarray(at, at + 320).some(sample => Math.abs(sample) > 1_000)) voiced++;
  return voiced * 20;
}

/** « arrête » with a press of the widget in its second block. The engine knows the word only if it gets its whole sound. */
async function pressInsideOrder(command: 'dictate' | 'send-draft') {
  const { a } = await dictating();
  a.texts.push('note ceci');
  hear(a, WORD, PAUSE);
  await until(() => a.drawing().draft.text === 'note ceci' && a.drawing().draft.send);
  if (command === 'dictate') hear(a, { silence: 3_100 });
  const word = sound([WORD, PAUSE]).blocks;
  a.voice.hear = (asked, pcm) => Promise.resolve(asked && voicedMs(pcm) === WHOLE_WORD_MS ? 'Arrête.' : '');
  a.mic.feed(word.slice(0, 2));
  press(a, command, 'note ceci');
  const { closes } = a.mic.mic;
  a.mic.feed(word.slice(2));
  await settles(() => a.desk.seen.ended.length > 0);
  return { a, closes };
}

test('« Dicter » in the middle of « arrête » loses no part of the word', async () => {
  const { a } = await pressInsideOrder('dictate');
  assert.deepEqual(a.desk.seen.ended, ['interrupt']);
  a.widget.quit();
});

test('« Envoyer » in the middle of « arrête » neither closes the microphone nor loses a part of the word', async () => {
  const { a, closes } = await pressInsideOrder('send-draft');
  assert.deepEqual([a.mic.mic.opens, closes, a.desk.seen.ended], [1, 0, ['interrupt']]);
  a.widget.quit();
});

test('an order that only the draft’s own reading recognises stops the Bot too, and only that order stays out of the draft', async () => {
  const { a, instance } = await dictating();
  a.voice.hear = asked => Promise.resolve(asked ? 'Attention.' : 'Oté, arrête.');
  hear(a, WORD, PAUSE);
  await until(() => !a.dictation.view().pending);
  assert.deepEqual([a.desk.pilot.kind() === 'acting', a.desk.seen.ended, a.drawing().draft.text], [false, ['interrupt'], 'Oté,']);
  assert.equal((await a.desk.pilot.gesture(instance, SEND)).outcome, 'refused');
  a.widget.quit();
});

test('a slow engine: the Bot stops once an order can no longer be excluded, and the panel says why', async () => {
  const { a, instance } = await dictating();
  hear(a, { silence: 6_000 });
  await until(() => a.drawing().status === LISTENS);
  let said = 0;
  a.voice.hear = async () => { const mine = ++said; await sleep(610); return mine === 10 ? 'Arrête.' : 'Bonjour.'; };
  press(a, 'view:icon');
  const { blocks } = sound([{ word: 'bonjour', ms: 120 }, { silence: 140 }]);
  for (let phrase = 0; phrase < 10; phrase++) for (const block of blocks) { a.mic.feed([block]); await sleep(20); }
  const spoken = performance.now();
  while (a.desk.pilot.kind() === 'acting' && performance.now() - spoken < 5_000) {
    const gesture = a.desk.pilot.gesture(instance, SEND);
    a.desk.done();
    await gesture;
    await sleep(50);
  }
  const late = performance.now() - spoken;
  assert.ok(late < DEADLINE_MS, `the last word waited ${Math.round(late)} ms, ${gesturesOf(a).length} gestures left`);
  assert.deepEqual([a.desk.seen.ended, a.drawing().view, a.drawing().draft.notice], [['interrupt'], 'panel', NOTICES.late]);
  a.widget.quit();
});

test('the pilot’s session ends during the microphone’s own close: the next session needs a new « Dicter »', async () => {
  const { a } = await dictating();
  a.mic.mic.confirms = false;
  hear(a, { silence: 6_000 });
  a.desk.pilot.stop('user');
  await until(() => a.desk.pilot.kind() === 'idle');
  a.mic.mic.listener?.({ event: 'closed', blocks: 300 });
  const { opens } = a.mic.mic;
  a.desk.consent();
  a.desk.acting();
  assert.deepEqual([a.mic.mic.opens, a.drawing().status], [opens, 'Agit…']);
  a.widget.quit();
});

test('dictated phrases reach the draft in the order they were said, judged for a stop or not', async () => {
  const { a } = await dictating();
  // The first word is judged, then read; the pilot stops, so the second one is only read.
  const isFirst = (pcm: Int16Array) => pcm.slice(3_200, 3_520).filter((x, i, all) => x > 0 && all[i - 1]! < 0).length < 20;
  let turn = Promise.resolve();
  a.voice.hear = (asked, pcm) => {
    const text = asked ? 'Attention, bonjour.' : isFirst(pcm) ? 'bonjour' : 'merci';
    const answer = turn.then(() => sleep(100)).then(() => text);
    turn = answer.then(() => undefined);
    return answer;
  };
  hear(a, WORD, PAUSE);
  a.desk.pilot.stop('user');
  await until(() => a.desk.pilot.kind() === 'idle');
  hear(a, { word: 'merci' }, PAUSE);
  await until(() => !a.dictation.view().pending);
  assert.equal(a.drawing().draft.text, 'bonjour merci');
  a.widget.quit();
});

test('a dictation without words that ends while the Bot acts never says that the microphone is off', async () => {
  const { a } = await dictating();
  hear(a, { silence: 6_000 });
  await until(() => a.drawing().status === LISTENS);
  assert.doesNotMatch(a.drawing().draft.notice, /micro est coupé/u);
  assert.match(a.drawing().draft.notice, /^Aucune parole entendue\./u);
  a.desk.pilot.stop('user');
  await until(() => a.desk.pilot.kind() === 'idle' && !a.dictation.view().closing);
  assert.equal(a.drawing().draft.notice, NOTICES.nothing, 'now it is');
  a.widget.quit();
});

test('a helper that gives no more blocks while the microphone listens for a stop is a lost microphone', async () => {
  const { a } = await dictating();
  hear(a, { silence: 6_000 });
  await until(() => a.drawing().status === LISTENS);
  hear(a, { silence: 200 });
  await sleep(1_000);
  assert.equal(a.drawing().status, LISTENS);
  await sleep(1_000);
  assert.equal(a.drawing().status, 'Agit… · Voix en panne');
  assert.equal(a.drawing().stopPilot, true);
  a.widget.quit();
});

test('« Couper le micro » is there as soon as GNOME asks, before the microphone opens again, and it holds', async () => {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  a.texts.push('range mes factures');
  hear(a, { silence: 200 }, WORD, PAUSE);
  await until(() => a.drawing().draft.send);
  press(a, 'send-draft', 'range mes factures');
  await until(() => !a.dictation.view().closing);
  assert.equal(a.drawing().draft.mute, false, 'outside a session of the pilot, nothing changes');
  a.desk.consent();
  assert.deepEqual([a.drawing().draft.mute, a.drawing().draft.muteLabel], [true, 'Couper le micro']);
  press(a, 'mute');
  a.desk.acting();
  assert.deepEqual([a.mic.mic.opens, a.drawing().status], [1, 'Agit…']);
  a.widget.quit();
});
