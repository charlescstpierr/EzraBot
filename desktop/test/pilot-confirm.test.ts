// The question to the person (docs/desktop.md#confirmer-un-geste-sensible), driven as the server drives it: raw messages on the
// private link, a real pilot on a real stop authority, and a double of the helper that writes down what would reach GNOME.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createDesktopPilot, type IndicatorEvents } from '../src/desktop-pilot';
import type { PilotStop } from '../src/pilot-stop';
import { createStopAuthority } from '../src/driver-lease';
import { ANSWER_MS, APPROVAL_MS, SETTLE_MS, SHOWN_MS } from '../src/pilot-confirm';
import type { PilotCommand, PilotHelperCallbacks, PilotHelperMessage } from '../src/pilot-helper';
import { PILOT_MESSAGES, servePilotLink } from '../src/pilot-link';

const SEND = { kind: 'click', x: 40, y: 50, button: 'left', count: 1 } as const;
const KEYS = { kind: 'keys', keys: ['ctrl', 'enter'] } as const;
const START = 5_000;
const SUMMARY = 'Envoyer le courriel fictif à Léa';

type Message = Record<string, unknown>;

function setup(t: TestContext, start = START) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: PilotCommand[] = [];
  const told: Message[] = [];
  const logs: Message[] = [];
  const ended: PilotStop[] = [];
  // The clock of the input events, as GNOME stamps them.
  let now = start;
  let helper: PilotHelperCallbacks | null = null;
  let indicator: IndicatorEvents | null = null;
  let hear: (raw: unknown) => void = () => {};
  const drawn: (boolean | null)[] = [];
  let jump = 0;
  const screen = { shortcut: true, keyboardHere: false };
  const authority = createStopAuthority();
  const pilot = createDesktopPilot({
    authority, unsupported: () => null, clock: { now: () => { const read = now; now += jump; jump = 0; return read; }, wall: () => now },
    openIndicator: events => { indicator = events; return { acting: () => {}, asking: () => {}, close: () => {} }; },
    spawnHelper: callbacks => {
      helper = callbacks;
      return { send: command => { sent.push(command); return true; }, stop: () => {}, kill: () => {} };
    },
    onChange: () => {}, onQuestion: () => drawn.push(pilot.question.view()?.waits ?? null), onEnded: reason => ended.push(reason), keyboardHere: () => screen.keyboardHere, log: event => logs.push(event),
  });
  servePilotLink(pilot, { send: message => told.push(message), on: listener => { hear = listener; }, off: () => {} }, event => logs.push(event));
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const say = (message: PilotHelperMessage) => helper!.onMessage(message);
  const last = () => sent.at(-1)!;
  const h = {
    pilot, authority, sent, told, logs, ended, screen, drawn, flush, say,
    /** The process stops for `ms` right after it next reads the clock. */
    pauseAfterRead(ms: number) { jump = ms; },
    gestures: () => sent.flatMap(command => (command.op === 'gesture' ? [command.gesture] : [])),
    helperDies: () => helper!.onExit({ code: null, protocol: false }),
    closeIndicator: () => indicator!.stop('indicator-closed'),
    async tick(ms: number) { now += ms; t.mock.timers.tick(ms); await flush(); },
    now: () => now,
    /** The timers run ahead of the clock. */
    earlyTimers(ms: number) { t.mock.timers.tick(ms); },
    /** Time goes by while the process is stuck: no timer runs. */
    stuck(ms: number) { now += ms; },
    /** The confirm shortcut, with the time GNOME gave to the key press. */
    async chord(at = Math.floor(now)) { say({ event: 'confirm', at }); await flush(); },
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
    async approved(instance: string, patch: Message = {}) {
      await h.waiting(instance, patch);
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
    h.say({ event: 'confirm', at: h.now() });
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
  await h.chord();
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

test('a question the person no longer sees whole takes no answer: it opens again once in view, or is refused', async t => {
  const h = setup(t);
  const instance = h.open();
  await h.waiting(instance);
  h.pilot.question.hidden('other');
  assert.equal(h.pilot.question.view()?.stage.kind, 'open', 'another question');
  h.pilot.question.hidden('q1');
  await h.chord();
  h.pilot.question.decide('q1', true);
  await h.flush();
  assert.equal(h.sent.at(-1)!.op, 'hold', 'neither the shortcut nor a button answers');
  h.pilot.question.shown('q1');
  await h.tick(SETTLE_MS);
  const early = h.now() - SETTLE_MS;
  await h.chord(early);
  assert.equal(h.sent.at(-1)!.op, 'hold', 'a press from before it came back in view');
  h.pilot.question.hidden('q1');
  await h.tick(SHOWN_MS);
  await h.armed();
  assert.equal(h.answer()?.reason, 'not_shown');
  assert.deepEqual(h.gestures(), []);
  h.finish();
});

test('the loss of the view heard once the second is over, before its late timer, still keeps the question closed', async t => {
  const h = setup(t);
  await h.ask(h.open());
  await h.held();
  h.pilot.question.shown('q1');
  h.stuck(SETTLE_MS + 90);
  h.pilot.question.hidden('q1');
  assert.equal(h.pilot.question.view()?.stage.kind, 'settling');
  await h.chord();
  assert.equal(h.sent.at(-1)!.op, 'hold');
  await h.tick(SHOWN_MS);
  await h.armed();
  assert.equal(h.answer()?.reason, 'not_shown');
  h.finish();
});

test('a question that opens again gets no new minute', async t => {
  const h = setup(t);
  await h.waiting(h.open());
  await h.tick(ANSWER_MS - 2_000);
  h.pilot.question.hidden('q1');
  await h.tick(500);
  h.pilot.question.shown('q1');
  await h.tick(SETTLE_MS);
  assert.equal(h.pilot.question.view()?.stage.kind, 'open');
  h.stuck(500);
  h.pilot.question.decide('q1', true);
  await h.flush();
  await h.armed();
  assert.equal(h.answer()?.reason, 'silence');
  h.finish();
});

test('the minute has one end: neither a pause of the process at the opening nor a question that keeps hiding moves it', async t => {
  const h = setup(t);
  await h.waiting(h.open());
  await h.tick(ANSWER_MS - 1_010);
  h.pilot.question.hidden('q1');
  h.pilot.question.shown('q1');
  await h.tick(SETTLE_MS - 1);
  h.pauseAfterRead(30);
  await h.tick(1);
  await h.chord();
  h.pilot.question.decide('q1', true);
  await h.flush();
  await h.armed();
  assert.equal(h.answer()?.reason, 'silence');
  h.finish();
});

test('a timer that fires early opens nothing: a press from the first second never confirms', async t => {
  const h = setup(t, 5_000.75);
  await h.ask(h.open());
  await h.held();
  h.pilot.question.shown('q1');
  await h.tick(SETTLE_MS - 0.99);
  h.earlyTimers(1);
  await h.flush();
  assert.equal(h.pilot.question.view()?.stage.kind, 'settling', 'the clock has not reached the end of the second');
  const early = Math.floor(h.now()) + 1;
  await h.tick(5);
  assert.equal(h.pilot.question.view()?.stage.kind, 'open');
  assert.ok(early < 5_000.75 + SETTLE_MS);
  await h.chord(early);
  assert.equal(h.sent.at(-1)!.op, 'hold');
  h.finish();
});

test('a question that hides again and again ends in silence at the minute, whatever its state', async t => {
  const h = setup(t);
  await h.waiting(h.open());
  const opened = h.now();
  while (h.sent.at(-1)!.op === 'hold' && h.now() - opened < 2 * ANSWER_MS) {
    h.pilot.question.hidden('q1');
    h.pilot.question.shown('q1');
    await h.tick(700);
  }
  assert.ok(h.now() - opened < ANSWER_MS + 700, `${h.now() - opened} ms`);
  await h.armed();
  assert.equal(h.answer()?.reason, 'silence');
  h.finish();
});

test('a press that answers never shows how to press again', async t => {
  const h = setup(t);
  await h.waiting(h.open());
  h.drawn.length = 0;
  h.say({ event: 'confirm', at: h.now() });
  h.say({ event: 'keys', up: false });
  await h.flush();
  assert.equal(h.sent.at(-1)!.op, 'resume');
  assert.ok(!h.drawn.includes(true), JSON.stringify(h.drawn));
  h.finish();
});

test('the widget hears when the shortcut waits for a release, from the start of a question', async t => {
  const h = setup(t);
  await h.ask(h.open());
  h.say({ event: 'held', id: h.sent.at(-1)!.id, shortcut: true });
  h.say({ event: 'keys', up: false });
  await h.flush();
  assert.equal(h.pilot.question.view()?.waits, true);
  h.say({ event: 'keys', up: true });
  assert.equal(h.pilot.question.view()?.waits, false);
  h.finish();
});

test('an activation of a shortcut GNOME did not grant confirms nothing', async t => {
  const h = setup(t);
  h.screen.shortcut = false;
  await h.waiting(h.open());
  await h.chord();
  assert.equal(h.sent.at(-1)!.op, 'hold');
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

test('an approval that runs out while the gesture is compared with its image lets nothing leave', async t => {
  const h = setup(t);
  const instance = h.open();
  const gesture = { ...SEND, seen: { image: 'image-fictive-01' } };
  for (const [wait, op] of [[APPROVAL_MS - 1, 'go'], [APPROVAL_MS, 'drop']] as const) {
    h.told.length = 0;
    await h.approved(instance, { gesture });
    h.hear({ type: PILOT_MESSAGES.gesture, id: 'g1', instance, gesture, approval: 'q1' });
    const { id } = h.sent.at(-1)!;
    h.stuck(wait);
    h.say({ event: 'ready', id });
    h.hear({ type: PILOT_MESSAGES.leave, id: 'g1', refusal: null });
    await h.flush();
    assert.deepEqual(h.sent.at(-1), { op, id });
    h.say(op === 'go' ? { event: 'done', id, outcome: 'done', reason: 'sent' } : { event: 'done', id, outcome: 'refused', reason: 'stopped' });
    await h.flush();
    assert.equal(h.told.at(-1)!.reason, op === 'go' ? 'sent' : 'approval');
  }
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
    await h.chord();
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

test('an activation of the shortcut from before the question opened never confirms, even when it arrives after', async t => {
  const h = setup(t);
  const instance = h.open();
  const before = h.now();
  await h.ask(instance, { gesture: KEYS });
  await h.held();
  h.pilot.question.shown('q1');
  await h.tick(SETTLE_MS - 1);
  const settling = h.now();
  await h.tick(1);
  const opened = h.now();
  await h.tick(200);
  for (const [label, at] of [
    ['the Bot’s own keys, sent before the pause', before], ['a press of the first second', settling], ['a time still to come', h.now() + 1],
    ['no time at all', 0], ['a clock of another kind', 1_790_000_000_000],
  ] as const) {
    await h.chord(at);
    assert.equal(h.sent.at(-1)!.op, 'hold', label);
  }
  await h.chord(opened);
  await h.armed();
  assert.equal(h.answer()?.outcome, 'approved', 'a press since the opening confirms');
  h.finish();
});

test('an activation meant for one question never confirms the next one', async t => {
  const h = setup(t);
  const instance = h.open();
  await h.waiting(instance, { gesture: KEYS });
  const late = h.now();
  h.pilot.question.decide('q1', false);
  await h.flush();
  await h.armed();
  await h.ask(instance, { gesture: KEYS }, 'q2');
  await h.held();
  h.pilot.question.shown('q2');
  await h.tick(SETTLE_MS);
  await h.chord(late);
  assert.equal(h.sent.at(-1)!.op, 'hold');
  assert.equal(h.answer('q2'), undefined);
  h.finish();
});

test('GNOME cuts the time of a press to 32 bits: the shortcut still works on a PC on for more than 49 days, and only since the opening', async t => {
  const WRAP = 2 ** 32;
  for (const [label, start] of [['before the wrap', WRAP - 100_000], ['the wrap falls during the question', WRAP - SETTLE_MS - 100], ['after it', 3 * WRAP + 7_000]] as const) {
    const h = setup(t, start);
    const instance = h.open();
    await h.waiting(instance, { gesture: KEYS });
    const opened = h.now();
    await h.tick(300);
    await h.chord((opened - 1) % WRAP);
    assert.equal(h.sent.at(-1)!.op, 'hold', `${label}: just before the opening`);
    await h.chord((h.now() + 5) % WRAP);
    assert.equal(h.sent.at(-1)!.op, 'hold', `${label}: in the future`);
    await h.chord((opened + 200) % WRAP);
    await h.armed();
    assert.equal(h.answer()?.outcome, 'approved', label);
    h.finish();
    t.mock.timers.reset();
  }
});

test('the Bot never presses the keys that confirm or stop: refused in any order, with other keys, asked for or not', async t => {
  const h = setup(t);
  const instance = h.open();
  for (const keys of [['ctrl', 'alt', 'o'], ['alt', 'ctrl', 'o'], ['o', 'ctrl', 'alt'], ['ctrl', 'alt', 'O'], ['ctrl', 'alt', 'o', 'x'], ['shift', 'ctrl', 'alt', 'o'],
    ['ctrl', 'alt', 'b'], ['alt', 'B', 'ctrl']]) {
    assert.deepEqual(await h.gesture(instance, { kind: 'keys', keys }), ['refused', 'reserved'], keys.join('+'));
    await h.ask(instance, { gesture: { kind: 'keys', keys } }, 'r1');
    assert.equal(h.answer('r1')?.reason, 'reserved', keys.join('+'));
    h.told.length = 0;
  }
  assert.deepEqual(h.sent, []);
  for (const keys of [['ctrl', 'o'], ['alt', 'b'], ['ctrl', 'alt', 't']]) assert.deepEqual(await h.gesture(instance, { kind: 'keys', keys }), ['done', 'sent'], keys.join('+'));
  h.finish();
});

test('no key and no text of the Bot leaves while EzraBot has the keyboard, approved or not; the mouse still may', async t => {
  const h = setup(t);
  const instance = h.open();
  h.screen.keyboardHere = true;
  for (const gesture of [{ kind: 'keys', keys: ['enter'] }, KEYS, { kind: 'type', text: 'bonjour' }]) {
    assert.deepEqual(await h.gesture(instance, gesture), ['refused', 'focus'], JSON.stringify(gesture));
  }
  assert.deepEqual(h.gestures(), []);
  assert.deepEqual(await h.gesture(instance, SEND), ['done', 'sent']);
  h.screen.keyboardHere = false;
  assert.deepEqual(await h.gesture(instance, KEYS), ['done', 'sent']);
  h.finish();
});

test('an answer that arrives after the minute is a silence, even when no timer could run', async t => {
  const h = setup(t);
  const instance = h.open();
  for (const [label, answer] of [
    ['the button', async () => h.pilot.question.decide('q1', true)], ['the shortcut', () => h.chord()],
    ['the shortcut pressed in time and heard too late', () => h.chord(h.now() - ANSWER_MS)],
  ] as const) {
    h.told.length = 0;
    await h.waiting(instance);
    h.stuck(ANSWER_MS);
    await answer();
    await h.flush();
    await h.armed();
    assert.equal(h.answer()?.reason, 'silence', label);
  }
  h.told.length = 0;
  await h.ask(instance);
  await h.held();
  h.stuck(SHOWN_MS);
  h.pilot.question.shown('q1');
  await h.flush();
  await h.armed();
  assert.equal(h.answer()?.reason, 'not_shown', 'a drawing that comes too late');
  h.finish();
});

test('the first gesture that names the approval spends it, whatever refuses it; the server can also drop it', async t => {
  const h = setup(t);
  const instance = h.open();
  const drops: [string, () => Promise<unknown>][] = [
    ['a point off the screen', async () => assert.deepEqual(await h.gesture(instance, { ...SEND, x: 1920 }, 'q1'), ['refused', 'outside'])],
    ['the keys of the person', async () => assert.deepEqual(await h.gesture(instance, { kind: 'keys', keys: ['ctrl', 'alt', 'o'] }, 'q1'), ['refused', 'reserved'])],
    ['a withdrawal', async () => h.hear({ type: PILOT_MESSAGES.withdraw, id: 'q1' })],
  ];
  for (const [label, drop] of drops) {
    h.told.length = 0;
    await h.approved(instance);
    await drop();
    assert.deepEqual(await h.gesture(instance, SEND, 'q1'), ['refused', 'approval'], label);
  }
  assert.deepEqual(h.gestures(), []);
  h.told.length = 0;
  await h.approved(instance);
  h.hear({ type: PILOT_MESSAGES.withdraw, id: 'autre' });
  assert.deepEqual(await h.gesture(instance, SEND, 'q1'), ['done', 'sent'], 'the withdrawal of another question changes nothing');
  h.finish();
});

test('after the answer, the widget hears when the mouse is not on the shared screen, and when it comes back', async t => {
  const h = setup(t);
  const instance = h.open();
  const away = () => {
    const stage = h.pilot.question.view()?.stage;
    return stage?.kind === 'closed' ? stage.away : null;
  };
  await h.waiting(instance);
  h.pilot.question.decide('q1', true);
  await h.flush();
  assert.equal(away(), false);
  h.say({ event: 'pointer', shared: false });
  assert.equal(away(), true);
  assert.deepEqual(await h.gesture(instance, SEND, 'q1'), ['refused', 'confirming']);
  h.say({ event: 'pointer', shared: true });
  assert.equal(away(), false);
  await h.armed();
  h.say({ event: 'pointer', shared: false });
  assert.equal(h.pilot.question.view(), null, 'heard too late, it changes nothing');
  assert.deepEqual(await h.gesture(instance, SEND, 'q1'), ['done', 'sent']);
  h.finish();
});

test('a malformed question pauses nothing: unknown effect, hidden characters, too long, off the screen, another session', async t => {
  const h = setup(t);
  const instance = h.open();
  const wrong: [Message, string][] = [
    [{ effect: 'mine' }, 'invalid'], [{ summary: '' }, 'invalid'], [{ summary: ' ' }, 'invalid'], [{ summary: 'a'.repeat(161) }, 'invalid'],
    [{ summary: 'Annuler\u202e reyovnE' }, 'invalid'], [{ summary: 'deux\nlignes' }, 'invalid'], [{ summary: '\u2800\u2800' }, 'invalid'], [{ summary: `${'\u2800'.repeat(159)}X` }, 'invalid'],
    [{ summary: ' Envoyer' }, 'invalid'], [{ summary: 'Envoyer\u00a0\u00a0à Léa' }, 'invalid'],
    [{ summary: '\u3164' }, 'invalid'], [{ summary: '…!' }, 'invalid'], [{ summary: 'Envoyer\u3164 à Léa' }, 'invalid'], [{ summary: 'Envoyer\ud800' }, 'invalid'],
    [{ gesture: { kind: 'shell' } }, 'invalid'],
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
