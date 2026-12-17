import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDesktopModeRegistry, type DesktopModeRegistry } from '../src/desktop-mode.js';
import { loadMascots } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { createLiveHub } from '../src/live.js';
import { createPcSessions } from '../src/pc-session.js';
import { openStore } from '../src/store.js';
import { createWorker } from '../src/worker.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CSRF = 'c'.repeat(64);
const STATUS = { state: 'unavailable', message: 'Moteur absent.' } as const;
const ENGINE = {
  status: () => STATUS, catalog: async () => STATUS, close: async () => {}, onUsage: () => () => {},
  run: async () => ({ kind: 'failed', code: 'engine_unavailable', message: 'Moteur absent.' }),
} as unknown as Engine;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const address = probe.address();
  await new Promise<void>(r => probe.close(() => r()));
  return typeof address === 'object' && address ? address.port : 0;
}

/** A PC server on synthetic data, with or without the desktop app's mode registry. */
async function start(t: { after(fn: () => Promise<void>): void }, withMode: boolean) {
  const port = await freePort();
  const store = openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-desktop-http-')), 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
  const worker = createWorker({ store, engines: { chat: ENGINE, doc: ENGINE } });
  const live = createLiveHub({ rev: store.rev });
  const sessions = createPcSessions({ port });
  const desktopMode: DesktopModeRegistry = createDesktopModeRegistry({ spaceId: 'espace-essai', conversation: (b, th) => store.liveConversation(b, th), onEnd: () => {} });
  const server: Server = createHttpServer({
    store, worker, engine: ENGINE, port, root, csrfToken: CSRF, live, sessions, longPollMs: 10, ...(withMode ? { desktopMode } : {}),
  });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  t.after(async () => {
    live.close();
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    await worker.close();
    store.close();
  });
  const origin = `http://127.0.0.1:${port}`;
  const post = async (cookie: string, body: Record<string, unknown>) => {
    const reply = await fetch(`${origin}/api/commands`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { cookie, origin, 'x-mino-csrf': CSRF, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    });
    return { status: reply.status, body: await reply.json() as { ok: boolean; code?: string; result?: { kind: string } } };
  };
  return {
    store, desktopMode, post,
    desktop: `${sessions.cookieName}=${sessions.open('desktop')}`,
    link: `${sessions.cookieName}=${sessions.open()}`,
  };
}

const say = (text: string, extra: Record<string, unknown> = {}) => ({ type: 'message.say', requestId: randomUUID(), botId: 'pixel', text, attachments: [], ...extra });

test('only the desktop app\'s own window sends in desktop mode; the plain chat sends as before from any session', async t => {
  const app = await start(t, true);
  const opened = app.desktopMode.open('pixel', 'pixel');
  assert(opened.ok);
  const { ref } = opened.session;

  const fromLink = await app.post(app.link, say('depuis un lien', { desktopMode: ref }));
  assert.deepEqual([fromLink.status, fromLink.body.code], [409, 'invalid_transition'], 'a browser session opened from the login link cannot use the mode');
  const forged = await app.post(app.desktop, say('faux', { desktopMode: 'f'.repeat(43) }));
  assert.deepEqual([forged.status, forged.body.code], [409, 'invalid_transition']);
  const malformed = await app.post(app.desktop, say('mal formé', { desktopMode: 'court' }));
  assert.equal(malformed.status, 422);
  assert.equal(app.store.view().messages.length, 0, 'nothing was sent');

  const sent = await app.post(app.desktop, say('en mode bureau', { desktopMode: ref }));
  assert.deepEqual([sent.status, sent.body.ok, sent.body.result?.kind], [200, true, 'message']);
  for (const cookie of [app.desktop, app.link]) {
    const plain = await app.post(cookie, say('sans mode'));
    assert.deepEqual([plain.status, plain.body.ok], [200, true], 'the plain chat is unchanged');
  }
  assert.deepEqual(app.store.view().messages.map(m => m.text), ['en mode bureau', 'sans mode', 'sans mode']);
});

test('a server started without the desktop app refuses every message sent in desktop mode', async t => {
  const app = await start(t, false);
  const opened = app.desktopMode.open('pixel', 'pixel');
  assert(opened.ok);
  const sent = await app.post(app.desktop, say('sans application', { desktopMode: opened.session.ref }));
  assert.deepEqual([sent.status, sent.body.code], [409, 'invalid_transition']);
  assert.equal(app.store.view().messages.length, 0);
});
