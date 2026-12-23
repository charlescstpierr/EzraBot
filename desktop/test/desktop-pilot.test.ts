import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  COMMAND_MS, createDesktopPilot, HELPER_START_MS, INDICATOR_READY_MS, LAST_WORD_MS, STOP_GRACE_MS, type IndicatorEvents, type PilotKind, type PilotSession,
} from '../src/desktop-pilot';
import { createStopAuthority, LEASE_MS, type Clock, type StopAuthority } from '../src/driver-lease';
import { parseGesture, type DesktopGesture, type PilotCommand, type PilotHelperCallbacks, type PilotHelperMessage } from '../src/pilot-helper';
import { holdServerLink, PILOT_MESSAGES, pilotState, servePilotLink, type ServerLink } from '../src/pilot-link';
import { pilotEndedMessage, pilotUnsupported, type IndicatorStop, type PilotStop } from '../src/pilot-stop';

const IMAGE = 'image-fictive-01';
const JPEG = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
const STARTED: PilotHelperMessage = { event: 'started', width: 1920, height: 1080, logicalWidth: 1280, logicalHeight: 720, shortcut: true };
const CLICK = { kind: 'click', x: 10, y: 20, button: 'left', count: 1 } as const;

const timed = new WeakSet<TestContext>();

/** A pilot wired to doubles that record what reaches the indicator, the helper and the person. */
type Authority = Pick<StopAuthority, 'attach' | 'answer' | 'confirm'>;
type HarnessOptions = {
  unsupported?: PilotStop; spawnThrows?: boolean; indicatorThrows?: boolean; sendFails?: boolean; sendThrows?: boolean; authority?: Authority; clock?: Clock;
  /** Also hears each change, as the app's link to the server does. */
  onChange?: (kind: PilotKind, session: PilotSession | null, cause: string | null) => void;
  keyboardHere?: () => boolean;
};

function harness(t: TestContext, options: HarnessOptions = {}) {
  if (!timed.has(t)) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    timed.add(t);
  }
  const seen = {
    kinds: [] as string[], sessions: [] as (PilotSession | null)[], ended: [] as PilotStop[], sent: [] as PilotCommand[],
    indicators: 0, acting: 0, closed: 0, spawned: 0, stops: 0, kills: 0, logs: [] as Record<string, unknown>[],
  };
  let helper: PilotHelperCallbacks | null = null;
  let indicator: IndicatorEvents | null = null;
  // The person's stop point: the pilot is its `desktop` driver (docs/desktop.md#arrêt-et-reprise-de-la-main).
  const authority = options.authority ?? createStopAuthority();
  const pilot = createDesktopPilot({
    authority,
    ...(options.clock ? { clock: options.clock } : {}),
    unsupported: () => options.unsupported ?? null,
    openIndicator: events => {
      if (options.indicatorThrows) throw new Error('window');
      seen.indicators++;
      indicator = events;
      return { acting: () => { seen.acting++; }, asking: () => {}, close: () => { seen.closed++; } };
    },
    spawnHelper: callbacks => {
      if (options.spawnThrows) throw new Error('spawn');
      seen.spawned++;
      helper = callbacks;
      return {
        send: command => {
          if (options.sendFails) return false;
          if (options.sendThrows) throw new Error('stdin closed');
          seen.sent.push(command);
          return true;
        },
        stop: () => { seen.stops++; },
        kill: () => { seen.kills++; },
      };
    },
    onChange: (kind, session, cause) => { seen.kinds.push(kind); seen.sessions.push(session); options.onChange?.(kind, session, cause); },
    onEnded: reason => seen.ended.push(reason),
    onQuestion: () => {},
    keyboardHere: options.keyboardHere ?? (() => false),
    log: event => seen.logs.push(event),
  });
  const h = {
    pilot, seen,
    ready: () => indicator?.ready(),
    press: (reason: IndicatorStop = 'user') => indicator?.stop(reason),
    send: (message: PilotHelperMessage) => helper?.onMessage(message),
    exit: (protocol = false) => helper?.onExit({ code: 0, protocol }),
    tick: (ms: number) => t.mock.timers.tick(ms),
    /** Up to the person's consent in GNOME and the first image. */
    acting() {
      pilot.start();
      h.ready();
      h.send({ event: 'consenting' });
      h.send(STARTED);
      return pilot.session()!.instance;
    },
    /** Lets pending promise callbacks run. */
    flush: () => new Promise<void>(resolve => setImmediate(resolve)),
  };
  return h;
}

test('a refused consent sends no gesture, says why, and leaves nothing running', async t => {
  const h = harness(t);
  h.pilot.start();
  h.ready();
  h.send({ event: 'consenting' });
  const early = await h.pilot.gesture('any', CLICK);
  assert.deepEqual(early, { outcome: 'refused', reason: 'no_session' }, 'no gesture before GNOME says yes');
  h.send({ event: 'ended', reason: 'refused' });
  h.exit();
  assert.deepEqual(h.seen.sent, [], 'nothing ever reached the helper');
  assert.deepEqual(h.seen.ended, ['refused']);
  assert.equal(pilotEndedMessage('refused'), 'GNOME a refusé le contrôle. Aucun geste n’a été fait.');
  assert.deepEqual(h.seen.kinds, ['consenting', 'stopping', 'idle']);
  assert.equal(h.seen.closed, 1, 'the « Le Bot agit » window is gone');
});

test('the consent opens one session: its gestures leave one at a time and only with its own instance', async t => {
  const h = harness(t);
  const instance = h.acting();
  assert.equal(h.pilot.kind(), 'acting');
  assert.equal(h.seen.acting, 1);
  assert.deepEqual(h.seen.sessions.at(-1), { width: 1920, height: 1080, logicalWidth: 1280, logicalHeight: 720, shortcut: true, instance });
  assert.match(instance, /^[A-Za-z0-9_-]{16}$/);
  const first = h.pilot.gesture(instance, CLICK);
  assert.deepEqual(await h.pilot.gesture(instance, { kind: 'move', x: 1, y: 1 }), { outcome: 'refused', reason: 'busy' });
  assert.deepEqual(await h.pilot.gesture('autre-session', CLICK), { outcome: 'refused', reason: 'no_session' });
  assert.deepEqual(await h.pilot.gesture(instance, { kind: 'move', x: 1920, y: 5 }), { outcome: 'refused', reason: 'outside' }, 'off the shared screen');
  assert.deepEqual(h.seen.sent, [{ op: 'gesture', id: 1, gesture: CLICK }]);
  h.send({ event: 'done', id: 1, outcome: 'done', reason: 'sent' });
  assert.deepEqual(await first, { outcome: 'done', reason: 'sent' });
  const image = h.pilot.frame(instance);
  h.send({ event: 'frame', id: 2, image: IMAGE, width: 1920, height: 1080, pointer: { x: 10, y: 20 }, ageMs: 12, jpeg: JPEG });
  assert.deepEqual(await image, { ok: true, image: IMAGE, jpeg: JPEG, width: 1920, height: 1080, pointer: { x: 10, y: 20 }, ageMs: 12 });
  h.press();
  h.exit();
});

test('a gesture carries the image it was decided from to the helper, and « changed » comes back; a zone off the screen never leaves', async t => {
  const h = harness(t);
  const instance = h.acting();
  const gesture = { ...CLICK, seen: { image: IMAGE, zone: { x: 0, y: 0, width: 1920, height: 1080 } } };
  const click = h.pilot.gesture(instance, gesture);
  assert.deepEqual(h.seen.sent, [{ op: 'gesture', id: 1, gesture }]);
  h.send({ event: 'done', id: 1, outcome: 'refused', reason: 'changed' });
  assert.deepEqual(await click, { outcome: 'refused', reason: 'changed' });
  assert.equal(h.pilot.kind(), 'acting', 'the session goes on: the Bot can look again');
  const off = { ...CLICK, seen: { image: IMAGE, zone: { x: 1, y: 0, width: 1920, height: 1080 } } };
  assert.deepEqual(await h.pilot.gesture(instance, off), { outcome: 'refused', reason: 'outside' });
  assert.equal(h.seen.sent.length, 1);
  h.press();
  h.exit();
});

for (const [label, stop] of [
  ['a hand on the mouse', (h: ReturnType<typeof harness>) => h.send({ event: 'ended', reason: 'human' })],
  ['the stop shortcut', (h: ReturnType<typeof harness>) => h.send({ event: 'ended', reason: 'shortcut' })],
  ['the Arrêter button', (h: ReturnType<typeof harness>) => h.press('user')],
  ['the lost server', (h: ReturnType<typeof harness>) => h.pilot.stop('server-lost')],
] as const) {
  test(`${label} stops at once: the gesture in flight ends as the helper says, no new one leaves`, async t => {
    const h = harness(t);
    const instance = h.acting();
    const typing = h.pilot.gesture(instance, { kind: 'type', text: 'Montréal' });
    stop(h);
    assert.equal(h.pilot.kind(), 'stopping');
    assert.equal(h.pilot.session(), null);
    assert.deepEqual(await h.pilot.gesture(instance, CLICK), { outcome: 'refused', reason: 'no_session' }, 'refused before reaching the helper');
    h.send({ event: 'done', id: 1, outcome: 'cut', reason: 'human' });
    assert.deepEqual(await typing, { outcome: 'cut', reason: 'human' });
    h.exit();
    assert.equal(h.seen.sent.length, 1, 'only the gesture that was in flight ever left');
    assert.equal(h.pilot.kind(), 'idle');
    assert.equal(h.seen.closed, 1);
  });
}

test('a helper that dies with a gesture in flight leaves it unknown and never replays it, even in the next session', async t => {
  const h = harness(t);
  const instance = h.acting();
  const click = h.pilot.gesture(instance, CLICK);
  h.exit();
  assert.deepEqual(await click, { outcome: 'unknown', reason: 'helper_exit' });
  assert.deepEqual(h.seen.ended, ['helper-exit']);
  assert.equal(h.seen.sent.length, 1);
  const next = h.acting();
  assert.equal(h.seen.spawned, 2, 'a new start runs a new helper, which asks GNOME again');
  assert.notEqual(next, instance);
  assert.deepEqual(await h.pilot.gesture(instance, CLICK), { outcome: 'refused', reason: 'no_session' }, 'the old session’s gesture is refused');
  assert.equal(h.seen.sent.length, 1, 'the cut gesture was not sent again');
  h.press();
  h.exit();
});

test('a helper that hangs on a gesture is stopped, then killed after the grace delay', async t => {
  const h = harness(t);
  const instance = h.acting();
  const click = h.pilot.gesture(instance, CLICK);
  h.tick(COMMAND_MS);
  assert.equal(h.seen.stops, 1);
  assert.equal(h.seen.kills, 0);
  h.tick(STOP_GRACE_MS);
  assert.equal(h.seen.kills, 1);
  h.exit();
  assert.deepEqual(await click, { outcome: 'unknown', reason: 'helper_exit' });
  assert.deepEqual(h.seen.ended, ['timeout']);
});

test('waiting limits: the window must be ready, the helper must reach the dialog; the person’s choice has no limit', t => {
  const late = harness(t);
  late.pilot.start();
  late.tick(INDICATOR_READY_MS);
  assert.deepEqual(late.seen.ended, ['no-indicator']);
  assert.equal(late.seen.spawned, 0);

  const stuck = harness(t);
  stuck.pilot.start();
  stuck.ready();
  stuck.tick(HELPER_START_MS);
  stuck.exit();
  assert.deepEqual(stuck.seen.ended, ['timeout']);

  const slow = harness(t);
  slow.pilot.start();
  slow.ready();
  slow.send({ event: 'consenting' });
  slow.tick(60 * 60_000);
  assert.equal(slow.pilot.kind(), 'consenting', 'an hour in GNOME’s dialog is the person’s right');
  slow.press();
  slow.exit();
});

test('nothing starts where GNOME cannot ask, and an out-of-order or unasked message stops everything', async t => {
  assert.equal(pilotUnsupported('linux', { XDG_SESSION_TYPE: 'x11', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }), 'not-gnome-wayland');
  assert.equal(pilotUnsupported('linux', { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' }), 'not-gnome-wayland');
  assert.equal(pilotUnsupported('linux', { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }), null);
  const refused = harness(t, { unsupported: 'not-gnome-wayland' });
  refused.pilot.start();
  assert.deepEqual([refused.seen.indicators, refused.seen.spawned, refused.seen.ended], [0, 0, ['not-gnome-wayland']]);

  const early = harness(t);
  early.pilot.start();
  early.ready();
  early.send(STARTED);
  assert.equal(early.pilot.kind(), 'stopping', 'started before the dialog');
  early.exit();
  assert.deepEqual(early.seen.ended, ['protocol']);

  const unasked = harness(t);
  unasked.acting();
  unasked.send({ event: 'done', id: 7, outcome: 'done', reason: 'sent' });
  assert.equal(unasked.pilot.kind(), 'stopping', 'an answer to nothing');
  unasked.exit();
});

test('a command the helper cannot receive is refused, since nothing left, and stops the session', async t => {
  const h = harness(t, { sendFails: true });
  const instance = h.acting();
  assert.deepEqual(await h.pilot.gesture(instance, CLICK), { outcome: 'refused', reason: 'stopped' });
  assert.equal(h.pilot.kind(), 'stopping');
  h.exit();
  assert.deepEqual(h.seen.ended, ['helper-exit']);
  const image = harness(t, { sendFails: true });
  assert.deepEqual(await image.pilot.frame(image.acting()), { ok: false, reason: 'stopped' });
  image.exit();
});

test('a command whose send throws stops the session instead of leaving it busy', async t => {
  const h = harness(t, { sendThrows: true });
  const instance = h.acting();
  assert.deepEqual(await h.pilot.gesture(instance, CLICK), { outcome: 'refused', reason: 'stopped' });
  assert.equal(h.pilot.kind(), 'stopping');
  h.exit();
  assert.deepEqual(h.seen.ended, ['helper-exit']);
});

test('closing the window, a broken window or a failed spawn stop before any gesture', t => {
  for (const reason of ['indicator-closed', 'indicator-failed'] as const) {
    const h = harness(t);
    h.acting();
    h.press(reason);
    h.exit();
    assert.deepEqual(h.seen.ended, [reason]);
  }
  const noWindow = harness(t, { indicatorThrows: true });
  noWindow.pilot.start();
  assert.deepEqual(noWindow.seen.ended, ['no-indicator']);
  const noHelper = harness(t, { spawnThrows: true });
  noHelper.pilot.start();
  noHelper.ready();
  assert.deepEqual(noHelper.seen.ended, ['helper-exit']);
});

test('dispose stops the session and waits for the helper', async t => {
  const h = harness(t);
  h.acting();
  let done = false;
  const disposed = h.pilot.dispose().then(() => { done = true; });
  await h.flush();
  assert.equal(done, false);
  h.exit();
  await disposed;
  assert.deepEqual(h.seen.ended, ['quit']);
});

test('gestures follow one shape everywhere: bounded, printable, no repeated key, double click on the left only', () => {
  const valid = [
    { kind: 'move', x: 0, y: 0 }, CLICK, { kind: 'click', x: 1, y: 1, button: 'left', count: 2 }, { kind: 'click', x: 1, y: 1, button: 'right', count: 1 },
    { kind: 'scroll', x: 5, y: 5, dx: 0, dy: -3 }, { kind: 'keys', keys: ['ctrl', 'shift', 't'] }, { kind: 'keys', keys: ['é'] },
    { kind: 'type', text: 'Montréal' }, { kind: 'type', text: 'deux\nlignes' },
    { ...CLICK, seen: { image: IMAGE } }, { kind: 'keys', keys: ['enter'], seen: { image: IMAGE, zone: { x: 0, y: 0, width: 1, height: 1 } } },
  ];
  for (const gesture of valid) assert.deepEqual(parseGesture(gesture), gesture, JSON.stringify(gesture));
  const invalid = [
    null, 'click', { kind: 'move', x: -1, y: 0 }, { kind: 'move', x: 1.5, y: 0 }, { kind: 'move', x: 1, y: 1, extra: true },
    { kind: 'click', x: 1, y: 1, button: 'right', count: 2 }, { kind: 'click', x: 1, y: 1, button: 'middle', count: 1 },
    { kind: 'scroll', x: 1, y: 1, dx: 0, dy: 0 }, { kind: 'scroll', x: 1, y: 1, dx: 0, dy: 21 },
    { kind: 'keys', keys: [] }, { kind: 'keys', keys: ['a', 'a'] }, { kind: 'keys', keys: ['ctrl', 'alt', 'shift', 'super', 'x'] },
    { kind: 'keys', keys: ['\u0007'] }, { kind: 'keys', keys: ['ab'] }, { kind: 'type', text: '' }, { kind: 'type', text: 'a\tb' },
    { kind: 'type', text: 'é'.repeat(201) }, { kind: 'shell', command: 'ls' },
    ...[undefined, null, {}, { image: 'court' }, { image: 7 }, { image: IMAGE, x: 1 }, { image: IMAGE, zone: null }, { image: IMAGE, zone: { x: 0, y: 0, width: 0, height: 1 } },
      { image: IMAGE, zone: { x: 0, y: 0, width: 1 } }, { image: IMAGE, zone: { x: -1, y: 0, width: 1, height: 1 } }].map(seen => ({ ...CLICK, seen })),
  ];
  for (const gesture of invalid) assert.equal(parseGesture(gesture), null, JSON.stringify(gesture));
});

test('the server link runs a gesture on the named session, answers once, and its log keeps no typed text', async t => {
  const h = harness(t);
  const sent: Record<string, unknown>[] = [];
  let listener: ((raw: unknown) => void) | null = null;
  const logs: Record<string, unknown>[] = [];
  const instance = h.acting();
  const detach = servePilotLink(h.pilot, { send: message => sent.push(message), on: l => { listener = l; }, off: () => { listener = null; } }, event => logs.push(event));
  assert.deepEqual(sent.shift(), { type: PILOT_MESSAGES.state, kind: 'acting', instance, width: 1920, height: 1080 }, 'the server hears of the open session at once');
  listener!({ type: PILOT_MESSAGES.gesture, id: 'g1', instance, gesture: { kind: 'type', text: 'Montréal' } });
  listener!({ type: PILOT_MESSAGES.gesture, id: 'g2', instance, gesture: { kind: 'shell', command: 'rm -rf /' } });
  h.send({ event: 'done', id: 1, outcome: 'done', reason: 'sent' });
  await h.flush();
  assert.deepEqual(sent, [
    { type: PILOT_MESSAGES.result, id: 'g2', outcome: 'refused', reason: 'invalid' },
    { type: PILOT_MESSAGES.result, id: 'g1', outcome: 'done', reason: 'sent' },
  ]);
  assert.equal(h.seen.sent.length, 1, 'the invalid gesture never reached the helper');
  const written = JSON.stringify([...logs, ...h.seen.logs]);
  assert.doesNotMatch(written, /Montr|rm -rf/);
  detach();
  assert.equal(listener, null);
  h.press();
  h.exit();
});

// #443: while the pilot is not idle, the server refuses the person's decisions on the PC. It must hear every state.
test('the server hears each state of the pilot, the consent included, and idle only once the helper is gone', async t => {
  const h = harness(t);
  h.pilot.start();
  h.ready();
  h.send({ event: 'consenting' });
  const sent: Record<string, unknown>[] = [];
  servePilotLink(h.pilot, { send: message => sent.push(message), on: () => undefined, off: () => undefined }, () => undefined);
  assert.deepEqual(sent, [{ type: PILOT_MESSAGES.state, kind: 'consenting', instance: null }], 'a link opened during the consent says so at once');
  h.send(STARTED);
  h.press();
  const told = () => h.seen.kinds.map((kind, n) => pilotState(kind as Parameters<typeof pilotState>[0], h.seen.sessions[n] ?? null));
  assert.deepEqual(told().map(state => state.kind), ['consenting', 'acting', 'stopping'], 'the helper may still send input: not idle yet');
  assert.equal(told()[1]?.instance, h.seen.sessions[1]?.instance);
  h.exit();
  assert.deepEqual(told().at(-1), { type: PILOT_MESSAGES.state, kind: 'idle', instance: null });
});

// The app's own wiring (desktop-pilot-app.ts): the server must hear every state on the link it holds, and only on that one.
test('the app tells the server the pilot’s state at once on each new link, then each change, and nothing once the link is gone', async t => {
  let server: ServerLink | null = null;
  const h = harness(t, { onChange: (...change) => server?.changed(...change) });
  server = holdServerLink(() => h.pilot, () => undefined);
  const first: Record<string, unknown>[] = [];
  const second: Record<string, unknown>[] = [];
  const sink = (sent: Record<string, unknown>[]) => ({ send: (message: Record<string, unknown>) => { sent.push(message); }, on: () => undefined, off: () => undefined });
  server.attach(sink(first));
  assert.deepEqual(first, [{ type: PILOT_MESSAGES.state, kind: 'idle', instance: null }], 'idle at once: the server may take decisions');
  const instance = h.acting();
  assert.deepEqual(first.map(state => state.kind), ['idle', 'consenting', 'acting']);
  assert.equal(first.at(-1)?.instance, instance);
  server.attach(sink(second));
  assert.deepEqual(second, [{ type: PILOT_MESSAGES.state, kind: 'acting', instance, width: 1920, height: 1080 }], 'a new link hears the open session at once');
  h.press();
  h.exit();
  assert.deepEqual(second.map(state => state.kind), ['acting', 'stopping', 'idle']);
  assert.equal(first.length, 3, 'the old link hears nothing more');
  server.attach(null);
  h.pilot.start();
  assert.equal(second.length, 3, 'without a link nothing is sent');
});

test('the server link reads the newest image of the session with its scale, and nothing of another session', async t => {
  const h = harness(t);
  const sent: Record<string, unknown>[] = [];
  let listener: ((raw: unknown) => void) | null = null;
  const instance = h.acting();
  servePilotLink(h.pilot, { send: message => sent.push(message), on: l => { listener = l; }, off: () => undefined }, () => undefined);
  sent.length = 0;
  listener!({ type: PILOT_MESSAGES.frame, id: 'f1', instance: 'ancienne-session' });
  await h.flush();
  listener!({ type: PILOT_MESSAGES.frame, id: 'f2', instance });
  h.send({ event: 'frame', id: 1, image: IMAGE, width: 1920, height: 1080, pointer: { x: 5, y: 6 }, ageMs: 40, jpeg: JPEG });
  await h.flush();
  assert.deepEqual(sent, [
    { type: PILOT_MESSAGES.image, id: 'f1', ok: false, reason: 'no_session' },
    { type: PILOT_MESSAGES.image, id: 'f2', ok: true, image: IMAGE, jpeg: JPEG.toString('base64'), width: 1920, height: 1080, logicalWidth: 1280, logicalHeight: 720, pointer: { x: 5, y: 6 }, ageMs: 40 },
  ]);
  assert.deepEqual(h.seen.sent, [{ op: 'frame', id: 1 }], 'the request for another session never reached the helper');
  h.press();
  h.exit();
});

// The stop contract (docs/desktop.md#arrêt-et-reprise-de-la-main): the pilot is the `desktop` driver of the person's stop point.

for (const kind of ['interrupt', 'takeover', 'quit'] as const) {
  test(`a ${kind} revokes an acting pilot at once: the gesture in flight is cut, nothing new leaves, the pilot confirms`, async t => {
    const authority = createStopAuthority();
    const h = harness(t, { authority });
    const instance = h.acting();
    const typing = h.pilot.gesture(instance, { kind: 'type', text: 'Montréal' });
    const record = authority.stop(kind);
    assert.equal(h.pilot.kind(), 'stopping', 'the session stops in the same turn');
    assert.equal(h.seen.stops, 1, 'the helper is told to cut the gesture in flight');
    assert.equal((await h.pilot.gesture(instance, CLICK)).outcome, 'refused');
    assert.equal((await h.pilot.frame(instance)).ok, false);
    h.send({ event: 'done', id: 1, outcome: 'cut', reason: 'stopped' });
    assert.deepEqual(await typing, { outcome: 'cut', reason: 'stopped' });
    h.exit();
    assert.equal(h.seen.sent.length, 1, 'only the gesture that was in flight ever left');
    assert.deepEqual(h.seen.ended, [kind]);
    assert.equal(pilotEndedMessage(kind), null, 'the person asked for it: no dialog');
    const desktop = record?.drivers.desktop;
    assert.ok(desktop?.confirmedAt, 'the pilot confirmed the revocation');
    assert.equal(typeof desktop?.lastDepartureAt, 'number', 'with the time its last command left');
    assert.ok(desktop!.lastDepartureAt! <= desktop!.confirmedAt!);
    assert.notEqual(record?.settledAt, null, '« Arrêt demandé » ends once the pilot confirmed');
  });
}

test('a command the helper cannot receive is no departure: the next stop reports no command that left', async t => {
  const authority = createStopAuthority();
  const h = harness(t, { authority, sendFails: true });
  const instance = h.acting();
  assert.deepEqual(await h.pilot.gesture(instance, CLICK), { outcome: 'refused', reason: 'stopped' });
  h.exit();
  const record = authority.stop('interrupt');
  await h.flush();
  assert.ok(record?.drivers.desktop?.confirmedAt);
  assert.equal(record?.drivers.desktop?.lastDepartureAt, null, 'the refused command never left');
});

test('a revocation also stops a pilot still waiting for GNOME’s consent', async t => {
  const authority = createStopAuthority();
  const h = harness(t, { authority });
  h.pilot.start();
  h.ready();
  h.send({ event: 'consenting' });
  const record = authority.stop('interrupt');
  assert.equal(h.pilot.kind(), 'stopping');
  h.exit();
  assert.deepEqual(h.seen.ended, ['interrupt']);
  assert.deepEqual(h.seen.sent, []);
  await h.flush();
  assert.equal(record?.drivers.desktop?.lastDepartureAt, null, 'no command ever left');
  assert.ok(record?.drivers.desktop?.confirmedAt);
});

test('while the person has the hand, the pilot neither starts nor sends anything; « Rendre la main au Bot » allows it again', async t => {
  const authority = createStopAuthority();
  const h = harness(t, { authority });
  const instance = h.acting();
  authority.stop('takeover');
  h.exit();
  assert.deepEqual(await h.pilot.gesture(instance, CLICK), { outcome: 'refused', reason: 'held' });
  assert.deepEqual(await h.pilot.frame(instance), { ok: false, reason: 'held' });
  h.pilot.start();
  assert.equal(h.pilot.kind(), 'idle', 'no new session');
  assert.deepEqual([h.seen.indicators, h.seen.spawned], [1, 1], 'no window, no helper, no GNOME dialog');
  assert.deepEqual(h.seen.ended, ['takeover', 'held']);
  assert.equal(pilotEndedMessage('held'), 'Vous avez repris la main sur le PC. Choisissez « Rendre la main au Bot » dans le widget pour qu’il agisse de nouveau.');
  assert.equal(h.seen.sent.length, 0, 'nothing reached the helper');

  authority.restore();
  const next = h.acting();
  const click = h.pilot.gesture(next, CLICK);
  assert.deepEqual(h.seen.sent, [{ op: 'gesture', id: 1, gesture: CLICK }], 'given back, a new session acts');
  h.send({ event: 'done', id: 1, outcome: 'done', reason: 'sent' });
  assert.deepEqual(await click, { outcome: 'done', reason: 'sent' });
  h.press();
  h.exit();
});

test('no command leaves past the lease deadline: an answer that comes after 500 ms renews nothing', async t => {
  let now = 1_000;
  const clock: Clock = { now: () => now, wall: () => now };
  const real = createStopAuthority({ clock });
  let blocked = false;
  // The main loop blocked between the challenge and its answer: the answer arrives past the lease's deadline.
  const authority: Authority = {
    attach: (driver, revoke) => real.attach(driver, revoke),
    confirm: confirmation => real.confirm(confirmation),
    answer: (driver, challenge) => {
      if (blocked) now += LEASE_MS;
      return real.answer(driver, challenge);
    },
  };
  const h = harness(t, { authority, clock });
  const instance = h.acting();
  blocked = true;
  assert.deepEqual(await h.pilot.gesture(instance, CLICK), { outcome: 'refused', reason: 'expired' });
  assert.deepEqual(await h.pilot.frame(instance), { ok: false, reason: 'expired' });
  assert.deepEqual(h.seen.sent, [], 'nothing reached the helper');
  blocked = false;
  const click = h.pilot.gesture(instance, CLICK);
  assert.equal(h.seen.sent.length, 1, 'a timely answer renews the lease');
  h.send({ event: 'done', id: 1, outcome: 'done', reason: 'sent' });
  await click;
  h.press();
  h.exit();
});

/** A pilot on a clock the test moves, whose gesture still waits for the comparison with its image. */
async function comparing(t: TestContext, gesture: DesktopGesture) {
  const time = { now: 1_000, blocked: 0, focus: false };
  const clock: Clock = { now: () => time.now, wall: () => time.now };
  const real = createStopAuthority({ clock });
  const authority: Authority = {
    attach: (driver, revoke) => real.attach(driver, revoke), confirm: confirmation => real.confirm(confirmation),
    answer: (driver, challenge) => { time.now += time.blocked; return real.answer(driver, challenge); },
  };
  const options: HarnessOptions = { authority, clock, keyboardHere: () => time.focus };
  const h = harness(t, options);
  // The server's last word: null lets the gesture leave. A test may hold it back.
  const server = { word: async (): Promise<string | null> => null };
  const answer = h.pilot.gesture(h.acting(), gesture, undefined, () => server.word());
  assert.deepEqual(h.seen.sent.map(c => c.op), ['gesture']);
  const ready = async () => {
    h.send({ event: 'ready', id: 1 });
    await h.flush();
  };
  return { h, time, options, authority: real, answer, server, ready };
}
const LOOKED = { ...CLICK, seen: { image: IMAGE } } as const;
const TYPED = { kind: 'type', text: 'Montréal', seen: { image: IMAGE } } as const;

test('a gesture compared with its image leaves on a last word of the app, and only when nothing changed since', async t => {
  const { h, answer, ready } = await comparing(t, TYPED);
  await ready();
  assert.deepEqual(h.seen.sent.at(-1), { op: 'go', id: 1 });
  h.send({ event: 'done', id: 1, outcome: 'done', reason: 'sent' });
  assert.deepEqual(await answer, { outcome: 'done', reason: 'sent' });
  h.send({ event: 'ready', id: 1 });
  assert.equal(h.pilot.kind(), 'stopping', 'a helper that asks for nothing in flight is broken');
  h.exit();
});

test('a helper that dies during the comparison sent nothing; after « go », nobody knows', async t => {
  const before = await comparing(t, LOOKED);
  before.h.exit();
  assert.deepEqual(await before.answer, { outcome: 'refused', reason: 'helper_exit' });
  const after = await comparing(t, LOOKED);
  await after.ready();
  after.h.exit();
  assert.deepEqual(await after.answer, { outcome: 'unknown', reason: 'helper_exit' });
  const unsent = await comparing(t, LOOKED);
  unsent.options.sendFails = true;
  await unsent.ready();
  unsent.h.exit();
  assert.deepEqual(await unsent.answer, { outcome: 'refused', reason: 'helper_exit' }, '« go » could not be written');
});

test('a helper asks for the last word once: a second « ready » ends the session and never hides that the gesture left', async t => {
  const { h, time, answer, ready } = await comparing(t, TYPED);
  await ready();
  time.focus = true;
  h.send({ event: 'ready', id: 1 });
  assert.deepEqual(h.seen.sent.map(c => c.op), ['gesture', 'go']);
  assert.equal(h.pilot.kind(), 'stopping');
  h.send({ event: 'done', id: 1, outcome: 'done', reason: 'sent' });
  assert.deepEqual(await answer, { outcome: 'done', reason: 'sent' });
  h.exit();
});

for (const [label, change, reason] of [
  ['a window of EzraBot took the keyboard', time => { time.focus = true; }, 'focus'],
  ['the lease could not be renewed in time', time => { time.blocked = LEASE_MS; }, 'expired'],
] as [string, (time: { focus: boolean; blocked: number }) => void, string][]) {
  test(`${label} during the comparison: the gesture is dropped as ${reason}, and the session goes on`, async t => {
    const { h, time, answer, ready } = await comparing(t, TYPED);
    change(time);
    await ready();
    assert.deepEqual(h.seen.sent.at(-1), { op: 'drop', id: 1 });
    h.send({ event: 'done', id: 1, outcome: 'refused', reason: 'stopped' });
    assert.deepEqual(await answer, { outcome: 'refused', reason });
    assert.equal(h.pilot.kind(), 'acting');
    h.press();
    h.exit();
  });
}

for (const [label, stop] of [
  ...(['interrupt', 'takeover', 'quit'] as const).map(kind => [`a ${kind}`, (_h: unknown, authority: StopAuthority) => { authority.stop(kind); }]),
  ['the Arrêter button', h => h.press()], ['the lost server', h => h.pilot.stop('server-lost')],
] as [string, (h: ReturnType<typeof harness>, authority: StopAuthority) => void][]) {
  test(`${label} during the comparison: a helper that was already ready never hears « go »`, async t => {
    const { h, authority, answer, ready } = await comparing(t, LOOKED);
    stop(h, authority);
    await ready();
    h.send({ event: 'done', id: 1, outcome: 'refused', reason: 'stopped' });
    assert.deepEqual(await answer, { outcome: 'refused', reason: 'stopped' });
    assert.deepEqual(h.seen.sent.map(c => c.op), ['gesture']);
    h.exit();
  });
}

for (const [label, word, reason] of [
  ['the server says why not', async () => 'turn_over', 'turn_over'],
  ['the server never answers', () => new Promise<null>(() => {}), 'no_word'],
  ['the question could not be asked', async () => { throw new Error('link'); }, 'no_word'],
] as [string, () => Promise<string | null>, string][]) {
  test(`${label} right before the first input: the gesture is dropped as ${reason}, and the session goes on`, async t => {
    const { h, answer, server, ready } = await comparing(t, LOOKED);
    server.word = word;
    await ready();
    h.tick(LAST_WORD_MS);
    await h.flush();
    assert.deepEqual(h.seen.sent.map(c => c.op), ['gesture', 'drop']);
    h.send({ event: 'done', id: 1, outcome: 'refused', reason: 'stopped' });
    assert.deepEqual(await answer, { outcome: 'refused', reason });
    assert.equal(h.pilot.kind(), 'acting');
    h.press();
    h.exit();
  });
}

test('while the server answers, a stop, a window with the keyboard or a helper that gave up still keeps the gesture back', async t => {
  type Held = Awaited<ReturnType<typeof comparing>>;
  for (const [meanwhile, ops, reason] of [
    [({ h }: Held) => { h.press(); h.send({ event: 'done', id: 1, outcome: 'refused', reason: 'stopped' }); }, ['gesture'], 'stopped'],
    [({ h }: Held) => { h.send({ event: 'done', id: 1, outcome: 'refused', reason: 'changed' }); }, ['gesture'], 'changed'],
    [({ time }: Held) => { time.focus = true; }, ['gesture', 'drop'], 'focus'],
  ] as const) {
    const held = await comparing(t, TYPED);
    let say: (word: null) => void = () => {};
    held.server.word = () => new Promise(resolve => { say = resolve; });
    await held.ready();
    meanwhile(held);
    say(null);
    await held.h.flush();
    assert.deepEqual(held.h.seen.sent.map(c => c.op), ops, reason);
    if (ops.length > 1) held.h.send({ event: 'done', id: 1, outcome: 'refused', reason: 'stopped' });
    assert.deepEqual(await held.answer, { outcome: 'refused', reason });
    held.h.press();
    held.h.exit();
  }
});

test('the link asks the server by the name of the gesture, and only a clear yes lets it leave', async t => {
  for (const [said, op, reason] of [
    [{ refusal: null }, 'go', 'sent'], [{ refusal: 'no_right' }, 'drop', 'no_right'], [{ refusal: null, id: 'g2' }, 'drop', 'no_word'], [{}, 'drop', 'no_word'],
  ] as const) {
    const h = harness(t);
    const told: Record<string, unknown>[] = [];
    let hear: (raw: unknown) => void = () => {};
    servePilotLink(h.pilot, { send: message => told.push(message), on: listener => { hear = listener; }, off: () => {} }, () => {});
    const instance = h.acting();
    hear({ type: PILOT_MESSAGES.gesture, id: 'g1', instance, gesture: LOOKED });
    h.send({ event: 'ready', id: 1 });
    assert.deepEqual(told.at(-1), { type: PILOT_MESSAGES.ready, id: 'g1' });
    hear({ type: PILOT_MESSAGES.leave, id: 'g1', ...said });
    await h.flush();
    h.tick(LAST_WORD_MS);
    await h.flush();
    assert.deepEqual(h.seen.sent.at(-1), { op, id: 1 }, JSON.stringify(said));
    h.send(op === 'go' ? { event: 'done', id: 1, outcome: 'done', reason: 'sent' } : { event: 'done', id: 1, outcome: 'refused', reason: 'stopped' });
    await h.flush();
    assert.equal(told.at(-1)!.reason, reason);
    h.press();
    h.exit();
  }
});

test('mute reaches no driver: the pilot keeps acting', async t => {
  const authority = createStopAuthority();
  const h = harness(t, { authority });
  const instance = h.acting();
  assert.equal(authority.stop('mute'), null);
  assert.equal(h.pilot.kind(), 'acting');
  const click = h.pilot.gesture(instance, CLICK);
  assert.equal(h.seen.sent.length, 1);
  h.send({ event: 'done', id: 1, outcome: 'done', reason: 'sent' });
  assert.deepEqual(await click, { outcome: 'done', reason: 'sent' });
  h.press();
  h.exit();
});
