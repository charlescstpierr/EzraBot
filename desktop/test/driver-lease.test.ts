import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { BROWSER_DRIVER, createDesktopStops, stopTimeline, type StopLink, type StopMessage } from '../src/desktop-stop';
import { createDriverLease, createInputGate, LEASE_MS, type DriverInput } from '../src/driver-lease';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('the stop contract is the same file in the desktop app and in the server', () => {
  const body = (path: string) => readFileSync(resolve(__dirname, path), 'utf8');
  assert.equal(body('../../src/driver-lease.ts'), body('../../../server/src/driver-lease.ts'));
});

/** The server's end of the private channel: a Chromium lease that challenges and confirms like server/src/desktop-stop.ts. */
function serverSide() {
  const toApp = new EventEmitter();
  const sent: StopMessage[] = [];
  const lease = createDriverLease(BROWSER_DRIVER);
  let connected = true;
  const link: StopLink = {
    connected: () => connected,
    send(message) {
      sent.push(message);
      setImmediate(() => {
        if (message.type === 'desktop:lease:answer') lease.answer(message);
        else if (message.type === 'desktop:stop') toApp.emit('message', { type: 'desktop:stop:done', ...lease.revoke(message), driver: BROWSER_DRIVER });
      });
      return true;
    },
    on: (_event, listener) => { toApp.on('message', listener); },
    off: (_event, listener) => { toApp.off('message', listener); },
  };
  const challenge = () => toApp.emit('message', { type: 'desktop:lease:challenge', driver: BROWSER_DRIVER, ...lease.challenge() });
  /** Waits until the server applied the app's answer: the answer travels by setImmediate, as on the real channel. */
  const answered = async () => {
    while (!sent.some(message => message.type === 'desktop:lease:answer')) await sleep(1);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { link, lease, sent, challenge, answered, cut: () => { connected = false; } };
}

test('the main process answers the server\'s challenges, revokes it on a stop with the mode it ends, and hears its confirmation', async () => {
  const logged: Record<string, unknown>[] = [];
  const stops = createDesktopStops({ log: event => logged.push(event) });
  const server = serverSide();
  stops.attach(server.link);
  server.challenge();
  await server.answered();
  assert.equal(server.lease.depart(server.lease.generation()), true, 'the answer renewed the server\'s lease');
  const bound = server.lease.generation();
  const record = await stops.stop('interrupt', { ref: 'r'.repeat(43), requestedAt: performance.timeOrigin + performance.now() });
  assert.ok(record?.drivers[BROWSER_DRIVER]?.confirmedAt, 'the server confirmed');
  assert.equal(server.lease.depart(bound), false, 'no input of the stopped grant leaves');
  const stop = server.sent.find(message => message.type === 'desktop:stop');
  assert.deepEqual(stop && [stop.kind, 'ref' in stop ? stop.ref : null], ['interrupt', 'r'.repeat(43)]);
  const settled = logged.find(event => event.event === 'stop-settled');
  assert.ok(settled, 'the timeline is logged');
  assert.deepEqual(Object.keys(settled).sort(), ['drivers', 'event', 'generation', 'kind', 'revokeMs', 'settleMs']);
  assert.equal(JSON.stringify(logged).includes('r'.repeat(43)), false, 'the log never keeps the mode\'s reference');
});

test('the cause goes in its own message, right before a stop whose bytes never change; when it cannot leave, the stop still does', async () => {
  const ref = 'r'.repeat(43);
  const bytes = JSON.stringify({ type: 'desktop:stop', generation: 2, epoch: 1, granted: true, kind: 'interrupt', ref });
  for (const [label, cause, refuse, expected] of [
    ['no cause', undefined, null, [bytes]],
    ['a cause', 'user', null, [JSON.stringify({ type: 'desktop:stop:cause', generation: 2, epoch: 1, cause: 'user' }), bytes]],
    ['a cause the channel refuses', 'user', () => false, [bytes]],
    ['a cause that makes the channel throw', 'user', () => { throw new Error('canal'); }, [bytes]],
  ] as const) {
    const stops = createDesktopStops({ log: () => {} });
    const sent: string[] = [];
    const granted: number[] = [];
    stops.attach({
      on: () => {}, off: () => {},
      send(message: { type: string }) {
        granted.push(stops.authority.grant().generation);
        if (message.type === 'desktop:stop:cause' && refuse) return refuse();
        sent.push(JSON.stringify(message));
        return true;
      },
    });
    void stops.stop('interrupt', { ref, cause });
    assert.deepEqual(sent, expected, label);
    assert.ok(granted.every(generation => generation === 2), `${label}: the local right is closed before anything is sent`);
  }
});

test('a server that no longer answers: the stop still settles once its last renewal surely ran out, within 500 ms', async () => {
  const stops = createDesktopStops({ log: () => {} });
  const server = serverSide();
  stops.attach(server.link);
  server.challenge();
  await server.answered();
  server.cut();
  const started = performance.now();
  const record = await stops.stop('quit');
  const waited = performance.now() - started;
  assert.ok(record?.drivers[BROWSER_DRIVER]?.expiredAt, 'never confirmed: counted as expired');
  assert.ok(waited <= LEASE_MS + 50, `settled after ${waited} ms`);
  stops.attach(null);
  assert.equal((await stops.stop('interrupt'))?.settledAt !== null, true, 'with no server, nothing waits');
});

test('a desktop driver in the main process (#392) plugs in as docs/desktop.md says: a takeover lets go of its held key and stops its inputs', async () => {
  const stops = createDesktopStops({ log: () => {} });
  const sent: DriverInput[] = [];
  const neutralized: string[] = [];
  // 1. Its own lease, attached to the authority; the confirmation goes back in the same turn.
  const lease = createDriverLease('desktop');
  stops.authority.attach('desktop', revocation => stops.authority.confirm(lease.revoke(revocation)));
  // 2. A renewal before each step; 3. every real input through the gate.
  const renew = () => lease.answer(stops.authority.answer('desktop', lease.challenge()));
  const gate = createInputGate(lease, { neutralizes: true, send: input => { sent.push(input); }, neutralize: control => { neutralized.push(control); } });
  assert.equal(renew(), 'renewed');
  const bound = lease.generation();
  assert.equal(gate.press(bound, 'Control_L'), true);
  const epoch = lease.epoch();

  const record = await stops.stop('takeover');
  assert.ok(record?.drivers.desktop?.confirmedAt, 'the desktop driver confirmed at once');
  assert.notEqual(record?.settledAt, null);
  assert.deepEqual(neutralized, ['Control_L'], 'the held key is let go without effect');
  assert.equal(gate.tap(bound, 'Return'), false, 'no input of the stopped step');
  assert.equal(renew(), 'held', 'the person has the hand: no renewal');
  assert.equal(gate.tap(lease.generation(), 'Return'), false);
  assert.ok(lease.epoch() > epoch, 'the task authorization (#312) ended');

  stops.restore();
  assert.equal(renew(), 'renewed', 'given back, a fresh answer renews');
  assert.equal(gate.tap(lease.generation(), 'Return'), true);
  assert.equal(gate.tap(bound, 'Return'), false, 'a step bound before the takeover stays refused');
  assert.deepEqual(sent.map(input => input.kind), ['press', 'press', 'release']);
});

test('a stop with nothing to wait for logs its request before its end', async () => {
  const logged: string[] = [];
  const stops = createDesktopStops({ log: event => logged.push(String(event.event)) });
  await stops.stop('quit');
  await Promise.resolve();
  assert.deepEqual(logged, ['stop-requested', 'stop-settled']);
});

test('the timeline keeps delays only, in tenths of a millisecond from the request', () => {
  const timeline = stopTimeline({
    kind: 'takeover', generation: 4, epoch: 2, requestedAt: 1000, revokedAt: 1000.04, settledAt: 1012.36,
    drivers: { browser: { confirmedAt: 1003.21, expiredAt: null, lastDepartureAt: 990 } },
  });
  assert.deepEqual(timeline, {
    kind: 'takeover', generation: 4, revokeMs: 0, settleMs: 12.4, drivers: { browser: { confirmMs: 3.2, expiredMs: null, lastDepartureMs: -10 } },
  });
});
