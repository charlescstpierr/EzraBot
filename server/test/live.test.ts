import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadMascots } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { createLiveHub, type LiveHub } from '../src/live.js';
import { HelloSchema, ReplyPartialSchema, type ReplyPartial } from '../src/live-protocol.js';
import { openStore } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { pcSession, sessionCookie, sessionFetch as fetch } from './fixtures/pc-session.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const source = { attemptId: 'a1', workId: 'w1', n: 1, botId: 'nova', threadBotId: 'nova' };
const json = (reply: string, closed = false) => `{"reply":${JSON.stringify(reply).slice(0, closed ? undefined : -1)}`;

type Frame = { event: string; data: unknown } | { comment: string } | { retry: number };

function parseFrames(text: string): Frame[] {
  return text.split('\n\n').filter(Boolean).map(block => {
    if (block.startsWith(':')) return { comment: block.slice(1).trim() };
    if (block.startsWith('retry: ')) return { retry: Number(block.slice(7)) };
    const event = /^event: (.*)$/m.exec(block)?.[1] ?? '';
    const data = /^data: (.*)$/m.exec(block)?.[1] ?? 'null';
    return { event, data: JSON.parse(data) };
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const address = probe.address();
  await new Promise<void>(r => probe.close(() => r()));
  return typeof address === 'object' && address ? address.port : 0;
}

const idleEngine: Engine = {
  status: () => ({ state: 'starting' }),
  catalog: async () => ({ state: 'starting' }),
  run: async () => ({ kind: 'cancelled' }),
  onUsage: () => () => {},
  close: async () => {},
};

async function serve(heartbeatMs?: number): Promise<{ port: number; live: LiveHub; server: Server; close(): Promise<void> }> {
  const port = await freePort();
  const store = openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-live-')), 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
  const live = createLiveHub({ rev: store.rev, ...(heartbeatMs ? { heartbeatMs } : {}) });
  const off = store.onChange(() => live.publishRev(store.rev));
  const worker = createWorker({ store, engines: { chat: idleEngine, doc: idleEngine } });
  const server = createHttpServer({ sessions: pcSession(port).sessions, store, worker, engine: idleEngine, port, root, csrfToken: 'a'.repeat(64), live });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  return {
    port, live, server,
    async close() {
      off();
      live.close();
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
      await worker.close();
      store.close();
    },
  };
}

/** Opens the stream and collects what it receives until `stop`. */
function listen(port: number, host = `127.0.0.1:${port}`): Promise<{ response: IncomingMessage; frames(): Frame[]; stop(): void }> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/stream', headers: { host, origin: 'http://evil.example', cookie: sessionCookie(port) } }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('error', () => {});
      done({ response, frames: () => parseFrames(text), stop: () => req.destroy() });
    });
    req.on('error', fail);
    req.end();
  });
}

const replies = (frames: Frame[]): ReplyPartial[] =>
  frames.flatMap(frame => ('event' in frame && frame.event === 'reply' ? [ReplyPartialSchema.parse(frame.data)] : []));

test('the stream opens with the retry delay and a hello that carries the revision and the replies being written', async () => {
  const app = await serve();
  try {
    app.live.publishReply(source, json('Bonjour, je'));
    const stream = await listen(app.port);
    assert.equal(stream.response.statusCode, 200);
    assert.match(String(stream.response.headers['content-type']), /^text\/event-stream/);
    assert.equal(stream.response.headers['access-control-allow-origin'], undefined, 'no cross-origin reading');
    assert.equal(stream.response.headers['cache-control'], 'no-store');
    await sleep(30);
    const [retry, hello] = stream.frames();
    assert.deepEqual(retry, { retry: 1500 });
    assert.ok(hello && 'event' in hello && hello.event === 'hello');
    const parsed = HelloSchema.parse(hello.data);
    assert.deepEqual(parsed.partials.map(partial => [partial.workId, partial.reply, partial.final]), [['w1', 'Bonjour, je', false]]);
    stream.stop();
  } finally {
    await app.close();
  }
});

test('the stream refuses a foreign Host header like /api/view, and drops a closed client', async () => {
  const app = await serve();
  try {
    const refused = await listen(app.port, 'evil.example');
    assert.equal(refused.response.statusCode, 421);
    const stream = await listen(app.port);
    await sleep(20);
    assert.equal(app.live.clients, 1);
    stream.stop();
    await sleep(50);
    assert.equal(app.live.clients, 0);
  } finally {
    await app.close();
  }
});

test('a store change reaches every open stream as a rev event, and an idle stream gets a heartbeat comment', async () => {
  const app = await serve(40);
  try {
    const [one, two] = await Promise.all([listen(app.port), listen(app.port)]);
    await sleep(20);
    const response = await fetch(`http://127.0.0.1:${app.port}/api/commands`, {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${app.port}`, 'x-mino-csrf': 'a'.repeat(64), 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'bot.select', requestId: crypto.randomUUID(), botId: 'pixel' }),
    });
    assert.equal(response.status, 200);
    const { view } = await response.json() as { view: { rev: number } };
    await sleep(100);
    for (const stream of [one, two]) {
      const revs = stream.frames().flatMap(frame => ('event' in frame && frame.event === 'rev' ? [(frame.data as { rev: number }).rev] : []));
      assert.ok(revs.includes(view.rev), `rev ${view.rev} in ${JSON.stringify(revs)}`);
      assert.ok(stream.frames().some(frame => 'comment' in frame && frame.comment === 'ping'));
      stream.stop();
    }
  } finally {
    await app.close();
  }
});

test('reply events carry the whole decoded text, at most once per window with the latest text, and a final event ends the call', async () => {
  const app = await serve();
  try {
    const stream = await listen(app.port);
    const text = 'Une réponse « écrite » pas à pas.';
    for (let cut = 1; cut <= text.length; cut += 1) app.live.publishReply(source, json(text.slice(0, cut)));
    app.live.publishReply(source, json(text));
    await sleep(120);
    app.live.publishReply(source, json(text));
    app.live.endReply(source);
    app.live.endReply(source);
    await sleep(30);
    const sent = replies(stream.frames());
    assert.ok(sent.length >= 2 && sent.length <= 4, `throttled to a few events, got ${sent.length}`);
    assert.equal(sent[0]?.reply, 'U');
    assert.deepEqual(sent.map(event => event.seq), [...sent.map(event => event.seq)].sort((a, b) => a - b));
    assert.deepEqual(sent.at(-2)?.reply, text, 'the latest text is sent when the window closes');
    assert.deepEqual({ reply: sent.at(-1)?.reply, final: sent.at(-1)?.final }, { reply: text, final: true });
    assert.equal(sent.filter(event => event.final).length, 1);
    const reconnect = await listen(app.port);
    await sleep(20);
    const hello = reconnect.frames().find(frame => 'event' in frame && frame.event === 'hello');
    assert.ok(hello && 'event' in hello);
    assert.deepEqual(HelloSchema.parse(hello.data).partials, [], 'an ended call is forgotten');
    stream.stop();
    reconnect.stop();
  } finally {
    await app.close();
  }
});

test('text that is not yet a reply is not sent', () => {
  const live = createLiveHub({ rev: 1 });
  const sent: string[] = [];
  const res = { write: (chunk: string) => { sent.push(chunk); return true; }, on: () => res, end: () => {} };
  live.attach(res as never);
  live.publishReply(source, '{"rep');
  live.publishReply(source, 'pas du JSON');
  assert.deepEqual(sent.filter(chunk => chunk.startsWith('event: reply')), []);
  live.close();
});

/** A response that records what it receives and how much it holds unsent. */
function fakeClient(buffered = 0) {
  const sent: string[] = [];
  let destroyed = false;
  const res = {
    write: (chunk: string) => { sent.push(chunk); return buffered === 0; },
    get writableLength() { return buffered; },
    on: () => res,
    end: () => {},
    destroy: () => { destroyed = true; },
  };
  return { res: res as never, sent, replies: () => replies(parseFrames(sent.join(''))), destroyed: () => destroyed };
}

test('a late event of an older attempt never replaces or ends the reply of the newer attempt of the same work', () => {
  const live = createLiveHub({ rev: 1, throttleMs: 0 });
  const client = fakeClient();
  live.attach(client.res);
  const retry = { ...source, attemptId: 'a2', n: 2 };
  live.publishReply(source, json('essai 1'));
  live.publishReply(retry, json('essai 2'));
  live.publishReply(source, json('essai 1 en retard'));
  live.endReply(source);
  assert.deepEqual(client.replies().map(event => [event.n, event.reply, event.final]), [[1, 'essai 1', false], [2, 'essai 2', false]]);
  live.endReply(retry);
  assert.deepEqual(client.replies().at(-1) && [client.replies().at(-1)?.n, client.replies().at(-1)?.final], [2, true]);
  live.close();
});

test('retiring an attempt drops its pending throttled text, and its later text or end sends nothing', async () => {
  const live = createLiveHub({ rev: 1, throttleMs: 50 });
  const client = fakeClient();
  live.attach(client.res);
  live.publishReply(source, json('essai 1'));
  live.publishReply(source, json('essai 1 suite'));
  live.retire(source.workId, source.n);
  await sleep(80);
  live.publishReply(source, json('essai 1 en retard'));
  live.endReply(source);
  assert.deepEqual(client.replies().map(event => [event.n, event.reply, event.final]), [[1, 'essai 1', false]]);
  const retry = { ...source, attemptId: 'a2', n: 2 };
  live.publishReply(retry, json('essai 2'));
  live.endReply(retry);
  assert.deepEqual(client.replies().slice(1).map(event => [event.n, event.final]), [[2, false], [2, true]]);
  live.close();
});

test('the hub caps open streams and drops a client that stops reading, so memory stays bounded', async () => {
  const live = createLiveHub({ rev: 1, maxClients: 2, maxBufferedBytes: 64, throttleMs: 0 });
  const reading = fakeClient();
  const stalled = fakeClient(1000);
  live.attach(reading.res);
  assert.equal(live.full, false);
  live.attach(stalled.res);
  assert.equal(stalled.destroyed(), true, 'a client past the buffer limit is closed');
  assert.equal(live.clients, 1);
  live.publishReply(source, json('Bonjour'));
  assert.equal(reading.replies().at(-1)?.reply, 'Bonjour', 'the others keep receiving');
  live.attach(fakeClient().res);
  assert.equal(live.full, true);
  live.close();

  const app = await serve();
  try {
    const open = await Promise.all(Array.from({ length: 32 }, () => listen(app.port)));
    await sleep(30);
    const refused = await listen(app.port);
    assert.equal(refused.response.statusCode, 503, 'the 33rd stream is refused: the page keeps polling');
    for (const stream of [...open, refused]) stream.stop();
  } finally {
    await app.close();
  }
});
