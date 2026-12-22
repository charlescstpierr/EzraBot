// Who may leave the microphone open for the spoken stop, and what the widget says of it (docs/desktop.md#arrêter-le-bot-à-la-voix),
// through the app's desktop mode as main.ts wires it. The Bot can click the widget like the person: its click is a real one (#443).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { WidgetCommand } from '../src/mode-widget';
import { sound, type Part } from './dictation-audio';
import { app, asking, until } from './mode-app';

type App = ReturnType<typeof app>;
const LISTENS = 'Agit… · Micro ouvert';
const press = (a: App, command: WidgetCommand) => a.windows.at(-1)!.events.command(command, performance.timeOrigin + performance.now());
const hear = (a: App, ...parts: Part[]) => a.mic.feed(sound(parts).blocks);
const start = (a: App) => { a.desk.consent(); return a.desk.acting(); };
const stopped = (a: App) => until(() => a.desk.pilot.kind() === 'idle');
const microphone = (a: App) => a.drawing().details.find(line => line.label === 'Micro')?.value;
/** Long enough to end a dictation without words. */
const NOTHING = { silence: 6_200 } as const;

test('« Dicter » pressed while the pilot acts or asks GNOME opens an ordinary dictation: it ends as ever, and the microphone closes', async () => {
  for (const kind of ['acting', 'consenting'] as const) {
    const a = app();
    await a.enter();
    a.desk.consent();
    if (kind === 'acting') a.desk.acting();
    press(a, 'dictate');
    assert.equal(a.drawing().draft.muteLabel, 'Terminer la dictée', kind);
    if (kind === 'consenting') a.desk.acting();
    hear(a, NOTHING);
    await sleep(20);
    assert.deepEqual([a.drawing().status, microphone(a), a.mic.mic.opens, a.mic.mic.closes], ['Agit…', 'Coupé', 1, 1], kind);
    a.widget.quit();
  }
});

test('an ordinary dictation still running at the end of a session gives the next session nothing; an order said in it stops the Bot', async () => {
  const a = app();
  await a.enter();
  start(a);
  press(a, 'dictate');
  a.texts.push('Arrête.');
  hear(a, { silence: 200 }, { word: 'bonjour' }, { silence: 220 });
  await stopped(a);
  assert.deepEqual([a.desk.seen.ended, a.drawing().status, a.mic.mic.closes], [['interrupt'], 'Écoute…', 0], 'the dictation goes on');
  start(a);
  hear(a, NOTHING);
  await sleep(20);
  assert.deepEqual([a.drawing().status, a.mic.mic.opens, a.mic.mic.closes], ['Agit…', 1, 1]);
  a.widget.quit();
});

test('« Dicter » pressed before the pilot starts gives the listening, and an ordinary dictation inside the session takes nothing from it', async () => {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  hear(a, { silence: 240 });
  start(a);
  hear(a, NOTHING);
  assert.deepEqual([a.drawing().status, a.mic.mic.closes], [LISTENS, 0]);
  press(a, 'dictate');
  hear(a, NOTHING);
  assert.deepEqual([a.drawing().status, a.mic.mic.closes], [LISTENS, 0]);
  a.widget.quit();
});

test('a « Dicter » pressed before the end of a session, or with no time, gives no listening when it arrives after it', async () => {
  const last = (at?: number) => (a: App) => { a.windows.at(-1)!.events.command('dictate', at); };
  for (const [name, dictate, listens] of [
    ['during the session', (a: App, during: number) => last(during)(a), false],
    ['just at its end', (a: App) => last(performance.timeOrigin + performance.now())(a), false],
    ['without a time', (a: App) => last()(a), false],
    ['after it', async (a: App) => { await sleep(300); press(a, 'dictate'); }, true],
  ] as const) {
    const a = app();
    await a.enter();
    start(a);
    const during = performance.timeOrigin + performance.now();
    press(a, 'stop-pilot');
    await stopped(a);
    await dictate(a, during);
    assert.equal(a.drawing().status, 'Écoute…', name);
    start(a);
    hear(a, NOTHING);
    await sleep(20);
    assert.deepEqual([a.drawing().status, a.mic.mic.closes], listens ? [LISTENS, 0] : ['Agit…', 1], name);
    a.widget.quit();
  }
});

test('a session that ends while GNOME still asks withdraws the consent: the next one opens no microphone', async () => {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  hear(a, NOTHING);
  await until(() => !a.dictation.view().closing);
  a.desk.consent();
  assert.equal(microphone(a), 'Coupé : s’ouvrira quand le Bot agira');
  press(a, 'stop-pilot');
  await stopped(a);
  start(a);
  assert.deepEqual([a.drawing().status, microphone(a), a.mic.mic.opens], ['Agit…', 'Coupé', 1]);
  a.widget.quit();
});

test('the notice says that the microphone is off only once it is: not while it opens for the Bot, nor before the helper confirms a close', async () => {
  const opening = app();
  await opening.enter();
  press(opening, 'dictate');
  hear(opening, NOTHING);
  await until(() => microphone(opening) === 'Coupé');
  assert.equal(opening.drawing().draft.notice, 'Aucune parole entendue. Le micro est coupé.');
  opening.mic.mic.answer = 'silent';
  start(opening);
  assert.deepEqual([microphone(opening), opening.drawing().draft.notice], ['Ouverture du micro…', 'Aucune parole entendue.']);
  opening.widget.quit();
  const closing = app();
  await closing.enter();
  press(closing, 'dictate');
  closing.mic.mic.confirms = false;
  hear(closing, NOTHING);
  assert.deepEqual([microphone(closing), closing.drawing().draft.notice], ['Fermeture du micro…', 'Aucune parole entendue.']);
  closing.widget.quit();
});

test('a voice failure during a question is said in the question, also to a screen reader, without the mouse, which stops nothing then', async () => {
  const a = app();
  await a.enter();
  press(a, 'dictate');
  hear(a, NOTHING);
  const { answer } = await asking(a, false);
  a.voice.engineExits();
  await until(() => !a.dictation.view().closing);
  const { hint, announce } = a.drawing().question!;
  for (const text of [hint, announce]) {
    assert.match(text, /dire « arrête » n’arrête plus le Bot\. Pour l’arrêter : pressez Ctrl\+Alt\+B ou cliquez sur « Arrêter le Bot »\./u);
    assert.doesNotMatch(text, /bougez la souris/u);
  }
  a.widget.quit();
  await answer;
});

test('Ctrl+Alt+B is named as a stop only if GNOME gave it to the session', async () => {
  for (const shortcut of [true, false]) {
    const a = app({ shortcut });
    await a.enter();
    press(a, 'dictate');
    hear(a, NOTHING);
    start(a);
    a.voice.engineExits();
    await until(() => microphone(a) === 'Coupé');
    const { notice } = a.drawing().draft;
    assert.match(notice, /bougez la souris.*« Arrêter le Bot »/u);
    assert.equal(notice.includes('Ctrl+Alt+B'), shortcut, notice);
    a.widget.quit();
  }
});
