// The question to the person (docs/desktop.md#confirmer-un-geste-sensible), driven as the server drives it: raw messages on the
// private link, a real pilot on a real stop authority, and a double of the helper that writes down what would reach GNOME.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createDesktopPilot, type IndicatorEvents, type PilotStop } from '../src/desktop-pilot';
import { createStopAuthority } from '../src/driver-lease';
import { ANSWER_MS, APPROVAL_MS, SETTLE_MS, SHOWN_MS } from '../src/pilot-confirm';
import type { PilotCommand, PilotHelperCallbacks, PilotHelperMessage } from '../src/pilot-helper';
import { PILOT_MESSAGES, servePilotLink } from '../src/pilot-link';

const SEND = { kind: 'click', x: 40, y: 50, button: 'left', count: 1 } as const;
const KEYS = { kind: 'keys', keys: ['ctrl', 'enter'] } as const;
const SUMMARY = 'Envoyer le courriel fictif à Léa';

type Message = Record<string, unknown>;

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: PilotCommand[] = [];
  const told: Message[] = [];
  const logs: Message[] = [];
  const ended: PilotStop[] = [];
  let now = 0;
  let helper: PilotHelperCallbacks | null = null;
  let indicator: IndicatorEvents | null = null;
  let hear: (raw: unknown) => void = () => {};
  const screen = { shortcut: true, keyboardHere: false };
  const authority = createStopAuthority();
  const pilot = createDesktopPilot({
    authority, unsupported: () => null, clock: { now: () => now, wall: () => now },
    openIndicator: events => { indicator = events; return { acting: () => {}, asking: () => {}, close: () => {} }; },
    spawnHelper: callbacks => {
      helper = callbacks;
      return { send: command => { sent.push(command); return true; }, stop: () => {}, kill: () => {} };
    },
    onChange: () => {}, onQuestion: () => {}, onEnded: reason => ended.push(reason), keyboardHere: () => screen.keyboardHere, log: event => logs.push(event),
  });
  servePilotLink(pilot, { send: message => told.push(message), on: listener => { hear = listener; }, off: () => {} }, event => logs.push(event));
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const say = (message: PilotHelperMessage) => helper!.onMessage(message);
  const last = () => sent.at(-1)!;
  const h = {
    pilot, authority, sent, told, logs, ended, screen, flush, say,
    gestures: () => sent.flatMap(command => (command.op === 'gesture' ? [command.gesture] : [])),
    helperDies: () => helper!.onExit({ code: null, protocol: false }),
    closeIndicator: () => indicator!.stop('indicator-closed'),
    async tick(ms: number) { now += ms; t.mock.timers.tick(ms); await flush(); },
    /** GNOME's consent, up to the open session. */
    open() {
      pilot.start();
      indicator!.ready();
      say({ event: 'consenting' });
      say({ event: 'started', width: 1920, height: 1080, logicalWidth: 1920, logicalHeight: 1080, shortcut: true });
      return pilot.session()!.instance;
    },
    async ask(instance: string, patch: Message = {}, id = 'q1') {
      hear({ type: PILOT_MESSAGES.confirm, id, instance, gesture: SEND, effect: 'send', summary: SUMMARY, ...patch });
      await flush();
    },
    async held() { say({ event: 'held', id: last().id, shortcut: screen.shortcut }); await flush(); },
    async armed() { say({ event: 'armed', id: last().id }); await flush(); },
    /** The question on the widget, its buttons open. */
    async waiting(instance: string, patch: Message = {}) {
      await h.ask(instance, patch);
      await h.held();
      pilot.question.shown('q1');
      await h.tick(SETTLE_MS);
    },
    /** The person said yes and their mouse rests. */
    async approved(instance: string) {
      await h.waiting(instance);
      pilot.question.decide('q1', true);
      await flush();
      await h.armed();
      assert.equal(h.answer()?.outcome, 'approved');
    },
    /** One gesture asked by the server, answered by the helper when it reaches it. */
    async gesture(instance: string, gesture: unknown, approval?: string) {
      const before = sent.length;
      hear({ type: PILOT_MESSAGES.gesture, id: `g${told.length}`, instance, gesture, ...(approval === undefined ? {} : { approval }) });
      if (sent.length > before) say({ event: 'done', id: last().id, outcome: 'done', reason: 'sent' });
      await flush();
      const { outcome, reason } = told.at(-1)!;
      return [outcome, reason];
    },
    hear: (message: Message) => hear(message),
    answer: (id = 'q1') => told.find(message => message.type === PILOT_MESSAGES.answer && message.id === id),
    finish() { pilot.stop('user'); helper?.onExit({ code: 0, protocol: false }); },
  };
  return h;
}

test('confirming gives exactly one gesture, the one asked, and sends nothing by itself: a fresh image fits in between', async t => {
  const h = setup(t);
  const instance = h.open();
  await h.approved(instance);
  assert.deepEqual(h.answer(), { type: PILOT_MESSAGES.answer, id: 'q1', outcome: 'approved', expiresInMs: APPROVAL_MS });
  assert.deepEqual(h.gestures(), []);
  h.hear({ type: PILOT_MESSAGES.frame, id: 'f1', instance });
  assert.equal(h.sent.at(-1)!.op, 'frame', 'the server reads the screen again before it spends the approval');
  h.say({ event: 'done', id: h.sent.at(-1)!.id, outcome: 'refused', reason: 'no_frame' });
  await h.flush();
  assert.deepEqual(await h.gesture(instance, SEND, 'q1'), ['done', 'sent']);
  assert.deepEqual(await h.gesture(instance, SEND, 'q1'), ['refused', 'approval'], 'a second use');
  assert.deepEqual(h.gestures(), [SEND]);
  h.finish();
});

test('while the question waits, no gesture and no image request reaches the helper, whatever the caller, until it watches the hand again', async t => {
  const h = setup(t);
  const instance = h.open();
  const blocked = async (label: string) => {
    for (const approval of [undefined, 'q1']) {
      assert.deepEqual(await h.gesture(instance, SEND, approval), ['refused', 'confirming'], label);
      assert.deepEqual(await h.gesture(instance, { kind: 'keys', keys: ['enter'] }, approval), ['refused', 'confirming'], label);
    }
    assert.deepEqual(await h.pilot.gesture(instance, SEND), { outcome: 'refused', reason: 'confirming' }, label);
    assert.deepEqual(await h.pilot.frame(instance), { ok: false, reason: 'confirming' }, label);
    await h.ask(instance, {}, 'q2');
    assert.equal(h.answer('q2')?.reason, 'confirming', `${label}: one question at a time`);
  };
  await h.ask(instance);
  await blocked('before the helper paused');
  await h.held();
  await blocked('before the widget drew it');
  h.pilot.question.shown('q1');
  await blocked('during the first second');
  await h.tick(SETTLE_MS);
  await blocked('while the person thinks');
  h.pilot.question.decide('q1', true);
  await h.flush();
  assert.equal(h.answer(), undefined, 'the server hears yes only once the hand is watched again');
  await blocked('while the mouse still moves');
  await h.armed();
  assert.equal(h.answer()?.outcome, 'approved');
  assert.deepEqual(h.sent.map(command => command.op), ['hold', 'resume']);
  h.finish();
});

test('the question waits for no gesture in flight: it is refused as busy and nothing pauses', async t => {
  const h = setup(t);
  const instance = h.open();
  h.hear({ type: PILOT_MESSAGES.gesture, id: 'g1', instance, gesture: { kind: 'move', x: 1, y: 1 } });
  await h.ask(instance);
  assert.deepEqual([h.answer()?.outcome, h.answer()?.reason], ['refused', 'busy']);
  assert.deepEqual(h.sent.map(command => command.op), ['gesture']);
  h.say({ event: 'done', id: 1, outcome: 'done', reason: 'sent' });
  await h.flush();
  assert.deepEqual(await h.gesture(instance, SEND), ['done', 'sent'], 'the pilot goes on');
  h.finish();
});

test('a click or a shortcut that comes too early, or names another question, confirms nothing', async t => {
  const h = setup(t);
  const instance = h.open();
  const press = () => {
    h.pilot.question.decide('q1', true);
    h.say({ event: 'confirm' });
  };
  await h.ask(instance);
  press();
  await h.held();
  press();
  h.pilot.question.shown('autre');
  h.pilot.question.shown('q1');
  press();
  await h.tick(SETTLE_MS - 1);
  press();
  await h.flush();
  assert.equal(h.sent.at(-1)!.op, 'hold', 'one second after the drawing at the earliest');
  await h.tick(1);
  h.pilot.question.decide('autre', true);
  await h.flush();
  assert.equal(h.sent.at(-1)!.op, 'hold');
  h.say({ event: 'confirm' });
  await h.flush();
  await h.armed();
  assert.equal(h.answer()?.outcome, 'approved', 'the shortcut confirms once the question is open');
  h.finish();
});

for (const [label, reason, end] of [
  ['the person refuses', 'refused', async (h: ReturnType<typeof setup>) => h.pilot.question.decide('q1', false)],
  ['the person says nothing', 'silence', async (h: ReturnType<typeof setup>) => h.tick(ANSWER_MS)],
  ['the server withdraws the question', 'withdrawn', async (h: ReturnType<typeof setup>) => h.hear({ type: PILOT_MESSAGES.withdraw, id: 'q1' })],
] as const) {
  test(`${label}: zero gesture, the server hears why, and the Bot can go on once the mouse rests`, async t => {
    const h = setup(t);
    const instance = h.open();
    await h.waiting(instance);
    await end(h);
    h.pilot.question.decide('q1', true);
    await h.flush();
    await h.armed();
    assert.deepEqual(h.answer(), { type: PILOT_MESSAGES.answer, id: 'q1', outcome: 'refused', reason });
    assert.deepEqual(await h.gesture(instance, SEND, 'q1'), ['refused', 'approval']);
    assert.deepEqual(h.gestures(), []);
    assert.deepEqual(await h.gesture(instance, { kind: 'move', x: 2, y: 2 }), ['done', 'sent'], 'an ordinary gesture may leave again');
    h.finish();
  });
}

test('a question no widget shows is refused in seconds, never waited for in silence', async t => {
  const h = setup(t);
  const instance = h.open();
  await h.ask(instance);
  await h.held();
  await h.tick(SHOWN_MS);
  await h.armed();
  assert.equal(h.answer()?.reason, 'not_shown');
  h.finish();
});

test('every stop answers the question at once with its reason, and the next session knows nothing of the approval', async t => {
  const h = setup(t);
  for (const [reason, stop] of [
    ['interrupt', () => h.authority.stop('interrupt')], ['quit', () => h.authority.stop('quit')],
    ['user', () => h.pilot.stop('user')], ['locked', () => h.say({ event: 'ended', reason: 'locked' })], ['shortcut', () => h.say({ event: 'ended', reason: 'shortcut' })],
    ['portal_closed', () => h.say({ event: 'ended', reason: 'portal-closed' })], ['server_lost', () => h.pilot.stop('server-lost')],
    ['indicator_closed', () => h.closeIndicator()], ['helper_exit', () => h.helperDies()],
  ] as const) {
    h.told.length = 0;
    const instance = h.open();
    await h.waiting(instance);
    stop();
    await h.flush();
    assert.deepEqual(h.answer(), { type: PILOT_MESSAGES.answer, id: 'q1', outcome: 'refused', reason }, reason);
    h.helperDies();
    assert.equal((await h.gesture(h.open(), SEND, 'q1'))[1], 'approval', `${reason}: a new session`);
    h.finish();
  }
  const instance = h.open();
  h.told.length = 0;
  await h.approved(instance);
  h.finish();
  assert.deepEqual(await h.gesture(instance, SEND, 'q1'), ['refused', 'no_session']);
  assert.deepEqual(await h.gesture(h.open(), SEND, 'q1'), ['refused', 'approval'], 'an approval of the session before');
  assert.deepEqual(h.gestures(), []);
  h.finish();
});

test('a yes followed by a mouse that never rests is no approval: the hand ended the session', async t => {
  const h = setup(t);
  const instance = h.open();
  await h.waiting(instance);
  h.pilot.question.decide('q1', true);
  await h.flush();
  h.say({ event: 'ended', reason: 'human' });
  await h.flush();
  assert.deepEqual([h.answer()?.outcome, h.answer()?.reason], ['refused', 'human']);
  h.finish();
});

test('an approval is worth the next gesture only, exactly the asked one, for a short time', async t => {
  const h = setup(t);
  const instance = h.open();
  for (const [label, use] of [
    ['another place', () => h.gesture(instance, { ...SEND, x: 41 }, 'q1')], ['a double click', () => h.gesture(instance, { ...SEND, count: 2 }, 'q1')],
    ['another approval', () => h.gesture(instance, SEND, 'autre')], ['too late', async () => { await h.tick(APPROVAL_MS); return h.gesture(instance, SEND, 'q1'); }],
  ] as const) {
    h.told.length = 0;
    await h.approved(instance);
    assert.deepEqual(await use(), ['refused', 'approval'], label);
    assert.deepEqual(await h.gesture(instance, SEND, 'q1'), ['refused', 'approval'], `${label}: the approval is spent`);
  }
  assert.deepEqual(h.gestures(), []);
  h.told.length = 0;
  await h.approved(instance);
  const other = { kind: 'move', x: 3, y: 3 } as const;
  assert.deepEqual(await h.gesture(instance, other), ['done', 'sent'], 'an ordinary gesture leaves');
  assert.deepEqual(await h.gesture(instance, SEND, 'q1'), ['refused', 'approval'], 'and ends the approval: the screen is no longer the one the person saw');
  assert.deepEqual(h.gestures(), [other]);
  h.finish();
});

test('a keyboard gesture is confirmed by the shortcut only, and never leaves while EzraBot has the keyboard', async t => {
  const h = setup(t);
  const instance = h.open();
  const confirmed = async () => {
    h.told.length = 0;
    await h.waiting(instance, { gesture: KEYS });
    h.pilot.question.decide('q1', true);
    await h.flush();
    assert.equal(h.sent.at(-1)!.op, 'hold', 'a click on the widget would take the keyboard');
    h.say({ event: 'confirm' });
    await h.flush();
    await h.armed();
  };
  await confirmed();
  assert.deepEqual(await h.gesture(instance, KEYS, 'q1'), ['done', 'sent']);
  await confirmed();
  h.screen.keyboardHere = true;
  assert.deepEqual(await h.gesture(instance, KEYS, 'q1'), ['refused', 'focus']);
  assert.deepEqual(h.gestures(), [KEYS]);
  h.told.length = 0;
  h.screen.shortcut = false;
  await h.ask(instance, { gesture: KEYS });
  await h.held();
  assert.equal(h.pilot.question.view()?.stage.kind, 'closed', 'GNOME refused the shortcut: no button the person could press for nothing');
  await h.armed();
  assert.equal(h.answer()?.reason, 'no_shortcut');
  h.finish();
});

test('a malformed question pauses nothing: unknown effect, hidden characters, too long, off the screen, another session', async t => {
  const h = setup(t);
  const instance = h.open();
  const wrong: [Message, string][] = [
    [{ effect: 'mine' }, 'invalid'], [{ summary: '' }, 'invalid'], [{ summary: ' ' }, 'invalid'], [{ summary: 'a'.repeat(161) }, 'invalid'],
    [{ summary: 'Annuler\u202e reyovnE' }, 'invalid'], [{ summary: 'deux\nlignes' }, 'invalid'], [{ gesture: { kind: 'shell' } }, 'invalid'],
    [{ gesture: { ...SEND, x: 1920 } }, 'outside'], [{ instance: 'ancienne' }, 'no_session'],
  ];
  for (const [n, [patch, reason]] of wrong.entries()) {
    await h.ask(instance, patch, `w${n}`);
    assert.deepEqual([h.answer(`w${n}`)?.outcome, h.answer(`w${n}`)?.reason], ['refused', reason], JSON.stringify(patch));
  }
  assert.deepEqual(h.sent, []);
  h.finish();
});

test('no log keeps the summary, the text, the keys or the place', async t => {
  const h = setup(t);
  const instance = h.open();
  await h.approved(instance);
  await h.gesture(instance, SEND, 'q1');
  await h.ask(instance, { gesture: { kind: 'type', text: 'secret-fictif' } }, 'q2');
  h.finish();
  assert.ok(h.logs.some(event => event.event === 'pilot-confirm' && event.step === 'answered' && event.reason === 'approved'));
  assert.doesNotMatch(JSON.stringify(h.logs), /Léa|courriel|secret|"x"|40|50/);
});
