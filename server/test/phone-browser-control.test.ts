import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  BROWSER_SESSION_LABEL, createBrowserSessionRegistry, podmanSessionDriver, type BrowserSessionRegistryOptions, type PageInput, type SessionDriver,
} from '../src/browser-session.js';
import { createDeviceHandler } from '../src/device-http.js';
import { openDevices, type Devices } from '../src/devices.js';
import { loadMascots } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { PhoneBrowserReplySchema } from '../src/mobile-protocol.js';
import { createPhoneBrowserControl } from '../src/phone-browser-control.js';
import { openStore, type Store } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { PUBLIC_LOOKUP, fakeSessionDriver } from './fixtures/fake-session-driver.js';
import { pcSession, sessionFetch } from './fixtures/pc-session.js';
import { mkdtempSync } from './fixtures/temp.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CSRF = 'local-test-token';
const tick = (ms = 10) => new Promise(done => setTimeout(done, ms));

async function until(check: () => boolean, ms = 3_000) {
  for (const end = Date.now() + ms; Date.now() < end; await tick()) if (check()) return;
  assert.fail('the condition never held');
}

function recordingDriver() {
  const fake = fakeSessionDriver();
  const inputs: PageInput[] = [];
  const driver: SessionDriver = {
    ...fake.driver,
    async start(input) {
      const started = await fake.driver.start(input);
      if (!started.ok) return started;
      const page = started.value;
      return { ok: true, value: { ...page, input: async event => { inputs.push(event); return page.input(event); } } };
    },
  };
  return { driver, inputs };
}

type Reply = { status: number; body: Record<string, unknown> };

async function listen(server: Server) {
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return (server.address() as AddressInfo).port;
}

async function rig(extra: Partial<BrowserSessionRegistryOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mino-phone-browser-'));
  const store: Store = openStore({ path: join(dir, 'app.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
  const spaceId = store.spaceId;
  const engine: Engine = {
    status: () => ({ state: 'unavailable', message: 'Test sans modèle' }), catalog: async () => engine.status(),
    close: async () => {}, onUsage: () => () => {}, run: async () => { throw new Error('No model call in these tests'); },
  };
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const recording = recordingDriver();
  const registry = createBrowserSessionRegistry({ driver: recording.driver, lookup: PUBLIC_LOOKUP, ...extra });
  let sessions: typeof registry | undefined = registry;

  const phoneServer = createServer();
  const phonePort = await listen(phoneServer);
  const publicUrl = `https://127.0.0.1:${phonePort}`;
  const devices: Devices = openDevices({ path: join(dir, 'devices.sqlite'), spaceId, publicUrl });
  const handler = createDeviceHandler({ store, worker, engine, devices, publicUrl, browserSessions: () => sessions });
  phoneServer.on('request', handler);

  const localPort = await (async () => { const probe = createServer(); const port = await listen(probe); await new Promise<void>(done => probe.close(() => done())); return port; })();
  const localServer = createHttpServer({ sessions: pcSession(localPort).sessions, store, worker, engine, devices, port: localPort, root, csrfToken: CSRF, browserSessions: () => sessions });
  await new Promise<void>(done => localServer.listen(localPort, '127.0.0.1', done));
  const localUrl = `http://127.0.0.1:${localPort}`;

  function pair(name = 'Téléphone') {
    const grant = devices.createGrant();
    const credential = { deviceId: randomUUID(), deviceName: name, deviceToken: randomBytes(32).toString('hex') };
    const status = devices.claim({ pairingId: grant.pairingId, secret: grant.secret, ...credential });
    devices.approve(grant.pairingId, credential.deviceId, status.confirmCode);
    const headers = { authorization: `Bearer ${credential.deviceToken}`, 'x-mino-space': spaceId, 'content-type': 'application/json' };
    const call = async (path: string, body: unknown, signal?: AbortSignal): Promise<Reply> => {
      const res = await fetch(`http://127.0.0.1:${phonePort}/m/browser-sessions/${path}`, { method: 'POST', headers, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
      const value = await res.json() as Record<string, unknown>;
      if (res.ok) PhoneBrowserReplySchema.parse(value);
      return { status: res.status, body: value };
    };
    return { id: credential.deviceId, call };
  }

  const local = async (path: string, body: unknown, headers: Record<string, string> = { origin: localUrl, 'x-mino-csrf': CSRF }) => {
    const res = await sessionFetch(localUrl + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const allow = async (deviceId: string, allowed = true) => assert.equal((await local('/api/devices/browser-control', { deviceId, allowed })).status, 200);

  async function botSession(sessionId: string, threadId = 'mino', botId = 'mino') {
    const opened = await registry.open(sessionId, 'https://example.com/compte?jeton=secret#ancre', { spaceId, botId, threadId, workId: `w-${sessionId}`, attemptId: 'a1' });
    assert.ok(opened.ok, JSON.stringify(opened));
    return opened.value;
  }
  const newThread = () => {
    const created = store.dispatch({ type: 'thread.create', requestId: randomUUID(), botId: 'mino' });
    assert.ok(created.ok && created.result.kind === 'thread');
    return created.result.threadId;
  };

  return {
    store, devices, registry, recording, spaceId, pair, local, allow, botSession, newThread, handler, localUrl,
    replaceRegistry: (next: typeof registry | undefined) => { sessions = next; },
    async acquire(phone: ReturnType<typeof pair>, sessionId: string, threadId = 'mino') {
      const instance = registry.info(sessionId)?.instance;
      return phone.call('acquire', { botId: 'mino', threadId, sessionId, instance });
    },
    async close() {
      handler.close();
      phoneServer.closeAllConnections();
      await new Promise<void>(done => phoneServer.close(() => done()));
      localServer.closeAllConnections();
      await new Promise<void>(done => localServer.close(() => done()));
      await registry.closeAll();
      await worker.close();
      devices.close();
      store.close();
    },
  };
}

const code = (reply: Reply) => [reply.status, reply.body.code];

test('an old devices database gets the right turned off for each phone, and only an active phone of this space can receive it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-phone-browser-old-'));
  const path = join(dir, 'devices.sqlite');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE devices(id TEXT PRIMARY KEY, space TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, pairing_id TEXT UNIQUE NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','active','revoked')), code TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);`);
  const deviceId = randomUUID();
  old.prepare('INSERT INTO devices VALUES(?,?,?,?,?,?,?,?,?)').run(deviceId, 'space-a', 'Ancien téléphone', 'a'.repeat(64), randomUUID(), 'active', '123456', Date.now(), Date.now() + 86_400_000);
  old.close();
  const devices = openDevices({ path, spaceId: 'space-a', publicUrl: 'https://127.0.0.1:9443' });
  try {
    assert.equal(devices.mayControlBrowser(deviceId), false, 'a phone paired before the right existed does not have it');
    assert.deepEqual(devices.list().map(device => device.browserControl), [false]);
    devices.setBrowserControl(deviceId, true);
    assert.equal(devices.mayControlBrowser(deviceId), true);
    assert.throws(() => devices.setBrowserControl(randomUUID(), true), /actif/);
    devices.revoke(deviceId);
    assert.equal(devices.mayControlBrowser(deviceId), false, 'a revoked phone loses the right');
    assert.throws(() => devices.setBrowserControl(deviceId, true), /actif/);
    devices.setBrowserControl(deviceId, false);
  } finally {
    devices.close();
  }
});

test('a phone is refused until the PC authorizes it, the local switch needs the page CSRF, and the list shows only the thread’s sessions by host', async () => {
  const r = await rig();
  try {
    const phone = r.pair();
    const other = r.newThread();
    await r.botSession('fil-mino');
    await r.botSession('autre-fil', other);
    const pcOnly = await r.registry.open('pc-seule', 'https://example.com/');
    assert.ok(pcOnly.ok);

    for (const [path, body] of [['list', { botId: 'mino', threadId: 'mino' }], ['list', {}], ['heartbeat', { controlId: 'a'.repeat(64), after: 0 }], ['input', {}]] as const) {
      assert.deepEqual(code(await phone.call(path, body)), [403, 'browser_control_refused'], `${path} refuses a phone without the right before reading its body`);
    }
    assert.deepEqual(code(await r.acquire(phone, 'fil-mino')), [403, 'browser_control_refused']);
    assert.equal(r.registry.info('fil-mino')?.mode, 'observing', 'a refused phone never asks the Bot to pause');

    const listed = await sessionFetch(`${r.localUrl}/api/devices`);
    const devicesPage = await listed.json() as { browserControlAvailable: boolean; devices: { id: string; browserControl: boolean }[] };
    assert.equal(devicesPage.browserControlAvailable, true);
    assert.deepEqual(devicesPage.devices.map(device => [device.id, device.browserControl]), [[phone.id, false]]);
    assert.equal((await r.local('/api/devices/browser-control', { deviceId: phone.id, allowed: true }, { origin: r.localUrl })).status, 403, 'no CSRF token, no right');
    assert.equal((await r.local('/api/devices/browser-control', { deviceId: phone.id, allowed: true }, { 'x-mino-csrf': CSRF })).status, 403, 'no local origin, no right');
    assert.equal((await r.local('/api/devices/browser-control', { deviceId: randomUUID(), allowed: true })).status, 409, 'an unknown device gets nothing');
    await r.allow(phone.id);

    const reply = await phone.call('list', { botId: 'mino', threadId: 'mino' });
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body.sessions, [{ sessionId: 'fil-mino', instance: r.registry.info('fil-mino')?.instance, host: 'example.com', mode: 'observing', mine: false }]);
    assert.doesNotMatch(JSON.stringify(reply.body), /jeton|secret|ancre|compte/, 'no path, query or fragment reaches the phone');
    assert.deepEqual(code(await phone.call('list', { botId: 'mino', threadId: 'fil-inconnu' })), [404, 'not_found']);
    assert.deepEqual(code(await phone.call('list', { botId: 'mino', threadId: 'mino', extra: 1 })), [422, 'bad_input']);
    assert.deepEqual(code(await phone.call('acquire', { botId: 'mino', threadId: 'mino', sessionId: 'autre-fil', instance: r.registry.info('autre-fil')?.instance })), [404, 'not_found'], 'another thread’s session looks missing');
    assert.deepEqual(code(await phone.call('acquire', { botId: 'mino', threadId: 'mino', sessionId: 'pc-seule', instance: pcOnly.value.instance })), [404, 'not_found'], 'a session no thread owns looks missing');

    r.replaceRegistry(undefined);
    assert.deepEqual(code(await phone.call('list', { botId: 'mino', threadId: 'mino' })), [503, 'browser_unavailable']);
  } finally {
    await r.close();
  }
});

test('a phone takes the thread’s browser, taps, types and presses keys once each, sees new frames, then gives the session back to the Bot', async () => {
  const r = await rig();
  try {
    const phone = r.pair();
    await r.allow(phone.id);
    await r.botSession('fil-mino');
    const taken = await r.acquire(phone, 'fil-mino');
    assert.equal(taken.status, 200, JSON.stringify(taken.body));
    assert.equal(taken.body.state, 'control');
    assert.deepEqual(taken.body.viewport, { width: 1280, height: 800 });
    const frame = taken.body.frame as { seq: number; png: string; width: number; height: number };
    assert.deepEqual([frame.width, frame.height, Buffer.from(frame.png, 'base64').subarray(1, 4).toString()], [640, 400, 'PNG']);
    assert.doesNotMatch(JSON.stringify(taken.body), /lease|generation|controller/i, 'the lease stays on the server');
    const info = r.registry.info('fil-mino');
    assert.equal(info?.mode, 'control');
    assert.equal(info?.viewers.length, 1);
    const controlId = String(taken.body.controlId);
    assert.equal((await phone.call('list', { botId: 'mino', threadId: 'mino' })).body.sessions instanceof Array, true);
    assert.deepEqual((await phone.call('list', { botId: 'mino', threadId: 'mino' })).body.sessions, [{ sessionId: 'fil-mino', instance: info?.instance, host: 'example.com', mode: 'control', mine: true }]);

    assert.equal((await phone.call('input', { controlId, seq: 1, gesture: { kind: 'tap', x: 640.5, y: 400 } })).status, 200);
    assert.equal((await phone.call('input', { controlId, seq: 2, gesture: { kind: 'text', text: 'bonjour' } })).status, 200);
    assert.equal((await phone.call('input', { controlId, seq: 3, gesture: { kind: 'key', key: 'Enter' } })).status, 200);
    assert.deepEqual(r.recording.inputs, [
      { kind: 'mouse', type: 'click', x: 640.5, y: 400 }, { kind: 'text', text: 'bonjour' }, { kind: 'keyboard', type: 'press', key: 'Enter' },
    ]);
    assert.deepEqual(code(await phone.call('input', { controlId, seq: 3, gesture: { kind: 'key', key: 'Enter' } })), [409, 'stale_input'], 'a replayed gesture is refused');
    assert.deepEqual(code(await phone.call('input', { controlId, seq: 2, gesture: { kind: 'text', text: 'encore' } })), [409, 'stale_input'], 'an older gesture is refused');
    assert.deepEqual(code(await phone.call('input', { controlId, seq: 4, gesture: { kind: 'tap', x: 1280, y: 10 } })), [422, 'bad_input'], 'a tap outside the viewport is refused');
    assert.deepEqual(code(await phone.call('input', { controlId, seq: 5, gesture: { kind: 'key', key: 'F5' } })), [422, 'bad_input']);
    assert.equal(r.recording.inputs.length, 3, 'nothing refused reached the page');

    const beat = await phone.call('heartbeat', { controlId, after: frame.seq });
    assert.equal(beat.status, 200);
    assert.ok(((beat.body.frame as { seq: number } | null)?.seq ?? 0) > frame.seq, 'each input drew a new frame');
    const latest = (beat.body.frame as { seq: number }).seq;
    assert.equal((await phone.call('heartbeat', { controlId, after: latest })).body.frame, null, 'no frame is sent twice');

    assert.deepEqual((await phone.call('release', { controlId })).body, { ok: true, state: 'released' });
    await until(() => r.registry.info('fil-mino')?.mode === 'observing');
    assert.equal(r.registry.info('fil-mino')?.viewers.length, 0, 'no viewer is left behind');
    const after = await phone.call('input', { controlId, seq: 6, gesture: { kind: 'key', key: 'Enter' } });
    assert.deepEqual([after.status, after.body.code, after.body.message], [409, 'control_ended', 'Vous avez rendu la main au Bot.']);
    assert.equal(r.recording.inputs.length, 3);
  } finally {
    await r.close();
  }
});

test('a stale instance, a closed session or an archived thread ends or refuses the hold, and the Bot gets the session back', async () => {
  const r = await rig();
  try {
    const phone = r.pair();
    await r.allow(phone.id);
    await r.botSession('fil-mino');
    assert.deepEqual(code(await phone.call('acquire', { botId: 'mino', threadId: 'mino', sessionId: 'fil-mino', instance: 'ancienne-instance' })), [409, 'stale_session']);

    const thread = r.newThread();
    await r.botSession('fil-archive', thread);
    const taken = await r.acquire(phone, 'fil-archive', thread);
    assert.equal(taken.status, 200);
    const archived = r.store.dispatch({ type: 'thread.archive', requestId: randomUUID(), threadId: thread, archived: true });
    assert.ok(archived.ok, JSON.stringify(archived));
    await until(() => r.registry.info('fil-archive')?.mode === 'observing');
    const beat = await phone.call('heartbeat', { controlId: taken.body.controlId, after: 0 });
    assert.deepEqual([beat.status, beat.body.message], [409, 'Ce fil est archivé ou son Bot a été supprimé.']);

    const again = await r.acquire(phone, 'fil-mino');
    assert.equal(again.status, 200);
    await r.registry.close('fil-mino');
    const closed = await phone.call('input', { controlId: again.body.controlId, seq: 1, gesture: { kind: 'key', key: 'Tab' } });
    assert.deepEqual([closed.status, closed.body.code], [409, 'control_ended']);
    assert.equal(r.recording.inputs.length, 0);
  } finally {
    await r.close();
  }
});

test('the PC and two phones compete for one session: one holder at a time, the PC override wins, and an ended hold never reaches a later lease', async () => {
  const r = await rig();
  try {
    const first = r.pair('Premier');
    const second = r.pair('Second');
    await r.allow(first.id);
    await r.allow(second.id);
    await r.botSession('fil-mino');

    const pcTaken = await r.registry.requestTakeover('fil-mino', { controllerId: 'pc-panel' });
    assert.ok(pcTaken.ok);
    assert.deepEqual(code(await r.acquire(first, 'fil-mino')), [409, 'conflict'], 'the PC holds it');
    assert.equal(r.registry.info('fil-mino')?.viewers.length, 0, 'a refused phone leaves no viewer');
    await r.registry.releaseTakeover('fil-mino', { reason: 'release', leaseId: pcTaken.value.leaseId });

    const [one, two] = await Promise.all([r.acquire(first, 'fil-mino'), r.acquire(second, 'fil-mino')]);
    assert.deepEqual([one.status, two.status].sort(), [200, 409], 'only one phone gets the lease');
    const [winner, holder] = one.status === 200 ? [first, one] : [second, two];
    assert.equal(r.registry.info('fil-mino')?.viewers.length, 1);
    assert.equal((await r.registry.requestTakeover('fil-mino', { controllerId: 'pc-panel' })).ok, false, 'the PC cannot take a held session either');

    const revoked = await r.registry.releaseTakeover('fil-mino', { reason: 'revoke' });
    assert.ok(revoked.ok);
    await until(() => r.registry.info('fil-mino')?.viewers.length === 0);
    const beat = await winner.call('heartbeat', { controlId: holder.body.controlId, after: 0 });
    assert.deepEqual([beat.status, beat.body.message], [409, 'Le PC a repris la main ou l’a rendue au Bot.']);

    const pcAgain = await r.registry.requestTakeover('fil-mino', { controllerId: 'pc-panel' });
    assert.ok(pcAgain.ok);
    assert.deepEqual(code(await winner.call('input', { controlId: holder.body.controlId, seq: 1, gesture: { kind: 'tap', x: 1, y: 1 } })), [409, 'control_ended']);
    assert.deepEqual((await winner.call('release', { controlId: holder.body.controlId })).body, { ok: true, state: 'released' });
    assert.equal(r.registry.info('fil-mino')?.mode, 'control', 'the old hold neither used nor freed the PC’s new lease');
    assert.equal(r.recording.inputs.length, 0);
  } finally {
    await r.close();
  }
});

test('withdrawing the right, or revoking the phone while the Bot finishes its step, ends the hold and leaves no claim behind', async () => {
  let pauseDone = () => {};
  const pause = new Promise<void>(done => { pauseDone = done; });
  const r = await rig({ confirmAgentPause: async () => { await pause; return true; } });
  try {
    const phone = r.pair();
    await r.allow(phone.id);
    await r.botSession('fil-mino');

    const pending = r.acquire(phone, 'fil-mino');
    await until(() => r.registry.info('fil-mino')?.mode === 'pausing_agent');
    r.devices.revoke(phone.id);
    assert.equal(r.registry.info('fil-mino')?.mode, 'observing', 'the pending claim ends at once');
    pauseDone();
    const reply = await pending;
    assert.equal(reply.status, 401);
    assert.equal(r.registry.info('fil-mino')?.mode, 'observing', 'no lease was granted after the revocation');
    assert.equal(r.registry.info('fil-mino')?.viewers.length, 0);

    const next = r.pair('Autre');
    await r.allow(next.id);
    const taken = await r.acquire(next, 'fil-mino');
    assert.equal(taken.status, 200);
    await r.allow(next.id, false);
    assert.equal(r.registry.info('fil-mino')?.mode, 'observing', 'withdrawing the right gives the session back at once');
    assert.deepEqual(code(await next.call('heartbeat', { controlId: taken.body.controlId, after: 0 })), [403, 'browser_control_refused']);
    assert.deepEqual(code(await next.call('input', { controlId: taken.body.controlId, seq: 1, gesture: { kind: 'tap', x: 1, y: 1 } })), [403, 'browser_control_refused']);
    assert.deepEqual(code(await next.call('list', { botId: 'mino', threadId: 'mino' })), [403, 'browser_control_refused']);
    assert.deepEqual((await next.call('release', { controlId: taken.body.controlId })).body, { ok: true, state: 'released' }, 'a release stays harmless');
    await r.allow(next.id);
    const ended = await next.call('heartbeat', { controlId: taken.body.controlId, after: 0 });
    assert.deepEqual([ended.status, ended.body.code, ended.body.message], [409, 'control_ended', 'Le PC a retiré à ce téléphone le droit de prendre la main.'], 'a right given again never revives the old hold');
    assert.equal(r.recording.inputs.length, 0);
  } finally {
    await r.close();
  }
});

test('a phone that leaves during the takeover or stops its heartbeats loses the hold; closing the phone server ends every hold', async () => {
  let pauseDone = () => {};
  const pause = new Promise<void>(done => { pauseDone = done; });
  const r = await rig({ confirmAgentPause: async () => { await pause; return true; } });
  try {
    const phone = r.pair();
    await r.allow(phone.id);
    await r.botSession('fil-mino');
    const leave = new AbortController();
    const instance = r.registry.info('fil-mino')?.instance;
    const pending = phone.call('acquire', { botId: 'mino', threadId: 'mino', sessionId: 'fil-mino', instance }, leave.signal).catch(() => 'left');
    await until(() => r.registry.info('fil-mino')?.mode === 'pausing_agent');
    leave.abort();
    assert.equal(await pending, 'left');
    await until(() => r.registry.info('fil-mino')?.mode === 'observing');
    pauseDone();
    await tick(30);
    assert.equal(r.registry.info('fil-mino')?.mode, 'observing', 'a phone that left gets no lease');
    assert.equal(r.registry.info('fil-mino')?.viewers.length, 0);

    const taken = await r.acquire(phone, 'fil-mino');
    assert.equal(taken.status, 200);
    r.handler.close();
    assert.equal(r.registry.info('fil-mino')?.mode, 'observing');
    assert.equal(r.registry.info('fil-mino')?.viewers.length, 0);
  } finally {
    await r.close();
  }

});

for (const late of ['heartbeat', 'input', 'timer', 'slow pause'] as const) {
  const title = late === 'slow pause' ? 'heartbeat time starts only once the Bot has paused'
    : `a missed phone heartbeat ends control even if the next event is ${late}`;
  test(title, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mino-phone-browser-ttl-'));
    const devices = openDevices({ path: join(dir, 'devices.sqlite'), spaceId: 'space-ttl', publicUrl: 'https://127.0.0.1:9443' });
    const fake = fakeSessionDriver();
    const registry = createBrowserSessionRegistry({
      driver: fake.driver, lookup: PUBLIC_LOOKUP,
      confirmAgentPause: async () => {
        if (late === 'slow pause') await tick(140);
        return true;
      },
    });
    try {
      const grant = devices.createGrant();
      const credential = { deviceId: randomUUID(), deviceName: 'Téléphone', deviceToken: randomBytes(32).toString('hex') };
      devices.approve(grant.pairingId, credential.deviceId, devices.claim({ pairingId: grant.pairingId, secret: grant.secret, ...credential }).confirmCode);
      devices.setBrowserControl(credential.deviceId, true);
      let now = 0;
      const options = { devices, registry: () => registry, conversation: () => true, onStoreChange: () => () => {}, ttlMs: 80, now: () => now };
      const control = createPhoneBrowserControl(options);
      const opened = await registry.open('s', 'https://example.com/', { spaceId: 'space-ttl', botId: 'mino', threadId: 'mino', workId: 'w', attemptId: 'a' });
      assert.ok(opened.ok);
      const caller = { deviceId: credential.deviceId, assertAuthorized: () => {} };
      const reply = await control.handle('/m/browser-sessions/acquire', { botId: 'mino', threadId: 'mino', sessionId: 's', instance: opened.value.instance }, caller, new AbortController().signal);
      assert.equal(reply?.state, 'control');
      const controlId = reply?.state === 'control' ? reply.controlId : '';
      const signal = new AbortController().signal;
      const beat = () => control.handle('/m/browser-sessions/heartbeat', { controlId, after: 0 }, caller, signal);
      for (const t of [40, 90, 150]) {
        now = t;
        assert.equal((await beat())?.state, 'control', 'heartbeats keep the hold');
      }
      now += options.ttlMs;
      if (late === 'timer') await until(() => registry.info('s')?.mode === 'observing', 1_000);
      const input = { controlId, seq: 1, gesture: { kind: 'text', text: 'late' } };
      const request = late === 'input' ? control.handle('/m/browser-sessions/input', input, caller, signal) : beat();
      await assert.rejects(request, /La connexion avec le téléphone s’est interrompue/);
      assert.equal(registry.info('s')?.mode, 'observing');
      assert.equal(registry.info('s')?.viewers.length, 0);
    } finally {
      await registry.closeAll();
      devices.close();
    }
  });
}

const IMAGE = process.env.MINO_BROWSER_IMAGE?.trim() ?? '';
const podman = (...args: string[]) => spawnSync('podman', args, { encoding: 'utf8' });
const liveSkip = !IMAGE ? 'MINO_BROWSER_IMAGE n’est pas défini : la prise de main par téléphone dans Chromium n’est pas vérifiée.'
  : podman('image', 'exists', IMAGE).status !== 0 ? `L’image ${IMAGE} est absente.`
  : false;
const LIVE_PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<body style="margin:0;background:#fff">
<button id="go" style="position:absolute;left:0;top:0;width:400px;height:200px;border:0;background:#ccc"
 onclick="document.body.style.background='#0a0';document.getElementById('count').textContent='clics='+(++window.clicks)">go</button>
<input id="field" autofocus style="position:absolute;left:0;top:300px"
 oninput="document.getElementById('echo').textContent='saisi='+this.value">
<p id="count" style="position:absolute;top:400px">clics=0</p><p id="echo" style="position:absolute;top:440px">saisi=</p>
<script>window.clicks = 0</script>
</body>`)}`;

test('in a real Chromium session, a phone types and taps through the device routes, sees the page change, then gives it back', { skip: liveSkip }, async () => {
  const instanceId = `live-phone-${randomUUID()}`;
  const driver = podmanSessionDriver({ image: IMAGE, instanceId, stopGraceMs: 2_000 });
  const t = await rig({ driver, allowDataUrlsForTest: true });
  try {
    const opened = await t.registry.open('live', LIVE_PAGE, { spaceId: t.spaceId, botId: 'mino', threadId: 'mino', workId: 'w-live', attemptId: 'a1' });
    assert.ok(opened.ok, JSON.stringify(opened));
    const phone = t.pair();
    await t.allow(phone.id);
    const taken = await t.acquire(phone, 'live');
    assert.equal(taken.status, 200, JSON.stringify(taken.body));
    const controlId = String(taken.body.controlId);

    let seq = 0;
    const firstFrame = async () => {
      for (const end = Date.now() + 15_000; Date.now() < end; await tick(200)) {
        const beat = await phone.call('heartbeat', { controlId, after: seq });
        assert.equal(beat.status, 200, JSON.stringify(beat.body));
        const frame = beat.body.frame as { seq: number; png: string } | null;
        if (frame) {
          seq = frame.seq;
          return Buffer.from(frame.png, 'base64');
        }
      }
      return assert.fail('no frame reached the phone');
    };
    const before = await firstFrame();
    assert.deepEqual([...before.subarray(1, 4)], [...Buffer.from('PNG')], 'the phone gets a PNG image');

    assert.equal((await phone.call('input', { controlId, seq: 1, gesture: { kind: 'text', text: 'bonjour' } })).status, 200);
    assert.equal((await phone.call('input', { controlId, seq: 2, gesture: { kind: 'tap', x: 200, y: 100 } })).status, 200);
    assert.deepEqual(code(await phone.call('input', { controlId, seq: 2, gesture: { kind: 'tap', x: 200, y: 100 } })), [409, 'stale_input']);
    const after = await firstFrame();
    assert.notDeepEqual(after, before, 'a newer frame shows the page after the tap');

    assert.equal((await phone.call('release', { controlId })).status, 200);
    await until(() => t.registry.info('live')?.mode === 'observing', 5_000);
    const read = await t.registry.snapshot('live');
    assert.ok(read.ok, JSON.stringify(read));
    if (read.ok) {
      assert.match(read.value.text, /clics=1\b/, 'the tap reached the button once');
      assert.match(read.value.text, /saisi=bonjour/, 'the text reached the focused field');
    }
  } finally {
    await t.close();
    const left = podman('ps', '-a', '--filter', `label=${BROWSER_SESSION_LABEL}=${instanceId}`, '--format', '{{.Names}}').stdout.trim();
    assert.equal(left, '', 'no session container of this run is left');
  }
});
