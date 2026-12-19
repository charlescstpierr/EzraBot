import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest, createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateFromTerminal } from '../src/access-key-terminal.js';
import { CEREMONY_MS, createAccessKeys } from '../src/access-keys.js';
import { createBrowserSessionRegistry } from '../src/browser-session.js';
import { createDeviceHandler } from '../src/device-http.js';
import { DeviceError } from '../src/device-error.js';
import { ACCESS_KEY_PENDING_MS, openDevices } from '../src/devices.js';
import { loadMascots } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { AccessKeyReplySchema, PhoneBrowserReplySchema } from '../src/mobile-protocol.js';
import { MAX_KEY_HOLD_MS, createPhoneBrowserControl } from '../src/phone-browser-control.js';
import { openStore } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { PUBLIC_LOOKUP, fakeSessionDriver } from './fixtures/fake-session-driver.js';
import { pcSession, sessionFetch } from './fixtures/pc-session.js';
import { softPasskey } from './fixtures/soft-passkey.js';
import { mkdtempSync } from './fixtures/temp.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const ORIGIN = 'https://mino.test:8443';
const RP = 'mino.test';
const SPACE = 'espace-fictif';
const tick = (ms = 10) => new Promise(done => setTimeout(done, ms));

async function until(check: () => boolean, ms = 3_000) {
  for (const end = Date.now() + ms; Date.now() < end; await tick()) if (check()) return;
  assert.fail('the condition never held');
}

async function refusal(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    if (error instanceof DeviceError) return error.code;
    throw error;
  }
  return 'accepted';
}

function keyRig() {
  const dir = mkdtempSync(join(tmpdir(), 'mino-access-keys-'));
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const path = join(dir, 'devices.sqlite');
  const devices = openDevices({ path, spaceId: SPACE, publicUrl: ORIGIN, now });
  const keys = createAccessKeys({ devices, publicUrl: ORIGIN, now });
  const fake = fakeSessionDriver();
  const registry = createBrowserSessionRegistry({ driver: fake.driver, lookup: PUBLIC_LOOKUP });
  const live = new Set(['mino']);
  const control = createPhoneBrowserControl({ devices, accessKeys: keys, registry: () => registry, conversation: (_bot, thread) => live.has(thread), onStoreChange: () => () => {}, now });

  function pair(name = 'Téléphone fictif') {
    const grant = devices.createGrant();
    const id = randomUUID();
    const token = randomBytes(32).toString('hex');
    const status = devices.claim({ pairingId: grant.pairingId, secret: grant.secret, deviceId: id, deviceName: name, deviceToken: token });
    devices.approve(grant.pairingId, id, status.confirmCode);
    const caller = { deviceId: id, assertAuthorized: () => { devices.authenticate(token, SPACE); } };
    const call = async (route: string, input: unknown, signal = new AbortController().signal) => {
      const reply = await control.handle(`/m/browser-sessions/${route}`, input, caller, signal);
      return PhoneBrowserReplySchema.parse(reply);
    };
    return { id, name, caller, call, passkey: softPasskey(RP, ORIGIN) };
  }
  type Phone = ReturnType<typeof pair>;

  async function registerOptions(phone: Phone) {
    const reply = await keys.registrationOptions({ id: phone.id, name: phone.name });
    assert.equal(reply.state, 'options');
    return reply;
  }
  async function enroll(phone: Phone) {
    const options = await registerOptions(phone);
    const pending = await keys.register(phone.id, { ceremonyId: options.ceremonyId, response: phone.passkey.register(options.options) }, phone.caller.assertAuthorized);
    assert.equal(pending.state, 'registered');
    return pending;
  }
  async function enrollAndValidate(phone: Phone) {
    const pending = await enroll(phone);
    devices.validateAccessKey(phone.id, pending.reference);
  }
  async function session(sessionId = 'fil-mino', threadId = 'mino') {
    const opened = await registry.open(sessionId, 'https://example.com/compte?jeton=secret', { spaceId: SPACE, botId: 'mino', threadId, workId: `w-${sessionId}`, attemptId: 'a1' });
    assert.ok(opened.ok, JSON.stringify(opened));
    return { botId: 'mino', threadId, sessionId, instance: opened.value.instance };
  }
  async function confirmOptions(phone: Phone, binding: Awaited<ReturnType<typeof session>>) {
    const reply = await phone.call('confirm-options', binding);
    assert.equal(reply.state, 'confirm_options');
    return reply;
  }
  async function confirm(phone: Phone, binding: Awaited<ReturnType<typeof session>>) {
    const options = await confirmOptions(phone, binding);
    const reply = await phone.call('confirm', { ceremonyId: options.ceremonyId, response: phone.passkey.assert(options.options) });
    assert.equal(reply.state, 'control');
    return reply.controlId;
  }

  return {
    path, devices, keys, registry, control, live, pair, registerOptions, enroll, enrollAndValidate, session, confirmOptions, confirm,
    advance(ms: number) { clock += ms; },
    async close() {
      control.closeAll();
      keys.close();
      await registry.closeAll();
      devices.close();
    },
  };
}

test('a phone registers its own passkey with user verification on this site; the key waits for the owner and opens nothing yet', async () => {
  const r = keyRig();
  try {
    const phone = r.pair();
    assert.deepEqual(r.keys.status(phone.id), { ok: true, state: 'absent' });
    const options = await r.registerOptions(phone);
    const creation = options.options;
    assert.deepEqual(creation.rp, { name: 'Mino', id: RP });
    assert.deepEqual(creation.authenticatorSelection, { authenticatorAttachment: 'platform', residentKey: 'discouraged', requireResidentKey: false, userVerification: 'required' });
    assert.equal(creation.attestation, 'none');

    const pending = await r.keys.register(phone.id, { ceremonyId: options.ceremonyId, response: phone.passkey.register(options.options) }, phone.caller.assertAuthorized);
    assert.equal(pending.state, 'registered');
    assert.match(pending.reference, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(Date.parse(pending.expiresAt), 1_800_000_000_000 + ACCESS_KEY_PENDING_MS);
    assert.deepEqual(r.keys.status(phone.id), { ok: true, state: 'pending', expiresAt: pending.expiresAt });
    assert.deepEqual(r.devices.list()[0]?.accessKey, { state: 'pending', reference: pending.reference, expiresAt: pending.expiresAt });

    await r.session();
    const binding = await r.session('fil-2');
    assert.equal(await refusal(phone.call('list', { botId: 'mino', threadId: 'mino' })), 'browser_control_refused', 'a waiting key opens nothing');
    assert.equal(await refusal(phone.call('confirm-options', binding)), 'access_key_required');
    assert.equal(await refusal(phone.call('confirm-options', { ...binding, sessionId: 'inconnue' })), 'access_key_required', 'no key, no hint that a session exists');
    assert.equal(r.devices.mayControlBrowser(phone.id), false);
  } finally {
    await r.close();
  }
});

test('registration refuses a replay, a late answer, no user verification, another site, a frame, another key slot and a silent replacement', async () => {
  const r = keyRig();
  try {
    const phone = r.pair();
    const refuse = async (bend: Parameters<typeof phone.passkey.register>[1], expected: string) => {
      const options = await r.registerOptions(phone);
      const response = phone.passkey.register(options.options, bend);
      assert.equal(await refusal(r.keys.register(phone.id, { ceremonyId: options.ceremonyId, response }, phone.caller.assertAuthorized)), expected, JSON.stringify(bend));
      assert.deepEqual(r.keys.status(phone.id), { ok: true, state: 'absent' });
    };
    await refuse({ userVerified: false }, 'access_key_refused');
    await refuse({ origin: 'https://ailleurs.example' }, 'access_key_refused');
    await refuse({ crossOrigin: true }, 'access_key_refused');
    await refuse({ topOrigin: 'https://ailleurs.example' }, 'access_key_refused');
    await refuse({ rpId: 'ailleurs.example' }, 'access_key_refused');
    await refuse({ type: 'webauthn.get' }, 'access_key_refused');
    await refuse({ challenge: randomBytes(32).toString('base64url') }, 'access_key_refused');
    await refuse({ attachment: 'cross-platform' }, 'access_key_refused');

    const late = await r.registerOptions(phone);
    r.advance(CEREMONY_MS);
    assert.equal(await refusal(r.keys.register(phone.id, { ceremonyId: late.ceremonyId, response: phone.passkey.register(late.options) }, phone.caller.assertAuthorized)), 'access_key_late');

    const other = r.pair('Autre téléphone');
    const stolen = await r.registerOptions(other);
    assert.equal(await refusal(r.keys.register(phone.id, { ceremonyId: stolen.ceremonyId, response: phone.passkey.register(stolen.options) }, phone.caller.assertAuthorized)), 'access_key_stale', 'a challenge serves its own device only');

    const options = await r.registerOptions(phone);
    const response = phone.passkey.register(options.options);
    await r.keys.register(phone.id, { ceremonyId: options.ceremonyId, response }, phone.caller.assertAuthorized);
    const reference = r.devices.accessKey(phone.id)?.reference;
    assert.equal(await refusal(r.keys.register(phone.id, { ceremonyId: options.ceremonyId, response }, phone.caller.assertAuthorized)), 'access_key_stale', 'one answer per challenge');
    assert.equal(await refusal(r.keys.registrationOptions({ id: phone.id, name: phone.name })), 'access_key_exists', 'a waiting key is never replaced silently');
    assert.equal(r.devices.accessKey(phone.id)?.reference, reference);

    r.advance(ACCESS_KEY_PENDING_MS);
    assert.deepEqual(r.keys.status(phone.id), { ok: true, state: 'absent' }, 'a request nobody validated in time is gone');
    await r.enroll(phone);
  } finally {
    await r.close();
  }
});

test('two answers to one registration challenge, sent together, record one key', async () => {
  const r = keyRig();
  try {
    const phone = r.pair();
    const options = await r.registerOptions(phone);
    const response = phone.passkey.register(options.options);
    const results = await Promise.all([1, 2].map(() => refusal(r.keys.register(phone.id, { ceremonyId: options.ceremonyId, response }, phone.caller.assertAuthorized))));
    assert.deepEqual(results.sort(), ['accepted', 'access_key_stale']);
  } finally {
    await r.close();
  }
});

test('the owner validates only the matching reference of a waiting key of an active phone, once', async () => {
  const r = keyRig();
  try {
    const phone = r.pair();
    const pending = await r.enroll(phone);
    assert.equal(await refusal(Promise.resolve().then(() => r.devices.validateAccessKey(phone.id, 'AAAA-BBBB'))), 'access_key_stale');
    assert.equal(r.keys.status(phone.id).state, 'pending');
    r.devices.validateAccessKey(phone.id, pending.reference.toLowerCase().replace('-', ' '));
    assert.deepEqual(r.keys.status(phone.id), { ok: true, state: 'valid' });
    const moved = createAccessKeys({ devices: r.devices, publicUrl: 'https://other.example:4319' });
    try {
      assert.throws(() => moved.status(phone.id), /autre adresse/);
    } finally {
      moved.close();
    }
    assert.equal(await refusal(Promise.resolve().then(() => r.devices.validateAccessKey(phone.id, pending.reference))), 'access_key_stale', 'nothing to validate twice');

    const late = r.pair('En retard');
    const latePending = await r.enroll(late);
    r.advance(ACCESS_KEY_PENDING_MS);
    assert.equal(await refusal(Promise.resolve().then(() => r.devices.validateAccessKey(late.id, latePending.reference))), 'access_key_stale');

    const revoked = r.pair('Révoqué');
    const revokedPending = await r.enroll(revoked);
    r.devices.revoke(revoked.id);
    assert.equal(await refusal(Promise.resolve().then(() => r.devices.validateAccessKey(revoked.id, revokedPending.reference))), 'access_key_stale');
    assert.equal(r.devices.mayControlBrowser(phone.id), false, 'a key gives no lasting right');
  } finally {
    await r.close();
  }
});

test('the terminal shows the device and reference, needs the reference typed again, and changes one waiting key at most', async () => {
  const r = keyRig();
  const terminal = (answers: string[]) => {
    const lines: string[] = [];
    return { lines, ask: async (question: string) => { lines.push(question); return answers.shift() ?? ''; }, print: (line: string) => { lines.push(line); } };
  };
  try {
    const empty = terminal([]);
    assert.equal(await validateFromTerminal(r.path, empty), 1);
    assert.match(empty.lines.join('\n'), /Aucune clé d’accès n’attend/);

    const phone = r.pair('Pixel fictif\n\u001b[2J\u202Efin');
    const pending = await r.enroll(phone);
    const wrong = terminal(['ZZZZ-ZZZZ']);
    assert.equal(await validateFromTerminal(r.path, wrong, () => 1_800_000_000_000), 1);
    const shown = wrong.lines.join('\n');
    assert.match(shown, /Pixel fictif/);
    assert.ok(wrong.lines.every(line => !/[\p{Cc}\p{Cf}]/u.test(line)), 'a phone name cannot control the owner terminal');
    assert.ok(shown.includes(pending.reference) && shown.includes(phone.id) && shown.includes(ORIGIN));
    assert.match(shown, /ne correspond pas/);
    assert.equal(r.keys.status(phone.id).state, 'pending');

    const right = terminal([pending.reference.toLowerCase()]);
    assert.equal(await validateFromTerminal(r.path, right, () => 1_800_000_000_000), 0);
    assert.equal(r.keys.status(phone.id).state, 'valid');

    const two = [r.pair('Premier'), r.pair('Second')];
    const references = [await r.enroll(two[0]!), await r.enroll(two[1]!)].map(item => item.reference);
    const pick = terminal(['2', references[1]!]);
    assert.equal(await validateFromTerminal(r.path, pick, () => 1_800_000_000_000), 0);
    assert.deepEqual([r.keys.status(two[0]!.id).state, r.keys.status(two[1]!.id).state], ['pending', 'valid']);
    r.advance(ACCESS_KEY_PENDING_MS);
    assert.equal(await validateFromTerminal(r.path, terminal([references[0]!]), () => 1_800_000_000_000 + ACCESS_KEY_PENDING_MS), 1, 'a late request is no longer listed');
    assert.equal(r.keys.status(two[0]!.id).state, 'absent');
  } finally {
    await r.close();
  }
});

test('the terminal refuses a path it would create, a link, a shared file, and input from a program', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-terminal-'));
  const print = { ask: async () => '', print: () => {} };
  assert.equal(await validateFromTerminal(join(dir, 'devices.sqlite'), print), 2, 'no database is created');
  assert.equal(await validateFromTerminal('devices.sqlite', print), 2);
  const other = join(dir, 'mino.sqlite');
  new DatabaseSync(other).close();
  assert.equal(await validateFromTerminal(other, print), 2);
  const shared = join(dir, 'devices.sqlite');
  new DatabaseSync(shared).close();
  chmodSync(shared, 0o644);
  assert.equal(await validateFromTerminal(shared, print), 2);
  chmodSync(shared, 0o600);
  chmodSync(dir, 0o700);
  const tool = spawnSync(process.execPath, [join(root, 'tools/validate-access-key.mjs'), shared], { input: 'oui\n', encoding: 'utf8' });
  assert.equal(tool.status, 2);
  assert.match(tool.stderr, /attend une personne devant un terminal/);
});

test('a confirmed key takes this one session through the PC takeover path, gives no lasting right, and ends at release', async () => {
  const r = keyRig();
  try {
    const phone = r.pair();
    await r.enrollAndValidate(phone);
    const binding = await r.session();
    const list = await phone.call('list', { botId: 'mino', threadId: 'mino' });
    assert.ok(list.state === 'list');
    assert.equal(list.authority, 'key');
    assert.equal(list.sessions.length, 1);
    assert.equal(await refusal(phone.call('acquire', binding)), 'access_key_required', 'a key never takes a session without its confirmation');

    const options = await r.confirmOptions(phone, binding);
    const request = options.options;
    assert.deepEqual([request.rpId, request.userVerification, request.allowCredentials], [RP, 'required', [{ id: phone.passkey.id, type: 'public-key', transports: ['internal'] }]]);
    const response = phone.passkey.assert(options.options);
    const reply = await phone.call('confirm', { ceremonyId: options.ceremonyId, response });
    assert.ok(reply.state === 'control');
    assert.doesNotMatch(JSON.stringify(reply), /lease|generation|credential|token/i);
    assert.equal(r.registry.info(binding.sessionId)?.mode, 'control');
    assert.equal((await phone.call('input', { controlId: reply.controlId, seq: 1, gesture: { kind: 'key', key: 'Enter' } })).state, 'sent');
    assert.equal((await phone.call('heartbeat', { controlId: reply.controlId, after: 0 })).state, 'control');
    assert.equal(await refusal(phone.call('confirm', { ceremonyId: options.ceremonyId, response })), 'access_key_stale', 'a confirmation serves once');
    assert.equal(r.devices.mayControlBrowser(phone.id), false);
    assert.equal(r.devices.list()[0]?.browserControl, false);

    await phone.call('release', { controlId: reply.controlId });
    await until(() => r.registry.info(binding.sessionId)?.mode === 'observing');
    assert.equal(await refusal(phone.call('input', { controlId: reply.controlId, seq: 2, gesture: { kind: 'key', key: 'Enter' } })), 'control_ended');
    assert.equal(await refusal(phone.call('acquire', binding)), 'access_key_required', 'nothing reusable is left');
  } finally {
    await r.close();
  }
});

test('a confirmation is refused late, from another key or page, without user verification, for a reopened session, and twice in parallel', async () => {
  const r = keyRig();
  try {
    const phone = r.pair();
    await r.enrollAndValidate(phone);
    const binding = await r.session();
    const refuse = async (bend: Parameters<typeof phone.passkey.assert>[1], expected: string, signer = phone.passkey) => {
      const options = await r.confirmOptions(phone, binding);
      assert.equal(await refusal(phone.call('confirm', { ceremonyId: options.ceremonyId, response: signer.assert(options.options, bend) })), expected, JSON.stringify(bend));
    };
    await refuse({ userVerified: false }, 'access_key_refused');
    await refuse({ origin: 'https://ailleurs.example' }, 'access_key_refused');
    await refuse({ crossOrigin: true }, 'access_key_refused');
    await refuse({ rpId: 'ailleurs.example' }, 'access_key_refused');
    await refuse({}, 'access_key_refused', softPasskey(RP, ORIGIN));
    assert.equal(r.registry.info(binding.sessionId)?.mode, 'observing');

    const late = await r.confirmOptions(phone, binding);
    r.advance(CEREMONY_MS);
    assert.equal(await refusal(phone.call('confirm', { ceremonyId: late.ceremonyId, response: phone.passkey.assert(late.options) })), 'access_key_late');

    const other = r.pair('Autre');
    await r.enrollAndValidate(other);
    const theirs = await r.confirmOptions(other, binding);
    assert.equal(await refusal(phone.call('confirm', { ceremonyId: theirs.ceremonyId, response: phone.passkey.assert(theirs.options) })), 'access_key_stale');

    const before = await r.confirmOptions(phone, binding);
    await r.registry.close(binding.sessionId);
    const reopened = await r.session();
    assert.notEqual(reopened.instance, binding.instance);
    assert.equal(await refusal(phone.call('confirm', { ceremonyId: before.ceremonyId, response: phone.passkey.assert(before.options) })), 'stale_session', 'a confirmation reaches only the instance it named');

    const options = await r.confirmOptions(phone, reopened);
    const response = phone.passkey.assert(options.options);
    const results = await Promise.all([1, 2].map(() => refusal(phone.call('confirm', { ceremonyId: options.ceremonyId, response }))));
    assert.deepEqual(results.sort(), ['accepted', 'access_key_stale']);
    assert.equal(r.registry.info(reopened.sessionId)?.mode, 'control');
  } finally {
    await r.close();
  }
});

test('removing the key, revoking the phone or reaching five minutes ends the hold and gives the session back to the Bot', async () => {
  const r = keyRig();
  try {
    const phone = r.pair();
    await r.enrollAndValidate(phone);
    const binding = await r.session();

    let controlId = await r.confirm(phone, binding);
    r.devices.removeAccessKey(phone.id);
    await until(() => r.registry.info(binding.sessionId)?.mode === 'observing');
    assert.equal(await refusal(phone.call('heartbeat', { controlId, after: 0 })), 'browser_control_refused');
    assert.equal(await refusal(phone.call('list', { botId: 'mino', threadId: 'mino' })), 'browser_control_refused');

    await r.enrollAndValidate(phone);
    const waiting = await r.confirmOptions(phone, binding);
    r.devices.removeAccessKey(phone.id);
    await r.enrollAndValidate(phone);
    assert.equal(await refusal(phone.call('confirm', { ceremonyId: waiting.ceremonyId, response: phone.passkey.assert(waiting.options) })), 'access_key_stale', 'a removed key takes its open challenges along');

    controlId = await r.confirm(phone, binding);
    for (let spent = 0; spent + 9_000 < MAX_KEY_HOLD_MS; spent += 9_000) {
      r.advance(9_000);
      assert.equal((await phone.call('heartbeat', { controlId, after: 0 })).state, 'control');
    }
    r.advance(9_000);
    assert.equal(await refusal(phone.call('heartbeat', { controlId, after: 0 })), 'control_ended', 'heartbeats never stretch the five minutes');
    await until(() => r.registry.info(binding.sessionId)?.mode === 'observing');

    controlId = await r.confirm(phone, binding);
    r.devices.revoke(phone.id);
    await until(() => r.registry.info(binding.sessionId)?.mode === 'observing');
    assert.equal(r.devices.accessKey(phone.id), null, 'revocation deletes the key');
    assert.equal(r.devices.list()[0]?.accessKey, null);
  } finally {
    await r.close();
  }
});

test('a phone with the PC right keeps its usual takeover, and the key leaves that right as it is', async () => {
  const r = keyRig();
  try {
    const phone = r.pair();
    r.devices.setBrowserControl(phone.id, true);
    const binding = await r.session();
    const list = await phone.call('list', { botId: 'mino', threadId: 'mino' });
    assert.ok(list.state === 'list' && list.authority === 'permanent');
    const taken = await phone.call('acquire', binding);
    assert.equal(taken.state, 'control');
    await r.enrollAndValidate(phone);
    r.devices.removeAccessKey(phone.id);
    assert.ok(taken.state === 'control');
    assert.equal((await phone.call('heartbeat', { controlId: taken.controlId, after: 0 })).state, 'control', 'removing a key leaves a hold of the PC right');
    assert.equal(r.devices.mayControlBrowser(phone.id), true);
  } finally {
    await r.close();
  }
});

async function httpRig(publicHost = 'mino.test') {
  const dir = mkdtempSync(join(tmpdir(), 'mino-access-keys-http-'));
  const store = openStore({ path: join(dir, 'app.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
  const engine: Engine = {
    status: () => ({ state: 'unavailable', message: 'Test sans modèle' }), catalog: async () => engine.status(),
    close: async () => {}, onUsage: () => () => {}, run: async () => { throw new Error('No model call in these tests'); },
  };
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const listen = async (server: Server) => { await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); return (server.address() as AddressInfo).port; };
  const phoneServer = createServer();
  const port = await listen(phoneServer);
  const publicUrl = `https://${publicHost}:${port}`;
  const devices = openDevices({ path: join(dir, 'devices.sqlite'), spaceId: store.spaceId, publicUrl });
  const handler = createDeviceHandler({ store, worker, engine, devices, publicUrl });
  phoneServer.on('request', handler);
  const probe = createServer(); const localPort = await listen(probe); await new Promise<void>(done => probe.close(() => done()));
  const localServer = createHttpServer({ sessions: pcSession(localPort).sessions, store, worker, engine, devices, port: localPort, root, csrfToken: 'csrf-fictif' });
  await new Promise<void>(done => localServer.listen(localPort, '127.0.0.1', done));
  const localUrl = `http://127.0.0.1:${localPort}`;

  function pair() {
    const grant = devices.createGrant();
    const id = randomUUID();
    const token = randomBytes(32).toString('hex');
    const status = devices.claim({ pairingId: grant.pairingId, secret: grant.secret, deviceId: id, deviceName: 'Téléphone web', deviceToken: token });
    devices.approve(grant.pairingId, id, status.confirmCode);
    return { id, token };
  }
  function phone(path: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
    return new Promise((done, fail) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers: { host: `${publicHost}:${port}`, 'content-type': 'application/json', ...headers } }, res => {
        const parts: Buffer[] = [];
        res.on('data', part => parts.push(part));
        res.on('end', () => done({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown> }));
      });
      req.on('error', fail);
      req.end(JSON.stringify(body));
    });
  }
  const web = (token: string) => ({ cookie: `__Host-mino-device=${token}`, 'x-mino-web': '1', origin: publicUrl, 'sec-fetch-site': 'same-origin' });
  const local = async (path: string, body: unknown, csrf = 'csrf-fictif') => {
    const res = await sessionFetch(localUrl + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: localUrl, 'x-mino-csrf': csrf }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return {
    devices, publicUrl, pair, phone, web, local,
    async close() {
      handler.close();
      phoneServer.closeAllConnections();
      await new Promise<void>(done => phoneServer.close(() => done()));
      localServer.closeAllConnections();
      await new Promise<void>(done => localServer.close(() => done()));
      await worker.close();
      devices.close();
      store.close();
    },
  };
}

test('the phone web client registers through HTTPS routes with its cookie and origin; Expo, another origin and an IP address are refused', async () => {
  const r = await httpRig();
  try {
    const { id, token } = r.pair();
    const status = await r.phone('/m/access-key/status', {}, r.web(token));
    assert.deepEqual(status, { status: 200, body: { ok: true, state: 'absent' } });
    const options = await r.phone('/m/access-key/options', {}, r.web(token));
    assert.equal(options.status, 200, JSON.stringify(options.body));
    const parsed = AccessKeyReplySchema.parse(options.body);
    assert.ok(parsed.state === 'options');
    const passkey = softPasskey('mino.test', r.publicUrl);
    const registered = await r.phone('/m/access-key/register', { ceremonyId: parsed.ceremonyId, response: passkey.register(parsed.options) }, r.web(token));
    assert.equal(registered.status, 200, JSON.stringify(registered.body));
    assert.equal(registered.body.state, 'registered');

    const other = await r.phone('/m/access-key/status', {}, r.web(token));
    assert.equal(other.body.state, 'pending');
    assert.equal('reference' in other.body, false, 'a second browser with the same cookie cannot display the registration reference');

    const bearer = { authorization: `Bearer ${token}`, 'x-mino-space': r.devices.spaceId };
    assert.deepEqual([(await r.phone('/m/access-key/options', {}, bearer)).body.code, (await r.phone('/m/browser-sessions/confirm', {}, bearer)).body.code], ['access_key_web_only', 'access_key_web_only']);
    assert.equal((await r.phone('/m/access-key/status', {}, { ...r.web(token), origin: 'https://ailleurs.example' })).body.code, 'origin_refused');
    assert.equal((await r.phone('/m/access-key/status', {}, { ...r.web(token), 'x-mino-web': '0' })).body.code, 'browser_request_refused');
    assert.equal((await r.phone('/m/access-key/status', {}, { cookie: `__Host-mino-device=${randomBytes(32).toString('hex')}`, 'x-mino-web': '1', origin: r.publicUrl })).status, 401);

    assert.equal((await r.local('/api/devices/access-key/validate', { deviceId: id, reference: String(registered.body.reference) }, 'faux')).status, 403, 'the PC page needs its CSRF token');
    assert.equal((await r.local('/api/devices/access-key/validate', { deviceId: id, reference: 'AAAA-BBBB' })).status, 409);
    assert.equal((await r.local('/api/devices/access-key/validate', { deviceId: id, reference: String(registered.body.reference) })).status, 200);
    assert.equal((await r.phone('/m/access-key/status', {}, r.web(token))).body.state, 'valid');
    assert.equal((await r.local('/api/devices/access-key/remove', { deviceId: id })).status, 200);
    assert.equal((await r.phone('/m/access-key/status', {}, r.web(token))).body.state, 'absent');
  } finally {
    await r.close();
  }
  const ip = await httpRig('127.0.0.1');
  try {
    const { token } = ip.pair();
    assert.deepEqual((await ip.phone('/m/access-key/options', {}, ip.web(token))).body.code, 'access_key_unavailable');
  } finally {
    await ip.close();
  }
});
