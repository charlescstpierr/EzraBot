import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_POLICY, withReadCapabilities } from '../src/admission.js';
import { createBrowserSessionRegistry, type SessionDriver } from '../src/browser-session.js';
import { createBrowserSessionTools } from '../src/browser-session-tools.js';
import { BROWSER_DRIVER, serveDesktopStops, type DesktopStopChannel, type DesktopStopOut, type DesktopStops } from '../src/desktop-stop.js';
import { createStopAuthority, LEASE_MS, type StopKind } from '../src/driver-lease.js';
import { openStore } from '../src/store.js';
import { createActionDesk } from '../src/tool-desk.js';
import { fakeSessionDriver, PUBLIC_LOOKUP } from './fixtures/fake-session-driver.js';
import { mkdtempSync } from './fixtures/temp.js';
import { mascots } from './fixtures/tools-app.js';

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 5_000) {
  for (const end = Date.now() + ms; Date.now() < end; await tick(5)) if (check()) return;
  assert.fail('the condition never held');
}
/** Blocks this thread, as a long synchronous task would: no timer and no message runs meanwhile. */
const block = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const REF = 'r'.repeat(43);

/**
 * The desktop app's end of the private channel, as desktop/src/desktop-stop.ts holds it: the authority answers each challenge
 * and sends each stop. Every message crosses the channel on a later turn of the loop, like IPC. `silent` drops the answers.
 */
function desktopApp() {
  const authority = createStopAuthority();
  const toServer = new EventEmitter();
  const out: DesktopStopOut[] = [];
  const control = { silent: false, stopsLost: false };
  const deliver = (message: unknown) => setImmediate(() => toServer.emit('message', message));
  authority.attach(BROWSER_DRIVER, revocation => {
    if (!control.stopsLost) deliver({ type: 'desktop:stop', ...revocation, ref: REF });
  });
  const channel: DesktopStopChannel = {
    send(message) {
      out.push(message);
      setImmediate(() => {
        if (message.type === 'desktop:stop:done') authority.confirm(message);
        else if (!control.silent) deliver({ type: 'desktop:lease:answer', driver: BROWSER_DRIVER, ...authority.answer(BROWSER_DRIVER, message) });
      });
      return true;
    },
    on: (_event, listener) => { toServer.on('message', listener); },
  };
  return { authority, channel, out, control, challenges: () => out.filter(message => message.type === 'desktop:lease:challenge').length };
}

/** The server as main.ts wires it in the desktop app: a registry, the bridge, a desk whose gestures follow the lease. */
function serverWith(app: ReturnType<typeof desktopApp>, options: { renewMs?: number; bindMs?: number; beforeGo?: () => void } = {}) {
  const stopsHeard: [StopKind, string | null][] = [];
  const stops = serveDesktopStops(app.channel, { onStop: (kind, ref) => stopsHeard.push([kind, ref]), ...options });
  const base = fakeSessionDriver();
  const driver: SessionDriver = {
    ...base.driver,
    async start(input) {
      const started = await base.driver.start(input);
      if (!started.ok) return started;
      const { gesture } = started.value;
      return { ok: true, value: { ...started.value, gesture: (target, request, go) => { options.beforeGo?.(); return gesture(target, request, go); } } };
    },
  };
  let bridge: ReturnType<typeof createBrowserSessionTools> | undefined;
  const registry = createBrowserSessionRegistry({ driver, lookup: PUBLIC_LOOKUP, confirmAgentPause: input => bridge?.confirmAgentPause(input) ?? Promise.resolve(true) });
  bridge = createBrowserSessionTools({ registry });
  const path = join(mkdtempSync(join(tmpdir(), 'mino-stop-')), 'mino.sqlite');
  let actions: ReturnType<typeof createActionDesk> | undefined;
  const store = openStore({ path, mascots, serviceTools: false, readTools: () => actions?.readTools() ?? [], policy: withReadCapabilities(DEFAULT_POLICY, { webSearch: false, browser: true }) });
  const desk = createActionDesk({ store, provider: null, sessionTools: bridge.tools, port: 0, wake: () => {}, stops, onReceipt: id => registry.touch(id) });
  actions = desk;
  assert.equal(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Clique', attachments: [] }, { activeWorkIds: [], entry: 'pc' }).ok, true);
  const claim = store.claimNextJob();
  assert(claim);
  const turn = desk.forClaim(claim);
  assert(turn);
  const click = (signal = new AbortController().signal) =>
    turn.call({ callId: randomUUID(), tool: 'browser_session_click', arguments: { sessionId: 's1', intent: 'tester le geste', selector: '#neutre' } }, signal);
  const open = async () => {
    const opened = await registry.open('s1', 'https://example.com/');
    assert.ok(opened.ok);
    assert.ok(registry.attach('s1', opened.value.instance, { spaceId: store.spaceId, botId: 'nova', threadId: claim.chatThreadId }).ok);
    return opened.value.instance;
  };
  const approve = async () => {
    await until(() => registry.info('s1')?.approval != null);
    assert.ok(registry.decideApproval('s1', registry.info('s1')!.approval!.id, true).ok);
  };
  const clicks = () => base.calls.filter(call => call === 'click');
  const receipt = (instance: string) => store.gestures.latest('browser', 's1', instance);
  return {
    stops, stopsHeard, registry, store, desk, click, open, approve, clicks, receipt,
    close: async () => { await desk.close(); store.close(); await registry.closeAll(); },
  };
}

test('an idle server sends nothing; a gesture renews the lease while it lasts, and nothing flows once it ended', async () => {
  const app = desktopApp();
  const s = serverWith(app, { renewMs: 20 });
  try {
    await s.open();
    await tick(100);
    assert.equal(app.challenges(), 0, 'no gesture, no message on the channel');
    const calling = s.click();
    await s.approve();
    assert.equal((await calling).success, true);
    assert.deepEqual(s.clicks(), ['click']);
    assert.ok(app.challenges() >= 1);
    const after = app.challenges();
    await tick(200);
    assert.equal(app.challenges(), after, 'zero renewal once the gesture ended');
  } finally {
    await s.close();
  }
});

test('an approval given after the person took the hand back never clicks; after « Rendre la main », a new approval acts once', async () => {
  const app = desktopApp();
  const s = serverWith(app);
  try {
    const instance = await s.open();
    const calling = s.click();
    await until(() => s.registry.info('s1')?.approval != null);
    app.authority.stop('takeover', undefined);
    await until(() => s.stops.lease.refusal(s.stops.lease.generation()) === 'held');
    await s.approve();
    const late = await calling;
    assert.equal(late.success, false, late.text);
    assert.deepEqual(s.clicks(), [], 'the late approval left nothing');
    assert.equal(s.receipt(instance), null, 'no departure, so no receipt');
    assert.deepEqual(s.stopsHeard, [['takeover', REF]], 'the stop reached the server once, with the mode it ends');
    await until(() => app.authority.pending().length === 0);
    assert.notEqual(app.authority.current()?.drivers[BROWSER_DRIVER]?.confirmedAt, null, 'the server confirmed the revocation');

    const held = await s.click();
    assert.match(held.text, /la personne a repris la main sur le PC/, 'while the person has the hand, a gesture reads nothing and asks nothing');
    assert.equal(s.registry.info('s1')?.approval, null);

    app.authority.restore();
    const again = s.click();
    await s.approve();
    assert.equal((await again).success, true);
    assert.deepEqual(s.clicks(), ['click']);
    assert.equal(s.receipt(instance)?.state, 'unverified');
  } finally {
    await s.close();
  }
});

test('an interruption between the reading and the approval refuses the gesture, and the next one binds to the new generation', async () => {
  const app = desktopApp();
  const s = serverWith(app);
  try {
    await s.open();
    const calling = s.click();
    await until(() => s.registry.info('s1')?.approval != null);
    const before = s.stops.lease.generation();
    app.authority.stop('interrupt');
    await until(() => s.stops.lease.generation() > before);
    await s.approve();
    assert.equal((await calling).success, false);
    assert.deepEqual(s.clicks(), []);
    const next = s.click();
    await s.approve();
    assert.equal((await next).success, true, 'an interruption keeps the hand with the Bot: the next gesture acts after its own approval');
    assert.deepEqual(s.clicks(), ['click']);
  } finally {
    await s.close();
  }
});

test('a loop blocked past 500 ms from the last challenge refuses the departure, even with the answers waiting in line', async () => {
  const app = desktopApp();
  let blockFor = 0;
  const s = serverWith(app, { renewMs: 50, beforeGo: () => block(blockFor) });
  try {
    const instance = await s.open();
    blockFor = LEASE_MS + 50;
    const blocked = s.click();
    await s.approve();
    assert.equal((await blocked).success, false);
    assert.deepEqual(s.clicks(), [], 'no click after the deadline, whatever arrived meanwhile');
    assert.equal(s.receipt(instance), null);
    blockFor = 300;
    const shorter = s.click();
    await s.approve();
    assert.equal((await shorter).success, true, 'a block shorter than the lease still lets the approved click leave');
    assert.deepEqual(s.clicks(), ['click']);
  } finally {
    await s.close();
  }
});

test('a silent desktop app or a lost stop: the gesture asks nothing within one second, and one already approved expires by itself', async () => {
  const app = desktopApp();
  const s = serverWith(app, { bindMs: 100 });
  try {
    await s.open();
    app.control.silent = true;
    const silent = await s.click();
    assert.match(silent.text, /ne confirme pas le droit d’agir/);
    assert.equal(s.registry.info('s1')?.approval, null, 'nothing was asked of the PC');

    app.control.silent = false;
    const calling = s.click();
    await until(() => s.registry.info('s1')?.approval != null);
    app.control.stopsLost = true;
    app.control.silent = true;
    app.authority.stop('quit');
    await tick(LEASE_MS + 50);
    await s.approve();
    assert.equal((await calling).success, false, 'the revocation never arrived, and the lease ran out on its own');
    assert.deepEqual(s.clicks(), []);
    assert.deepEqual(s.stopsHeard, []);
  } finally {
    await s.close();
  }
});

test('a restarted server restores nothing: its new lease refuses an older generation and waits for a fresh answer', async () => {
  const app = desktopApp();
  const first = serverWith(app);
  let bound: DesktopStops | null = null;
  try {
    await first.open();
    const holding = await first.stops.bind();
    assert.ok(holding.ok);
    const generation = holding.generation;
    holding.release();
    bound = serveDesktopStops(app.channel, { onStop: () => {} });
    assert.equal(bound.depart(generation), false, 'the new process starts with no right');
    const fresh = await bound.bind();
    assert.ok(fresh.ok, 'the first answer grants it, under the authority\'s generation');
    assert.equal(fresh.generation, generation);
    fresh.release();
  } finally {
    await first.close();
  }
});

test('a lease idle since a takeover waits for a fresh answer: a hand given back meanwhile lets the next gesture act', async () => {
  const app = desktopApp();
  const s = serverWith(app);
  try {
    await s.open();
    app.authority.stop('takeover');
    await until(() => s.stops.lease.refusal(s.stops.lease.generation()) === 'held');
    app.authority.restore();
    const calling = s.click();
    await s.approve();
    assert.equal((await calling).success, true);
  } finally {
    await s.close();
  }
});

test('a gesture refused in its final guard after the lease held is no departure: the last departure stays the click that left', async () => {
  const app = desktopApp();
  let endTurn = false;
  const s = serverWith(app, {
    beforeGo: () => {
      if (!endTurn) return;
      for (const work of s.store.view().works) {
        s.store.dispatch({ type: 'work.cancel', requestId: randomUUID(), workId: work.id }, { activeWorkIds: [], entry: 'pc' });
      }
    },
  });
  const lastDeparture = async () => {
    app.authority.stop('interrupt');
    await until(() => app.authority.pending().length === 0);
    return app.authority.current()?.drivers[BROWSER_DRIVER]?.lastDepartureAt;
  };
  try {
    await s.open();
    const left = s.click();
    await s.approve();
    assert.equal((await left).success, true);
    const departed = await lastDeparture();
    assert.equal(typeof departed, 'number', 'the click that left is the last departure');

    endTurn = true;
    const refused = s.click();
    await s.approve();
    assert.equal((await refused).success, false);
    assert.deepEqual(s.clicks(), ['click'], 'the turn ended after the lease check: the second click never left');
    assert.equal(await lastDeparture(), departed, 'a refused gesture moves no departure');
  } finally {
    await s.close();
  }
});

test('a cause explains only the one stop it names, right after it; whatever comes as a cause, each stop revokes, confirms and ends the turn', () => {
  const said = (generation: number, epoch: number, cause: unknown) => ({ type: 'desktop:stop:cause', generation, epoch, cause });
  const stop = (generation: number, more: object = {}) => ({ type: 'desktop:stop', kind: 'quit', generation, epoch: 2, granted: true, ref: REF, ...more });
  for (const [label, messages, expected] of [
    ['an old app, which says no cause', [stop(2)], [undefined]],
    ['the cause of this stop', [said(2, 2, 'user'), stop(2)], ['user']],
    ['a cause said twice: the last one', [said(2, 2, 'user'), said(2, 2, 'caution'), stop(2)], ['caution']],
    ['the next stop has its own', [said(2, 2, 'user'), stop(2), stop(3)], ['user', undefined]],
    ['the same stop, sent again', [said(2, 2, 'user'), stop(2), stop(2)], ['user', undefined]],
    ['a cause whose stop never came', [said(2, 2, 'user'), stop(3)], [undefined]],
    ['a cause of a stop to come', [said(3, 2, 'user'), stop(2), stop(3)], [undefined, undefined]],
    ['another epoch', [said(2, 1, 'user'), stop(2)], [undefined]],
    ['a cause that comes after', [stop(2), said(2, 2, 'user')], [undefined]],
    ['a cause alone', [said(2, 2, 'user')], []],
    ['an unknown code', [said(2, 2, 'code_de_demain'), stop(2)], [undefined]],
    ['a text', [said(2, 2, 'Arrête tout'), stop(2)], [undefined]],
    ['a cause with more fields', [{ ...said(2, 2, 'user'), text: 'x' }, stop(2)], [undefined]],
    ['a field this server does not know in the stop', [stop(2, { cause: 'user' })], [undefined]],
  ] as const) {
    const channel = new EventEmitter();
    const order: string[] = [];
    const causes: unknown[] = [];
    const stops = serveDesktopStops({
      send: message => { order.push(message.type); return true; }, on: (_event, listener) => { channel.on('message', listener); },
    }, { onStop: (_kind, _ref, cause) => { order.push('turn'); causes.push(cause); } });
    stops.lease.onRevoked(() => order.push('revoked'));
    for (const message of messages) channel.emit('message', message);
    assert.deepEqual(causes, expected, label);
    assert.deepEqual(order.slice(0, 3), expected.length ? ['revoked', 'desktop:stop:done', 'turn'] : [], label);
    assert.equal(stops.lease.generation(), expected.length ? messages.reduce((last, { type, generation }) => (type === 'desktop:stop' ? Math.max(last, generation) : last), 0) : 0, label);
  }
});
