import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createDriverLease, createInputGate, createStopAuthority, LEASE_MS, STOP_EFFECTS, STOP_KINDS,
  type Clock, type DriverInput, type DriverLease, type InputPort, type StopAuthority,
} from '../src/driver-lease.js';

/** A clock the test moves by hand, and timers that run when it passes them: a blocked loop is a jump of `now`. */
function manualTime() {
  let now = 1_000;
  const timers = new Set<{ at: number; run: () => void }>();
  const clock: Clock = { now: () => now, wall: () => 1_700_000_000_000 + now };
  const timer = (run: () => void, ms: number) => {
    const entry = { at: now + ms, run };
    timers.add(entry);
    return () => { timers.delete(entry); };
  };
  /** Moves the clock without running any timer: the loop was blocked. */
  const block = (ms: number) => { now += ms; };
  /** Moves the clock and runs each timer it passes, in order. */
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(entry => entry.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers.delete(next);
      now = Math.max(now, next.at);
      next.run();
    }
    now = end;
  };
  return { clock, timer, block, advance, wall: (at: number) => 1_700_000_000_000 + at, get now() { return now; } };
}

let nonces = 0;
const nonce = () => `n${++nonces}`;

/** A driver and its authority in one process: the answer to each challenge is delivered when the test says so. */
function wired(time = manualTime()) {
  const authority = createStopAuthority({ clock: time.clock, timer: time.timer });
  const lease = createDriverLease('test', { clock: time.clock, nonce });
  const revocations: unknown[] = [];
  authority.attach('test', revocation => { revocations.push(revocation); });
  /** One renewal round trip, emitted now and answered after `delay` milliseconds of a blocked loop. */
  const renew = (delay = 0) => {
    const challenge = lease.challenge();
    const answer = authority.answer('test', challenge);
    time.block(delay);
    return lease.answer(answer);
  };
  return { time, authority, lease, revocations, renew };
}

test('the four stops are told apart: only quit closes the mode, only takeover and quit end the authorization, mute reaches no driver', () => {
  assert.deepEqual([...STOP_KINDS], ['mute', 'interrupt', 'takeover', 'quit']);
  assert.deepEqual(Object.fromEntries(STOP_KINDS.map(kind => [kind, Object.entries(STOP_EFFECTS[kind]).filter(([, on]) => on).map(([name]) => name)])), {
    mute: ['microphone'],
    interrupt: ['turn', 'drivers'],
    takeover: ['turn', 'drivers', 'authorization'],
    quit: ['microphone', 'turn', 'drivers', 'authorization', 'mode'],
  });
  const { authority, lease, renew } = wired();
  assert.equal(renew(), 'renewed');
  const bound = lease.generation();
  assert.equal(authority.stop('mute'), null, 'muting the microphone revokes nothing');
  assert.equal(lease.depart(bound), true);
});

test('a lease ends at 500 ms after its challenge left, never after the answer arrived: a blocked loop refuses at the deadline', () => {
  const { time, lease, renew } = wired();
  assert.equal(lease.refusal(lease.generation()), 'expired', 'a new lease has no right before its first answer');
  assert.equal(renew(120), 'renewed', 'an answer 120 ms late still renews, from the challenge');
  const bound = lease.generation();
  time.block(LEASE_MS - 120 - 1);
  assert.equal(lease.depart(bound), true, '1 ms before the deadline, the input leaves');
  time.block(1);
  assert.equal(lease.refusal(bound), 'expired', 'at 500 ms from the challenge the input is refused, whatever the loop did meanwhile');
  assert.equal(lease.depart(bound), false);
});

test('a late answer, an answer used twice, an unknown nonce and an answer of an older generation renew nothing', () => {
  const { time, authority, lease, renew } = wired();
  assert.equal(renew(), 'renewed');
  assert.equal(renew(LEASE_MS), 'late', 'an answer that arrives at 500 ms from its challenge is refused');
  const challenge = lease.challenge();
  const answer = authority.answer('test', challenge);
  assert.equal(lease.answer(answer), 'renewed');
  assert.equal(lease.answer(answer), 'unknown', 'a challenge renews once');
  assert.equal(lease.answer({ ...answer, nonce: 'forged' }), 'unknown');
  const old = lease.challenge();
  const oldAnswer = authority.answer('test', old);
  authority.stop('interrupt');
  assert.equal(renew(), 'renewed', 'the next answer moves the lease to the new generation');
  // The packet of the older grant arrives last: it renews nothing, even within its 500 ms.
  assert.equal(lease.answer(oldAnswer), 'unknown', 'the move dropped the challenges in flight');
  const stale = lease.challenge();
  assert.equal(lease.answer({ ...authority.answer('test', stale), generation: lease.generation() - 1 }), 'stale');
  time.block(1);
});

test('a revocation refuses the next input at once; a step bound before it stays refused after the hand is given back', () => {
  const { authority, lease, renew, revocations } = wired();
  renew();
  const bound = lease.generation();
  const record = authority.stop('takeover');
  assert.ok(record);
  assert.equal(revocations.length, 1, 'the authority tells the driver after closing its own right');
  assert.equal(renew(), 'held', 'while the person has the hand, an answer grants nothing');
  assert.equal(lease.refusal(lease.generation()), 'held');
  assert.equal(lease.depart(bound), false);
  assert.ok(authority.restore(), 'the person gives the hand back');
  assert.equal(authority.restore(), null, 'a hand never taken cannot be given back');
  assert.equal(renew(), 'renewed');
  assert.equal(lease.refusal(bound), 'stopped', 'nothing is restored: the old step needs a new authorization');
  assert.equal(lease.depart(lease.generation()), true, 'a step bound now acts');
});

test('the revocation reaches the driver before the answers of the new grant, and the driver confirms with its last departure', () => {
  const { time, lease, authority, renew } = wired();
  renew();
  const bound = lease.generation();
  assert.equal(lease.depart(bound), true);
  const departedAt = time.clock.wall();
  time.block(10);
  const record = authority.stop('interrupt', time.clock.wall() - 3)!;
  const confirmation = lease.revoke({ ...authority.grant(), kind: 'interrupt' });
  assert.deepEqual([confirmation.generation, confirmation.lastDepartureAt], [record.generation, departedAt]);
  assert.deepEqual(authority.pending(), ['test'], 'the stop waits for the driver');
  authority.confirm(confirmation);
  assert.deepEqual(authority.pending(), []);
  const driver = record.drivers.test!;
  assert.deepEqual([driver.lastDepartureAt, driver.expiredAt], [departedAt, null]);
  assert.ok(record.settledAt !== null && record.settledAt >= record.revokedAt && record.revokedAt >= record.requestedAt);
  assert.equal(lease.depart(bound), false);
});

test('a driver that never confirms counts as stopped once its last granted renewal surely ran out, not before', () => {
  const { time, authority, renew } = wired();
  renew();
  time.advance(100);
  let settled = 0;
  authority.onSettled(() => { settled++; });
  const record = authority.stop('quit')!;
  assert.deepEqual(authority.pending(), ['test']);
  time.advance(LEASE_MS - 100 - 1);
  assert.deepEqual([authority.pending(), settled], [['test'], 0], '« Arrêt demandé » stays while the driver may still act');
  time.advance(1);
  assert.deepEqual([authority.pending(), settled], [[], 1]);
  assert.ok(record.drivers.test!.expiredAt !== null);
  assert.equal(record.drivers.test!.confirmedAt, null);
});

test('an authority with no granted renewal settles at once, and a later stop covers an earlier one still waiting', () => {
  const time = manualTime();
  const authority = createStopAuthority({ clock: time.clock, timer: time.timer });
  authority.attach('idle', () => {});
  assert.notEqual(authority.stop('interrupt')!.settledAt, null, 'a driver never granted cannot act');
  const lease = createDriverLease('late', { clock: time.clock, nonce });
  authority.attach('late', () => {});
  lease.answer(authority.answer('late', lease.challenge()));
  const first = authority.stop('interrupt')!;
  time.advance(50);
  const second = authority.stop('takeover')!;
  assert.equal(first.settledAt, null);
  time.advance(LEASE_MS - 50 - 1);
  assert.deepEqual(authority.pending(), ['late'], 'the later stop still waits for the renewal the earlier grant gave');
  time.advance(1);
  assert.notEqual(second.settledAt, null);
});

test('only takeover and quit move the epoch: a simulated task authorization (#312) ends with the hand taken back and never comes back alone', () => {
  const { authority, lease, renew } = wired();
  renew();
  /** What #312 will keep: the epoch its task authorization was given under. */
  const task = { epoch: lease.epoch() };
  const heard: number[] = [];
  lease.onRevoked(grant => heard.push(grant.epoch));
  const valid = () => lease.epoch() === task.epoch;
  authority.stop('interrupt');
  renew();
  assert.equal(valid(), true, 'interrupting a turn keeps the task authorization');
  authority.stop('takeover');
  renew();
  assert.equal(valid(), false, 'taking the hand back ends it');
  authority.restore();
  renew();
  assert.equal(valid(), false, 'giving the hand back does not restore it: a new authorization is needed');
  assert.deepEqual(heard, [task.epoch, task.epoch + 1, task.epoch + 1], 'each new generation is heard with its epoch');
});

test('a driver the authority never attached gets no right, and a new lease after a restart has none until a fresh answer', () => {
  const time = manualTime();
  const authority = createStopAuthority({ clock: time.clock, timer: time.timer });
  const stranger = createDriverLease('stranger', { clock: time.clock, nonce });
  assert.equal(stranger.answer(authority.answer('stranger', stranger.challenge())), 'held');
  authority.attach('restarted', () => {});
  const before = createDriverLease('restarted', { clock: time.clock, nonce });
  before.answer(authority.answer('restarted', before.challenge()));
  const bound = before.generation();
  assert.equal(before.depart(bound), true);
  const after = createDriverLease('restarted', { clock: time.clock, nonce });
  assert.equal(after.depart(bound), false, 'a restart keeps no lease');
});

/** A test double of a desktop driver: a screen with one button. A button activates on a release over it after a press over it. */
function fakeScreen(options: { neutralizes: boolean }) {
  const log: string[] = [];
  const down = new Set<string>();
  let pointer = { x: 0, y: 0 };
  let pressedOn: boolean | null = null;
  let activations = 0;
  const over = () => pointer.x >= 100 && pointer.x <= 140 && pointer.y >= 100 && pointer.y <= 120;
  const port: InputPort = {
    neutralizes: options.neutralizes,
    send(input: DriverInput) {
      log.push(input.kind === 'move' ? `move ${input.x},${input.y}` : `${input.kind} ${input.control}`);
      if (input.kind === 'move') pointer = { x: input.x, y: input.y };
      else if (input.kind === 'press') {
        down.add(input.control);
        if (input.control === 'button:left') pressedOn = over();
      } else {
        down.delete(input.control);
        if (input.control === 'button:left' && pressedOn && over()) activations++;
        if (input.control === 'button:left') pressedOn = null;
      }
    },
    neutralize(control) {
      // A key is simply let go. A button is let go away from any target, after the press is cancelled: nothing activates.
      log.push(`neutralize ${control}`);
      down.delete(control);
      if (control === 'button:left') pressedOn = null;
    },
  };
  return { port, log, down, activations: () => activations };
}

function gateFor(options: { neutralizes: boolean }) {
  const { time, authority, lease, renew } = wired();
  const screen = fakeScreen(options);
  const gate = createInputGate(lease, screen.port, { timer: time.timer });
  renew();
  return { time, authority, lease, renew, screen, gate, bound: lease.generation() };
}

test('a revocation between press and release neutralizes the press: the target never activates and nothing stays down', () => {
  const { authority, lease, renew, screen, gate, bound } = gateFor({ neutralizes: true });
  assert.equal(gate.move(bound, 120, 110), true);
  assert.equal(gate.press(bound, 'button:left'), true);
  authority.stop('takeover');
  lease.revoke({ ...authority.grant(), kind: 'takeover' });
  assert.deepEqual([gate.held(), [...screen.down], screen.activations()], [[], [], 0]);
  gate.release('button:left');
  assert.equal(screen.log.at(-1), 'neutralize button:left', 'the release after the stop sends nothing more');
  authority.restore();
  renew();
  assert.equal(gate.press(bound, 'button:left'), false, 'nothing carries to the next grant');
  assert.equal(gate.tap(lease.generation(), 'button:left'), true, 'a new step acts once');
  assert.equal(screen.activations(), 1);
});

test('a driver that cannot neutralize a press is refused before the press, and taps press and release in one turn', () => {
  const { authority, lease, screen, gate, bound } = gateFor({ neutralizes: false });
  gate.move(bound, 120, 110);
  assert.equal(gate.press(bound, 'button:left'), false, 'no press that a stop could leave half done');
  assert.equal(gate.tap(bound, 'button:left'), true);
  assert.deepEqual(screen.log.slice(-2), ['press button:left', 'release button:left']);
  authority.stop('interrupt');
  lease.revoke({ ...authority.grant(), kind: 'interrupt' });
  assert.equal(gate.tap(bound, 'button:left'), false);
  assert.equal(screen.activations(), 1);
});

test('the person takes the hand back during a pointer move and while a key is held: the move stops, the key is let go, no new input', () => {
  const { authority, lease, screen, gate, bound } = gateFor({ neutralizes: true });
  assert.equal(gate.press(bound, 'key:Shift'), true);
  const path = [[10, 10], [20, 20], [30, 30], [40, 40], [50, 50]] as const;
  let moved = 0;
  for (const [x, y] of path) {
    if (moved === 2) {
      authority.stop('takeover');
      lease.revoke({ ...authority.grant(), kind: 'takeover' });
    }
    if (!gate.move(bound, x, y)) break;
    moved++;
  }
  assert.equal(moved, 2);
  assert.deepEqual([[...screen.down], gate.held()], [[], []]);
  const afterStop = screen.log.slice(screen.log.indexOf('neutralize key:Shift') + 1);
  assert.deepEqual(afterStop, [], 'zero input after the revocation');
});

test('a key held while the lease runs out with no revocation is let go by the gate itself, at most 100 ms after the deadline', () => {
  const { time, screen, gate, bound } = gateFor({ neutralizes: true });
  assert.equal(gate.press(bound, 'key:a'), true);
  time.advance(LEASE_MS - 1);
  assert.deepEqual(gate.held(), ['key:a']);
  time.advance(LEASE_MS / 5 + 1);
  assert.deepEqual([gate.held(), [...screen.down]], [[], []], 'a lost channel never leaves a key down');
  assert.equal(gate.check(bound), false);
});

/** The scenarios of the ticket on the double: before the departure, no input; after it, only an outcome to read, never a replay. */
test('late approval, stop between two waits, late packet, blocked service, killed process: no input leaves after the stop or the deadline', () => {
  const run = (scenario: (w: ReturnType<typeof gateFor>) => boolean) => {
    const w = gateFor({ neutralizes: true });
    return { departed: scenario(w), log: w.screen.log.length };
  };
  const stop = (w: ReturnType<typeof gateFor>, kind: 'interrupt' | 'takeover') => {
    w.authority.stop(kind);
    w.lease.revoke({ ...w.authority.grant(), kind });
  };
  // An approval that arrives after the stop: the step bound before the stop leaves nothing.
  assert.deepEqual(run(w => { stop(w, 'takeover'); return w.gate.tap(w.bound, 'button:left'); }), { departed: false, log: 0 });
  // A stop between two waits of one gesture: the first input left, the second does not.
  assert.deepEqual(run(w => { w.gate.move(w.bound, 1, 1); stop(w, 'interrupt'); return w.gate.move(w.bound, 2, 2); }), { departed: false, log: 1 });
  // The revocation is delayed past the departure: the renewal of the older grant arrives after its deadline and renews nothing.
  assert.deepEqual(run(w => {
    const challenge = w.lease.challenge();
    const old = w.authority.answer('test', challenge);
    w.authority.stop('interrupt');
    w.time.block(LEASE_MS);
    return w.lease.answer(old) === 'renewed' || w.gate.tap(w.bound, 'button:left');
  }), { departed: false, log: 0 });
  // A blocked authority answers nothing: the lease runs out by itself.
  assert.deepEqual(run(w => { w.lease.challenge(); w.time.block(LEASE_MS); return w.gate.tap(w.bound, 'button:left'); }), { departed: false, log: 0 });
  // The authority's process is killed: no revocation ever comes, and the deadline still refuses.
  assert.deepEqual(run(w => { w.time.advance(LEASE_MS); return w.gate.move(w.bound, 3, 3); }), { departed: false, log: 0 });
});

/** Both ends of a stop as the desktop app holds them, measured on the double: stop asked → last departure, apart from the stop itself. */
test('the timeline of a stop dates the request, the revocation, each driver and the last input, and keeps them in order', () => {
  const time = manualTime();
  const authority: StopAuthority = createStopAuthority({ clock: time.clock, timer: time.timer });
  const leases: DriverLease[] = ['a', 'b'].map(name => createDriverLease(name, { clock: time.clock, nonce }));
  for (const lease of leases) authority.attach(lease.driver, () => {});
  for (const lease of leases) lease.answer(authority.answer(lease.driver, lease.challenge()));
  assert.ok(leases.every(lease => lease.depart(lease.generation())));
  time.advance(5);
  const requestedAt = time.clock.wall();
  time.advance(2);
  const record = authority.stop('quit', requestedAt)!;
  time.advance(3);
  authority.confirm(leases[0]!.revoke({ ...authority.grant(), kind: 'quit' }));
  time.advance(LEASE_MS);
  assert.deepEqual(
    [record.revokedAt - requestedAt, record.drivers.a!.confirmedAt! - requestedAt, record.drivers.a!.lastDepartureAt! - requestedAt, record.drivers.b!.expiredAt !== null],
    [2, 5, -5, true],
  );
  assert.ok(record.settledAt! >= record.drivers.a!.confirmedAt!);
});

test('a hold of the current generation, by a revocation or by an answer, lets go of a held key at once, not at the watchdog', () => {
  const byRevocation = gateFor({ neutralizes: true });
  assert.equal(byRevocation.gate.press(byRevocation.bound, 'key:a'), true);
  byRevocation.lease.revoke({ generation: byRevocation.bound, epoch: byRevocation.lease.epoch(), granted: false, kind: 'takeover' });
  assert.deepEqual([byRevocation.gate.held(), [...byRevocation.screen.down]], [[], []], 'no wait for the 100 ms watchdog');

  const byAnswer = gateFor({ neutralizes: true });
  assert.equal(byAnswer.gate.press(byAnswer.bound, 'key:a'), true);
  const { nonce: sent } = byAnswer.lease.challenge();
  assert.equal(byAnswer.lease.answer({ nonce: sent, generation: byAnswer.bound, epoch: byAnswer.lease.epoch(), granted: false }), 'held');
  assert.deepEqual([byAnswer.gate.held(), [...byAnswer.screen.down]], [[], []], 'no wait for the 100 ms watchdog');
});
