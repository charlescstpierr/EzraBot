import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { z } from 'zod';
import { openDevices } from '../src/devices.js';
import { createDeviceServer } from '../src/device-http.js';
import { createHttpServer } from '../src/http.js';
import { loadMascots } from '../src/domain.js';
import { createApiEngine } from '../src/api-engine.js';
import { createEngineRouter, isRouter, type EngineRouter } from '../src/engine-pool.js';
import type { Engine } from '../src/engine.js';
import {
  CommandSchema, MobileSnapshotSchema, MobileReplySchema, PairGrantSchema, PairStatusSchema, phoneRefusal, phoneRoutineActions, phoneSubscriptionActions,
} from '../src/mobile-protocol.js';
import { openStore } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { assertClientRead, assertSameSpace } from './fixtures/client-reads.js';
import { pcSession, sessionFetch as fetch } from './fixtures/pc-session.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
async function port(): Promise<number> {
  const probe = createServer(); await new Promise<void>(r => probe.listen(0, '127.0.0.1', r)); const address = probe.address();
  await new Promise<void>(r => probe.close(() => r())); if (!address || typeof address === 'string') throw new Error('Missing port'); return address.port;
}
const closeServer = async (server: Server) => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); };
async function fixture(memory?: { workspacePrefix: string }, events?: { transport: string }, deviceEngine?: (engine: Engine) => Engine) {
  const dir = mkdtempSync(join(tmpdir(), 'mino-device-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { stdio: 'ignore' });
  const cert = readFileSync(join(dir, 'cert.pem'), 'utf8'); const key = readFileSync(join(dir, 'key.pem'), 'utf8');
  const engine: Engine = {
    status: () => ({ state: 'ready', account: 'chatgpt', models: [{ id: 'test', displayName: 'Test', isDefault: true, efforts: ['low'], defaultEffort: 'low', speeds: [] }] }),
    catalog: async () => engine.status(), close: async () => {}, onUsage: () => () => {},
    run: async input => { const id = randomUUID(); input.onThread('thread_' + id); input.onTurn('turn_' + id); const departure = input.depart(); if (!departure.ok) return { kind: 'failed', code: 'admission_refused', message: departure.reason }; return { kind: 'succeeded', reply: { reply: 'Réponse de contrôle', deliverable: { title: 'Plan Boréal', body: 'Budget 8 000 €' } }, used: { model: 'test', effort: 'low', speed: 'standard' }, threadId: 'thread_' + id, turnId: 'turn_' + id }; },
  };
  const served = deviceEngine?.(engine) ?? engine;
  const routed = isRouter(served) ? served : undefined;
  const engines = { default: 'codex' as const, configured: () => routed?.kinds ?? ['codex' as const], tools: ['codex' as const] };
  const store = openStore({ path: join(dir, 'app.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')), engines, ...(memory ? { memory } : {}), ...(events ? { events } : {}) });
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const devicePort = await port(); const localPort = await port();
  const url = `https://127.0.0.1:${devicePort}`; const localUrl = `http://127.0.0.1:${localPort}`;
  const devices = openDevices({ path: join(dir, 'devices.sqlite'), spaceId: store.view().spaceId, publicUrl: url });
  const server = createDeviceServer({ store, worker, engine: served, devices, publicUrl: url, cert, key, longPollMs: 300 });
  const localServer = createHttpServer({ sessions: pcSession(localPort).sessions, store, worker, engine, devices, port: localPort, root, csrfToken: 'local-test-token' });
  await Promise.all([
    new Promise<void>(r => server.listen(devicePort, '127.0.0.1', r)),
    new Promise<void>(r => localServer.listen(localPort, '127.0.0.1', r)),
  ]);
  const credential = { deviceId: randomUUID(), deviceName: 'Téléphone de test', deviceToken: randomBytes(32).toString('hex') };
  const spaceId = store.view().spaceId;
  // As `mobile/src/network.ts`: the app sends its token, its space and `Content-Type` with every request, even a GET.
  const auth = { authorization: `Bearer ${credential.deviceToken}`, 'x-mino-space': spaceId, 'content-type': 'application/json' };
  /** The device of each token the app claimed with: `runRefresh` drops a status that names another device. */
  const deviceOf = new Map<string, string>();
  function call(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown; headers: import('node:http').IncomingHttpHeaders }> {
    // The app claims with the session it builds from the QR: its new token and the space of the QR.
    const claim = path === '/m/pair/claim' ? z.object({ deviceId: z.string(), deviceToken: z.string() }).safeParse(body) : undefined;
    const app = claim?.success && !headers.authorization
      ? { authorization: `Bearer ${claim.data.deviceToken}`, 'x-mino-space': spaceId } : {};
    const sent = { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...app, ...headers };
    return new Promise((resolve, reject) => {
      const method = body === undefined ? 'GET' : 'POST';
      const req = request(url + path, { ca: cert, servername: 'localhost', method, headers: sent, timeout: 2500 }, res => {
        let text = ''; res.on('data', chunk => { text += String(chunk); }); res.on('end', () => {
          try {
            const value: unknown = JSON.parse(text);
            // Each successful answer is read as the phone reads it (`fixtures/client-reads.ts`).
            assertClientRead(body === undefined ? 'GET' : 'POST', path, res.statusCode ?? 0, value);
            if ((res.statusCode ?? 0) < 300 && (path === '/m/pair/claim' || path === '/m/pair/status')) {
              // `runRefresh` in `mobile/src/controller.ts` drops a pairing whose answer names another device or space.
              const token = String(sent.authorization ?? '').replace(/^Bearer /, '');
              // A device is known from an accepted claim only: a refused claim does not change it.
              if (claim?.success) deviceOf.set(claim.data.deviceToken, claim.data.deviceId);
              const status = PairStatusSchema.parse(value);
              const expected = deviceOf.get(token);
              if (expected) assert.deepEqual([status.deviceId, status.spaceId], [expected, spaceId], 'the app keeps its pairing');
            }
            // Like `apply` in `mobile/src/controller.ts`: a view of another space ends the pairing.
            assertSameSpace(path, value, spaceId);
            resolve({ status: res.statusCode ?? 0, body: value, headers: res.headers });
          } catch (error) { reject(error); }
        });
      }); req.on('error', reject); req.on('timeout', () => req.destroy(new Error('TLS request timed out'))); if (body !== undefined) req.write(JSON.stringify(body)); req.end();
    });
  }
  /** A POST from the local PC page, with its origin and its CSRF token. */
  async function local(path: string, body: unknown): Promise<{ status: number; body: unknown }> {
    const res = await fetch(localUrl + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: localUrl, 'x-mino-csrf': 'local-test-token' },
      body: JSON.stringify(body),
    });
    const value = await res.json() as unknown;
    assertClientRead('POST', path, res.status, value);
    return { status: res.status, body: value };
  }
  /** The QR of the devices page, as the app reads it (`parseGrant`): this PC's address and space, then its secret. */
  async function qr() {
    const grant = PairGrantSchema.parse((await local('/api/devices/pairings', {})).body);
    assert.deepEqual([new URL(grant.url).href, grant.spaceId], [new URL(url).href, spaceId], 'the QR leads to this PC');
    return grant;
  }
  async function pair() {
    const grant = await qr();
    const claim = { pairingId: grant.pairingId, secret: grant.secret, ...credential };
    const pending = PairStatusSchema.parse((await call('/m/pair/claim', claim)).body);
    // While it waits, the app reads its status and shows its code (`runRefresh`).
    const waiting = PairStatusSchema.parse((await call('/m/pair/status', undefined, auth)).body);
    assert.deepEqual([waiting.state, waiting.confirmCode], ['pending', pending.confirmCode], 'the app shows the code to confirm');
    devices.approve(grant.pairingId, credential.deviceId, pending.confirmCode);
    return { grant, claim, pending };
  }
  return {
    dir, store, engine, worker, devices, call, local, auth, credential, qr, pair, localUrl, cert, key, url,
    async close() {
      await closeServer(server);
      await closeServer(localServer);
      await worker.close();
      await served.close();
      store.close();
      devices.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The status and the `code` of a refused reply. */
const refusal = (reply: { status: number; body: unknown }) => [reply.status, z.object({ code: z.string() }).parse(reply.body).code];

/** A new phone identity for a grant. */
const phone = (grant: { pairingId: string; secret: string }, deviceName: string) => ({
  pairingId: grant.pairingId,
  secret: grant.secret,
  deviceId: randomUUID(),
  deviceName,
  deviceToken: randomBytes(32).toString('hex'),
});

test('TLS device routes require PC confirmation, refuse foreign browser origins and preserve the local CSRF boundary', async () => {
  const f = await fixture();
  try {
    for (const path of ['/m/view', '/m/catalog', '/m/pair/status', '/m/not-a-route']) assert.equal((await f.call(path)).status, 401);
    assert.deepEqual(refusal(await f.call('/api/view')), [404, 'not_found']);
    const grant = await f.qr(); const claim = { pairingId: grant.pairingId, secret: grant.secret, ...f.credential };
    const pending = PairStatusSchema.parse((await f.call('/m/pair/claim', claim)).body);
    assert.equal(pending.state, 'pending');
    const waiting = PairStatusSchema.parse((await f.call('/m/pair/status', undefined, f.auth)).body);
    assert.deepEqual([waiting.state, waiting.confirmCode], ['pending', pending.confirmCode], 'the app shows the code to confirm');
    assert.equal((await f.call('/m/view', undefined, f.auth)).status, 403);
    assert.equal((await fetch(f.localUrl + '/api/devices/approve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pairingId: grant.pairingId, deviceId: f.credential.deviceId, confirmCode: pending.confirmCode }) })).status, 403);
    const approval = { pairingId: grant.pairingId, deviceId: f.credential.deviceId, confirmCode: pending.confirmCode };
    assert.equal((await f.local('/api/devices/approve', approval)).status, 200);
    assert.equal(PairStatusSchema.parse((await f.call('/m/pair/status', undefined, f.auth)).body).state, 'active');
    assert.equal(PairStatusSchema.parse((await f.call('/m/pair/claim', claim)).body).state, 'active');
    assert.equal((await f.call('/m/view', undefined, { ...f.auth, origin: 'https://untrusted.invalid' })).status, 403);
    assert.equal((await f.call('/m/view', undefined, { ...f.auth, host: 'untrusted.invalid' })).status, 421);
    assert.equal((await f.call('/m/view', undefined, { ...f.auth, 'x-mino-space': 'another-space' })).status, 409);
    assert.equal((await f.call('/m/view', undefined, f.auth)).headers['access-control-allow-origin'], undefined);
    assert.equal((await fetch(f.localUrl + '/m/view', { headers: f.auth })).status, 404);
  } finally { await f.close(); }
});

test('pairing refusals keep their public status and code on the phone and PC routes', async () => {
  const f = await fixture();
  try {
    const grant = f.devices.createGrant(); const claim = { pairingId: grant.pairingId, secret: grant.secret, ...f.credential };
    assert.deepEqual(refusal(await f.call('/m/pair/claim', { ...claim, secret: randomBytes(32).toString('hex') })), [403, 'pairing_expired']);
    const pending = PairStatusSchema.parse((await f.call('/m/pair/claim', claim)).body);
    assert.deepEqual(refusal(await f.call('/m/pair/claim', { ...claim, deviceId: randomUUID() })), [409, 'pairing_claimed']);
    // The refused claim leaves the app's pairing as it was: its status still names its own device.
    assert.equal(PairStatusSchema.parse((await f.call('/m/pair/status', undefined, f.auth)).body).state, 'pending');
    const other = f.devices.createGrant();
    const conflicting = { ...claim, pairingId: other.pairingId, secret: other.secret };
    assert.deepEqual(refusal(await f.call('/m/pair/claim', conflicting)), [409, 'device_conflict']);
    const wrongCode = pending.confirmCode === '000000' ? '000001' : '000000';
    const stale = { pairingId: grant.pairingId, deviceId: f.credential.deviceId, confirmCode: wrongCode };
    assert.deepEqual(refusal(await f.local('/api/devices/approve', stale)), [409, 'pairing_stale']);
    assert.deepEqual(refusal(await f.call('/m/view', undefined, f.auth)), [403, 'pairing_pending']);
    // A browser grant does not remove the older grants, so `early` stays valid while the list fills up.
    const early = f.devices.createGrant();
    for (let n = f.devices.list().length; n < 16; n++) {
      f.devices.claim(phone(f.devices.createBrowserGrant(), `Téléphone ${n}`));
    }
    assert.deepEqual(refusal(await f.local('/api/devices/pairings', {})), [409, 'device_limit']);
    assert.deepEqual(refusal(await f.call('/m/pair/claim', phone(early, 'Téléphone en trop'))), [409, 'device_limit']);
    f.devices.revoke(f.credential.deviceId);
    assert.deepEqual(refusal(await f.call('/m/view', undefined, f.auth)), [401, 'device_unauthorized']);
  } finally { await f.close(); }
});

test('the phone refuses a bot choice this server cannot run with 422 choice_unavailable', async () => {
  const f = await fixture(undefined, undefined, engine => createEngineRouter({ defaultKind: 'codex', engines: { codex: engine }, capacity: 1 }));
  try {
    await f.pair();
    const configure = { type: 'bot.configure', botId: 'nova', effort: null, speed: 'standard' };
    const unknownModel = { ...configure, requestId: 'phone-configure-model', model: 'modele-inconnu' };
    assert.deepEqual(refusal(await f.call('/m/commands', unknownModel, f.auth)), [422, 'choice_unavailable']);
    const missingEngine = { ...configure, requestId: 'phone-configure-engine', model: null, engine: 'claude' };
    assert.deepEqual(refusal(await f.call('/m/commands', missingEngine, f.auth)), [422, 'choice_unavailable']);
  } finally { await f.close(); }
});

test('a phone reads the view and the command replies when the default engine is a ready API engine', async () => {
  const f = await fixture(undefined, undefined, engine => createEngineRouter({
    defaultKind: 'openai', capacity: 1,
    engines: { codex: engine, openai: createApiEngine({ provider: 'openai', apiKey: '', baseUrl: 'http://127.0.0.1:9/v1' }) },
  }));
  try {
    await f.pair();
    const catalog = await f.call('/m/catalog', undefined, f.auth);
    assert.deepEqual([catalog.status, z.object({ account: z.string() }).parse(catalog.body).account], [200, 'api']);
    const view = await f.call('/m/view', undefined, f.auth);
    assert.equal(view.status, 200);
    const engine = MobileSnapshotSchema.parse(view.body).engine;
    assert.equal(engine.state === 'ready' && engine.account, 'api');
    const threads = () => f.store.view().bots.find(bot => bot.id === 'mino')?.threads.length;
    const before = threads();
    assert.ok(before !== undefined);
    const command = { type: 'thread.create', requestId: 'phone-thread-api', botId: 'mino', title: 'Fil de vérification' };
    const first = await f.call('/m/commands', command, f.auth);
    assert.equal(first.status, 200);
    const created = MobileReplySchema.parse(first.body);
    assert.ok(created.ok);
    assert.equal(created.replayed, false);
    const replay = MobileReplySchema.parse((await f.call('/m/commands', command, f.auth)).body);
    assert.equal(replay.ok && replay.replayed, true);
    assert.equal(threads(), before + 1);
    f.devices.revoke(f.credential.deviceId);
    assert.deepEqual(refusal(await f.call('/m/view', undefined, f.auth)), [401, 'device_unauthorized']);
    assert.deepEqual(refusal(await f.call('/m/commands', { ...command, requestId: 'phone-thread-api-2' }, f.auth)), [401, 'device_unauthorized']);
    assert.equal(threads(), before + 1);
  } finally { await f.close(); }
});

function pinnedEngine() {
  let hold: Promise<void> | null = null;
  let release = () => {};
  let reading = () => {};
  const engine: Engine = {
    status: () => ({ state: 'ready', account: 'chatgpt', models: [{ id: 'opus-test', displayName: 'Opus de test', isDefault: true, efforts: ['high'], defaultEffort: 'high', speeds: [] }] }),
    catalog: async () => { reading(); if (hold) await hold; return engine.status(); },
    close: async () => {}, onUsage: () => () => {}, run: () => Promise.reject(new Error('Aucun tour dans ce test.')),
  };
  return {
    engine,
    hold(): { read: Promise<void>; release: () => void } {
      hold = new Promise<void>(r => { release = () => { hold = null; r(); }; });
      return { read: new Promise<void>(r => { reading = r; }), release: () => release() };
    },
  };
}
const models = (body: unknown) => z.object({ state: z.literal('ready'), models: z.array(z.object({ id: z.string() })) }).parse(body).models.map(m => m.id);
const pin = (f: Awaited<ReturnType<typeof fixture>>, botId: string, engine: 'claude' | 'codex' | null) =>
  assert.ok(f.store.dispatch({ type: 'bot.configure', requestId: randomUUID(), botId, model: null, effort: null, speed: 'standard', engine }, { activeWorkIds: [], entry: 'pc', checkedEngine: engine }).ok);

test('the phone reads the catalog of the engine pinned to a Bot and keeps the pin when it chooses a model', async () => {
  const claude = pinnedEngine();
  let router: EngineRouter | undefined;
  const f = await fixture(undefined, undefined, engine => (router = createEngineRouter({ defaultKind: 'codex', engines: { codex: engine, claude: claude.engine }, capacity: 1 })));
  try {
    await f.pair();
    pin(f, 'mino', 'claude');
    const bots = MobileSnapshotSchema.parse((await f.call('/m/view', undefined, f.auth)).body).bots;
    assert.partialDeepStrictEqual(bots.find(bot => bot.id === 'mino'), { engine: 'claude' });
    assert.partialDeepStrictEqual(bots.find(bot => bot.id === 'nova'), { engine: null });
    assert.deepEqual(models((await f.call('/m/catalog', undefined, f.auth)).body), ['test'], 'without a Bot, the default catalog');
    const path = '/m/catalog/pinned?botId=mino&engine=claude';
    assert.deepEqual(refusal(await f.call(path)), [401, 'device_unauthorized']);
    const scoped = await f.call(path, undefined, f.auth);
    assert.deepEqual([scoped.status, models(scoped.body)], [200, ['opus-test']]);
    const choose = { type: 'bot.configure', requestId: 'phone-pinned-choice', botId: 'mino', model: 'opus-test', effort: 'high', speed: 'standard' };
    assert.equal((await f.call('/m/commands', choose, f.auth)).status, 200);
    assert.deepEqual([f.store.botEngine('mino'), f.store.botChoice('mino')?.model], ['claude', 'opus-test']);
    assert.deepEqual(refusal(await f.call('/m/catalog/pinned?botId=nova&engine=claude', undefined, f.auth)), [409, 'engine_changed'], 'Nova follows the default');
    assert.deepEqual(refusal(await f.call('/m/catalog/pinned?botId=absent&engine=claude', undefined, f.auth)), [404, 'unknown_bot']);
    for (const query of ['botId=mino', 'botId=mino&engine=autre', 'engine=claude', 'botId=&engine=claude']) {
      assert.deepEqual(refusal(await f.call(`/m/catalog/pinned?${query}`, undefined, f.auth)), [400, 'invalid_query'], query);
    }
    await router?.removeEngine('claude');
    const removed = await f.call('/m/catalog/pinned?botId=mino&engine=claude', undefined, f.auth);
    assert.deepEqual([removed.status, z.object({ state: z.literal('unavailable'), message: z.string() }).parse(removed.body).message],
      [200, 'Le moteur « claude » n’est pas configuré sur ce serveur.'], 'never the models of another engine');
  } finally { await f.close(); }
});

test('a pinned catalog read refuses a change of pin, of engine or of right that happens while it reads', async () => {
  const claude = pinnedEngine();
  let router: EngineRouter | undefined;
  const f = await fixture(undefined, undefined, engine => (router = createEngineRouter({ defaultKind: 'codex', engines: { codex: engine, claude: claude.engine }, capacity: 1 })));
  try {
    await f.pair();
    pin(f, 'mino', 'claude');
    const during = async (change: () => Promise<void> | void) => {
      const held = claude.hold();
      const reply = f.call('/m/catalog/pinned?botId=mino&engine=claude', undefined, f.auth);
      try {
        assert.equal(await Promise.race([held.read, reply]), undefined, 'the resolved catalog must come from the pinned engine');
        await change();
      } finally {
        held.release();
      }
      return refusal(await reply);
    };
    assert.deepEqual(await during(() => pin(f, 'mino', 'codex')), [409, 'engine_changed'], 'another pin');
    pin(f, 'mino', 'claude');
    assert.deepEqual(await during(() => router?.setEngine('claude', pinnedEngine().engine)), [409, 'engine_changed'], 'a replaced engine');
    await router?.setEngine('claude', claude.engine);
    assert.deepEqual(await during(() => router?.removeEngine('claude')), [409, 'engine_changed'], 'a removed engine');
    await router?.setEngine('claude', claude.engine);
    assert.deepEqual(await during(() => f.devices.revoke(f.credential.deviceId)), [401, 'device_unauthorized']);
  } finally { await f.close(); }
});

test('the phone view accepts exactly the accounts of the PC engine status', () => {
  const ready = { state: 'ready', models: [] };
  for (const account of ['chatgpt', 'api']) assert.equal(MobileSnapshotSchema.shape.engine.safeParse({ ...ready, account }).success, true, account);
  for (const account of ['autre', '', 'API', null]) assert.equal(MobileSnapshotSchema.shape.engine.safeParse({ ...ready, account }).success, false, String(account));
});

test('an unexpected error on a phone route answers 500 internal', async () => {
  const f = await fixture();
  try {
    await f.pair();
    f.engine.catalog = async () => { throw new Error('Panne du catalogue'); };
    assert.deepEqual(refusal(await f.call('/m/catalog', undefined, f.auth)), [500, 'internal']);
  } finally { await f.close(); }
});

test('native commands keep receipts, natural tasks, exact approval, and revocation stops an already open poll', async () => {
  const f = await fixture();
  try {
    const { grant } = await f.pair();
    const command = { type: 'message.say', requestId: 'mobile-boreal-1', botId: 'mino', text: 'Prépare le plan du café Boréal', attachments: [] };
    const first = MobileReplySchema.parse((await f.call('/m/commands', command, f.auth)).body);
    assert.equal(first.ok, true);
    const replay = MobileReplySchema.parse((await f.call('/m/commands', command, f.auth)).body);
    assert.equal(replay.ok && replay.replayed, true);
    const different = MobileReplySchema.parse((await f.call('/m/commands', { ...command, text: 'Autre demande' }, f.auth)).body);
    assert.equal(!different.ok && different.code, 'request_conflict');
    assert.equal(f.store.view().messages.filter(m => m.role === 'user').length, 1);
    assert.equal(f.store.view().tasks.length, 1);
    for (let n = 0; n < 100 && !f.store.view().works[0]?.versions.length; n++) await new Promise(r => setTimeout(r, 10));
    const work = f.store.view().works[0]; const version = work?.versions[0]; assert.ok(work && version);
    const proposed = MobileReplySchema.parse((await f.call('/m/commands', { type: 'publication.propose', requestId: 'mobile-propose-1', workId: work.id, versionId: version.id, destination: 'carnet' }, f.auth)).body);
    assert.equal(proposed.ok, true);
    const proposal = f.store.view().works[0]?.proposals[0]; assert.ok(proposal);
    const approve = { type: 'publication.approve', requestId: 'mobile-approve-1', proposalId: proposal.id, action: proposal.action, destination: proposal.destination, versionId: proposal.versionId, payloadSha256: proposal.payloadSha256 };
    assert.equal((await f.call('/m/commands', { ...approve, payloadSha256: '0'.repeat(64) }, f.auth)).status, 409);
    const approved = MobileReplySchema.parse((await f.call('/m/commands', approve, f.auth)).body); assert.equal(approved.ok, true);
    await f.call('/m/commands', approve, f.auth); assert.equal(f.store.view().carnet.length, 1);
    assert.equal((await f.call('/m/commands', { type: 'storage.purge', requestId: 'mobile-purge-1' }, f.auth)).status, 403);
    const snapshot = MobileSnapshotSchema.parse((await f.call('/m/view', undefined, f.auth)).body);
    const waiting = f.call(`/m/view?after=${snapshot.rev}`, undefined, f.auth);
    await new Promise(r => setTimeout(r, 40)); f.devices.revoke(f.credential.deviceId);
    assert.equal((await waiting).status, 401);
    assert.equal((await f.call('/m/view', undefined, f.auth)).status, 401);
    const bytes = readFileSync(join(f.dir, 'devices.sqlite'));
    assert.equal(bytes.includes(Buffer.from(f.credential.deviceToken)), false);
    assert.equal(bytes.includes(Buffer.from(grant.secret)), false);
  } finally { await f.close(); }
});

test('an approval when the code expires between the device check and the grant check answers 409 pairing_expired', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-auth-'));
  const ticks: number[] = [];
  const now = () => ticks.shift() ?? 1_800_000_000_000;
  const devices = openDevices({ path: join(dir, 'devices.sqlite'), spaceId: 'space-a', publicUrl: 'https://mino.example:4319', now });
  try {
    const grant = devices.createGrant();
    const claim = phone(grant, 'iPhone');
    const pending = devices.claim(claim);
    const expires = Date.parse(grant.expiresAt);
    // `approve` reads the clock twice: one millisecond before the expiry for the device, at the expiry for the grant.
    ticks.push(expires - 1, expires);
    const expired = (error: unknown) =>
      error instanceof Error && 'status' in error && error.status === 409 && 'code' in error && error.code === 'pairing_expired';
    assert.throws(() => devices.approve(grant.pairingId, claim.deviceId, pending.confirmCode), expired);
  } finally { devices.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('pair expiry, single claimant, persistent revocation and database identity are enforced', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-auth-')); const path = join(dir, 'devices.sqlite'); let now = 1_800_000_000_000;
  let devices = openDevices({ path, spaceId: 'space-a', publicUrl: 'https://mino.example:4319', now: () => now });
  try {
    const grant = devices.createGrant(); const claim = { pairingId: grant.pairingId, secret: grant.secret, deviceId: randomUUID(), deviceName: 'iPhone', deviceToken: randomBytes(32).toString('hex') };
    const pending = devices.claim(claim); assert.deepEqual(devices.claim(claim), pending);
    assert.throws(() => devices.claim({ ...claim, deviceId: randomUUID() }));
    assert.throws(() => devices.approve(grant.pairingId, claim.deviceId, 'wrong'));
    now += 300_001; assert.throws(() => devices.approve(grant.pairingId, claim.deviceId, pending.confirmCode));
    const fresh = devices.createGrant(); const valid = { ...claim, pairingId: fresh.pairingId, secret: fresh.secret, deviceId: randomUUID(), deviceToken: randomBytes(32).toString('hex') };
    const next = devices.claim(valid); devices.approve(fresh.pairingId, valid.deviceId, next.confirmCode);
    devices.close(); devices = openDevices({ path, spaceId: 'space-a', publicUrl: 'https://mino.example:4319', now: () => now });
    assert.equal(devices.authenticate(valid.deviceToken, 'space-a').state, 'active');
    devices.close(); devices = openDevices({ path, spaceId: 'space-b', publicUrl: 'https://mino.example:4319', now: () => now });
    assert.throws(() => devices.authenticate(valid.deviceToken, 'space-a'), error => error instanceof Error && 'code' in error && error.code === 'space_mismatch');
    devices.close(); devices = openDevices({ path, spaceId: 'space-a', publicUrl: 'https://mino.example:4319', now: () => now });
    devices.revoke(valid.deviceId);
    devices.close(); devices = openDevices({ path, spaceId: 'space-a', publicUrl: 'https://mino.example:4319', now: () => now });
    assert.throws(() => devices.authenticate(valid.deviceToken, 'space-a'));
    assert.equal(z.array(z.object({ state: z.string() })).parse(devices.list()).at(-1)?.state, 'expired');
  } finally { devices.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('gateway rejects insecure TLS configuration and limits pairing attempts without disclosing state', async () => {
  const f = await fixture();
  try {
    const options = { store: f.store, worker: f.worker, engine: f.engine, devices: f.devices, publicUrl: f.url, cert: f.cert, key: f.key };
    assert.throws(() => createDeviceServer({ ...options, publicUrl: f.url.replace('https:', 'http:') }));
    assert.throws(() => createDeviceServer({ ...options, publicUrl: 'https://different.invalid:4319' }));
    assert.throws(() => createDeviceServer({ ...options, cert: '' }));
    assert.throws(() => createDeviceServer({ ...options, key: '' }));
    for (let n = 0; n < 30; n++) assert.equal((await f.call('/m/pair/claim', {})).status, 422);
    const limited = await f.call('/m/pair/claim', {});
    assert.equal(limited.status, 429);
    assert.equal((limited.body as { code?: unknown }).code, 'rate_limit');
    assert.equal(f.store.view().messages.length, 0);
  } finally { await f.close(); }
});

test('a large snapshot cannot hide the receipt of a committed command', async () => {
  const f = await fixture();
  try {
    await f.pair();
    f.store.dispatch({ type: 'message.say', requestId: 'large-seed-1', botId: 'mino', text: 'Bonjour', attachments: [] });
    const original = f.store.view;
    const seed = original().messages[0]; assert.ok(seed);
    const history = Array.from({ length: 650 }, (_, n) => ({ ...seed, id: `historic-${n}`, text: 'X'.repeat(20_000) }));
    f.store.view = () => ({ ...original(), messages: [...original().messages, ...history] });
    const command = { type: 'message.say', requestId: 'large-committed-1', botId: 'mino', text: 'Bonjour encore', attachments: [] };
    const first = MobileReplySchema.parse((await f.call('/m/commands', command, f.auth)).body);
    const second = MobileReplySchema.parse((await f.call('/m/commands', command, f.auth)).body);
    assert.equal(first.ok, true); assert.equal(second.ok && second.replayed, true);
    assert.equal(original().messages.filter(m => m.role === 'user').length, 2);
  } finally { await f.close(); }
});

test('a paired device cannot grant, approve, refuse or retry a service action, nor prepare one from a document version, and its snapshot carries no tools field', async () => {
  const f = await fixture();
  try {
    await f.pair();
    for (const command of [
      { type: 'tools.grant', requestId: 'mobile-tools-1', botId: 'mino', accountId: 'ca_synthetique_a', toolSlugs: ['GMAIL_SEND_EMAIL'] },
      { type: 'tools.approve', requestId: 'mobile-tools-2', proposalId: 'tp_1', fingerprint: 'a'.repeat(64) },
      { type: 'tools.refuse', requestId: 'mobile-tools-3', proposalId: 'tp_1' },
      { type: 'tools.revoke', requestId: 'mobile-tools-4', botId: 'mino', grantId: 'tg_1' },
      { type: 'tools.report.retry', requestId: 'mobile-tools-5', executionId: 'tx_1' },
    ]) {
      const refused = await f.call('/m/commands', command, f.auth);
      assert.deepEqual([refused.status, z.object({ code: z.string() }).parse(refused.body).code], [422, 'invalid_command'], command.type);
    }
    const sourced = await f.call('/m/commands', { type: 'message.send', requestId: 'mobile-source-1', botId: 'mino', text: 'Envoie cette version', attachments: [], source: { workId: 'w_1', versionId: 'v_1' } }, f.auth);
    assert.deepEqual([sourced.status, z.object({ code: z.string() }).parse(sourced.body).code], [403, 'command_refused'], 'an action from a document version is prepared on the PC only');
    for (const path of ['/m/tools/commands', '/m/tools/catalog', '/api/tools/catalog', '/m/tools/rules', '/m/tools/audit', '/m/api/tools/rules', '/m/api/tools/audit', '/api/tools/rules', '/api/tools/audit']) assert.equal((await f.call(path, undefined, f.auth)).status, 404, path);
    for (const path of ['/m/tools/rules', '/m/tools/rules/revoke', '/api/tools/rules', '/api/tools/provider-key', '/api/tools/provider-key/remove', '/m/tools/provider-key', '/m/api/tools/provider-key']) {
      assert.equal((await f.call(path, { scope: 'always', toolkit: 'gmail', toolSlug: 'GMAIL_FETCH_EMAILS', ruleId: 'tr_1', apiKey: 'ak_synthetique_mobile' }, f.auth)).status, 404, path);
    }
    assert.equal((await f.call('/m/tools/commands', { type: 'tools.refuse', requestId: 'mobile-tools-6', proposalId: 'tp_1' }, f.auth)).status, 404);
    const snapshot = z.record(z.string(), z.unknown()).parse((await f.call('/m/view', undefined, f.auth)).body);
    assert.equal('tools' in snapshot, false);
    MobileSnapshotSchema.parse(snapshot);
  } finally { await f.close(); }
});

test('a paired device sees the Honcho state of a character and gets a clear refusal for every memory command', async () => {
  const f = await fixture({ workspacePrefix: 'ezra-essai' });
  try {
    await f.pair();
    const enabled = f.store.memory.apply({ type: 'memory.enable', requestId: 'pc-enable-0001', botId: 'nova', label: 'Projet synthétique', acknowledged: true });
    assert.equal(enabled.ok, true);
    const snapshot = MobileSnapshotSchema.parse((await f.call('/m/view', undefined, f.auth)).body);
    assert.deepEqual(snapshot.bots.map(bot => [bot.id, bot.memoryScope ?? null]).filter(([, scope]) => scope), [['nova', { label: 'Projet synthétique', state: 'preparing' }]]);
    for (const command of [
      { type: 'memory.declare', requestId: 'mobile-declare-1', botId: 'nova', text: 'Déclaration depuis le téléphone' },
      { type: 'memory.forget', requestId: 'mobile-forget-01', botId: 'nova', confirmLabel: 'Projet synthétique' },
      { type: 'memory.enable', requestId: 'mobile-enable-01', botId: 'atlas', label: 'Autre projet', acknowledged: true },
    ]) {
      const refused = await f.call('/m/commands', command, f.auth);
      assert.deepEqual([refused.status, refused.body], [403, { ok: false, code: 'command_refused', message: 'La mémoire Honcho d’un Bot se gère sur l’ordinateur.' }]);
    }
    const local = MobileReplySchema.parse((await f.call('/m/commands', { type: 'memory.create', requestId: 'mobile-memory-1', botId: 'nova', text: 'Souvenir local parallèle' }, f.auth)).body);
    assert.equal(!local.ok && local.code, 'invalid_transition');
    assert.match(local.ok ? '' : local.message, /mémoire Honcho/);
    assert.deepEqual(f.store.memory.view().scopes.map(scope => [scope.botId, scope.state, scope.declarations.length]), [['nova', 'preparing', 0]]);
    const other = MobileReplySchema.parse((await f.call('/m/commands', { type: 'memory.create', requestId: 'mobile-memory-2', botId: 'atlas', text: 'Souvenir local d’un Bot sans projet' }, f.auth)).body);
    assert.equal(other.ok, true, 'a character without a Honcho project keeps its local memories');
  } finally { await f.close(); }
});

test('a paired phone reads routines and can only pause or plainly resume them; every other routine command stays on the PC, and revocation stops it', async () => {
  const f = await fixture();
  try {
    await f.pair();
    const created = f.store.dispatch({ type: 'routine.create', requestId: 'pc-routine-1', botId: 'nova', text: 'Point du matin', time: '08:30', weekdays: [1, 2, 3, 4, 5], zone: 'America/Toronto', endsOn: new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10), cap: 10 });
    assert(created.ok && created.result.kind === 'routine');
    const routineId = created.result.routineId;
    const seen = () => f.store.view().routines.find(r => r.id === routineId);
    const viewed = MobileSnapshotSchema.parse((await f.call('/m/view', undefined, f.auth)).body).routines?.find(r => r.id === routineId);
    assert.deepEqual(viewed && [viewed.text, viewed.state, viewed.upcoming.length > 0], ['Point du matin', 'inactive', true]);
    assert.deepEqual(phoneRoutineActions({ state: 'inactive' }), [], 'an inactive routine shows no phone button');
    const fields = { text: 'Autre', time: '09:00', weekdays: [1], zone: 'UTC', endsOn: viewed?.endsOn ?? '', cap: 3 };
    for (const command of [
      { type: 'routine.create', requestId: 'phone-routine-create', botId: 'nova', ...fields },
      { type: 'routine.update', requestId: 'phone-routine-update', routineId, expectedRevision: 1, ...fields },
      { type: 'routine.activate', requestId: 'phone-routine-activate', routineId, expectedRevision: 1 },
      { type: 'routine.delete', requestId: 'phone-routine-delete', routineId },
      { type: 'routine.resume', requestId: 'phone-routine-confirm', routineId, confirmBlocker: 'call:res_1' },
    ]) {
      const refused = await f.call('/m/commands', command, f.auth);
      assert.deepEqual([refused.status, (refused.body as { code?: string }).code], [403, 'command_refused'], command.type);
    }
    assert.equal(seen()?.revision, 1, 'nothing changed from the phone');
    const activated = f.store.dispatch({ type: 'routine.activate', requestId: 'pc-routine-activate', routineId, expectedRevision: 1 });
    assert.equal(activated.ok, true);
    assert.deepEqual(phoneRoutineActions({ state: 'active' }), ['pause']);
    const paused = MobileReplySchema.parse((await f.call('/m/commands', { type: 'routine.pause', requestId: 'phone-routine-pause', routineId }, f.auth)).body);
    assert.equal(paused.ok && paused.view.routines?.find(r => r.id === routineId)?.state, 'paused');
    assert.deepEqual(phoneRoutineActions({ state: 'paused' }), ['resume']);
    const resumed = MobileReplySchema.parse((await f.call('/m/commands', { type: 'routine.resume', requestId: 'phone-routine-resume', routineId }, f.auth)).body);
    assert.equal(resumed.ok && resumed.view.routines?.find(r => r.id === routineId)?.state, 'active');
    f.devices.revoke(f.credential.deviceId);
    assert.equal((await f.call('/m/commands', { type: 'routine.pause', requestId: 'phone-routine-pause-2', routineId }, f.auth)).status, 401);
    assert.equal(seen()?.state, 'active', 'a revoked phone paused nothing');
  } finally { await f.close(); }
});

test('the server refuses by itself every command reserved to the PC, without any effect, and never treats another command as reserved', async () => {
  const f = await fixture();
  try {
    await f.pair();
    const say = { type: 'message.say', botId: 'nova', text: 'Bonjour', attachments: [] };
    const send = { ...say, type: 'message.send' };
    const schedule = { text: 'Point du matin', time: '08:30', weekdays: [1], zone: 'UTC', endsOn: '2027-01-15', cap: 5 };
    const scope = { text: 'Trier', fields: ['title'], perDay: 5 };
    const expected = f.store.view().bots.find(bot => bot.id === 'pixel')?.deletion;
    const reserved = [
      { ...say, desktopMode: true }, { ...say, dictated: true }, { ...send, source: { workId: 'w_1', versionId: 'v_1' } },
      { type: 'bot.select', botId: 'nova' }, { type: 'storage.purge' },
      { type: 'routine.create', botId: 'nova', ...schedule }, { type: 'routine.update', routineId: 'r_1', expectedRevision: 1, ...schedule },
      { type: 'routine.activate', routineId: 'r_1', expectedRevision: 1 }, { type: 'routine.resume', routineId: 'r_1', confirmBlocker: 'call:res_1' }, { type: 'routine.delete', routineId: 'r_1' },
      { type: 'checkin.activate', expectedRevision: 1 }, { type: 'checkin.resume', expectedRevision: 1 },
      { type: 'subscription.create', botId: 'nova', accountId: 'ca_1', triggerId: 'ti_1', triggerSlug: 'GITHUB_ISSUE_ADDED_EVENT', ...scope },
      { type: 'subscription.update', subscriptionId: 's_1', expectedRevision: 1, ...scope }, { type: 'subscription.activate', subscriptionId: 's_1', expectedRevision: 1 },
      { type: 'subscription.resume', subscriptionId: 's_1', expectedRevision: 1 }, { type: 'subscription.revoke', subscriptionId: 's_1' },
      { type: 'profile.update', name: 'Marin' }, { type: 'preferences.update', autoVisuals: false },
    ];
    const open = [
      say, { ...say, reviewerBotId: 'atlas' }, send, { ...send, document: { reviewerBotId: null } },
      { type: 'task.intent', taskId: 't_1', intent: { kind: 'cancel' } }, { type: 'task.continue', taskId: 't_1' }, { type: 'task.edit', taskId: 't_1', baseVersionId: null, title: 'Titre', body: 'Corps' },
      { type: 'doc.adopt', proposalId: 'p_1', seenVersionId: null, seenRevision: 1 }, { type: 'doc.dismiss', proposalId: 'p_1' },
      { type: 'work.cancel', workId: 'w_1' }, { type: 'work.retry', workId: 'w_1' }, { type: 'work.accept', workId: 'w_1' },
      { type: 'version.edit', workId: 'w_1', baseVersionId: 'v_1', title: 'Titre', body: 'Corps' }, { type: 'version.restore', workId: 'w_1', versionId: 'v_1' },
      { type: 'publication.propose', workId: 'w_1', versionId: 'v_1', destination: 'carnet' }, { type: 'publication.reject', proposalId: 'p_1' },
      { type: 'publication.approve', proposalId: 'p_1', action: 'publish', destination: 'carnet', versionId: 'v_1', payloadSha256: 'a'.repeat(64) },
      { type: 'bot.create', name: 'Iris', title: '', shape: 'rond', color: '#112233' }, { type: 'bot.update', botId: 'nova', title: 'Recherche' },
      { type: 'bot.configure', botId: 'nova', model: null, effort: null, speed: 'standard' }, { type: 'bot.delete', botId: 'pixel', confirmName: 'Autre', expected },
      { type: 'thread.create', botId: 'nova' }, { type: 'thread.rename', threadId: 'nova', title: 'Autre' }, { type: 'thread.archive', threadId: 'nova', archived: true },
      { type: 'memory.create', botId: 'nova', text: 'Un mot' }, { type: 'memory.update', botId: 'nova', memoryId: 'm_1', text: 'Un mot' }, { type: 'memory.delete', botId: 'nova', memoryId: 'm_1' },
      { type: 'routine.pause', routineId: 'r_1' }, { type: 'routine.resume', routineId: 'r_1' }, { type: 'checkin.pause' }, { type: 'subscription.pause', subscriptionId: 's_1' },
    ];
    assert.deepEqual([...new Set([...reserved, ...open].map(command => command.type))].sort(), CommandSchema.options.map(option => option.shape.type.value).sort(), 'every command type is sampled');
    const before = f.store.view();
    for (const [i, sample] of reserved.entries()) {
      const command = CommandSchema.parse({ ...sample, requestId: `phone-reserved-${i}` });
      const reply = await f.call('/m/commands', command, f.auth);
      assert.deepEqual([reply.status, reply.body], [403, { ok: false, code: 'command_refused', message: phoneRefusal(command) }], JSON.stringify(sample));
    }
    assert.deepEqual(f.store.view(), before, 'a refused command changes nothing');
    for (const [i, sample] of open.entries()) {
      const command = CommandSchema.parse({ ...sample, requestId: `phone-open-${i}` });
      assert.equal(phoneRefusal(command), null, JSON.stringify(sample));
      assert.notEqual((await f.call('/m/commands', command, f.auth)).status, 403, JSON.stringify(sample));
    }
    assert(f.store.rev > before.rev, 'the open commands reach the store');
  } finally { await f.close(); }
});

test('a paired phone sees subscriptions without their instruction and may only pause one; a revoked phone pauses nothing', async () => {
  const f = await fixture(undefined, { transport: 'projet-essai' });
  try {
    await f.pair();
    f.store.tools.observeAccount({ id: 'ca_1', toolkit: 'github', alias: 'Compte travail', status: 'ACTIVE' });
    const created = f.store.dispatch({ type: 'subscription.create', requestId: 'pc-sub-1', botId: 'nova', accountId: 'ca_1', triggerId: 'ti_1', triggerSlug: 'GITHUB_ISSUE_ADDED_EVENT', text: 'Consigne privée', fields: ['title'], perDay: 20 });
    assert(created.ok && created.result.kind === 'subscription');
    const subscriptionId = created.result.subscriptionId;
    const seen = () => f.store.view().events.subscriptions.find(sub => sub.id === subscriptionId);
    const viewed = await f.call('/m/view', undefined, f.auth);
    assert.equal(MobileSnapshotSchema.parse(viewed.body).events?.subscriptions[0]?.state, 'inactive');
    assert.doesNotMatch(JSON.stringify((viewed.body as { events?: unknown }).events), /Consigne privée|"fields"|ti_1/, 'the phone never receives the instruction, fields or trigger id');
    const scope = { text: 'Autre', fields: [], perDay: 5 };
    for (const command of [
      { type: 'subscription.create', requestId: 'phone-sub-create', botId: 'nova', accountId: 'ca_1', triggerId: 'ti_2', triggerSlug: 'GITHUB_ISSUE_ADDED_EVENT', ...scope },
      { type: 'subscription.update', requestId: 'phone-sub-update', subscriptionId, expectedRevision: 1, ...scope },
      { type: 'subscription.activate', requestId: 'phone-sub-activate', subscriptionId, expectedRevision: 1 },
      { type: 'subscription.resume', requestId: 'phone-sub-resume', subscriptionId, expectedRevision: 1 },
      { type: 'subscription.revoke', requestId: 'phone-sub-revoke', subscriptionId },
    ]) {
      const refused = await f.call('/m/commands', command, f.auth);
      assert.deepEqual([refused.status, (refused.body as { code?: string }).code], [403, 'command_refused'], command.type);
    }
    const extra = await f.call('/m/commands', { type: 'subscription.pause', requestId: 'phone-sub-extra', subscriptionId, state: 'active' }, f.auth);
    assert.equal(extra.status, 422, 'an extra field is refused');
    assert.deepEqual([seen()?.revision, seen()?.state], [1, 'inactive'], 'nothing changed from the phone');
    assert(f.store.dispatch({ type: 'subscription.activate', requestId: 'pc-sub-activate', subscriptionId, expectedRevision: 1 }).ok);
    assert.deepEqual(phoneSubscriptionActions({ state: 'active' }), ['pause']);
    const paused = MobileReplySchema.parse((await f.call('/m/commands', { type: 'subscription.pause', requestId: 'phone-sub-pause', subscriptionId }, f.auth)).body);
    assert.equal(paused.ok && paused.view.events?.subscriptions.find(sub => sub.id === subscriptionId)?.state, 'paused');
    assert(f.store.dispatch({ type: 'subscription.resume', requestId: 'pc-sub-resume', subscriptionId, expectedRevision: 3 }).ok);
    f.devices.revoke(f.credential.deviceId);
    assert.equal((await f.call('/m/commands', { type: 'subscription.pause', requestId: 'phone-sub-pause-2', subscriptionId }, f.auth)).status, 401);
    assert.equal(seen()?.state, 'active', 'a revoked phone paused nothing');
  } finally { await f.close(); }
});
