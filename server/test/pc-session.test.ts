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
import { createLiveHub } from '../src/live.js';
import { MAX_PC_SESSIONS, PC_SESSION_MESSAGE, createPcSessions, deliverPcLogin, type PcSessionMessage, type PcSessions } from '../src/pc-session.js';
import { openStore, type Store } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { png } from './fixtures/documents.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CSRF = 'c'.repeat(64);
const STATUS = { state: 'unavailable', message: 'Moteur absent.' } as const;
const ENGINE = {
  status: () => STATUS, catalog: async () => STATUS, close: async () => {}, onUsage: () => () => {},
  run: async () => ({ kind: 'failed', code: 'engine_unavailable', message: 'Moteur absent.' }),
} as unknown as Engine;

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function send(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
      // The live stream never ends by itself: its status line is the answer.
      if (res.headers['content-type']?.startsWith('text/event-stream')) { res.destroy(); done({ status: res.statusCode ?? 0, headers: res.headers, body: '' }); }
    });
    req.on('error', fail);
    req.end(body);
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const address = probe.address();
  await new Promise<void>(r => probe.close(() => r()));
  return typeof address === 'object' && address ? address.port : 0;
}

/** A PC server on synthetic data: one profile photo, one staged file, and the sessions of this run. */
async function start(t: { after(fn: () => Promise<void> | void): void }, port?: number, store?: Store) {
  const at = port ?? await freePort();
  const data = store ?? openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-session-')), 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
  const worker = createWorker({ store: data, engines: { chat: ENGINE, doc: ENGINE } });
  const live = createLiveHub({ rev: data.rev });
  const sessions = createPcSessions({ port: at });
  const server: Server = createHttpServer({ store: data, worker, engine: ENGINE, port: at, root, csrfToken: CSRF, live, sessions, longPollMs: 10 });
  await new Promise<void>(r => server.listen(at, '127.0.0.1', r));
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    live.close();
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    await worker.close();
  };
  t.after(stop);
  return { port: at, store: data, sessions, origin: `http://127.0.0.1:${at}`, stop };
}

const secretOf = (sessions: PcSessions) => sessions.loginUrl.slice(sessions.loginUrl.indexOf('#') + 1);

async function login(port: number, secret: string, headers: Record<string, string> = { origin: `http://127.0.0.1:${port}` }): Promise<Reply> {
  return send(port, 'POST', '/api/session', { 'content-type': 'application/json', ...headers }, JSON.stringify({ secret }));
}

function cookieOf(reply: Reply): string {
  const header = reply.headers['set-cookie'];
  const line = Array.isArray(header) ? header[0] : header;
  assert.ok(line, 'the login sets a cookie');
  return line.split(';')[0]!;
}

/** Every PC route that gives data or acts, with the headers the page sends: the CSRF token and the origin. */
const GUARDED: readonly [string, string][] = [
  ['GET', '/'], ['GET', '/advanced'], ['GET', '/devices'], ['GET', '/react-app.js'], ['GET', '/app.js'],
  ['GET', '/api/view'], ['GET', '/api/diagnostics'], ['GET', '/api/catalog'], ['GET', '/api/stream'],
  ['GET', '/api/export'], ['GET', '/api/profile/photo'], ['GET', '/api/agents/view'], ['GET', '/api/skills'],
  ['GET', '/api/devices'], ['GET', '/api/channels'], ['GET', '/api/browser-sessions'], ['GET', '/api/tools/audit'],
  ['GET', '/api/providers/config'], ['GET', '/api/integrations/config'], ['GET', '/api/desktop/settings'],
  ['GET', '/api/memory/provenance?messageId=x'], ['GET', '/api/messages/x/visuals/0?theme=light'],
  ['GET', '/api/versions/x/download'], ['GET', '/api/publications/x/preview'],
  ['POST', '/api/commands'], ['POST', '/api/attachments'], ['POST', '/api/profile/photo'], ['DELETE', '/api/attachments/x'],
  ['POST', '/api/memory/commands'], ['POST', '/api/events/commands'], ['POST', '/api/devices/pairings'],
];

test('without a session every PC route answers 401 with no data, and no page gives the CSRF token', async t => {
  const app = await start(t);
  const photo = app.store.setProfilePhoto({ mediaType: 'image/png', bytes: png() });
  assert.equal(photo.ok, true);
  const staged = app.store.upload({ name: 'note.png', mediaType: 'image/png', bytes: png() });
  assert.ok(staged.ok);
  const routes: [string, string][] = [...GUARDED, ['GET', `/api/attachments/${staged.file.id}/download`]];
  // What another account of this computer can send: the right host, the page origin and even the page token.
  const stolen = { origin: app.origin, 'x-mino-csrf': CSRF, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  for (const [method, path] of routes) {
    const reply = await send(app.port, method, path, stolen, method === 'POST' ? '{}' : undefined);
    assert.equal(reply.status, 401, `${method} ${path}`);
    assert.doesNotMatch(reply.body, new RegExp(CSRF), `${method} ${path} gives no token`);
    assert.equal(reply.headers['set-cookie'], undefined, `${method} ${path} opens no session`);
    assert.doesNotMatch(reply.body, /"rev"|"bots"|PNG/, `${method} ${path} gives no data`);
  }
  // A page asked without a session is the login page, which names no secret.
  const page = await send(app.port, 'GET', '/');
  assert.match(page.headers['content-type'] as string, /^text\/html/);
  assert.match(page.body, /<script src="\/login\.js"><\/script>/);
  assert.doesNotMatch(page.body, new RegExp(secretOf(app.sessions)));
  assert.doesNotMatch(page.body, /mino-csrf/);
});

test('a forged cookie, a session of another port and an empty cookie open nothing', async t => {
  const app = await start(t);
  const other = createPcSessions({ port: app.port + 1 });
  for (const cookie of [`${app.sessions.cookieName}=forged`, `${other.cookieName}=${other.open()}`, `${app.sessions.cookieName}=`, 'x=y']) {
    assert.equal((await send(app.port, 'GET', '/api/view', { cookie })).status, 401, cookie);
  }
});

test('the login link opens a session: HttpOnly, SameSite=Strict, then the pages and the API answer as before', async t => {
  const app = await start(t);
  const login = await send(app.port, 'GET', '/login');
  assert.equal(login.status, 200);
  assert.doesNotMatch(login.body, new RegExp(secretOf(app.sessions)), 'the login page names no secret');
  const script = await send(app.port, 'GET', '/login.js');
  assert.equal(script.status, 200);
  assert.match(script.headers['content-type'] as string, /^text\/javascript/);

  const reply = await (async () => {
    const r = await send(app.port, 'POST', '/api/session', { origin: app.origin, 'content-type': 'application/json' }, JSON.stringify({ secret: secretOf(app.sessions) }));
    return r;
  })();
  assert.equal(reply.status, 204);
  const header = String(reply.headers['set-cookie']);
  assert.match(header, new RegExp(`^${app.sessions.cookieName}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; SameSite=Strict$`));
  assert.equal(reply.body, '', 'the answer names nothing');
  const cookie = cookieOf(reply);

  const page = await send(app.port, 'GET', '/', { cookie });
  assert.equal(page.status, 200);
  assert.match(page.body, new RegExp(`name="mino-csrf" content="${CSRF}"`));
  for (const path of ['/advanced', '/devices']) assert.match((await send(app.port, 'GET', path, { cookie })).body, new RegExp(CSRF), path);
  const view = await send(app.port, 'GET', '/api/view', { cookie });
  assert.equal(view.status, 200);
  assert.ok(Array.isArray((JSON.parse(view.body) as { bots: unknown[] }).bots));
  assert.equal((await send(app.port, 'GET', '/api/stream', { cookie })).status, 200, 'the live stream opens');

  // The session does not replace the other guards: a write still needs the page origin and token.
  const write = (headers: Record<string, string>) => send(app.port, 'POST', '/api/commands', { cookie, 'content-type': 'application/json', ...headers }, '{}');
  assert.equal((await write({ origin: 'https://autre.invalid', 'x-mino-csrf': CSRF })).status, 403);
  assert.equal((await write({ origin: app.origin })).status, 403);
  assert.equal((await write({ origin: app.origin, 'x-mino-csrf': CSRF })).status, 422);
  assert.equal((await send(app.port, 'GET', '/api/view', { cookie, host: 'mino.invalid' })).status, 421);
});

test('downloads, the photo and inline visuals need the session and keep their own checks', async t => {
  const app = await start(t);
  app.store.setProfilePhoto({ mediaType: 'image/png', bytes: png() });
  const staged = app.store.upload({ name: 'note.png', mediaType: 'image/png', bytes: png() });
  assert.ok(staged.ok);
  const cookie = cookieOf(await login(app.port, secretOf(app.sessions)));
  const download = `/api/attachments/${staged.file.id}/download`;
  assert.equal((await send(app.port, 'GET', download)).status, 401);
  assert.equal((await send(app.port, 'GET', download, { cookie })).status, 200);
  assert.equal((await send(app.port, 'GET', download, { cookie, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await send(app.port, 'GET', '/api/profile/photo')).status, 401);
  assert.equal((await send(app.port, 'GET', '/api/profile/photo', { cookie })).status, 200);
  assert.equal((await send(app.port, 'GET', '/api/messages/x/visuals/0?theme=light', { cookie })).status, 403, 'a visual still needs its frame');
});

test('the login refuses a wrong secret, another origin, no origin and a body that is not JSON', async t => {
  const app = await start(t);
  const secret = secretOf(app.sessions);
  assert.equal((await login(app.port, 'x'.repeat(secret.length))).status, 403);
  assert.equal((await login(app.port, '')).status, 403);
  assert.equal((await login(app.port, secret, { origin: 'https://autre.invalid' })).status, 403);
  assert.equal((await login(app.port, secret, {})).status, 403);
  assert.equal((await send(app.port, 'POST', '/api/session', { origin: app.origin, 'content-type': 'text/plain' }, secret)).status, 415);
  assert.equal((await send(app.port, 'GET', '/api/session')).status, 401);
  for (const reply of [await login(app.port, 'faux')]) assert.equal(reply.headers['set-cookie'], undefined);
});

test('a restart closes every session: the old cookie and the old link no longer open anything', async t => {
  const first = await start(t);
  const oldSecret = secretOf(first.sessions);
  const oldCookie = cookieOf(await login(first.port, oldSecret));
  assert.equal((await send(first.port, 'GET', '/api/view', { cookie: oldCookie })).status, 200);
  await first.stop();

  const second = await start(t, first.port, first.store);
  assert.equal((await send(second.port, 'GET', '/api/view', { cookie: oldCookie })).status, 401, 'old session');
  assert.equal((await login(second.port, oldSecret)).status, 403, 'old link');
  const fresh = cookieOf(await login(second.port, secretOf(second.sessions)));
  assert.equal((await send(second.port, 'GET', '/api/view', { cookie: fresh })).status, 200, 'new session');
});

test('an unsigned OAuth return displays only guidance and cannot refresh an account', async t => {
  const app = await start(t);
  const reply = await send(app.port, 'GET', '/api/tools/callback?link=x', { 'sec-fetch-site': 'cross-site' });
  assert.equal(reply.status, 401);
  assert.match(reply.body, /Retour à EzraBot/);
  assert.equal(reply.headers['set-cookie'], undefined);
  assert.doesNotMatch(reply.body, new RegExp(CSRF));
});

test('past its limit the oldest session closes first', () => {
  const sessions = createPcSessions({ port: 4317 });
  const holds = (value: string) => sessions.holds({ headers: { cookie: `${sessions.cookieName}=${value}` } } as never);
  const first = sessions.open();
  const rest = Array.from({ length: MAX_PC_SESSIONS }, () => sessions.open());
  assert.equal(holds(first), false);
  assert.ok(rest.every(holds));
  assert.match(sessions.loginUrl, /^http:\/\/127\.0\.0\.1:4317\/login#[A-Za-z0-9_-]{43}$/, 'the link names 127.0.0.1, never localhost');
});

test('the desktop app gets a session on its private channel and the terminal gets nothing', () => {
  const sessions = createPcSessions({ port: 4317 });
  const sent: PcSessionMessage[] = [];
  let opened = false;
  const delivery = deliverPcLogin(sessions, { send: message => sent.push(message), openTerminal: () => { opened = true; throw new Error('pas de terminal'); } });
  assert.equal(delivery, 'desktop');
  assert.equal(opened, false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.type, PC_SESSION_MESSAGE);
  assert.equal(sent[0]!.cookie.name, sessions.cookieName);
  assert.ok(sessions.holds({ headers: { cookie: `${sent[0]!.cookie.name}=${sent[0]!.cookie.value}` } } as never));
  assert.doesNotMatch(JSON.stringify(sent), new RegExp(secretOf(sessions)), 'the login secret never leaves the server');
});

test('a server started in a terminal writes its link there only, and without a terminal writes it nowhere', () => {
  const sessions = createPcSessions({ port: 4317 });
  let written = '';
  let closed = false;
  assert.equal(deliverPcLogin(sessions, { openTerminal: () => ({ write: text => { written += text; }, close: () => { closed = true; } }) }), 'terminal');
  assert.ok(written.includes(sessions.loginUrl));
  assert.ok(closed);
  assert.equal(deliverPcLogin(sessions, { openTerminal: () => { throw new Error('ENXIO'); } }), 'none');
});

test('a test session granted to the server account cannot be used from another Linux account', {
  skip: process.env.MINO_TEST_PC_UID !== '1',
}, async t => {
  const { spawn } = await import('node:child_process');
  const app = await start(t);
  const cookie = `${app.sessions.cookieName}=${app.sessions.open()}`;
  assert.equal((await send(app.port, 'GET', '/api/view', { cookie })).status, 200);

  const client = spawn('podman', ['unshare', 'setpriv', '--reuid=1100', '--regid=1100', '--clear-groups',
    '/usr/bin/python3', '-I', '-c', `
import http.client, sys
conn = http.client.HTTPConnection("127.0.0.1", int(sys.argv[1]), timeout=5)
conn.request("GET", "/api/view", headers={"Cookie": sys.stdin.read()})
print(conn.getresponse().status)
`, String(app.port)], { cwd: '/dev/shm', stdio: ['pipe', 'pipe', 'inherit'] });
  client.stdin.end(cookie);
  let status = '';
  client.stdout.on('data', chunk => { status += String(chunk); });
  const code = await new Promise<number | null>((done, fail) => {
    client.once('error', fail);
    client.once('close', done);
  });
  assert.equal(code, 0);
  assert.equal(status.trim(), '403');
});
