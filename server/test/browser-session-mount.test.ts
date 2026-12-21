import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadMascots } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { createBrowserSessionRegistry, type BrowserSessionRegistry } from '../src/browser-session.js';
import type { EngineStatus } from '../src/protocol.js';
import { openStore } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { fakeSessionDriver, PUBLIC_LOOKUP } from './fixtures/fake-session-driver.js';
import { askFromRoom } from './fixtures/channel-fakes.js';
import { pcSession, sessionCookie, sessionFetch as fetch } from './fixtures/pc-session.js';

// The real `createHttpServer`, with the browser sessions mounted as `main.ts` mounts them, over a driver with no container.
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CSRF = 'b'.repeat(64);
const STATUS: EngineStatus = { state: 'unavailable', message: 'Désactivé pour le test.' };
const engine: Engine = { status: () => STATUS, catalog: async () => STATUS, close: async () => {}, onUsage: () => () => {}, run: async () => ({ kind: 'failed', code: 'engine_unavailable', message: 'Désactivé.' }) } as unknown as Engine;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const address = probe.address();
  await new Promise<void>(r => probe.close(() => r()));
  return typeof address === 'object' && address ? address.port : 0;
}

async function start(browserSessions?: BrowserSessionRegistry) {
  const port = await freePort();
  const store = openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-bss-mount-')), 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const server: Server = createHttpServer({ sessions: pcSession(port).sessions, store, worker, engine, port, root, csrfToken: CSRF, ...(browserSessions ? { browserSessions } : {}) });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${port}`;
  type Reply = { status: number; type: string; body: Buffer; json: () => Record<string, unknown> };
  /** Raw `http.request`, so the test sets `Host` and `Origin` itself; `fetch` would choose them. */
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => new Promise<Reply>((done, fail) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, cookie: sessionCookie(port), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const all = Buffer.concat(chunks);
        done({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body: all, json: () => JSON.parse(all.toString('utf8')) as Record<string, unknown> });
      });
    });
    req.on('error', fail);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const local = { 'x-mino-csrf': CSRF };
  const localPost = { 'x-mino-csrf': CSRF, origin };
  async function close() {
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    await worker.close();
    store.close();
  }
  return { port, origin, call, local, localPost, close, store };
}

function setup() {
  const fake = fakeSessionDriver();
  const registry = createBrowserSessionRegistry({ driver: fake.driver, lookup: PUBLIC_LOOKUP });
  return { fake, registry };
}

test('without a registry, the routes of the isolated browser keep their guards, then answer 503 in the panel format', async () => {
  const app = await start();
  try {
    const listed = await app.call('GET', '/api/browser-sessions', app.local);
    assert.equal(listed.status, 503);
    assert.match(listed.type, /application\/json/);
    const reply = listed.json();
    assert.equal(reply.ok, false);
    assert.equal(reply.code, 'failed');
    const error = reply.error;
    assert.ok(typeof error === 'string', 'the panel reads `error` as text');
    assert.match(error, /MINO_BROWSER_IMAGE/, 'the panel shows `error`');
    // `src/browser-session/index.tsx:70` finds an absent browser by this text: its wording is part of the contract.
    // If the panel changes this expression, copy it again: the test does not see it.
    assert.match(error, /navigateur des Bots n['’]est pas (configuré|disponible)/i, 'the panel knows the browser is off');
    assert.equal((await app.call('POST', '/api/browser-sessions/s1/suspend', app.localPost)).status, 503);
    assert.equal((await app.call('DELETE', '/api/browser-sessions/s1', app.localPost)).status, 503);

    // The guards come first: another site learns nothing, not even that the browser is off.
    assert.equal((await app.call('GET', '/api/browser-sessions')).status, 403);
    assert.equal((await app.call('GET', '/api/browser-sessions', { ...app.local, origin: 'https://evil.example' })).status, 403);
    assert.equal((await app.call('POST', '/api/browser-sessions/s1/suspend', app.local)).status, 403);
    assert.equal((await app.call('DELETE', '/api/browser-sessions/s1', { ...app.local, origin: 'https://evil.example' })).status, 403);
    assert.equal((await app.call('PUT', '/api/browser-sessions/s1', app.localPost)).status, 405);
    assert.equal((await app.call('GET', '/api/browser-sessions', { ...app.local, host: `evil.example:${app.port}` })).status, 421);
    assert.equal((await app.call('GET', '/api/view')).status, 200);
  } finally {
    await app.close();
  }
});

test('the real app serves /api/browser-sessions*: list, frame, stream, suspend, resume and close', async () => {
  const { fake, registry } = setup();
  const app = await start(registry);
  try {
    assert.equal((await registry.open('s1', 'https://example.com/')).ok, true);
    const listed = await app.call('GET', '/api/browser-sessions', app.local);
    assert.equal(listed.status, 200);
    const sessions = listed.json().sessions as { id: string; mode: string; hasFrame: boolean }[];
    assert.deepEqual(sessions.map(s => [s.id, s.mode, s.hasFrame]), [['s1', 'observing', true]]);
    assert.doesNotMatch(listed.body.toString('utf8'), /mino-bss-/, 'the container name never reaches the page');

    const frame = await app.call('GET', '/api/browser-sessions/s1/frame', app.local);
    assert.equal(frame.status, 200);
    assert.equal(frame.type, 'image/png');
    assert.deepEqual([...frame.body.subarray(1, 4)], [...Buffer.from('PNG')]);

    // The stream sends the session, then the last frame, over SSE through the real app.
    const stop = new AbortController();
    const streamed = await fetch(`${app.origin}/api/browser-sessions/s1/stream`, { headers: app.local, signal: stop.signal });
    assert.equal(streamed.status, 200);
    assert.match(streamed.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = streamed.body!.getReader();
    let text = '';
    while (!text.includes('event: frame')) text += new TextDecoder().decode((await reader.read()).value);
    assert.match(text, /event: session\ndata: \{"id":"s1","mode":"observing"/);
    stop.abort();
    await reader.cancel().catch(() => {});
    for (let i = 0; i < 100 && registry.info('s1')?.viewers.length; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(registry.info('s1')?.viewers.length, 0, 'the viewer leaves with the stream');

    const suspended = await app.call('POST', '/api/browser-sessions/s1/suspend', app.localPost);
    assert.equal(suspended.status, 200);
    assert.equal((suspended.json().session as { mode: string }).mode, 'paused');
    const resumed = await app.call('POST', '/api/browser-sessions/s1/resume', app.localPost);
    assert.equal((resumed.json().session as { mode: string }).mode, 'observing');

    const input = await app.call('POST', '/api/browser-sessions/s1/input', app.localPost, { kind: 'mouse', x: 10, y: 10, type: 'click' });
    assert.equal(input.status, 403);
    assert.equal(input.json().code, 'observe_only');

    assert.equal((await app.call('DELETE', '/api/browser-sessions/s1', app.localPost)).status, 200);
    assert.equal(fake.containers.size, 0, 'DELETE leaves no container');
    assert.equal((await app.call('GET', '/api/browser-sessions/s1/frame', app.local)).status, 404);
  } finally {
    await app.close();
    await registry.closeAll();
  }
});

test('le navigateur du PC refuse un salon et reste disponible pour une conversation personnelle', async () => {
  const { registry } = setup();
  const app = await start(registry);
  try {
    const threadId = askFromRoom(app.store, 'nova');
    const opened = await app.call('POST', '/api/browser-sessions', app.localPost, { url: 'https://example.com/', sessionId: 'pc-room' });
    assert.equal(opened.status, 201);
    const { instance } = opened.json().session as { instance: string };
    const attach = (id: string) => app.call('POST', '/api/browser-sessions/pc-room/attach', app.localPost, { botId: 'nova', threadId: id, instance });
    assert.equal((await attach(threadId)).status, 404);
    assert.equal(registry.info('pc-room')?.owner, null);
    assert.equal((await attach('nova')).status, 200);
  } finally {
    await app.close();
    await registry.closeAll();
  }
});

test('the real app attaches only the instance the page saw: an id closed and opened again refuses the stale attach and stays free', async () => {
  const { registry } = setup();
  const app = await start(registry);
  const instanceOf = (reply: { json: () => Record<string, unknown> }) => (reply.json().session as { instance: string }).instance;
  try {
    const opened = await app.call('POST', '/api/browser-sessions', app.localPost, { url: 'https://example.com/', sessionId: 'pc-1' });
    assert.equal(opened.status, 201);
    const seen = instanceOf(opened);
    assert.equal((await app.call('DELETE', '/api/browser-sessions/pc-1', app.localPost)).status, 200);
    const reopened = await app.call('POST', '/api/browser-sessions', app.localPost, { url: 'https://example.com/', sessionId: 'pc-1' });
    assert.equal(reopened.status, 201);
    const current = instanceOf(reopened);
    assert.notEqual(current, seen, 'each opened instance has its own reference');
    const listed = (await app.call('GET', '/api/browser-sessions', app.local)).json().sessions as { id: string; instance: string }[];
    assert.deepEqual(listed.map(session => [session.id, session.instance]), [['pc-1', current]]);

    const stale = await app.call('POST', '/api/browser-sessions/pc-1/attach', app.localPost, { botId: 'nova', threadId: 'nova', instance: seen });
    assert.equal(stale.status, 409);
    assert.equal(stale.json().code, 'stale_session');
    assert.equal(registry.info('pc-1')?.owner, null, 'the stale attach gives the new instance to no conversation');
    assert.equal((await app.call('POST', '/api/browser-sessions/pc-1/attach', app.localPost, { botId: 'nova', threadId: 'nova' })).status, 400, 'an attach names the instance it saw');

    const attached = await app.call('POST', '/api/browser-sessions/pc-1/attach', app.localPost, { botId: 'nova', threadId: 'nova', instance: current });
    assert.equal(attached.status, 200);
    assert.deepEqual((attached.json().session as { thread: unknown }).thread, { botId: 'nova', threadId: 'nova' });
  } finally {
    await app.close();
    await registry.closeAll();
  }
});

test('the local-origin guards of http.ts protect every browser-session route', async () => {
  const { fake, registry } = setup();
  const app = await start(registry);
  try {
    assert.equal((await registry.open('s1', 'https://example.com/')).ok, true);
    const before = fake.calls.length;
    const foreign = { origin: 'https://evil.example' };

    // GET: the token is required, and a foreign Origin is refused even with it.
    assert.equal((await app.call('GET', '/api/browser-sessions')).status, 403);
    assert.equal((await app.call('GET', '/api/browser-sessions', { 'x-mino-csrf': 'x'.repeat(64) })).status, 403);
    assert.equal((await app.call('GET', '/api/browser-sessions', { ...app.local, ...foreign })).status, 403);
    assert.equal((await app.call('GET', '/api/browser-sessions/s1/stream', { ...app.local, ...foreign })).status, 403);
    assert.equal((await app.call('GET', '/api/browser-sessions/s1/frame')).status, 403);

    // POST and DELETE: the local Origin and the token are both required.
    for (const [method, path, body] of [
      ['POST', '/api/browser-sessions/s1/suspend', undefined], ['POST', '/api/browser-sessions/s1/takeover', { controllerId: 'c1' }],
      ['POST', '/api/browser-sessions/s1/input', { kind: 'text', text: 'x' }], ['DELETE', '/api/browser-sessions/s1', undefined],
    ] as const) {
      const noOrigin = await app.call(method, path, app.local, body);
      assert.equal(noOrigin.status, 403, `${method} ${path} without Origin`);
      assert.equal(noOrigin.json().code, 'forbidden');
      assert.equal((await app.call(method, path, { ...app.local, ...foreign }, body)).status, 403, `${method} ${path} from another site`);
      assert.equal((await app.call(method, path, { origin: app.origin }, body)).status, 403, `${method} ${path} without the token`);
    }
    // A foreign Host never reaches the router: DNS rebinding gets the app's 421.
    assert.equal((await app.call('GET', '/api/browser-sessions', { ...app.local, host: `evil.example:${app.port}` })).status, 421);
    assert.equal((await app.call('DELETE', '/api/browser-sessions/s1', { ...app.localPost, host: `evil.example:${app.port}` })).status, 421);

    assert.deepEqual(fake.calls.slice(before), [], 'no refused call reached the driver');
    assert.equal(registry.info('s1')?.mode, 'observing');
  } finally {
    await app.close();
    await registry.closeAll();
  }
});

test('shutdown as in main.ts: closing the server then closeAll() leaves no container and refuses new sessions', async () => {
  const { fake, registry } = setup();
  const app = await start(registry);
  assert.equal((await registry.open('s1', 'https://example.com/')).ok, true);
  assert.equal((await registry.open('s2', 'https://example.com/')).ok, true);
  assert.equal(fake.containers.size, 2);
  const stop = new AbortController();
  const streamed = await fetch(`${app.origin}/api/browser-sessions/s1/stream`, { headers: app.local, signal: stop.signal });
  assert.equal(streamed.status, 200);

  await app.close();
  assert.equal(await registry.closeAll(), 'dead');
  stop.abort();
  assert.equal(fake.containers.size, 0, 'zero containers after closeAll');
  assert.ok(fake.calls.includes('sweep'), 'closeAll sweeps the leftovers of this instance');
  assert.deepEqual(registry.list().filter(s => s.mode !== 'closed'), []);
  const late = await registry.open('s3', 'https://example.com/');
  assert.equal(late.ok, false);
  assert.equal(fake.containers.size, 0);
});
