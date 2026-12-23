// The real helper/desktop-pilot.py against fake RemoteDesktop, ScreenCast and GlobalShortcuts portals
// (scripts/fake-pilot-portal.py) on a private session bus and a private PipeWire (scripts/private-desktop.mjs).
// The fake portal logs every input call it receives, so each test reads what would have reached GNOME. Nothing
// touches the session of the person running the tests. Skipped when the tools are missing.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createDesktopPilot, type IndicatorEvents, type LastWord } from '../src/desktop-pilot';
import type { PilotStop } from '../src/pilot-stop';
import { createStopAuthority, type StopAuthority } from '../src/driver-lease';
import { SETTLE_MS } from '../src/pilot-confirm';
import { createPilotReader, spawnPilotHelper, type DesktopGesture, type PilotHelperMessage } from '../src/pilot-helper';
import { helperEnvironment, isJpeg } from '../src/share-helper';

type Call = { t: number; call?: string; action?: string[]; args?: unknown[]; options?: Record<string, unknown>; live?: boolean; held?: string[]; closed?: string[]; path?: string };
type Desktop = {
  env: NodeJS.ProcessEnv;
  calls(): Call[];
  census(): number[];
  pilotPortal(scenario: string): Promise<void>;
  act(line: string): number;
  stop(): Promise<void>;
};
type Tools = { missingTools(options: { pipewire: boolean }): string | null; startPrivateDesktop(options: { pipewire: boolean; windows: boolean }): Promise<Desktop> };

const desktopDir = join(__dirname, '../..');
const HELPER = join(desktopDir, 'helper/desktop-pilot.py');
const BTN_LEFT = 0x110;
let desktop: Desktop | null = null;
let skip: string | null = null;

before(async () => {
  const tools = await import(pathToFileURL(join(desktopDir, 'scripts/private-desktop.mjs')).href) as Tools;
  skip = tools.missingTools({ pipewire: true });
  if (!skip) desktop = await tools.startPrivateDesktop({ pipewire: true, windows: false });
});
after(async () => {
  await desktop?.stop();
});

/** Python's time.monotonic() and this clock are both CLOCK_MONOTONIC: the portal log and the test share a time line. */
const now = () => Number(process.hrtime.bigint()) / 1e9;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Pilot = {
  messages: PilotHelperMessage[];
  /** Whether « go » answers « ready » at once. */
  agrees: boolean;
  /** Waits for the first message that matches. */
  next<T extends PilotHelperMessage['event']>(event: T, test?: (message: Extract<PilotHelperMessage, { event: T }>) => boolean): Promise<Extract<PilotHelperMessage, { event: T }>>;
  frame(): Promise<Extract<PilotHelperMessage, { event: 'frame' }>>;
  gesture(gesture: DesktopGesture): Promise<Extract<PilotHelperMessage, { event: 'done' }>>;
  /** Starts a pause for a question to the person. */
  hold(): Promise<Extract<PilotHelperMessage, { event: 'held' }>>;
  /** Ends the pause without waiting for the watch. Returns its id. */
  resume(): number;
  /** Sends a gesture without waiting for its answer. Returns its id. */
  launch(gesture: DesktopGesture): number;
  write(line: string): void;
  closeInput(): void;
  /** EzraBot stops reading the helper's output. */
  closeOutput(): void;
  /** EzraBot dies: its ends of both pipes close at once. */
  die(): void;
  kill(): void;
  exited: Promise<number | null>;
  endedAt(): number | null;
};

/** Runs the real helper on the private bus, as Electron does: stdin commands, framed stdout. */
async function run(scenario: string): Promise<Pilot> {
  if (!desktop) throw new Error('no private desktop');
  await desktop.pilotPortal(scenario);
  const child = spawn('/usr/bin/python3', ['-I', HELPER], { env: helperEnvironment(desktop.env), stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => undefined);
  const messages: PilotHelperMessage[] = [];
  const waiters = new Set<() => void>();
  let endedAt: number | null = null;
  const read = createPilotReader(message => {
    if (message.event === 'ended') endedAt = now();
    // As EzraBot does when it still may act (desktop-pilot.ts).
    if (message.event === 'ready' && pilot.agrees) pilot.write(JSON.stringify({ op: 'go', id: message.id }));
    messages.push(message);
    for (const wake of waiters) wake();
  });
  child.stdout.on('data', (chunk: Buffer) => assert.ok(read(chunk), 'the helper broke its protocol'));
  const exited = new Promise<number | null>(resolve => child.once('close', code => resolve(code)));
  let id = 0;
  const pilot: Pilot = {
    messages, agrees: true,
    next(event, test = () => true) {
      const find = () => messages.find(m => m.event === event && test(m as never)) as never;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiters.delete(check); reject(new Error(`no ${event} in 10 s: ${JSON.stringify(messages.map(m => (m.event === 'ended' ? `ended: ${m.reason}` : m.event)))}`)); }, 10_000);
        const check = () => {
          const found = find();
          if (!found) return;
          clearTimeout(timer);
          waiters.delete(check);
          resolve(found);
        };
        waiters.add(check);
        check();
      });
    },
    async frame() {
      const ident = ++id;
      pilot.write(JSON.stringify({ op: 'frame', id: ident }));
      return pilot.next('frame', m => m.id === ident);
    },
    gesture(gesture) {
      const ident = pilot.launch(gesture);
      return pilot.next('done', m => m.id === ident);
    },
    hold() {
      const ident = ++id;
      pilot.write(JSON.stringify({ op: 'hold', id: ident }));
      return pilot.next('held', m => m.id === ident);
    },
    resume() {
      pilot.write(JSON.stringify({ op: 'resume', id: ++id }));
      return id;
    },
    launch(gesture) {
      const ident = ++id;
      pilot.write(JSON.stringify({ op: 'gesture', id: ident, gesture }));
      return ident;
    },
    write: line => { child.stdin.write(`${line}\n`); },
    closeInput: () => { child.stdin.end(); },
    closeOutput: () => { child.stdout.destroy(); },
    die: () => { child.stdout.destroy(); child.stdin.destroy(); },
    kill: () => { child.kill('SIGKILL'); },
    exited,
    endedAt: () => endedAt,
  };
  return pilot;
}

const notifies = (calls: Call[]) => calls.filter(c => c.call?.startsWith('RemoteDesktop.Notify'));
/** A press, a move or a scroll: anything but the release of a key or a button. */
const isInput = (c: Call) => !((c.call === 'RemoteDesktop.NotifyPointerButton' || c.call === 'RemoteDesktop.NotifyKeyboardKeysym') && c.args?.[1] === 0);
async function logged(what: string, find: (calls: Call[]) => Call | undefined): Promise<Call> {
  for (const limit = now() + 10; ; await sleep(10)) {
    const found = find(desktop!.calls());
    if (found) return found;
    assert.ok(now() < limit, `the fake portal logged no ${what} in 10 s`);
  }
}
const played = (line: number) => logged(`line ${line}`, calls => calls.filter(c => c.action)[line - 1]);
async function readUntil<T>(read: () => T | Promise<T>, test: (value: T) => boolean): Promise<T> {
  for (const limit = now() + 10; ; await sleep(20)) {
    const value = await read();
    if (test(value)) return value;
    assert.ok(now() < limit, 'the expected change was not observed within 10 s');
  }
}
const lastHeld = (calls: Call[]) => calls.filter(c => c.call === 'pressed').at(-1)?.held ?? [];
const sessionCloses = (calls: Call[]) => calls.filter(c => c.call === 'Session.Close').length;
const remoteSession = (calls: Call[]) => calls.find(c => c.call === 'RemoteDesktop.CreateSession') !== undefined;

/** The helper's exit code, or `running` when it is still there after `ms`: it is then killed. */
async function exitWithin(pilot: Pilot, ms: number): Promise<number | null | 'running'> {
  const code = await Promise.race([pilot.exited, sleep(ms).then(() => 'running' as const)]);
  if (code === 'running') {
    pilot.kill();
    await pilot.exited;
  }
  return code;
}

async function ended(pilot: Pilot): Promise<string> {
  const message = await pilot.next('ended');
  assert.equal(await pilot.exited, 0);
  return message.reason;
}

const LONG_TEXT = 'Bonjour Montréal, ceci est un texte assez long pour être coupé en plein milieu par un arrêt. '.repeat(2).slice(0, 180);

for (const [scenario, reason, dialog] of [
  ['refuse', 'refused', true], ['cancel', 'cancelled', true], ['no-control', 'no-control', true], ['window-source', 'invalid-source', true],
  ['two-monitors', 'invalid-source', true], ['no-metadata', 'no-pointer-metadata', false], ['no-shell', 'no-independent-stop', false],
] as const) {
  test(`${scenario}: the helper ends with ${reason} and not one input call reaches GNOME`, async t => {
    if (skip) return t.skip(skip);
    const pilot = await run(scenario);
    assert.equal(await ended(pilot), reason);
    const calls = desktop!.calls();
    assert.deepEqual(notifies(calls), []);
    assert.equal(pilot.messages.some(m => m.event === 'started'), false);
    assert.equal(pilot.messages.some(m => m.event === 'consenting'), dialog, 'the dialog is asked only when GNOME can stop the session itself');
    if (dialog) assert.ok(sessionCloses(calls) >= 1, 'the portal session is closed');
    else assert.equal(remoteSession(calls), false, 'refused before any portal session');
  });
}

test('the private screen keeps pointer updates a frame apart from the first image', async t => {
  if (skip) return t.skip(skip);
  const pilot = await run('cadence');
  try {
    await pilot.next('started');
    await logged('five frames', calls => calls.filter(c => c.call === 'frame')[4]);
    const frames = desktop!.calls().filter(c => c.call === 'frame');
    for (let i = 1; i < frames.length; i++) {
      const interval = frames[i]!.t - frames[i - 1]!.t;
      assert.ok(interval >= 1 / 30, `frames ${i} and ${i + 1} were ${interval * 1000} ms apart`);
    }
  } finally {
    pilot.closeInput();
    assert.equal(await ended(pilot), 'stopped');
  }
});

test('accept: one GNOME dialog, no restore token, then gestures land where asked and the screen shows them', async t => {
  if (skip) return t.skip(skip);
  const pilot = await run('accept');
  await pilot.next('consenting');
  const started = await pilot.next('started');
  assert.deepEqual(started, { event: 'started', width: 800, height: 450, logicalWidth: 800, logicalHeight: 450, shortcut: true });
  const setup = desktop!.calls();
  const select = setup.find(c => c.call === 'RemoteDesktop.SelectDevices');
  assert.deepEqual(select?.options, { types: 3, persist_mode: 0 }, 'keyboard and pointer, nothing kept for later');
  assert.deepEqual(setup.find(c => c.call === 'ScreenCast.SelectSources')?.options, { types: 1, multiple: false, cursor_mode: 4 });
  assert.equal(setup.find(c => c.call === 'GlobalShortcuts.BindShortcuts') !== undefined, true);

  const first = await pilot.frame();
  assert.ok(isJpeg(first.jpeg));
  assert.deepEqual([first.width, first.height, first.pointer], [800, 450, { x: 400, y: 225 }]);

  assert.deepEqual(await pilot.gesture({ kind: 'click', x: 100, y: 50, button: 'left', count: 2 }), { event: 'done', id: 2, outcome: 'done', reason: 'sent' });
  assert.deepEqual(await pilot.gesture({ kind: 'keys', keys: ['ctrl', 'shift', 't'] }), { event: 'done', id: 3, outcome: 'done', reason: 'sent' });
  assert.deepEqual(await pilot.gesture({ kind: 'scroll', x: 300, y: 200, dx: 0, dy: -3 }), { event: 'done', id: 4, outcome: 'done', reason: 'sent' });
  assert.deepEqual(await pilot.gesture({ kind: 'type', text: 'Montréal' }), { event: 'done', id: 5, outcome: 'done', reason: 'sent' });
  const later = await readUntil(pilot.frame, frame => frame.pointer?.x === 300 && !frame.jpeg.equals(first.jpeg));
  assert.deepEqual(later.pointer, { x: 300, y: 200 }, 'the Bot’s own moves are not taken for a hand');
  assert.notDeepEqual(later.jpeg, first.jpeg, 'the screen changed after the presses');

  const input = notifies(desktop!.calls()).map(c => [c.call!.replace('RemoteDesktop.Notify', ''), ...(c.args ?? [])]);
  const node = input[0]![1];
  assert.deepEqual(input, [
    ['PointerMotionAbsolute', node, 100, 50],
    ['PointerButton', BTN_LEFT, 1], ['PointerButton', BTN_LEFT, 0], ['PointerButton', BTN_LEFT, 1], ['PointerButton', BTN_LEFT, 0],
    ['KeyboardKeysym', 0xffe3, 1], ['KeyboardKeysym', 0xffe1, 1], ['KeyboardKeysym', 0x74, 1],
    ['KeyboardKeysym', 0x74, 0], ['KeyboardKeysym', 0xffe1, 0], ['KeyboardKeysym', 0xffe3, 0],
    ['PointerMotionAbsolute', node, 300, 200], ['PointerAxisDiscrete', 0, -3],
    ...[...'Montréal'].flatMap(char => [['KeyboardKeysym', char.codePointAt(0), 1], ['KeyboardKeysym', char.codePointAt(0), 0]]),
  ]);
  pilot.write('{"op":"stop"}');
  assert.equal(await ended(pilot), 'stopped');
  const calls = desktop!.calls();
  assert.deepEqual(lastHeld(calls), []);
  assert.equal(sessionCloses(calls), 2, 'the RemoteDesktop and GlobalShortcuts sessions are closed');
});

test('scaled screen: coordinates are pixels of the image, the space Mutter uses for a monitor stream', async t => {
  if (skip) return t.skip(skip);
  const pilot = await run('scaled');
  const started = await pilot.next('started');
  assert.deepEqual([started.width, started.height, started.logicalWidth, started.logicalHeight], [800, 450, 400, 225]);
  await pilot.gesture({ kind: 'move', x: 700, y: 400 });
  assert.deepEqual(notifies(desktop!.calls()).map(c => c.args?.slice(1)), [[700, 400]]);
  assert.deepEqual((await readUntil(pilot.frame, frame => frame.pointer?.x === 700)).pointer, { x: 700, y: 400 });
  pilot.closeInput();
  assert.equal(await ended(pilot), 'stopped');
});

test('a gesture outside the image or of an unknown shape ends the session before any input call', async t => {
  if (skip) return t.skip(skip);
  const pilot = await run('accept');
  await pilot.next('started');
  pilot.launch({ kind: 'move', x: 800, y: 10 });
  assert.equal(await ended(pilot), 'protocol');
  assert.deepEqual(notifies(desktop!.calls()), []);
});

test('a command that makes the helper fail still ends the session, as protocol, before any input call', async t => {
  if (skip) return t.skip(skip);
  const pilot = await run('accept');
  await pilot.next('started');
  pilot.write(JSON.stringify({ op: 'gesture', id: 1, gesture: { kind: 'click', x: 1, y: 1, button: [], count: 1 } }));
  assert.equal(await ended(pilot), 'protocol');
  assert.deepEqual(notifies(desktop!.calls()), []);
});

test('a press whose call fails is still released: it may have reached GNOME', async t => {
  if (skip) return t.skip(skip);
  const pilot = await run('press-fails');
  await pilot.next('started');
  assert.deepEqual(await pilot.gesture({ kind: 'type', text: 'ab' }), { event: 'done', id: 1, outcome: 'cut', reason: 'stopped' });
  assert.equal(await ended(pilot), 'portal-error');
  const calls = desktop!.calls();
  assert.deepEqual(notifies(calls).map(c => c.args), [[0x61, 1], [0x61, 0]], 'the failed press, its release, nothing else');
  assert.deepEqual(lastHeld(calls), []);
});

test('one gesture at a time: a second one while the first runs is refused, not queued', async t => {
  if (skip) return t.skip(skip);
  const pilot = await run('slow');
  await pilot.next('started');
  const typing = pilot.launch({ kind: 'type', text: 'abc' });
  assert.deepEqual(await pilot.gesture({ kind: 'move', x: 5, y: 5 }), { event: 'done', id: typing + 1, outcome: 'refused', reason: 'busy' });
  assert.equal((await pilot.next('done', m => m.id === typing)).outcome, 'done');
  assert.equal(notifies(desktop!.calls()).some(c => c.call === 'RemoteDesktop.NotifyPointerMotionAbsolute'), false);
  pilot.closeInput();
  await ended(pilot);
});

async function cutTyping(stop: (pilot: Pilot) => number | void) {
  const pilot = await run('slow');
  await pilot.next('started');
  const typing = pilot.launch({ kind: 'type', text: LONG_TEXT });
  await logged('fourth letter', calls => calls.find(c =>
    c.call === 'RemoteDesktop.NotifyKeyboardKeysym' && c.args?.[0] === LONG_TEXT.codePointAt(3) && c.args?.[1] === 1));
  const requestedAt = now();
  const line = stop(pilot);
  const stoppedAt = typeof line === 'number' ? (await played(line)).t : requestedAt;
  return { pilot, typing, stoppedAt };
}

/**
 * After the stop is seen: only releases, then nothing at all once the helper says it ended. When GNOME or the portal
 * ended the session, the helper's releases find no session: Mutter drops the virtual devices, and their keys, itself.
 */
function assertCut(calls: Call[], stoppedAt: number, endedAt: number, seenWithinS: number, helperReleases = true, closingCall?: Call) {
  const pressesBefore = notifies(calls).filter(c => c.call === 'RemoteDesktop.NotifyKeyboardKeysym' && c.args?.[1] === 1 && c.t < stoppedAt).length;
  assert.ok(pressesBefore > 0 && pressesBefore < [...LONG_TEXT].length, `cut in the middle (${pressesBefore} keys)`);
  const late = notifies(calls).filter(c => c !== closingCall && c.t > stoppedAt + seenWithinS && isInput(c));
  assert.deepEqual(late, [], 'no press or move once the stop is seen');
  assert.deepEqual(notifies(calls).filter(c => c.t > endedAt), [], 'nothing at all once ended');
  if (helperReleases) assert.deepEqual(lastHeld(calls), [], 'no key or button left pressed');
  else {
    // A call already on its way when GNOME closes still lands; once GNOME refuses one, the helper tries nothing more.
    const notifications = notifies(calls);
    const refused = notifications.findIndex(c => c.t > stoppedAt && c.live === false);
    if (refused >= 0) assert.deepEqual(notifications.slice(refused + 1).filter(isInput), [], 'nothing more once GNOME refused a call');
  }
}

test('a hand on the mouse in the middle of a typing stops it: the rest is never sent and nothing stays pressed', async t => {
  if (skip) return t.skip(skip);
  const { pilot, typing, stoppedAt } = await cutTyping(() => desktop!.act('human 10 10'));
  assert.deepEqual(await pilot.next('done', m => m.id === typing), { event: 'done', id: typing, outcome: 'cut', reason: 'human' });
  assert.equal(await ended(pilot), 'human');
  // A hand is seen on the next image of the pointer: one frame at 30 per second, plus the step in flight.
  assertCut(desktop!.calls(), stoppedAt, pilot.endedAt()!, 0.15);
  assert.equal(sessionCloses(desktop!.calls()), 2);
});

test('the watch starts at the Bot’s first command: the hand that answered GNOME’s dialog may still settle before', async t => {
  if (skip) return t.skip(skip);
  const pilot = await run('accept');
  await pilot.next('started');
  await played(desktop!.act('human 100 100'));
  await sleep(150);
  assert.deepEqual((await pilot.frame()).pointer, { x: 100, y: 100 }, 'still acting');
  desktop!.act('human 120 100');
  assert.equal(await ended(pilot), 'human');
  assert.deepEqual(notifies(desktop!.calls()), []);
});

test('a pointer that leaves the shared screen in the middle of a typing is a hand: the rest is never sent', async t => {
  if (skip) return t.skip(skip);
  const { pilot, typing, stoppedAt } = await cutTyping(() => desktop!.act('leave'));
  assert.deepEqual(await pilot.next('done', m => m.id === typing), { event: 'done', id: typing, outcome: 'cut', reason: 'human' });
  assert.equal(await ended(pilot), 'human');
  assertCut(desktop!.calls(), stoppedAt, pilot.endedAt()!, 0.15);
});

test('a pointer already on another monitor at the Bot’s first command is not a hand: the Bot can bring it back', async t => {
  if (skip) return t.skip(skip);
  const pilot = await run('accept');
  await pilot.next('started');
  await played(desktop!.act('leave'));
  await sleep(150);
  assert.equal((await pilot.frame()).pointer, null, 'still acting, with no pointer on the shared screen');
  await played(desktop!.act('leave'));
  await sleep(150);
  assert.deepEqual(await pilot.gesture({ kind: 'move', x: 50, y: 60 }), { event: 'done', id: 2, outcome: 'done', reason: 'sent' });
  assert.deepEqual((await readUntil(pilot.frame, frame => frame.pointer?.x === 50)).pointer, { x: 50, y: 60 });
  pilot.closeInput();
  assert.equal(await ended(pilot), 'stopped');
});

test('a hand on the mouse with no gesture running also ends the session', async t => {
  if (skip) return t.skip(skip);
  const pilot = await run('accept');
  await pilot.next('started');
  await pilot.gesture({ kind: 'move', x: 600, y: 300 });
  await sleep(150);
  desktop!.act('human 590 300');
  assert.equal(await ended(pilot), 'human');
  assert.equal(notifies(desktop!.calls()).length, 1);
});

for (const [label, stop, reason] of [
  ['the stop shortcut', () => desktop!.act('shortcut'), 'shortcut'],
  ['the Arrêter button (a stop command)', (pilot: Pilot) => pilot.write('{"op":"stop"}'), 'stopped'],
  ['the loss of EzraBot (end of input)', (pilot: Pilot) => pilot.closeInput(), 'stopped'],
  ['GNOME’s own stop in the top bar', () => desktop!.act('gnome-stop'), 'portal-closed'],
  ['the lock screen', () => desktop!.act('lock'), 'locked'],
  ['the loss of the portal', () => desktop!.act('portal-crash'), 'portal-closed'],
] as const) {
  test(`${label} in the middle of a typing ends it as ${reason}, with nothing pressed and nothing after`, async t => {
    if (skip) return t.skip(skip);
    const { pilot, typing, stoppedAt } = await cutTyping(stop);
    const done = await pilot.next('done', m => m.id === typing);
    assert.deepEqual([done.outcome, done.reason], ['cut', reason === 'shortcut' ? 'shortcut' : 'stopped']);
    assert.equal(await ended(pilot), reason);
    assertCut(desktop!.calls(), stoppedAt, pilot.endedAt()!, 0.05, reason !== 'portal-closed');
  });
}

test('GNOME’s own stop that lands during an input call still ends as portal-closed, not as an error', async t => {
  if (skip) return t.skip(skip);
  const { pilot, typing, stoppedAt } = await cutTyping(() => desktop!.act('gnome-stop-on-call'));
  const done = await pilot.next('done', m => m.id === typing);
  assert.deepEqual([done.outcome, done.reason], ['cut', 'stopped']);
  assert.equal(await ended(pilot), 'portal-closed');
  const calls = desktop!.calls();
  const closingCall = notifies(calls).find(c => c.t > stoppedAt && c.live === false);
  assert.ok(closingCall, 'GNOME closed the session during an input call');
  assertCut(calls, stoppedAt, pilot.endedAt()!, 0.05, false, closingCall);
});

test('EzraBot dies in the middle of a typing: the helper releases, closes both sessions itself and exits', async t => {
  if (skip) return t.skip(skip);
  const { pilot, stoppedAt } = await cutTyping(p => p.die());
  assert.equal(await exitWithin(pilot, 2000), 0);
  const calls = desktop!.calls();
  const closes = calls.filter(c => c.call === 'Session.Close');
  assert.equal(closes.length, 2, 'the helper closed the RemoteDesktop and GlobalShortcuts sessions');
  assertCut(calls, stoppedAt, closes.at(-1)!.t, 0.05);
});

test('EzraBot stops reading: an image for no one ends the session and the helper exits', async t => {
  if (skip) return t.skip(skip);
  const pilot = await run('accept');
  await pilot.next('started');
  pilot.closeOutput();
  pilot.write(JSON.stringify({ op: 'frame', id: 1 }));
  assert.equal(await exitWithin(pilot, 2000), 0);
  assert.equal(sessionCloses(desktop!.calls()), 2);
  assert.deepEqual(notifies(desktop!.calls()), []);
});

test('a killed helper: the portal closes its sessions as the client leaves the bus, and no input follows', async t => {
  if (skip) return t.skip(skip);
  const { pilot, stoppedAt } = await cutTyping(p => p.kill());
  assert.equal(await pilot.exited, null);
  const gone = await logged('end of the client', calls => calls.find(c => c.call === 'client-gone'));
  await sleep(100);
  const calls = desktop!.calls();
  assert.equal(gone.closed?.length, 2, 'both portal sessions are closed by the portal itself');
  assert.deepEqual(notifies(calls).filter(c => c.t > gone.t), []);
  assert.ok(notifies(calls).filter(c => c.t > stoppedAt + 0.05).length === 0);
});

test('no stop shortcut from GNOME: the session still runs, and says the shortcut is missing', async t => {
  if (skip) return t.skip(skip);
  for (const scenario of ['no-shortcuts', 'shortcut-refused']) {
    const pilot = await run(scenario);
    assert.equal((await pilot.next('started')).shortcut, false, scenario);
    pilot.closeInput();
    assert.equal(await ended(pilot), 'stopped');
  }
});

test('a consent never given: stopping during the dialog closes the request and sends nothing', async t => {
  if (skip) return t.skip(skip);
  const pilot = await run('hold');
  await pilot.next('consenting');
  const dialog = await logged('dialog', calls => calls.find(c => c.call === 'dialog'));
  pilot.write('{"op":"stop"}');
  assert.equal(await ended(pilot), 'stopped');
  const calls = desktop!.calls();
  assert.deepEqual(notifies(calls), []);
  assert.ok(calls.some(c => c.call === 'Request.Close' && c.path === dialog.path), 'GNOME’s dialog is withdrawn');
  await played(desktop!.act('respond'));
  await sleep(100);
  assert.deepEqual(notifies(desktop!.calls()), [], 'a late yes opens nothing');
});

/** The pause after the Bot's first gesture: the watch for a hand was on, so what follows shows that the pause takes it off. */
async function paused(scenario = 'accept') {
  const pilot = await run(scenario);
  await pilot.next('started');
  await pilot.gesture({ kind: 'move', x: 600, y: 300 });
  await sleep(150);
  const held = await pilot.hold();
  return { pilot, held };
}

test('a pause for a question: the person’s mouse no longer ends the session, and no gesture or image leaves', async t => {
  if (skip) return t.skip(skip);
  const { pilot, held } = await paused();
  assert.equal(held.shortcut, true);
  for (const x of [100, 300, 500]) {
    await played(desktop!.act(`human ${x} 40`));
    await sleep(60);
  }
  assert.deepEqual(await pilot.gesture({ kind: 'click', x: 10, y: 10, button: 'left', count: 1 }), { event: 'done', id: 3, outcome: 'refused', reason: 'busy' });
  pilot.write(JSON.stringify({ op: 'frame', id: 90 }));
  assert.equal((await pilot.next('done', m => m.id === 90)).outcome, 'refused');
  assert.equal(notifies(desktop!.calls()).length, 1, 'only the move before the pause');
  assert.equal(pilot.messages.some(m => m.event === 'ended'), false);
  pilot.closeInput();
  assert.equal(await ended(pilot), 'stopped');
});

test('after the answer, the watch starts again only once the pointer rests, from where it rests; then a move ends the session', async t => {
  if (skip) return t.skip(skip);
  const { pilot } = await paused();
  await played(desktop!.act('human 100 40'));
  await sleep(60);
  const id = pilot.resume();
  for (let x = 110; x < 180; x += 10) {
    await played(desktop!.act(`human ${x} 40`));
    await sleep(120);
  }
  const lastMove = (await played(desktop!.act('human 180 40'))).t;
  await sleep(120);
  assert.equal(pilot.messages.some(m => m.event === 'armed'), false, 'about a second after the answer, the pointer still moves');
  assert.equal((await pilot.gesture({ kind: 'move', x: 5, y: 5 })).outcome, 'refused', 'the watch is off: nothing leaves');
  await pilot.next('armed', m => m.id === id);
  assert.ok(now() - lastMove >= 0.7, 'the pointer rested first');
  assert.deepEqual((await pilot.frame()).pointer, { x: 180, y: 40 });
  assert.equal((await pilot.gesture({ kind: 'click', x: 200, y: 60, button: 'left', count: 1 })).outcome, 'done');
  await sleep(150);
  desktop!.act('human 300 40');
  assert.equal(await ended(pilot), 'human');
});

test('the watch is on again before the Bot’s next gesture: a move right after the pause ends the session', async t => {
  if (skip) return t.skip(skip);
  const { pilot } = await paused();
  desktop!.act('human 100 40');
  const id = pilot.resume();
  await pilot.next('armed', m => m.id === id);
  desktop!.act('human 300 40');
  assert.equal(await ended(pilot), 'human');
  assert.equal(notifies(desktop!.calls()).length, 1);
});

test('a mouse that never rests after the answer ends the session at the limit, and nothing leaves', async t => {
  if (skip) return t.skip(skip);
  const { pilot } = await paused();
  pilot.resume();
  let x = 100;
  const moving = setInterval(() => desktop!.act(`human ${x += 5} 40`), 100);
  try {
    assert.equal(await ended(pilot), 'human');
  } finally {
    clearInterval(moving);
  }
  assert.equal(notifies(desktop!.calls()).length, 1);
});

test('after the answer, a mouse on another screen does not count as at rest: the widget hears it, and the watch waits for the mouse to come back', async t => {
  if (skip) return t.skip(skip);
  const { pilot } = await paused();
  await played(desktop!.act('leave'));
  await sleep(1000);
  const id = pilot.resume();
  assert.equal((await pilot.next('pointer')).shared, false);
  await sleep(1500);
  assert.equal(pilot.messages.some(m => m.event === 'armed'), false, 'no hand could be seen from there');
  assert.equal((await pilot.gesture({ kind: 'move', x: 5, y: 5 })).outcome, 'refused');
  const back = now();
  desktop!.act('human 100 40');
  await pilot.next('pointer', m => m.shared);
  await pilot.next('armed', m => m.id === id);
  assert.ok(now() - back >= 0.65, 'and to rest there');
  desktop!.act('human 300 40');
  assert.equal(await ended(pilot), 'human', 'the watch is on');
  assert.equal(notifies(desktop!.calls()).length, 1);
});

test('a mouse that stays on another screen after the answer ends the session at the limit, and nothing leaves', async t => {
  if (skip) return t.skip(skip);
  const { pilot } = await paused();
  await played(desktop!.act('leave'));
  await sleep(150);
  pilot.resume();
  assert.equal(await ended(pilot), 'human');
  assert.equal(pilot.messages.some(m => m.event === 'armed'), false);
  assert.equal(notifies(desktop!.calls()).length, 1);
});

test('the helper itself never presses the keys of the person’s shortcuts', async t => {
  if (skip) return t.skip(skip);
  for (const keys of [['alt', 'ctrl', 'o'], ['ctrl', 'alt', 'B', 'x']]) {
    const pilot = await run('accept');
    await pilot.next('started');
    pilot.launch({ kind: 'keys', keys });
    assert.equal(await ended(pilot), 'protocol');
    assert.deepEqual(notifies(desktop!.calls()), [], keys.join('+'));
  }
});

test('the confirm shortcut gives the time of the press; GNOME repeats it with fresh times while the keys stay down: that is no new press', async t => {
  if (skip) return t.skip(skip);
  const { pilot } = await paused();
  const heard = () => pilot.messages.flatMap(m => (m.event === 'confirm' ? [m.at] : []));
  const confirm = async (at: number) => { await played(desktop!.act(`confirm ${at % 2 ** 32}`)); await sleep(60); };
  const start = Math.floor(now() * 1000);
  await confirm(start);
  for (let held = 2_000; held < 4_000; held += 500) await confirm(start + held);
  assert.deepEqual(heard(), [start % 2 ** 32], 'one press, however long it lasts');
  await confirm(start + 60_000);
  assert.equal(heard().length, 1, 'a silence proves no release: a menu of GNOME also stops the repeats');
  assert.equal((await pilot.next('keys')).up, false, 'the widget can ask for a release');
  desktop!.act('confirm-release');
  await pilot.next('keys', m => m.up);
  await confirm(start + 61_000);
  await readUntil(heard, events => events.length >= 2);
  await sleep(150);
  assert.deepEqual(heard(), [start, start + 61_000].map(at => at % 2 ** 32), 'a press after the release');
  pilot.closeInput();
  await ended(pilot);
});

test('one press never answers two questions, however long GNOME stays silent; a release makes the shortcut speak again', async t => {
  if (skip) return t.skip(skip);
  const { pilot } = await paused();
  const heard = () => pilot.messages.filter(m => m.event === 'confirm').length;
  const start = Math.floor(now() * 1000);
  desktop!.act(`confirm ${start % 2 ** 32}`);
  await pilot.next('confirm');
  const resumed = pilot.resume();
  await pilot.next('armed', m => m.id === resumed);
  const before = pilot.messages.length;
  await pilot.hold();
  await played(desktop!.act(`confirm ${(start + 600_000) % 2 ** 32}`));
  await sleep(150);
  assert.equal(heard(), 1, 'keys still down, or up without a word from GNOME: this press does not count');
  assert.deepEqual(pilot.messages.slice(before).flatMap(m => (m.event === 'keys' ? [m.up] : [])), [false], 'the next question hears it at once');
  desktop!.act('confirm-release');
  await pilot.next('keys', m => m.up);
  desktop!.act('confirm');
  await readUntil(heard, count => count >= 2);
  await sleep(150);
  assert.equal(heard(), 2);
  pilot.closeInput();
  await ended(pilot);
});

test('keys held since before the pause say nothing during it, even repeated', async t => {
  if (skip) return t.skip(skip);
  const pilot = await run('accept');
  await pilot.next('started');
  await played(desktop!.act('confirm'));
  await sleep(100);
  await pilot.hold();
  for (let i = 0; i < 5; i++) { desktop!.act('confirm'); await sleep(40); }
  assert.equal(pilot.messages.some(m => m.event === 'confirm'), false);
  desktop!.act('confirm-release');
  desktop!.act('confirm');
  await pilot.next('confirm');
  pilot.closeInput();
  await ended(pilot);
});

test('the confirm shortcut speaks only during a pause; GNOME may refuse it and keep the stop shortcut', async t => {
  if (skip) return t.skip(skip);
  const { pilot } = await paused();
  assert.deepEqual(desktop!.calls().find(c => c.call === 'bound')?.args, ['stop', 'confirm']);
  desktop!.act('confirm');
  await pilot.next('confirm');
  desktop!.act('confirm-release');
  const resumed = pilot.resume();
  await pilot.next('armed', m => m.id === resumed);
  await played(desktop!.act('confirm'));
  await sleep(150);
  assert.equal(pilot.messages.filter(m => m.event === 'confirm').length, 1, 'outside a pause, the shortcut says nothing');
  pilot.closeInput();
  await ended(pilot);
  const refused = await paused('stop-shortcut-only');
  assert.equal(refused.held.shortcut, false);
  await played(desktop!.act('confirm'));
  await sleep(150);
  assert.equal(refused.pilot.messages.some(m => m.event === 'confirm'), false, 'a shortcut GNOME refused says nothing');
  assert.equal(refused.pilot.messages.find(m => m.event === 'started')?.shortcut, true, 'the stop shortcut stays');
  refused.pilot.closeInput();
  await ended(refused.pilot);
});

for (const [label, stop, reason] of [
  ['the stop shortcut', () => desktop!.act('shortcut'), 'shortcut'], ['the Arrêter button', (pilot: Pilot) => pilot.write('{"op":"stop"}'), 'stopped'],
  ['the lock screen', () => desktop!.act('lock'), 'locked'], ['GNOME’s own stop', () => desktop!.act('gnome-stop'), 'portal-closed'],
] as const) {
  test(`${label} ends a pause as ${reason}, with nothing sent`, async t => {
    if (skip) return t.skip(skip);
    const { pilot } = await paused();
    stop(pilot);
    assert.equal(await ended(pilot), reason);
    assert.equal(notifies(desktop!.calls()).length, 1);
  });
}

/** What the screen shows: rectangles from back to front. A window with a title bar, lines of text, a field and a button. */
type Rectangle = [x: number, y: number, width: number, height: number, colour: string];
const DESK: Rectangle = [0, 0, 800, 450, '2b4a6f'];
const CARET: Rectangle = [232, 190, 2, 20, '1c1c1c'];
const windowAt = (x: number, y: number): Rectangle[] => [
  [x, y, 400, 250, 'fafafa'], [x, y, 400, 30, 'deddda'], ...[0, 1, 2].map((n): Rectangle => [x + 20, y + 45 + n * 12, 90 + n * 40, 5, '2e3436']),
  [x + 20, y + 85, 360, 30, 'c0bfbc'], [x + 22, y + 87, 356, 26, 'ffffff'], [x + 280, y + 200, 100, 34, '3584e4'], [x + 300, y + 214, 60, 6, 'ffffff'],
];
const OPEN = [DESK, ...windowAt(200, 100)];
const WIDGET: Rectangle = [420, 260, 300, 160, '141415'];
const SEND: DesktopGesture = { kind: 'click', x: 530, y: 317, button: 'left', count: 1 };
const show = (rectangles: Rectangle[]) => desktop!.act(`scene ${rectangles.map(side => side.join(',')).join(' ')}`);

/** A session whose Bot just read one image of the open window. */
async function looking() {
  const pilot = await run('accept');
  await pilot.next('started');
  const before = await pilot.frame();
  show(OPEN);
  const { image } = await readUntil(pilot.frame, frame => !frame.jpeg.equals(before.jpeg));
  return { pilot, image };
}
const REFUSED = { outcome: 'refused', reason: 'changed' };
const delayVideo = (ms: number) => played(desktop!.act(`lag ${ms}`));
const holdUntilRestart = (action = '') => played(desktop!.act(`hold-until-restart ${action}`.trim()));
const verdict = ({ outcome, reason }: { outcome: string; reason: string }) => ({ outcome, reason });

for (const [label, screen] of [
  ['moved', [DESK, ...windowAt(212, 100)]], ['closed', [DESK]], ['covered', [...OPEN, [380, 220, 300, 200, 'fafafa']]], ['with another text on its button', [...OPEN, [500, 314, 40, 6, '3584e4']]],
] as [string, Rectangle[]][]) {
  test(`a window ${label} since the image the gesture names: no input at all leaves, the pointer included, and a new image lets the next one go`, async t => {
    if (skip) return t.skip(skip);
    const { pilot, image } = await looking();
    await delayVideo(60);
    await played(show(screen));
    assert.deepEqual(verdict(await pilot.gesture({ ...SEND, seen: { image } })), REFUSED);
    for (const gesture of [{ kind: 'move', x: 530, y: 317 }, { kind: 'scroll', x: 530, y: 317, dx: 0, dy: 3 }, { kind: 'keys', keys: ['enter'] }, { kind: 'type', text: 'Bonjour' }] as DesktopGesture[]) {
      const zone = { x: 200, y: 100, width: 400, height: 250 };
      assert.deepEqual(verdict(await pilot.gesture({ ...gesture, seen: 'x' in gesture ? { image } : { image, zone } })), REFUSED, gesture.kind);
    }
    assert.deepEqual(notifies(desktop!.calls()), []);
    const later = await pilot.frame();
    assert.equal((await pilot.gesture({ ...SEND, seen: { image: later.image } })).outcome, 'done');
    assert.equal(notifies(desktop!.calls()).length, 3, 'the move, the press and the release');
    pilot.closeInput();
    assert.equal(await ended(pilot), 'stopped');
  });
}

test('the same place with a blinking text cursor and a pointer that moved: every kind of gesture leaves', async t => {
  if (skip) return t.skip(skip);
  const { pilot, image } = await looking();
  let on = false;
  const blinking = setInterval(() => { on = !on; show(on ? [...OPEN, CARET] : OPEN); }, 90);
  try {
    await pilot.gesture({ kind: 'move', x: 300, y: 200 });
    await sleep(150);
    for (const gesture of [SEND, { kind: 'click', x: 240, y: 200, button: 'left', count: 1 }, { kind: 'scroll', x: 300, y: 200, dx: 0, dy: 3 }, { kind: 'keys', keys: ['enter'] },
      { kind: 'type', text: 'a', seen: { image, zone: { x: 200, y: 100, width: 400, height: 250 } } }] as DesktopGesture[]) {
      assert.deepEqual(verdict(await pilot.gesture({ seen: { image }, ...gesture })), { outcome: 'done', reason: 'sent' }, gesture.kind);
    }
  } finally {
    clearInterval(blinking);
  }
  pilot.closeInput();
  assert.equal(await ended(pilot), 'stopped');
});

test('an image of no one, of another session, or older than the last two, is no proof; a gesture that names none leaves as before', async t => {
  if (skip) return t.skip(skip);
  const first = await looking();
  first.pilot.closeInput();
  await ended(first.pilot);
  const { pilot, image } = await looking();
  assert.notEqual(image, first.image);
  for (const unknown of [first.image, 'image-fictive-01']) assert.deepEqual(verdict(await pilot.gesture({ ...SEND, seen: { image: unknown } })), REFUSED);
  const second = (await pilot.frame()).image;
  assert.equal((await pilot.gesture({ kind: 'move', x: 530, y: 317, seen: { image } })).outcome, 'done', 'the image before the last one: EzraBot may look again before it sends an approved gesture');
  await pilot.frame();
  assert.deepEqual(verdict(await pilot.gesture({ ...SEND, seen: { image } })), REFUSED, 'two images later');
  assert.equal((await pilot.gesture({ ...SEND, seen: { image: second } })).outcome, 'done');
  await played(show([DESK]));
  await sleep(150);
  assert.equal((await pilot.gesture(SEND)).outcome, 'done', 'no image named, no check');
  pilot.closeInput();
  assert.equal(await ended(pilot), 'stopped');
});

for (const [label, late] of [
  ['no buffer was free since before the window closed', ['lag 450', 'closed']],
  ['an image made just before the window closed arrives after the gesture was asked', ['late 300', 'closed']],
  ['no image comes at all', ['lag 5000', 'closed']],
] as const) {
  test(`only the video is late, and GNOME answers its calls: ${label}, and the gesture is refused`, async t => {
    if (skip) return t.skip(skip);
    const { pilot, image } = await looking();
    for (const line of late) {
      if (line === 'closed') show([DESK]); else await played(desktop!.act(line));
      await sleep(50);
    }
    assert.deepEqual(verdict(await pilot.gesture({ ...SEND, seen: { image } })), REFUSED);
    assert.deepEqual(notifies(desktop!.calls()), []);
    pilot.closeInput();
    assert.equal(await ended(pilot), 'stopped');
  });
}

test('a new image made 140 ms after restart is too late even within the 250 ms wait: the gesture is refused', async t => {
  if (skip) return t.skip(skip);
  const { pilot, image } = await looking();
  await played(desktop!.act('restart-lag 140'));
  assert.deepEqual(verdict(await pilot.gesture({ ...SEND, seen: { image } })), REFUSED);
  assert.deepEqual(notifies(desktop!.calls()), []);
  pilot.closeInput();
  assert.equal(await ended(pilot), 'stopped');
});

test('a hand that moves while video is held is seen in the first image on restart: the session ends, and nothing leaves', async t => {
  if (skip) return t.skip(skip);
  const { pilot, image } = await looking();
  await holdUntilRestart();
  await played(desktop!.act('human 10 10'));
  const id = pilot.launch({ ...SEND, seen: { image } });
  assert.deepEqual(verdict(await pilot.next('done', m => m.id === id)), { outcome: 'refused', reason: 'human' });
  assert.equal(await ended(pilot), 'human');
  assert.deepEqual(notifies(desktop!.calls()), []);
});

test('a hand that comes and goes back while no image arrives: no later image shows it, so the gesture is refused', async t => {
  if (skip) return t.skip(skip);
  const { pilot, image } = await looking();
  await delayVideo(5000);
  const id = pilot.launch({ ...SEND, seen: { image } });
  await logged('stream restart with video held', calls => calls.find(c => c.call === 'restart-held'));
  await played(desktop!.act('human 10 10'));
  await sleep(300);
  desktop!.act('human 400 225');
  desktop!.act('lag 0');
  assert.deepEqual(verdict(await pilot.next('done', m => m.id === id)), REFUSED);
  await sleep(400);
  assert.deepEqual(notifies(desktop!.calls()), []);
  pilot.closeInput();
  assert.equal(await ended(pilot), 'stopped');
});

for (const [label, line] of [
  ['says it was made before the gesture was asked', 'old 300'], ['says in its header that it is corrupted', 'corrupted header'], ['says in its data that it is corrupted', 'corrupted chunk'],
  ['says that it is empty', 'corrupted empty'],
] as const) {
  test(`an image that arrives after the gesture was asked but ${label} proves nothing: the gesture is refused`, async t => {
    if (skip) return t.skip(skip);
    const { pilot, image } = await looking();
    await played(desktop!.act(line));
    assert.deepEqual(verdict(await pilot.gesture({ ...SEND, seen: { image } })), REFUSED);
    assert.deepEqual(notifies(desktop!.calls()), []);
    pilot.closeInput();
    assert.equal(await ended(pilot), 'stopped');
  });
}

test('a text cursor that blinks as GNOME’s does only delays a click in its field, for one period at most', async t => {
  if (skip) return t.skip(skip);
  const { pilot } = await looking();
  const withoutCaret = await pilot.frame();
  await played(show([...OPEN, CARET]));
  const { image } = await readUntil(pilot.frame, frame => !frame.jpeg.equals(withoutCaret.jpeg));
  const click: DesktopGesture = { kind: 'click', x: 240, y: 200, button: 'left', count: 1, seen: { image } };
  assert.deepEqual(verdict(await pilot.gesture(click)), { outcome: 'done', reason: 'sent' }, 'the text cursor is shown');
  const sent = notifies(desktop!.calls());
  await played(show(OPEN));
  assert.deepEqual(verdict(await pilot.gesture(click)), REFUSED, 'the text cursor does not come back');
  assert.deepEqual(notifies(desktop!.calls()), sent);
  // Start the 600 ms without the caret on the frame requested by the click, even if the test runs late.
  await holdUntilRestart('blink 600');
  assert.deepEqual(verdict(await pilot.gesture(click)), { outcome: 'done', reason: 'sent' }, 'the text cursor comes back');
  pilot.closeInput();
  assert.equal(await ended(pilot), 'stopped');
  // Reading the node takes the PipeWire loop lock. Both frame and input logs are now complete.
  const node = (await played(desktop!.act('screen-node'))).args?.[0];
  assert.deepEqual(sent.map(c => [c.call, c.args]), [
    ['RemoteDesktop.NotifyPointerMotionAbsolute', [node, click.x, click.y]],
    ['RemoteDesktop.NotifyPointerButton', [BTN_LEFT, 1]],
    ['RemoteDesktop.NotifyPointerButton', [BTN_LEFT, 0]],
  ]);
  const calls = desktop!.calls();
  const [back, hidden] = calls.filter(c => c.call === 'blink');
  assert.ok(back, 'the portal sent the image with the text cursor back');
  const later = notifies(calls).slice(sent.length);
  assert.deepEqual(later.filter(c => c.t <= back.t || (hidden && c.t >= hidden.t)), [], 'the click leaves while the text cursor is back');
  assert.deepEqual(later.map(c => [c.call, c.args]), sent.map(c => [c.call, c.args]), 'the same click, once');
});

test('a gesture whose place is unchanged waits for EzraBot’s last word: without it, or after « drop », nothing leaves', async t => {
  if (skip) return t.skip(skip);
  const { pilot, image } = await looking();
  pilot.agrees = false;
  const silent = pilot.launch({ ...SEND, seen: { image } });
  await pilot.next('ready', m => m.id === silent);
  assert.deepEqual(verdict(await pilot.next('done', m => m.id === silent)), REFUSED);
  pilot.write(JSON.stringify({ op: 'go', id: silent }));
  const dropped = pilot.launch({ ...SEND, seen: { image } });
  await pilot.next('ready', m => m.id === dropped);
  pilot.write(JSON.stringify({ op: 'drop', id: dropped }));
  assert.equal((await pilot.next('done', m => m.id === dropped)).outcome, 'refused');
  assert.deepEqual(notifies(desktop!.calls()), [], 'a « go » that comes too late changes nothing');
  pilot.agrees = true;
  assert.equal((await pilot.gesture({ ...SEND, seen: { image } })).outcome, 'done');
  pilot.closeInput();
  assert.equal(await ended(pilot), 'stopped');
});

const PLACE = { x: 0, y: 0, width: 100, height: 40 };
for (const [label, gesture] of [
  ['seen is null', { ...SEND, seen: null }], ['the zone is null', { ...SEND, seen: { image: 'I', zone: null } }],
  ['a side is true', { ...SEND, seen: { image: 'I', zone: { ...PLACE, x: true } } }], ['the zone says more', { ...SEND, seen: { image: 'I', zone: { ...PLACE, extra: 1 } } }],
  ['the name is no image name', { ...SEND, seen: { image: 'a' } }], ['the point is true', { ...SEND, x: true }],
] as [string, Record<string, unknown>][]) {
  test(`a gesture the helper does not know exactly (${label}) ends the session, and nothing leaves`, async t => {
    if (skip) return t.skip(skip);
    const { pilot, image } = await looking();
    pilot.write(JSON.stringify({ op: 'gesture', id: 99, gesture }).replace('"I"', JSON.stringify(image)));
    assert.equal(await ended(pilot), 'protocol');
    assert.deepEqual(notifies(desktop!.calls()), []);
  });
}

test('GNOME stuck since before the gesture: its silence is not taken for a screen that did not change', async t => {
  if (skip) return t.skip(skip);
  const { pilot, image } = await looking();
  await played(desktop!.act('freeze 600'));
  show([DESK]);
  await sleep(50);
  assert.deepEqual(verdict(await pilot.gesture({ ...SEND, seen: { image } })), REFUSED);
  assert.deepEqual(notifies(desktop!.calls()), []);
  pilot.closeInput();
  assert.equal(await ended(pilot), 'stopped');
});

for (const [label, onRestart, reason, end] of [
  ['a hand on the mouse as the stream restarts', 'human 10 10', 'human', 'human'],
  ['the stop shortcut as the stream restarts', 'shortcut', 'shortcut', 'shortcut'],
  ['the Arrêter button right after a gesture request', null, 'stopped', 'stopped'],
] as const) {
  test(`${label}: the gesture is refused as ${reason}, and nothing leaves`, async t => {
    if (skip) return t.skip(skip);
    const { pilot, image } = await looking();
    if (reason !== 'human') await delayVideo(5000);
    if (onRestart) await holdUntilRestart(onRestart);
    const id = pilot.launch({ ...SEND, seen: { image } });
    if (!onRestart) pilot.write('{"op":"stop"}');
    assert.deepEqual(verdict(await pilot.next('done', m => m.id === id)), { outcome: 'refused', reason });
    assert.equal(await ended(pilot), end);
    assert.deepEqual(notifies(desktop!.calls()), []);
  });
}

/** The whole pilot with the real helper, after the Bot's first gesture. The widget is a double: the test answers for it. */
async function wholePilot(keyboardHere = () => false, lastWord: LastWord = async () => null) {
  await desktop!.pilotPortal('accept');
  const seen: { ended: PilotStop | null } = { ended: null };
  let indicator: IndicatorEvents | null = null;
  const authority = createStopAuthority();
  const real = createDesktopPilot({
    authority, unsupported: () => null, onChange: () => {}, onQuestion: () => {}, keyboardHere, log: () => {},
    openIndicator: events => { indicator = events; return { acting: () => {}, asking: () => {}, close: () => {} }; },
    spawnHelper: callbacks => spawnPilotHelper({ file: '/usr/bin/python3', args: ['-I', HELPER] }, desktop!.env, callbacks),
    onEnded: reason => { seen.ended = reason; },
  });
  /** The server lets every gesture leave, unless the test says otherwise: its own tests are in server/test/desktop-pilot.test.ts. */
  const pilot: typeof real = { ...real, gesture: (named, gesture, approval) => real.gesture(named, gesture, approval, lastWord) };
  const until = async (what: string, test: () => boolean) => {
    for (const limit = now() + 10; !test(); await sleep(20)) assert.ok(now() < limit, what);
  };
  pilot.start();
  indicator!.ready();
  await until('the session', () => pilot.session() !== null);
  const { instance } = pilot.session()!;
  await pilot.gesture(instance, { kind: 'move', x: 600, y: 300 });
  await sleep(150);
  const seeing = async (change: () => number) => {
    const read = async () => {
      const image = await pilot.frame(instance);
      assert.ok(image.ok);
      return image;
    };
    const before = await read();
    change();
    return readUntil(read, image => !image.jpeg.equals(before.jpeg));
  };
  return { pilot, instance, until, seen, authority, seeing };
}

test('the shortcut on a desktop: an activation from before the opening, heard after it, does not confirm; the person’s own press does', async t => {
  if (skip) return t.skip(skip);
  const { pilot, instance, until } = await wholePilot();
  const keys: DesktopGesture = { kind: 'keys', keys: ['ctrl', 'enter'] };
  const before = Math.floor(now() * 1000) % 2 ** 32;
  const answer = pilot.confirm(instance, { id: 'q1', gesture: keys, effect: 'send', summary: 'Envoyer le courriel fictif' });
  await until('the question', () => pilot.question.view() !== null);
  pilot.question.shown('q1');
  await sleep(SETTLE_MS - 300);
  const settling = Math.floor(now() * 1000) % 2 ** 32;
  await until('the opening', () => pilot.question.view()?.stage.kind === 'open');
  for (const at of [before, settling]) {
    desktop!.act(`confirm ${at}`);
    await played(desktop!.act('confirm-release'));
    await sleep(150);
    assert.equal(pilot.question.view()?.stage.kind, 'open', 'the question still waits');
  }
  desktop!.act('confirm');
  assert.equal((await answer).outcome, 'approved');
  assert.deepEqual(await pilot.gesture(instance, keys, 'q1'), { outcome: 'done', reason: 'sent' });
  assert.equal(notifies(desktop!.calls()).filter(c => c.call === 'RemoteDesktop.NotifyKeyboardKeysym').length, 4);
  await pilot.dispose();
});

test('the whole question on a desktop: the person moves and confirms with their mouse, one gesture lands, then their next move ends the session', async t => {
  if (skip) return t.skip(skip);
  const { pilot, instance, until, seen } = await wholePilot();
  const send = { kind: 'click', x: 200, y: 60, button: 'left', count: 1 } as const;
  const answer = pilot.confirm(instance, { id: 'q1', gesture: send, effect: 'send', summary: 'Envoyer le courriel fictif' });
  await until('the question', () => pilot.question.view() !== null);
  pilot.question.shown('q1');
  const opens = now() + SETTLE_MS / 1000;
  for (let x = 100; now() < opens + 0.2; x += 10) {
    desktop!.act(`human ${x} 40`);
    assert.equal((await pilot.gesture(instance, send, 'q1')).reason, 'confirming');
    await sleep(60);
  }
  await played(desktop!.act('human 700 400'));
  pilot.question.decide('q1', true);
  assert.equal((await answer).outcome, 'approved');
  assert.equal(notifies(desktop!.calls()).length, 1, 'only the move before the question');
  const image = await pilot.frame(instance);
  assert.deepEqual(image.ok && image.pointer, { x: 700, y: 400 }, 'a fresh image between the approval and the gesture');
  assert.deepEqual(await pilot.gesture(instance, send, 'q1'), { outcome: 'done', reason: 'sent' });
  assert.deepEqual(await pilot.gesture(instance, send, 'q1'), { outcome: 'refused', reason: 'approval' });
  await sleep(150);
  assert.equal(notifies(desktop!.calls()).filter(c => c.call === 'RemoteDesktop.NotifyPointerButton' && c.args?.[1] === 1).length, 1, 'one press');
  desktop!.act('human 300 40');
  await until('the end', () => seen.ended !== null);
  assert.equal(seen.ended, 'human');
});

for (const [label, uncovered, result] of [
  ['shrinks back: the approved gesture waits for its place, then leaves', OPEN, { outcome: 'done', reason: 'sent' }],
  ['uncovers a window that closed meanwhile: zero gesture', [DESK], REFUSED],
  ['stays on the place: zero gesture', [...OPEN, WIDGET], REFUSED],
] as [string, Rectangle[], object][]) {
  test(`the widget covered the place during the question, then ${label}, and the approval is spent`, async t => {
    if (skip) return t.skip(skip);
    const { pilot, instance, until, seeing } = await wholePilot();
    const seen = await seeing(() => show(OPEN));
    const gesture = { ...SEND, seen: { image: seen.image } };
    const answer = pilot.confirm(instance, { id: 'q1', gesture, effect: 'send', summary: 'Envoyer le courriel fictif' });
    await until('the question', () => pilot.question.view() !== null);
    show([...OPEN, WIDGET]);
    pilot.question.shown('q1');
    await until('the opening', () => pilot.question.view()?.stage.kind === 'open');
    await played(desktop!.act('human 700 400'));
    pilot.question.decide('q1', true);
    assert.equal((await answer).outcome, 'approved');
    const before = notifies(desktop!.calls()).length;
    const leaving = pilot.gesture(instance, gesture, 'q1');
    await sleep(400);
    assert.equal(notifies(desktop!.calls()).length, before, 'nothing leaves while the widget covers the place');
    show(uncovered);
    assert.deepEqual(await leaving, result);
    assert.equal(notifies(desktop!.calls()).length - before, result === REFUSED ? 0 : 3);
    show(OPEN);
    assert.deepEqual(await pilot.gesture(instance, gesture, 'q1'), { outcome: 'refused', reason: 'approval' });
    await pilot.dispose();
  });
}

test('« Payer 13 $ » confirmed, then « Payer 18 $ » on the same button: zero gesture, and the approval is spent', async t => {
  if (skip) return t.skip(skip);
  const { pilot, instance, until, seeing } = await wholePilot();
  const seen = await seeing(() => desktop!.act('price 13'));
  const gesture: DesktopGesture = { ...SEND, x: 400, y: 200, seen: { image: seen.image, zone: { x: 0, y: 0, width: 800, height: 450 } } };
  const answer = pilot.confirm(instance, { id: 'q1', gesture, effect: 'pay', summary: 'Payer 13 $' });
  await until('the question', () => pilot.question.view() !== null);
  pilot.question.shown('q1');
  await until('the opening', () => pilot.question.view()?.stage.kind === 'open');
  pilot.question.decide('q1', true);
  assert.equal((await answer).outcome, 'approved');
  await played(desktop!.act('price 18'));
  await sleep(150);
  const before = notifies(desktop!.calls()).length;
  assert.deepEqual(await pilot.gesture(instance, gesture, 'q1'), REFUSED);
  assert.equal(notifies(desktop!.calls()).length, before);
  assert.deepEqual(await pilot.gesture(instance, gesture, 'q1'), { outcome: 'refused', reason: 'approval' });
  await pilot.dispose();
});

for (const [label, change, reason] of [
  ['a window of EzraBot takes the keyboard', (state: { focus: boolean; word: string | null }) => { state.focus = true; }, 'focus'],
  ['the person takes the hand back', (_state: { focus: boolean; word: string | null }, authority: StopAuthority) => { authority.stop('takeover'); }, 'stopped'],
  ['the server ends the turn', (state: { focus: boolean; word: string | null }) => { state.word = 'turn_over'; }, 'turn_over'],
] as const) {
  test(`${label} while the pilot compares the screen: no key leaves`, async t => {
    if (skip) return t.skip(skip);
    const state = { focus: false, word: null as string | null };
    const { pilot, instance, authority, seeing } = await wholePilot(() => state.focus, async () => state.word);
    const seen = await seeing(() => show(OPEN));
    // The place differs until the text cursor goes away: the comparison goes on meanwhile.
    await played(show([...OPEN, CARET]));
    await sleep(100);
    const answer = pilot.gesture(instance, { kind: 'keys', keys: ['enter'], seen: { image: seen.image, zone: { x: 200, y: 190, width: 200, height: 40 } } });
    await sleep(40);
    change(state, authority);
    show(OPEN);
    assert.deepEqual(await answer, { outcome: 'refused', reason });
    assert.deepEqual(notifies(desktop!.calls()).filter(c => c.call === 'RemoteDesktop.NotifyKeyboardKeysym'), []);
    await pilot.dispose();
  });
}

test('every helper is gone after the tests: no process keeps the private desktop', async t => {
  if (skip) return t.skip(skip);
  const left = desktop!.census().filter(pid => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, 'latin1').includes('desktop-pilot.py');
    } catch {
      return false;
    }
  });
  assert.deepEqual(left, []);
});
