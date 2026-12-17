import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createBrowserStatic } from '../src/browser-static.js';
import { createDeviceServer } from '../src/device-http.js';
import { openDevices } from '../src/devices.js';
import { loadMascots } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { MobileReplySchema, MobileSnapshotSchema, PairStatusSchema } from '../src/mobile-protocol.js';
import { openStore } from '../src/store.js';
import { createBrowserAdmission } from '../src/web-admission.js';
import { createWorker } from '../src/worker.js';
import { assertClientRead, assertSameSpace, readAsClient, readerOf } from './fixtures/client-reads.js';
import { pcSession, sessionFetch as fetch } from './fixtures/pc-session.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const sessionSchema = z.strictObject({ state: z.enum(['pending', 'active']), session: z.strictObject({ kind: z.literal('cookie'), url: z.url(), spaceId: z.string(), deviceId: z.uuid() }), confirmCode: z.string().regex(/^\d{6}$/), expiresAt: z.string() });
async function freePort() {
  const server = createServer();
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  await new Promise<void>(done => server.close(() => done()));
  if (!address || typeof address === 'string') throw new Error('Missing port');
  return address.port;
}
async function closeServer(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
}
type Reply = { status: number; text: string; headers: IncomingHttpHeaders; body: unknown };
/** What `web/device-admin.ts` reads from `GET /api/devices`, already checked by its schema in `readAsClient`. */
type DeviceList = {
  url: string;
  browserEnabled: boolean;
  browserWindowExpiresAt: string | null;
  devices: { id: string; name: string; pairingId: string; confirmCode: string; state: string }[];
};
function cookieFrom(reply: Reply): string {
  const cookie = reply.headers['set-cookie']?.[0]?.split(';')[0];
  assert.ok(cookie);
  return cookie;
}
/** `safari: false` starts both servers without Safari access, as when it is not configured. */
async function fixture(options: { safari?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mino-browser-'));
  const staticDir = join(dir, 'client');
  mkdirSync(join(staticDir, '_expo/static/js/web'), { recursive: true });
  mkdirSync(join(staticDir, '_expo/static/js/ios'), { recursive: true });
  mkdirSync(join(staticDir, 'assets/icons'), { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><style>body{margin:0}</style><div id="root"></div><script src="/_expo/static/js/web/index-test.js" defer></script>');
  writeFileSync(join(staticDir, '_expo/static/js/web/index-test.js'), 'document.title="Mino";');
  writeFileSync(join(staticDir, '_expo/static/js/ios/index-test.hbc'), 'native-private');
  writeFileSync(join(staticDir, '_expo/static/js/web/index-test.js.map'), 'source-private');
  writeFileSync(join(staticDir, 'metadata.json'), 'metadata-private');
  writeFileSync(join(staticDir, 'favicon.ico'), 'icon');
  writeFileSync(join(staticDir, 'assets/icons/mino.png'), 'png');
  writeFileSync(join(staticDir, 'assets/metadata.json'), 'asset-private');
  writeFileSync(join(staticDir, 'device-admin.js'), 'admin-private');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { stdio: 'ignore' });
  const cert = readFileSync(join(dir, 'cert.pem'), 'utf8');
  const key = readFileSync(join(dir, 'key.pem'), 'utf8');
  const devicePort = await freePort();
  let localPort = await freePort();
  while (localPort === devicePort) localPort = await freePort();
  const url = `https://127.0.0.1:${devicePort}`;
  const localUrl = `http://127.0.0.1:${localPort}`;
  let now = Date.now();
  const store = openStore({ path: join(dir, 'app.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
  const spaceId = store.view().spaceId;
  const engine: Engine = {
    status: () => ({ state: 'unavailable', message: 'Test sans modèle' }), catalog: async () => engine.status(),
    close: async () => {}, onUsage: () => () => {}, run: async () => { throw new Error('No model calls in browser access tests'); },
  };
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const devicePath = join(dir, 'devices.sqlite');
  let devices = openDevices({ path: devicePath, spaceId: store.view().spaceId, publicUrl: url, now: () => now });
  let admission = createBrowserAdmission(devices, () => now);
  const safari = () => (options.safari === false ? {} : { browserAdmission: admission });
  const servers = () => ({
    server: createDeviceServer({
      store, engine, worker, devices, publicUrl: url, cert, key, browserClientDir: staticDir, ...safari(), longPollMs: 1000,
      allowedOrigins: ['https://allowed.invalid'],
    }),
    local: createHttpServer({ sessions: pcSession(localPort).sessions, store, engine, worker, devices, port: localPort, root, csrfToken: 'browser-csrf', ...safari() }),
  });
  let { server, local } = servers();
  async function listen() {
    await Promise.all([new Promise<void>(done => server.listen(devicePort, '127.0.0.1', done)), new Promise<void>(done => local.listen(localPort, '127.0.0.1', done))]);
  }
  await listen();
  /** The device of each Safari cookie, from the claim that set it. */
  const deviceOf = new Map<string, string>();
  function call(path: string, body?: unknown, headers: Record<string, string | string[]> = {}): Promise<Reply> {
    // Safari's transport (`mobile/src/network.ts`) adds `X-Mino-Space`; its admission client (`browser.ts`) does not.
    const transport = 'x-mino-web' in headers && !('x-mino-space' in headers) && !path.startsWith('/m/browser/');
    const typed = body === undefined ? {} : { 'content-type': 'application/json' };
    const method = body === undefined ? 'GET' : 'POST';
    // A browser leaves `Origin` out of a same-origin GET.
    const { origin, ...rest } = headers;
    const kept = method === 'GET' && origin === url ? rest : headers;
    const sent = { ...typed, ...(transport ? { 'x-mino-space': spaceId } : {}), ...kept };
    return new Promise((resolve, reject) => {
      const target = { hostname: '127.0.0.1', port: devicePort, path, ca: cert, servername: 'localhost' };
      const req = request({ ...target, method, headers: sent, timeout: 3000 }, res => {
        let text = '';
        res.on('data', chunk => { text += String(chunk); });
        res.on('end', () => {
          let data: unknown = text;
          try { data = JSON.parse(text); } catch {}
          // Each successful JSON answer is read as Safari reads it (`fixtures/client-reads.ts`).
          try {
            if (data !== text) assertClientRead(body === undefined ? 'GET' : 'POST', path, res.statusCode ?? 0, data);
            // Like `checked` in `mobile/src/browser.ts`: Safari refuses a session whose address is not this PC's.
            const sessionUrl = (data as { session?: { url?: unknown } } | null)?.session?.url;
            if (path.startsWith('/m/browser/') && typeof sessionUrl === 'string') assert.equal(new URL(sessionUrl).href, new URL(url).href);
            // The session and the status keep the space of this PC and the device that the cookie claimed: `runRefresh`
            // (`controller.ts`) drops a status that names another one, and `readSecret` (`browser.ts`) clears the data
            // of the old space when the session changes.
            type Identity = { deviceId: string; spaceId: string };
            const ok = (res.statusCode ?? 0) < 300;
            const named = !ok ? undefined : path === '/m/pair/status' ? data as Identity
              : path.startsWith('/m/browser/') ? (data as { session?: Identity }).session : undefined;
            if (named) {
              assert.equal(named.spaceId, spaceId, `${path}: the session names the space of this PC`);
              const sent = typeof headers.cookie === 'string' ? headers.cookie : '';
              const set = res.headers['set-cookie']?.[0]?.split(';')[0];
              if (path === '/m/browser/claim') deviceOf.set(set ?? sent, named.deviceId);
              else if (deviceOf.has(sent)) assert.equal(named.deviceId, deviceOf.get(sent), `${path}: Safari keeps its device`);
            }
            // Like `apply` in `mobile/src/controller.ts`: a view of another space ends the pairing.
            assertSameSpace(path, data, spaceId);
          } catch (error) {
            reject(error);
            return;
          }
          resolve({ status: res.statusCode ?? 0, text, body: data, headers: res.headers });
        });
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('Browser request timed out')));
      if (body !== undefined) req.write(JSON.stringify(body));
      req.end();
    });
  }
  /** The headers of the Safari client (`mobile/src/browser.ts`, `network.ts`): `Content-Type` goes with a GET too. */
  const web = (cookie?: string) => ({
    'x-mino-web': '1', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: url, ...(cookie ? { cookie } : {}),
  });
  /** A POST of the devices page; its successful JSON answer is read as the page reads it (`fixtures/client-reads.ts`). */
  async function admin(path: string, body: unknown = {}, extra: Record<string, string> = {}) {
    const headers = { 'content-type': 'application/json', origin: localUrl, 'x-mino-csrf': 'browser-csrf', ...extra };
    return readAsClient('POST', path, await fetch(localUrl + path, { method: 'POST', headers, body: JSON.stringify(body) }));
  }
  /**
   * `GET /api/devices` as `web/device-admin.ts` sends it, with no extra header:
   * `browserEnabled` turns the Safari button of the devices page on or off.
   */
  async function list(): Promise<DeviceList> {
    assert.ok(readerOf('GET', '/api/devices'), 'the list is read with the schema of the devices page');
    const res = await readAsClient('GET', '/api/devices', await fetch(localUrl + '/api/devices'));
    assert.equal(res.status, 200);
    const listed = await res.json() as DeviceList;
    // The Safari QR and link of the page lead to this address, with or without devices in the list.
    assert.equal(listed.url, url, 'the Safari QR and link of the page lead to this PC');
    return listed;
  }
  async function claim() {
    assert.equal((await admin('/api/devices/browser-window')).status, 200);
    const reply = await call('/m/browser/claim', { deviceName: '  Safari de test  ' }, web());
    assert.equal(reply.status, 200);
    return { reply, cookie: cookieFrom(reply), session: sessionSchema.parse(reply.body) };
  }
  function approve(deviceId: string) {
    const device = devices.list().find(device => device.id === deviceId);
    assert.ok(device);
    devices.approve(device.pairingId, device.id, device.confirmCode);
  }
  return { dir, staticDir, call, web, admin, list, claim, approve, url, localUrl, store,
    get devices() { return devices; }, get admission() { return admission; },
    advance(ms: number) { now += ms; },
    async restart() {
      await Promise.all([closeServer(server), closeServer(local)]);
      devices.close();
      devices = openDevices({ path: devicePath, spaceId: store.view().spaceId, publicUrl: url, now: () => now });
      admission = createBrowserAdmission(devices, () => now);
      ({ server, local } = servers());
      await listen();
    },
    async close() { await Promise.all([closeServer(server), closeServer(local)]); await worker.close(); store.close(); devices.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('Safari admission is PC gated, single use, cookie only and retryable before and after approval', async () => {
  const f = await fixture();
  try {
    assert.deepEqual((await f.call('/m/browser/session', undefined, f.web())).body, { state: 'unpaired' });
    const closed = await f.call('/m/browser/claim', { deviceName: 'Safari' }, f.web());
    assert.deepEqual([closed.status, (closed.body as { code?: unknown }).code], [403, 'browser_window_closed']);
    assert.equal((await f.admin('/api/devices/browser-window', {}, { origin: 'https://foreign.invalid' })).status, 403);
    assert.equal((await f.admin('/api/devices/browser-window', {}, { 'x-mino-csrf': 'wrong' })).status, 403);
    const opened = await f.admin('/api/devices/browser-window');
    assert.equal(opened.status, 200);
    // The page counts down to this date, then removes the Safari QR (`device-admin.ts:63`, `:87`).
    const safariWindow = z.object({ expiresAt: z.string() }).parse(await opened.json());
    assert.equal((await f.list()).browserWindowExpiresAt, safariWindow.expiresAt, 'the list and the window give the same end');
    // Safari shows this message: `devices.claim` checks the name too, but answers with another one.
    const nameRefusal = [422, 'invalid_pairing', 'Donne un nom à cet appareil, entre 1 et 50 caractères.'];
    for (const deviceName of ['', '   ', 'x'.repeat(51)]) {
      const refused = await f.call('/m/browser/claim', { deviceName }, f.web());
      const body = refused.body as { code?: unknown; message?: unknown };
      assert.deepEqual([refused.status, body.code, body.message], nameRefusal, JSON.stringify(deviceName));
    }
    assert.notEqual(f.admission.expiresAt(), null);
    const { reply, cookie, session } = await f.claim();
    assert.equal(session.state, 'pending');
    // The claim closes the window: the page removes its Safari QR when the list gives no end (`device-admin.ts:25`).
    assert.equal((await f.list()).browserWindowExpiresAt, null, 'the page removes the used Safari QR');
    // While it waits, Safari reads its status and shows its code (`runRefresh` in `mobile/src/controller.ts`).
    const waiting = PairStatusSchema.parse((await f.call('/m/pair/status', undefined, f.web(cookie))).body);
    assert.deepEqual([waiting.state, waiting.confirmCode], ['pending', session.confirmCode], 'Safari shows the code to confirm');
    assert.equal(f.devices.list()[0]?.name, 'Safari de test');
    const set = reply.headers['set-cookie']?.[0] ?? '';
    for (const flag of ['__Host-mino-device=', 'Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=']) assert.ok(set.includes(flag));
    assert.ok(!set.includes('Domain='));
    const initialAge = Number(/Max-Age=(\d+)/.exec(set)?.[1]);
    assert.ok(initialAge >= 29 * 86_400 && initialAge <= 30 * 86_400);
    const token = cookie.slice(cookie.indexOf('=') + 1);
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.equal(reply.text.includes(token), false);
    assert.equal(reply.text.includes('pairingId'), false);
    assert.equal((await f.call('/m/browser/claim', { deviceName: 'Other Safari' }, f.web())).status, 403);
    const retry = await f.call('/m/browser/claim', { deviceName: 'Safari' }, f.web(cookie));
    assert.deepEqual(retry.body, reply.body);
    assert.equal(f.devices.list().length, 1);
    for (const path of ['/m/view', '/m/catalog']) {
      const pending = await f.call(path, undefined, f.web(cookie));
      assert.equal(pending.status, 403);
      assert.ok(!pending.text.includes('spaceId'));
    }
    const invalidApproval = await f.admin('/api/devices/approve', { pairingId: f.devices.list()[0]?.pairingId, deviceId: session.session.deviceId, confirmCode: session.confirmCode === '000000' ? '000001' : '000000' });
    assert.deepEqual([invalidApproval.status, ((await invalidApproval.json()) as { code?: unknown }).code], [409, 'pairing_stale']);
    // The page shows the code and the button only for a `pending` device, then approves with what it read.
    const listed = (await f.list()).devices.find(device => device.id === session.session.deviceId);
    assert.ok(listed);
    assert.equal(listed.state, 'pending', 'the page shows the confirm button');
    assert.equal(listed.confirmCode, session.confirmCode, 'the page shows the code that Safari shows');
    const approval = { pairingId: listed.pairingId, deviceId: listed.id, confirmCode: listed.confirmCode };
    assert.equal((await f.admin('/api/devices/approve', approval)).status, 200);
    const after = await f.list();
    assert.equal(after.devices.find(device => device.id === listed.id)?.state, 'active', 'the page shows the remove button');
    const status = await f.call('/m/pair/status', undefined, f.web(cookie));
    // `runRefresh` in `mobile/src/controller.ts` drops a pairing whose status names another device or space.
    const paired = PairStatusSchema.parse(status.body);
    assert.deepEqual([paired.state, paired.deviceId, paired.spaceId], ['active', session.session.deviceId, session.session.spaceId]);
    assert.ok(Number(/Max-Age=(\d+)/.exec(status.headers['set-cookie']?.[0] ?? '')?.[1]) > 29 * 24 * 60 * 60);
    assert.equal(MobileSnapshotSchema.parse((await f.call('/m/view', undefined, f.web(cookie))).body).spaceId, f.store.view().spaceId);
    assert.equal(sessionSchema.parse((await f.call('/m/browser/session', undefined, f.web(cookie))).body).state, 'active');
    const bytes = readFileSync(join(f.dir, 'devices.sqlite'));
    assert.equal(bytes.includes(Buffer.from(token)), false);
    assert.equal((await f.call('/m/commands', { type: 'storage.purge', requestId: 'browser-purge-1' }, f.web(cookie))).status, 403);
    assert.equal((await f.call('/m/commands', { type: 'bot.select', requestId: 'browser-select-1', botId: 'mino' }, f.web(cookie))).status, 403);
  } finally { await f.close(); }
});

test('Safari sends commands as its transport does, and reads an accepted command and a refusal with its view', async () => {
  const f = await fixture();
  try {
    const { cookie, session } = await f.claim();
    f.approve(session.session.deviceId);
    // `call` sends the headers of `network.ts` and reads each reply as it does: `MobileReplySchema`, then the space.
    const create = { type: 'memory.create', requestId: 'safari-memory-1', botId: 'nova', text: 'Safari retient ceci.' };
    const accepted = await f.call('/m/commands', create, f.web(cookie));
    assert.equal(accepted.status, 200);
    assert.equal(MobileReplySchema.parse(accepted.body).ok, true);
    const cancel = { type: 'work.cancel', requestId: 'safari-cancel-1', workId: 'travail-absent' };
    const refused = await f.call('/m/commands', cancel, f.web(cookie));
    assert.equal(refused.status, 409);
    const refusal = MobileReplySchema.parse(refused.body);
    assert.ok(!refusal.ok && refusal.view, 'Safari marks the command refused and applies the view of the refusal');
    // A session code (`space_mismatch`…) would end the pairing instead (`createTransport` in `network.ts`).
    assert.equal(refusal.code, 'not_found');
  } finally { await f.close(); }
});

test('a Safari claim keeps its refusal code when Safari access is off or the device list is full', async () => {
  const code = (reply: Reply) => [reply.status, z.object({ code: z.string() }).parse(reply.body).code];
  const off = await fixture({ safari: false });
  try {
    assert.deepEqual(code(await off.call('/m/browser/claim', { deviceName: 'Safari' }, off.web())), [503, 'browser_unavailable']);
    assert.equal((await off.admin('/api/devices/browser-window')).status, 503, 'the devices page cannot open a Safari window');
    assert.equal((await off.list()).browserEnabled, false, 'the devices page turns its Safari button off');
  } finally { await off.close(); }
  const f = await fixture();
  try {
    assert.equal((await f.list()).browserEnabled, true, 'a fresh install turns the Safari button on');
    for (let n = 0; n < 16; n++) {
      const grant = f.devices.createGrant();
      const deviceToken = randomBytes(32).toString('hex');
      f.devices.claim({ pairingId: grant.pairingId, secret: grant.secret, deviceId: randomUUID(), deviceName: `Téléphone ${n}`, deviceToken });
    }
    assert.equal((await f.list()).browserEnabled, true, 'the devices page turns its Safari button on');
    assert.equal((await f.admin('/api/devices/browser-window')).status, 200);
    assert.deepEqual(code(await f.call('/m/browser/claim', { deviceName: 'Safari' }, f.web())), [409, 'device_limit']);
  } finally { await f.close(); }
});

test('a Safari claim answers 429 rate_limit after thirty claims from one address', async () => {
  const code = (reply: Reply) => [reply.status, z.object({ code: z.string() }).parse(reply.body).code];
  const f = await fixture();
  try {
    for (let n = 0; n < 30; n++) assert.deepEqual(code(await f.call('/m/browser/claim', { deviceName: '' }, f.web())), [422, 'invalid_pairing']);
    assert.deepEqual(code(await f.call('/m/browser/claim', { deviceName: '' }, f.web())), [429, 'rate_limit']);
  } finally { await f.close(); }
});

test('Safari sessions survive reload and DB reopen, while restart closes the admission window', async () => {
  const f = await fixture();
  try {
    const { cookie, session } = await f.claim();
    f.approve(session.session.deviceId);
    const active = await f.call('/m/browser/session', undefined, f.web(cookie));
    assert.equal(sessionSchema.parse(active.body).state, 'active');
    await f.admin('/api/devices/browser-window');
    await f.restart();
    assert.equal(sessionSchema.parse((await f.call('/m/browser/session', undefined, f.web(cookie))).body).state, 'active');
    assert.equal((await f.call('/m/browser/claim', { deviceName: 'New Safari' }, f.web())).status, 403);
    const snapshot = MobileSnapshotSchema.parse((await f.call('/m/view', undefined, f.web(cookie))).body);
    const poll = f.call(`/m/view?after=${snapshot.rev}`, undefined, f.web(cookie));
    await new Promise(done => setTimeout(done, 40));
    f.devices.revoke(session.session.deviceId);
    assert.equal((await poll).status, 401);
    const revoked = await f.call('/m/browser/session', undefined, f.web(cookie));
    assert.deepEqual(revoked.body, { state: 'unpaired' });
    assert.ok((revoked.headers['set-cookie']?.[0] ?? '').includes('Max-Age=0'));
    await f.restart();
    assert.deepEqual((await f.call('/m/browser/session', undefined, f.web(cookie))).body, { state: 'unpaired' });
  } finally { await f.close(); }
});

test('Safari window expiry, stale cookies and logout do not require a fresh grant', async () => {
  const f = await fixture();
  try {
    await f.admin('/api/devices/browser-window'); f.advance(120_001);
    const late = await f.call('/m/browser/claim', { deviceName: 'Late' }, f.web());
    const lateCode = (late.body as { code?: unknown }).code;
    assert.deepEqual([late.status, lateCode], [403, 'browser_window_closed'], 'an expired window refuses with the same code');
    const first = await f.claim();
    f.advance(300_001);
    const expired = await f.call('/m/browser/session', undefined, f.web(first.cookie));
    assert.deepEqual(expired.body, { state: 'unpaired' });
    assert.ok((expired.headers['set-cookie']?.[0] ?? '').includes('Max-Age=0'));
    const invalid = await f.call('/m/browser/session', undefined, f.web('__Host-mino-device=bad'));
    assert.deepEqual(invalid.body, { state: 'unpaired' });
    assert.ok((invalid.headers['set-cookie']?.[0] ?? '').includes('Max-Age=0'));
    const second = await f.claim(); f.approve(second.session.session.deviceId);
    const logout = await f.call('/m/browser/logout', {}, f.web(second.cookie));
    assert.equal(logout.status, 200); assert.ok((logout.headers['set-cookie']?.[0] ?? '').includes('Max-Age=0'));
    assert.equal((await f.call('/m/view', undefined, f.web(second.cookie))).status, 401);
    await f.admin('/api/devices/browser-window');
    const retry = await f.call('/m/browser/claim', { deviceName: 'Nouvel accès' }, f.web(second.cookie));
    assert.equal(retry.status, 200);
    assert.notEqual(sessionSchema.parse(retry.body).session.deviceId, second.session.session.deviceId);
    assert.equal((await f.call('/m/browser/logout', {}, f.web(second.cookie))).status, 200);
    assert.equal((await f.call('/m/browser/logout', {}, f.web())).status, 200);
    assert.equal(f.devices.list().find(device => device.id === second.session.session.deviceId)?.state, 'revoked');
  } finally { await f.close(); }
});

test('Safari APIs reject cross site requests, absent headers, duplicate credentials and wrong Host', async () => {
  const f = await fixture();
  try {
    const { cookie, session } = await f.claim(); f.approve(session.session.deviceId);
    const auth = f.web(cookie);
    for (const origin of ['', 'null', 'https://foreign.invalid', 'https://allowed.invalid']) {
      assert.equal((await f.call('/m/browser/logout', {}, { ...auth, origin })).status, 403);
      assert.equal((await f.call('/m/commands', {}, { ...auth, origin })).status, 403);
    }
    const { origin: _origin, ...noOrigin } = auth;
    assert.equal((await f.call('/m/browser/claim', { deviceName: 'Safari' }, noOrigin)).status, 403);
    assert.equal((await f.call('/m/browser/logout', {}, noOrigin)).status, 403);
    for (const site of ['cross-site', 'same-site', 'none']) assert.equal((await f.call('/m/view', undefined, { ...auth, 'sec-fetch-site': site })).status, 403);
    const { 'x-mino-web': _header, ...noHeader } = auth;
    assert.equal((await f.call('/m/view', undefined, noHeader)).status, 403);
    assert.equal((await f.call('/m/browser/session', undefined, noHeader)).status, 403);
    assert.equal((await f.call('/m/view', undefined, { ...auth, authorization: `Bearer ${randomBytes(32).toString('hex')}` })).status, 400);
    assert.equal((await f.call('/m/view', undefined, { ...auth, cookie: `${cookie}; ${cookie}` })).status, 400);
    assert.equal((await f.call('/m/view', undefined, { ...auth, cookie: [cookie, cookie] })).status, 400);
    assert.equal((await f.call('/m/view', undefined, { authorization: ['Bearer invalid', 'Bearer duplicate'], 'x-mino-space': f.store.view().spaceId })).status, 400);
    assert.equal((await f.call('/m/view', undefined, { ...auth, host: 'foreign.invalid' })).status, 421);
    assert.equal((await f.call('/m/view', undefined, auth)).headers['access-control-allow-origin'], undefined);
    assert.equal((await fetch(f.localUrl + '/m/browser/session')).status, 404);
  } finally { await f.close(); }
});

test('the public Safari shell exposes only the web export and rejects traversal and symlinks', async () => {
  const f = await fixture();
  try {
    for (const path of ['/', '/index.html', '/favicon.ico', '/_expo/static/js/web/index-test.js', '/assets/icons/mino.png']) {
      const result = await f.call(path);
      assert.equal(result.status, 200, path);
      assert.equal(result.headers['set-cookie'], undefined);
      assert.ok(result.headers['content-security-policy']?.includes("script-src 'self'"));
      assert.ok(result.headers['content-security-policy']?.includes("frame-ancestors 'none'"));
      assert.ok(!result.text.includes(f.store.view().spaceId));
    }
    symlinkSync(join(f.dir, 'devices.sqlite'), join(f.staticDir, 'assets/leak.png'));
    symlinkSync(join(f.staticDir, 'assets/icons'), join(f.staticDir, 'assets/linked'));
    for (const path of ['/metadata.json', '/_expo/static/js/ios/index-test.hbc', '/_expo/static/js/web/index-test.js.map', '/device-admin.js', '/api/devices', '/api/view', '/devices', '/assets/metadata.json', '/devices.sqlite', '/assets/leak.png', '/assets/linked/mino.png', '/assets/../../devices.sqlite', '/assets/%2e%2e/%2e%2e/devices.sqlite', '/assets%2fleak.png', '/assets\\leak.png', '//index.html']) assert.equal((await f.call(path)).status, 404, path);
    const alias = join(f.dir, 'client-link'); symlinkSync(f.staticDir, alias);
    assert.throws(() => createBrowserStatic(alias));
  } finally { await f.close(); }
});

test('browser grants preserve pending native pairings and native bearer access', async () => {
  const f = await fixture();
  try {
    const native = f.devices.createGrant();
    const credential = { pairingId: native.pairingId, secret: native.secret, deviceId: randomUUID(), deviceName: 'Native', deviceToken: randomBytes(32).toString('hex') };
    const pending = f.devices.claim(credential);
    for (let i = 0; i < 4; i++) await f.claim();
    for (let i = 0; i < 4; i++) { f.advance(1); f.devices.createGrant(); }
    f.devices.approve(native.pairingId, credential.deviceId, pending.confirmCode);
    assert.equal((await f.call('/m/view', undefined, { authorization: `Bearer ${credential.deviceToken}`, 'x-mino-space': f.store.view().spaceId })).status, 200);
    assert.equal(readFileSync(join(f.dir, 'devices.sqlite')).includes(Buffer.from(native.secret)), false);
    assert.equal(readFileSync(join(f.dir, 'devices.sqlite')).includes(Buffer.from(credential.deviceToken)), false);
  } finally { await f.close(); }
});

test('later native grants cannot invalidate a Safari device waiting for PC confirmation', async () => {
  const f = await fixture();
  try {
    const { session } = await f.claim();
    for (let i = 0; i < 4; i++) { f.advance(1); f.devices.createGrant(); }
    assert.doesNotThrow(() => f.approve(session.session.deviceId));
  } finally { await f.close(); }
});

test('approval survives a sleeping browser while unapproved admission still expires after five minutes', async () => {
  const f = await fixture();
  try {
    const first = await f.claim();
    const age = Number(/Max-Age=(\d+)/.exec(first.reply.headers['set-cookie']?.[0] ?? '')?.[1]);
    assert.ok(age > 3600, 'cookie must survive a phone sleeping longer than five minutes');
    f.advance(4 * 60_000);
    f.approve(first.session.session.deviceId);
    f.advance(6 * 60_000);
    const resumed = await f.call('/m/browser/session', undefined, f.web(first.cookie));
    assert.equal(sessionSchema.parse(resumed.body).state, 'active');
    const expiresAt = sessionSchema.parse(resumed.body).expiresAt;
    f.advance(60_000);
    assert.equal(sessionSchema.parse((await f.call('/m/browser/session', undefined, f.web(first.cookie))).body).expiresAt, expiresAt);
    const second = await f.claim();
    f.advance(5 * 60_000 + 1);
    assert.deepEqual((await f.call('/m/browser/session', undefined, f.web(second.cookie))).body, { state: 'unpaired' });
    assert.equal((await f.call('/m/view', undefined, f.web(second.cookie))).status, 401);
  } finally { await f.close(); }
});
