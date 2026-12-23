// What the server hears of each stop, through the app's desktop mode as main.ts wires it (docs/desktop.md#trace-des-gestes): its kind,
// and who asked for it when the app knows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sound } from './dictation-audio';
import { app, asking, gesturesOf, oldServerReads, press, SEND, until } from './mode-app';

type App = ReturnType<typeof app>;
type Stop = { name: string; stop(a: App): void | Promise<void>; told: [kind: string, cause?: string] | null; session: string };

async function hears(a: App, answer: () => Promise<string>) {
  a.voice.hear = answer;
  press(a, 'dictate');
  a.mic.feed(sound([{ silence: 200 }, { word: 'bonjour' }, { silence: 220 }]).blocks);
  await until(() => a.desk.pilot.kind() !== 'acting');
}

/** « Interrompre la réponse » shows only while the thread works. */
const replies = (a: App) => a.widget.report({ generation: 1, activity: 'replying', reply: '' });

const STOPS: Stop[] = [
  { name: 'the red square', stop: a => press(a, 'stop'), told: ['quit', 'user'], session: 'user' },
  { name: '« Arrêter le mode bureau » in the menus', stop: a => { a.widget.quit(); }, told: ['quit', 'user'], session: 'user' },
  { name: '« Interrompre la réponse »', stop: a => { replies(a); press(a, 'interrupt'); }, told: ['interrupt', 'user'], session: 'user' },
  { name: '« Reprendre la main »', stop: a => press(a, 'takeover'), told: ['takeover', 'user'], session: 'user' },
  { name: '« arrête »', stop: a => hears(a, () => Promise.resolve('Arrête.')), told: ['interrupt', 'voice'], session: 'voice' },
  { name: '« Arrêter le Bot »', stop: a => press(a, 'stop-pilot'), told: null, session: 'user' },
  { name: 'Ctrl+Alt+B', stop: a => a.desk.says({ event: 'ended', reason: 'shortcut' }), told: null, session: 'shortcut' },
  { name: 'a hand on the mouse', stop: a => a.desk.says({ event: 'ended', reason: 'human' }), told: null, session: 'human' },
  { name: 'a dictation that cannot exclude an order', stop: a => hears(a, () => Promise.reject(new Error('moteur mort'))), told: ['interrupt', 'caution'], session: 'caution' },
  { name: 'a widget that fails', stop: a => a.windows.at(-1)!.events.failed(), told: ['quit'], session: 'quit' },
  { name: 'a widget window that closes', stop: a => a.windows.at(-1)!.events.closed(), told: ['quit'], session: 'quit' },
  { name: 'the lock', stop: a => { a.power.emit('lock-screen'); }, told: ['quit'], session: 'quit' },
  { name: 'sleep', stop: a => { a.power.emit('suspend'); }, told: ['quit'], session: 'quit' },
  { name: 'the chat leaves the mode', stop: a => { a.leaveFromChat(); }, told: ['quit'], session: 'quit' },
  { name: 'the lock, heard by the pilot first', stop: a => a.desk.pilot.stop('locked'), told: null, session: 'locked' },
  { name: 'the server is lost', stop: a => a.desk.pilot.stop('server-lost'), told: null, session: 'server_lost' },
  { name: 'the app closes', stop: a => { void a.desk.pilot.dispose(); }, told: null, session: 'quit' },
];

/** What the server heard after `from`: each stop of the contract with the cause said right before it, then why the session with GNOME ended. */
function heard(a: App, from: number) {
  const sent = a.server.sent.slice(from);
  const stops = sent.flatMap((message, at) => {
    if (message.type !== 'desktop:stop') return [];
    assert.ok(oldServerReads(message), 'an old server reads the stop');
    const said = sent[at - 1];
    return [said?.type === 'desktop:stop:cause' && said.generation === message.generation && said.epoch === message.epoch ? [message.kind, said.cause] : [message.kind]];
  });
  assert.equal(sent.filter(message => message.type === 'desktop:stop:cause').length, stops.filter(stop => stop.length === 2).length, 'no cause without its stop');
  const ends = sent.filter(message => message.type === 'desktop:pilot:state' && message.kind === 'stopping').map(({ cause }) => cause);
  return { stops, ends };
}

for (const { name, stop, told, session } of STOPS) {
  test(`${name}: the server hears who stopped the Bot, between two gestures, during one and during a question, and nothing leaves after it`, async () => {
    for (const moment of ['between', 'during', 'question'] as const) {
      const a = app();
      const { instance, answer } = moment === 'question' ? await asking(a) : { instance: await acts(a), answer: null };
      const gesture = moment === 'during' ? a.desk.pilot.gesture(instance, SEND) : null;
      const from = a.server.sent.length;
      const left = gesturesOf(a).length;
      await stop(a);
      assert.deepEqual(heard(a, from), { stops: told ? [told] : [], ends: [session] }, moment);
      if (answer) assert.deepEqual(await answer, { outcome: 'refused', reason: session });
      assert.equal((await a.desk.pilot.gesture(instance, SEND, answer ? 'q1' : undefined)).outcome, 'refused', moment);
      await gesture;
      assert.equal(gesturesOf(a).length, left, `${moment}: zero gesture after the stop`);
      a.widget.quit();
    }
  });
}

test('an old server, which knows no cause, still revokes the Chromium driver at each stop of the person: no gesture leaves after it', async () => {
  for (const { name, stop, told } of STOPS.filter(({ told: heardAs }) => heardAs?.length === 2)) {
    const a = app();
    await acts(a);
    assert.equal(await a.server.renew(), null, 'the Chromium driver may act');
    const bound = a.server.lease.generation();
    assert.equal(a.server.lease.depart(bound), true);
    await stop(a);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(a.server.lease.refusal(bound), 'stopped', `${name} (${told?.join()})`);
    assert.equal(a.server.lease.depart(bound), false, name);
    a.widget.quit();
  }
});

async function acts(a: App) {
  await a.enter();
  a.desk.consent();
  return a.desk.acting();
}
