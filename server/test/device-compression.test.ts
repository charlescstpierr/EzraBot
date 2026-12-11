import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { createDeviceHandler } from '../src/device-http.js';
import { openDevices } from '../src/devices.js';
import { loadMascots } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import type { EngineStatus } from '../src/protocol.js';
import { openStore } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { mkdtempSync } from './fixtures/temp.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const READY: EngineStatus = { state: 'ready', account: 'chatgpt', models: [{ id: 'test', displayName: 'Test', isDefault: true, efforts: ['low'], defaultEffort: 'low', speeds: [] }] };
const ALLOWED_ORIGIN = 'http://localhost:8081';

type Reply = { status: number; headers: IncomingHttpHeaders; body: Buffer };

/** The device handler as the TLS server runs it, here over plain HTTP so the test reads the raw bytes on the wire. */
async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'mino-device-coding-'));
  const store = openStore({ path: join(dir, 'app.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
  const engine: Engine = { status: () => READY, catalog: async () => READY, close: async () => {}, onUsage: () => () => {}, run: () => new Promise(() => {}) };
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const server: Server = createServer();
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const host = `127.0.0.1:${address.port}`;
  const publicUrl = `https://${host}`;
  const spaceId = store.view().spaceId;
  const devices = openDevices({ path: join(dir, 'devices.sqlite'), spaceId, publicUrl });
  server.on('request', createDeviceHandler({ store, worker, engine, devices, publicUrl, allowedOrigins: [ALLOWED_ORIGIN] }));
  const grant = devices.createGrant();
  const credential = { deviceId: randomUUID(), deviceName: 'Téléphone', deviceToken: randomBytes(32).toString('hex') };
  devices.approve(grant.pairingId, credential.deviceId, devices.claim({ pairingId: grant.pairingId, secret: grant.secret, ...credential }).confirmCode);
  const auth = { authorization: `Bearer ${credential.deviceToken}`, 'x-mino-space': spaceId };
  function call(path: string, headers: Record<string, string> = {}, body?: unknown): Promise<Reply> {
    return new Promise((done, fail) => {
      const req = request({ host: '127.0.0.1', port: address && typeof address === 'object' ? address.port : 0, path, method: body === undefined ? 'GET' : 'POST',
        headers: { host, ...auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', fail);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  return {
    store, call,
    async stop() {
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
      await worker.close();
      store.close();
      devices.close();
    },
  };
}

const json = (body: Buffer): unknown => JSON.parse(body.toString('utf8'));

test('the phone snapshot is gzip or brotli when the client accepts it, and the same JSON once decoded', async () => {
  const app = await start();
  try {
    const plain = await app.call('/m/view');
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(plain.headers.vary, 'Accept-Encoding');
    assert.ok(plain.body.length > 1024);

    const gzip = await app.call('/m/view', { 'accept-encoding': 'gzip' });
    assert.equal(gzip.status, 200);
    assert.equal(gzip.headers['content-encoding'], 'gzip');
    assert.equal(gzip.headers.vary, 'Accept-Encoding');
    assert.equal(gzip.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(gzip.headers['cache-control'], 'no-store');
    assert.ok(gzip.body.length < plain.body.length / 2);
    assert.deepEqual(json(gunzipSync(gzip.body)), json(plain.body));

    const brotli = await app.call('/m/view', { 'accept-encoding': 'gzip, deflate, br' });
    assert.equal(brotli.headers['content-encoding'], 'br');
    assert.deepEqual(json(brotliDecompressSync(brotli.body)), json(plain.body));

    assert.equal((await app.call('/m/view', { 'accept-encoding': '*' })).headers['content-encoding'], 'br');
    assert.equal((await app.call('/m/view', { 'accept-encoding': 'br;q=0, gzip;q=0.5' })).headers['content-encoding'], 'gzip');
    for (const refused of ['identity', 'gzip;q=0', 'deflate', '*;q=0']) {
      const reply = await app.call('/m/view', { 'accept-encoding': refused });
      assert.equal(reply.headers['content-encoding'], undefined, refused);
      assert.deepEqual(json(reply.body), json(plain.body));
    }
  } finally {
    await app.stop();
  }
});

test('a command echo is compressed too, a CORS reply keeps Origin in Vary, and a small error stays plain', async () => {
  const app = await start();
  try {
    const botId = app.store.view().bots[0]!.id;
    const echo = await app.call('/m/commands', { 'accept-encoding': 'gzip' }, { type: 'thread.create', requestId: 'thread-compressed-echo', botId, title: 'Fil' });
    assert.equal(echo.status, 200);
    assert.equal(echo.headers['content-encoding'], 'gzip');
    const decoded = json(gunzipSync(echo.body)) as { ok: boolean; view: { rev: number } };
    assert.equal(decoded.ok, true);
    assert.equal(decoded.view.rev, app.store.rev);

    const cors = await app.call('/m/view', { origin: ALLOWED_ORIGIN, 'accept-encoding': 'gzip' });
    assert.equal(cors.headers['access-control-allow-origin'], ALLOWED_ORIGIN);
    assert.equal(cors.headers.vary, 'Origin, Accept-Encoding');

    const missing = await app.call('/m/not-a-route', { 'accept-encoding': 'gzip' });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers['content-encoding'], undefined);
    assert.deepEqual(json(missing.body), { ok: false, code: 'not_found', message: 'Introuvable.' });
  } finally {
    await app.stop();
  }
});
