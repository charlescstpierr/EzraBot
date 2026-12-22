// The spoken stop (docs/desktop.md#arrêter-le-bot-à-la-voix), through the app's desktop mode as main.ts wires it. The
// engine is scripted: stop-words.test.ts reads the sentences. No real microphone, no real engine, no real desktop.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { otherStops, VOICE_STOP_LOST } from '../src/dictation-notices';
import type { WidgetCommand } from '../src/mode-widget';
import { sound } from './dictation-audio';
import { app, asking, gesturesOf, SEND, until } from './mode-app';

type App = ReturnType<typeof app>;
const LISTENS = 'Agit… · Micro ouvert';
const press = (a: App, command: WidgetCommand, shown?: string) => a.windows.at(-1)!.events.command(command, performance.timeOrigin + performance.now(), shown);
const microphone = (a: App) => a.drawing().details.find(line => line.label === 'Micro')?.value;

/** The person says one phrase, then a pause. The engine reads it as `text`. */
async function say(a: App, text: string) {
  a.texts.push(text);
  a.mic.feed(sound([{ silence: 200 }, { word: 'bonjour' }, { silence: 220 }]).blocks);
  await until(() => a.texts.length === 0);
  await new Promise(resolve => setImmediate(resolve));
}

/** The person dictates an order and sends it: the microphone closes with « Envoyer ». */
async function dictated(a: App) {
  press(a, 'dictate');
  await say(a, 'range mes factures');
  await until(() => a.drawing().draft.send);
  press(a, 'send-draft', a.drawing().draft.text);
  await until(() => microphone(a) === 'Coupé');
}

/** Then the Bot acts on the desktop. */
async function acting() {
  const a = app();
  await a.enter();
  await dictated(a);
  a.desk.consent();
  assert.equal(microphone(a), 'Coupé : s’ouvrira quand le Bot agira', 'GNOME still asks: the Bot does not act yet');
  const instance = a.desk.acting();
  assert.equal(a.drawing().status, LISTENS);
  return { a, instance };
}

test('« arrête » during a gesture stops the Bot as the stop contract says: no gesture after it, and the mode stays open', async () => {
  const { a, instance } = await acting();
  const gesture = a.desk.pilot.gesture(instance, SEND);
  await say(a, 'Arrête.');
  assert.ok(a.windows.at(-1)!.shown.some(state => state.stopping && state.pilot !== 'idle'), '« Arrêt demandé » shows before the Bot is gone');
  assert.deepEqual(await a.desk.pilot.gesture(instance, SEND), { outcome: 'refused', reason: 'no_session' });
  assert.equal((await gesture).outcome, 'unknown', 'the helper ended before it answered');
  await until(() => a.desk.pilot.kind() === 'idle' && !a.drawing().stopping);
  assert.equal(gesturesOf(a).length, 1, 'zero gesture after the stop');
  assert.deepEqual(a.desk.seen.ended, ['interrupt']);
  assert.deepEqual(a.server.sent.filter(message => message.type === 'desktop:stop').map(stop => stop.kind), ['interrupt'], 'the turn stops too');
  assert.deepEqual([a.windows.at(-1)!.closed, microphone(a)], [false, 'Coupé']);
});

test('« stop » between two gestures: the next gesture never leaves, and the delay counts from the end of the word', async () => {
  const { a, instance } = await acting();
  const first = a.desk.pilot.gesture(instance, SEND);
  a.desk.done();
  assert.equal((await first).outcome, 'done');
  await say(a, 'Stop !');
  assert.equal((await a.desk.pilot.gesture(instance, SEND)).outcome, 'refused');
  assert.equal(gesturesOf(a).length, 1);
  await until(() => a.logs.some(event => event.event === 'stop-settled'));
  const settled = a.logs.find(event => event.event === 'stop-settled')!;
  assert.ok(Number(settled.revokeMs) >= 120, `the pause that ends the word is part of the delay: ${String(settled.revokeMs)} ms`);
});

test('a waiting question: « oui, confirmer » does nothing, « arrête » refuses it', async () => {
  const a = app();
  await a.enter();
  await dictated(a);
  const { instance, answer } = await asking(a, false);
  assert.equal(a.drawing().status, 'Attend votre accord · Micro ouvert');
  await say(a, 'Oui, confirmer.');
  assert.equal(a.drawing().question?.ready, true, 'the voice never confirms');
  await say(a, 'Arrête !');
  assert.deepEqual(await answer, { outcome: 'refused', reason: 'interrupt' });
  assert.equal((await a.desk.pilot.gesture(instance, SEND, 'q1')).outcome, 'refused');
  assert.deepEqual(gesturesOf(a), []);
});

test('ordinary speech and noise stop nothing, and what is heard goes to no draft, server, page or log', async () => {
  const { a, instance } = await acting();
  const before = { draft: a.drawing().draft.text, sent: a.server.sent.length };
  for (const text of ['Il ne faut pas arrêter.', 'Le bus s’arrête devant chez Zoé.', 'Le panneau stop est au coin.', '']) await say(a, text);
  a.mic.feed(sound([{ noise: 40, db: -10 }, { silence: 300 }, { noise: 4_000, db: -35 }]).blocks);
  assert.equal(a.drawing().status, LISTENS);
  void a.desk.pilot.gesture(instance, SEND);
  assert.equal(gesturesOf(a).length, 1, 'the Bot goes on');
  assert.equal(a.drawing().draft.text, before.draft);
  assert.equal(a.server.sent.length, before.sent);
  assert.deepEqual([a.dictated, a.returned], [['range mes factures'], []]);
  assert.doesNotMatch(JSON.stringify(a.logs), /arrête|Zoé|panneau/u);
  a.widget.quit();
});

test('the Bot acts and the person never opened the microphone in this mode: it stays closed', async () => {
  const a = app();
  await a.enter();
  a.desk.consent();
  a.desk.acting();
  assert.deepEqual([a.mic.mic.opens, a.drawing().status], [0, 'Agit…']);
  a.widget.quit();
});

test('a dictation the person ended with « Terminer » gives no listening when the Bot acts', async () => {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  press(a, 'mute');
  await until(() => microphone(a) === 'Coupé');
  a.desk.consent();
  a.desk.acting();
  assert.deepEqual([a.mic.mic.opens, a.drawing().status], [1, 'Agit…']);
  a.widget.quit();
});

test('« Couper le micro » ends the listening for good: a word after it does nothing, and the Bot goes on', async () => {
  const { a } = await acting();
  const { opens } = a.mic.mic;
  assert.equal(a.drawing().draft.muteLabel, 'Couper le micro');
  press(a, 'mute');
  a.mic.feed(sound([{ silence: 200 }, { word: 'bonjour' }, { silence: 220 }]).blocks);
  await until(() => microphone(a) === 'Coupé');
  assert.deepEqual([a.drawing().status, a.desk.pilot.kind(), a.mic.mic.opens], ['Agit…', 'acting', opens]);
  a.widget.quit();
});

test('the listening ends with the pilot’s session, and the next session needs a new « Dicter »', async () => {
  const { a } = await acting();
  const { opens } = a.mic.mic;
  a.desk.pilot.stop('user');
  await until(() => a.desk.pilot.kind() === 'idle' && microphone(a) === 'Coupé');
  a.desk.consent();
  a.desk.acting();
  assert.deepEqual([a.drawing().status, a.mic.mic.opens], ['Agit…', opens]);
  a.widget.quit();
});

test('the listening ends with the desktop mode, and with the dictation’s setting', async () => {
  const locked = (await acting()).a;
  locked.power.emit('lock-screen');
  assert.equal(locked.mic.mic.stops, 1, 'the capture helper ends with the mode');
  const { a } = await acting();
  const { opens } = a.mic.mic;
  a.voice.setting = false;
  a.dictation.consentChanged();
  assert.deepEqual([a.mic.mic.stops, a.mic.mic.opens, a.drawing().status], [1, opens, 'Agit…']);
  a.widget.quit();
});

test('an engine or a microphone that fails while it listens shows in the open panel; the other stops still work', async () => {
  const lost = (reason: 'stopped' | 'lost') => `${VOICE_STOP_LOST[reason]} ${otherStops({ asking: false, shortcut: true })}`;
  const failures: [string, (a: App) => void][] = [
    [lost('stopped'), a => a.voice.engineExits()],
    [lost('lost'), a => a.mic.mic.listener?.({ event: 'lost' })],
    [lost('lost'), a => a.mic.mic.onExit()],
  ];
  for (const [notice, fail] of failures) {
    const { a } = await acting();
    const { opens } = a.mic.mic;
    fail(a);
    await until(() => microphone(a) === 'Coupé');
    const drawn = a.drawing();
    assert.deepEqual([drawn.status, drawn.view, drawn.draft.notice, drawn.stopPilot, a.mic.mic.opens], ['Agit… · Voix en panne', 'panel', notice, true, opens]);
    press(a, 'stop-pilot');
    await until(() => a.desk.pilot.kind() === 'idle');
    assert.deepEqual(a.desk.seen.ended, ['user']);
  }
});

test('an engine that died while the microphone was closed starts again when the Bot acts; if it is gone, the widget says so', async () => {
  for (const engine of [true, false]) {
    const a = app();
    await a.enter();
    await dictated(a);
    a.voice.engineExits();
    a.voice.engine = engine;
    a.desk.consent();
    a.desk.acting();
    assert.equal(a.drawing().status, engine ? LISTENS : 'Agit… · Voix en panne');
    a.widget.quit();
  }
});

test('« Dicter » while the Bot acts: the order goes to the draft, « arrête » stops the Bot and stays out of it', async () => {
  const a = app();
  await a.enter();
  a.desk.consent();
  a.desk.acting();
  press(a, 'dictate');
  assert.equal(a.drawing().status, 'Écoute…');
  await say(a, 'ouvre le dossier Factures');
  await until(() => a.drawing().draft.text === 'ouvre le dossier Factures');
  assert.equal(a.desk.pilot.kind(), 'acting');
  await say(a, 'Arrête !');
  await until(() => a.desk.pilot.kind() === 'idle');
  assert.deepEqual([a.desk.seen.ended, a.drawing().draft.text, a.dictation.view().listening], [['interrupt'], 'ouvre le dossier Factures', true],
    'the dictation goes on: the person did not close it');
  a.widget.quit();
});

test('a dictation that closes by itself while the Bot acts gives way to the listening; « Dicter » takes the open microphone back', async () => {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  a.desk.consent();
  a.desk.acting();
  await say(a, 'note ceci');
  await until(() => a.drawing().draft.text === 'note ceci');
  a.mic.feed(sound([{ silence: 3_100 }]).blocks);
  await until(() => a.drawing().status === LISTENS);
  assert.deepEqual([a.mic.mic.opens, a.drawing().draft.editable, a.drawing().draft.send], [1, true, true], 'the draft stays free');
  press(a, 'dictate');
  assert.deepEqual([a.mic.mic.opens, a.mic.mic.closes, a.drawing().status], [1, 0, 'Écoute…'], 'the microphone never closed');
  await say(a, 'merci');
  await until(() => a.drawing().draft.text === 'note ceci merci');
  a.widget.quit();
});

test('« Envoyer » while the microphone listens for a stop leaves it open, even in the middle of a word', async () => {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  a.desk.consent();
  a.desk.acting();
  await say(a, 'note ceci');
  await until(() => a.drawing().draft.text === 'note ceci');
  a.mic.feed(sound([{ silence: 3_100 }]).blocks);
  await until(() => a.drawing().status === LISTENS);
  const word = sound([{ word: 'bonjour' }, { silence: 220 }]).blocks;
  a.texts.push('Arrête !');
  a.mic.feed(word.slice(0, 5));
  press(a, 'send-draft', 'note ceci');
  assert.deepEqual([a.dictated, a.drawing().status], [['note ceci'], LISTENS]);
  a.mic.feed(word.slice(5));
  await until(() => a.desk.pilot.kind() === 'idle');
  assert.deepEqual([a.desk.seen.ended, a.dictated], [['interrupt'], ['note ceci']], 'the word that « Envoyer » fell into still stops the Bot');
});

test('« arrête » said during one session of the pilot, heard after it ended, does not stop the next one', async () => {
  const { a } = await acting();
  press(a, 'dictate');
  a.texts.push('Arrête.');
  a.mic.feed(sound([{ silence: 200 }, { word: 'bonjour' }, { silence: 220 }]).blocks);
  a.desk.pilot.stop('user');
  await until(() => a.desk.pilot.kind() === 'idle');
  a.desk.consent();
  a.desk.acting();
  await until(() => !a.dictation.view().pending);
  assert.deepEqual([a.desk.pilot.kind(), a.desk.seen.ended], ['acting', ['user']]);
  a.widget.quit();
});
