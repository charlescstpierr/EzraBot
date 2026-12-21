import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import type { Lookup } from '../src/browser-sandbox.js';
import {
  BROWSER_SESSION_LABEL, createBrowserSessionRegistry, podmanSessionDriver,
  type BrowserSessionRegistry, type SessionCode, type SessionDriver, type SessionPage,
} from '../src/browser-session.js';
import { createBrowserSessionHttpHandler, FAILED_MESSAGE, type BrowserSessionHttpOptions } from '../src/browser-session-http.js';
import { MAX_STREAM_VIEWERS, type BrowserSessionApproval, type BrowserSessionReceipt, type BrowserSessionView } from '../src/browser-session-protocol.js';
import { BROWSER_STREAM_BINARY, BROWSER_STREAM_PATCH } from '../src/browser-session-transport.js';
import { NOT_SENT, askClick, bindAny, noReveal, noTargets } from './fixtures/fake-session-driver.js';

const CSRF = 'csrf-test-token';
const PUBLIC: Lookup = async () => [{ address: '93.184.215.14', family: 4 }];
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (width: number, height: number, fill = 0) => {
  const bytes = Buffer.alloc(40, fill);
  PNG_MAGIC.copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};

type Reply = { ok: boolean; code?: string; error?: string; session?: BrowserSessionView };
/** Every field of `BrowserSessionView`, sorted: the panel reads a reply's `session` without a schema and shows it. */
const SESSION_FIELDS = Object.keys({
  id: 1, mode: 1, generation: 1, url: 1, viewerCount: 1, lastActivityAt: 1, hasFrame: 1, frameSeq: 1, approval: 1, origin: 1, thread: 1, instance: 1, receipt: 1,
} satisfies Record<keyof BrowserSessionView, 1>).sort();
const APPROVAL_FIELDS = Object.keys({ id: 1, action: 1, detail: 1, requestedAt: 1, target: 1 } satisfies Record<keyof BrowserSessionApproval, 1>).sort();
const SHOWN_TARGET = { role: 'button', name: 'Valider', context: 'Commande 42', box: { x: 10, y: 20, width: 100, height: 40 } };
const body = async (res: Response) => await res.json() as Reply;

class Refusal extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function serve(registry: BrowserSessionRegistry, logger?: BrowserSessionHttpOptions['logger'], receipts?: BrowserSessionHttpOptions['receipts']) {
  let origins = new Set<string>();
  const sameToken = (req: IncomingMessage) => { if (req.headers['x-mino-csrf'] !== CSRF) throw new Refusal(403, 'Session expirée. Rechargez la page.'); };
  const handle = createBrowserSessionHttpHandler({
    registry,
    ...(logger ? { logger } : {}),
    ...(receipts ? { receipts } : {}),
    conversation: (botId, threadId) => (botId === 'nova' ? { spaceId: 'espace-test', botId, threadId } : null),
    checkLocalGet: sameToken,
    checkLocalPost: req => {
      if (!origins.has(req.headers.origin ?? '')) throw new Refusal(403, 'Origine refusée.');
      sameToken(req);
    },
  });
  const server: Server = createServer((req, res) => {
    handle(req, res, new URL(req.url ?? '/', 'http://127.0.0.1')).then(handled => {
      if (!handled) res.writeHead(404).end();
    }, () => res.writeHead(500).end());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  origins = new Set([base]);
  const call = (method: string, path: string, init: { headers?: Record<string, string>; body?: unknown } = {}) => fetch(`${base}${path}`, {
    method,
    headers: { 'x-mino-csrf': CSRF, origin: base, ...(init.body === undefined ? {} : { 'content-type': 'application/json' }), ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  return { base, call, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

type Event = { event: string; data: Record<string, unknown> };

async function openStream(base: string, id: string, headers: Record<string, string> = { 'x-mino-csrf': CSRF }) {
  const controller = new AbortController();
  const res = await fetch(`${base}/api/browser-sessions/${id}/stream`, { headers, signal: controller.signal });
  const events: Event[] = [];
  let ended = false;
  if (res.ok && res.body) {
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    void (async () => {
      let buffer = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += value;
          for (let cut = buffer.indexOf('\n\n'); cut >= 0; cut = buffer.indexOf('\n\n')) {
            const block = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            const event = /^event: (.+)$/m.exec(block)?.[1];
            const data = /^data: (.+)$/m.exec(block)?.[1];
            if (event && data) events.push({ event, data: JSON.parse(data) });
          }
        }
      } catch {}
      ended = true;
    })();
  }
  return {
    res,
    events,
    ended: () => ended,
    async next(event: string, match: (data: Record<string, unknown>) => boolean = () => true, ms = 5_000) {
      await until(() => events.some(e => e.event === event && match(e.data)), ms);
      return events.findLast(e => e.event === event && match(e.data))!.data;
    },
    close: () => controller.abort(),
  };
}

type BinaryEvent = Event & { png?: Buffer; header: Record<string, unknown> };

async function openBinary(base: string, path: string, accept = BROWSER_STREAM_BINARY) {
  const req = request(`${base}/api/browser-sessions/${path}`, { headers: { 'x-mino-csrf': CSRF, accept } });
  const res = await new Promise<IncomingMessage>((resolve, reject) => { req.on('response', resolve).on('error', reject).end(); });
  const events: BinaryEvent[] = [];
  let chunks: Buffer[] = [];
  let size = 0;
  let ended = false;
  const take = (bytes: number) => {
    const all = Buffer.concat(chunks, size);
    chunks = [all.subarray(bytes)];
    size -= bytes;
    return all.subarray(0, bytes);
  };
  const peek = (bytes: number) => (size < bytes ? null : Buffer.concat(chunks, size).subarray(0, bytes));
  res.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    size += chunk.length;
    for (;;) {
      const prefix = peek(4);
      if (!prefix) return;
      const length = prefix.readUInt32BE(0);
      const header = peek(4 + length);
      if (!header) return;
      const parsed = JSON.parse(header.subarray(4).toString('utf8')) as { event: string; data: Record<string, unknown>; length?: number };
      if (size < 4 + length + (parsed.length ?? 0)) return;
      take(4 + length);
      events.push({ event: parsed.event, data: parsed.data, header: parsed, ...(parsed.length === undefined ? {} : { png: Buffer.from(take(parsed.length)) }) });
    }
  });
  res.on('end', () => { ended = true; });
  res.on('error', () => {});
  req.on('error', () => {});
  return {
    res,
    events,
    ended: () => ended,
    leftover: () => size,
    async next(event: string, match: (data: Record<string, unknown>) => boolean = () => true) {
      await until(() => events.some(e => e.event === event && match(e.data)));
      return events.findLast(e => e.event === event && match(e.data))!;
    },
    close: () => req.destroy(),
  };
}

async function until(check: () => boolean, ms = 5_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 10))) if (check()) return;
  assert.fail('the condition never held');
}

type Faults = { pause?: boolean; unpause?: boolean; close?: boolean; hold?: Promise<void> };

function fakeDriver(faults: Faults = {}) {
  const calls: string[] = [];
  const frames = new Map<string, (png: Buffer) => void>();
  const driver: SessionDriver = {
    async start({ containerName, onFrame }) {
      calls.push(`start ${containerName}`);
      frames.set(containerName, onFrame);
      const done = async (label: string) => { calls.push(label); return { ok: true as const, value: undefined }; };
      const page: SessionPage = {
        navigate: async href => { calls.push(`navigate ${href}`); return { ok: true, value: undefined }; },
        inspect: bindAny,
        gesture: async (_target, request, go) => (go() ? done(request.action).then(() => ({ ok: true as const, value: { sent: true as const } })) : NOT_SENT),
        input: () => done('input'),
        snapshot: async () => { calls.push('snapshot'); return { ok: true, value: { url: 'https://example.com/', text: '', truncated: false } }; },
        targets: noTargets,
        reveal: noReveal,
        screenshot: async () => { calls.push('screenshot'); return { ok: true, value: { png: png(1, 1), width: 1, height: 1 } }; },
        close: async () => { calls.push(`close ${containerName}`); return !faults.close; },
      };
      return { ok: true, value: page };
    },
    pause: async name => { calls.push(`pause ${name}`); return !faults.pause; },
    unpause: async name => {
      calls.push(`unpause ${name}`);
      await faults.hold;
      return !faults.unpause;
    },
    sweep: async () => 'dead',
  };
  return { driver, calls, frames, reached: () => calls.filter(call => !call.startsWith('start') && !call.startsWith('navigate')) };
}

async function setup(faults: Faults = {}, logger?: BrowserSessionHttpOptions['logger'], receipts?: BrowserSessionHttpOptions['receipts']) {
  const fake = fakeDriver(faults);
  const registry = createBrowserSessionRegistry({ driver: fake.driver, lookup: PUBLIC });
  let subscriptions = 0;
  const onChange = registry.onChange;
  registry.onChange = listener => {
    subscriptions += 1;
    const unsubscribe = onChange(listener);
    let done = false;
    return () => { if (!done) { done = true; subscriptions -= 1; unsubscribe(); } };
  };
  const http = await serve(registry, logger, receipts);
  const open = async (id: string) => {
    const opened = await registry.open(id, 'https://example.com/');
    assert.ok(opened.ok, JSON.stringify(opened));
    const frame = (fill: number) => fake.frames.get(opened.value.containerName)!(png(640, 480, fill));
    return { containerName: opened.value.containerName, frame };
  };
  return { fake, registry, http, open, subscriptions: () => subscriptions };
}

test('a chat preview leaves the last viewer slot to the panel and cannot wake a sleeping session', async () => {
  const { registry, http, open } = await setup();
  try {
    await open('s1');
    const preview = () => http.call('GET', '/api/browser-sessions/s1/stream?preview=1');
    await registry.suspend('s1');
    assert.equal((await preview()).status, 409);
    assert.equal(registry.info('s1')?.mode, 'paused');
    await registry.resume('s1');
    for (const id of ['a', 'b', 'c']) await registry.addViewer('s1', id);
    assert.equal((await preview()).status, 429);
    const panel = await openStream(http.base, 's1');
    assert.equal(panel.res.status, 200);
    panel.close();
  } finally {
    await http.close();
    await registry.closeAll();
  }
});

test('a caller without the CSRF header or from another origin gets 403 on GET, POST and DELETE, and nothing changes', async () => {
  const { fake, registry, http, open } = await setup();
  try {
    await open('s1');
    const foreign = { origin: 'http://evil.example', 'x-mino-csrf': CSRF };
    const refused = [
      await http.call('GET', '/api/browser-sessions', { headers: { 'x-mino-csrf': 'wrong' } }),
      await http.call('GET', '/api/browser-sessions/s1/frame', { headers: { 'x-mino-csrf': '' } }),
      await http.call('POST', '/api/browser-sessions/s1/suspend', { headers: foreign }),
      await http.call('POST', '/api/browser-sessions/s1/resume', { headers: { 'x-mino-csrf': 'wrong' } }),
      await http.call('POST', '/api/browser-sessions/s1/input', { headers: foreign, body: { kind: 'clipboard', text: 'x' } }),
      await http.call('DELETE', '/api/browser-sessions/s1', { headers: foreign }),
      await http.call('DELETE', '/api/browser-sessions/s1', { headers: { 'x-mino-csrf': 'wrong' } }),
    ];
    for (const res of refused) {
      assert.equal(res.status, 403);
      assert.equal((await body(res)).code, 'forbidden');
    }
    const stream = await openStream(http.base, 's1', {});
    assert.equal(stream.res.status, 403);
    assert.deepEqual(registry.info('s1')?.viewers, [], 'a refused stream adds no viewer');
    assert.equal(registry.info('s1')?.mode, 'observing');
    assert.deepEqual(fake.reached(), [], 'no refused call reached the container');
  } finally {
    await http.close();
  }
});

test('mouse, keyboard and clipboard input over HTTP get 403 observe_only and never reach the driver', async () => {
  const { fake, http, open } = await setup();
  try {
    const { containerName } = await open('s1');
    for (const input of [{ kind: 'mouse', x: 10, y: 20, type: 'down' }, { kind: 'keyboard', key: 'Enter', type: 'down' }, { kind: 'clipboard', text: 'secret' }]) {
      const res = await http.call('POST', '/api/browser-sessions/s1/input', { body: input });
      assert.equal(res.status, 403);
      const reply = await body(res);
      assert.equal(reply.ok, false);
      assert.equal(reply.code, 'observe_only');
      assert.match(reply.error ?? '', /observation/);
    }
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/input', { body: { kind: 'touch' } })).status, 400);
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/input', { headers: { 'content-type': 'text/plain' }, body: {} })).status, 415);
    for (const type of ['application/jsonx', 'application/json-patch+json', 'application/jsonp; charset=utf-8']) {
      assert.equal((await http.call('POST', '/api/browser-sessions/s1/input', { headers: { 'content-type': type }, body: {} })).status, 415, type);
      assert.equal((await http.call('POST', '/api/browser-sessions', { headers: { 'content-type': type }, body: { url: 'https://example.com/' } })).status, 415, type);
    }
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/input', { headers: { 'content-type': 'Application/JSON ; charset=utf-8' }, body: { kind: 'touch' } })).status, 400,
      'the exact media type passes with parameters, in any case');
    const missing = await http.call('POST', '/api/browser-sessions/ghost/input', { body: { kind: 'clipboard', text: 'x' } });
    assert.equal(missing.status, 404);
    assert.equal((await body(missing)).code, 'not_found');
    assert.deepEqual(fake.reached(), [], 'no input call reached the driver');

    const listed = await http.call('GET', '/api/browser-sessions');
    const text = await listed.text();
    assert.ok(!text.includes(containerName) && !text.includes('mino-bss'), 'the list never names the container');
    const { sessions } = JSON.parse(text) as { sessions: BrowserSessionView[] };
    assert.deepEqual(sessions.map(({ id, mode, generation, url, viewerCount, hasFrame }) => ({ id, mode, generation, url, viewerCount, hasFrame })), [
      { id: 's1', mode: 'observing', generation: 1, url: 'https://example.com/', viewerCount: 0, hasFrame: false },
    ]);
  } finally {
    await http.close();
  }
});

test('a stream wakes a paused session, sends PNG frames, blocks suspend while open, and frees it the moment it closes', async () => {
  const { fake, registry, http, open } = await setup();
  try {
    const { containerName, frame } = await open('s1');
    assert.equal((await http.call('GET', '/api/browser-sessions/s1/frame')).status, 204);
    frame(1);
    const suspended = await http.call('POST', '/api/browser-sessions/s1/suspend');
    assert.equal(suspended.status, 200);
    assert.equal((await body(suspended)).session?.mode, 'paused');

    const stream = await openStream(http.base, 's1');
    assert.equal(stream.res.status, 200);
    assert.equal(stream.res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    assert.equal(stream.res.headers.get('cache-control'), 'no-cache, no-transform');
    const session = await stream.next('session');
    assert.deepEqual([session.mode, session.viewerCount, session.generation], ['observing', 1, 3], 'the stream woke the session');
    assert.ok(!JSON.stringify(stream.events).includes(containerName));
    const first = await stream.next('frame');
    assert.deepEqual([first.frameSeq, first.width, first.height], [1, 640, 480]);
    assert.ok(Buffer.from(first.png as string, 'base64').equals(png(640, 480, 1)));
    assert.equal(typeof first.capturedAt, 'number');
    assert.ok(fake.calls.includes(`unpause ${containerName}`));

    frame(2);
    const second = await stream.next('frame', data => data.frameSeq === 2);
    assert.equal(Buffer.from(second.png as string, 'base64')[30], 2);
    const latest = await http.call('GET', '/api/browser-sessions/s1/frame');
    assert.equal(latest.status, 200);
    assert.equal(latest.headers.get('content-type'), 'image/png');
    assert.equal(latest.headers.get('cache-control'), 'no-store');
    assert.equal(latest.headers.get('x-frame-seq'), '2');
    assert.ok(Buffer.from(await latest.arrayBuffer()).equals(png(640, 480, 2)));

    const blocked = await http.call('POST', '/api/browser-sessions/s1/suspend');
    assert.equal(blocked.status, 409);
    assert.equal((await body(blocked)).code, 'busy');

    stream.close();
    await until(() => registry.info('s1')?.viewers.length === 0);
    const freed = await http.call('POST', '/api/browser-sessions/s1/suspend');
    assert.equal(freed.status, 200, 'suspend succeeds once the last viewer left');
    const resumed = await http.call('POST', '/api/browser-sessions/s1/resume');
    assert.equal(resumed.status, 200);
    assert.equal((await body(resumed)).session?.mode, 'observing');
  } finally {
    await http.close();
  }
});

test('a session takes at most four streams; the fifth gets 429 until one leaves', async () => {
  const { registry, http, open } = await setup();
  try {
    await open('s1');
    const streams = await Promise.all(Array.from({ length: MAX_STREAM_VIEWERS }, () => openStream(http.base, 's1')));
    assert.deepEqual(streams.map(stream => stream.res.status), [200, 200, 200, 200]);
    await until(() => registry.info('s1')?.viewers.length === MAX_STREAM_VIEWERS);
    const extra = await openStream(http.base, 's1');
    assert.deepEqual([extra.res.status, (await body(extra.res)).code], [429, 'viewers']);
    assert.equal(registry.info('s1')?.viewers.length, MAX_STREAM_VIEWERS);
    streams[0]!.close();
    await until(() => registry.info('s1')?.viewers.length === MAX_STREAM_VIEWERS - 1);
    const fifth = await openStream(http.base, 's1');
    assert.equal(fifth.res.status, 200);
    for (const stream of [...streams, fifth]) stream.close();
    await until(() => registry.info('s1')?.viewers.length === 0);
  } finally {
    await http.close();
  }
});

test('closing a session over HTTP ends its streams, and a second DELETE answers 404', async () => {
  const { fake, registry, http, open } = await setup();
  try {
    const { containerName } = await open('s1');
    const stream = await openStream(http.base, 's1');
    await stream.next('session', data => data.viewerCount === 1);
    const closed = await http.call('DELETE', '/api/browser-sessions/s1');
    assert.equal(closed.status, 200);
    await stream.next('session', data => data.mode === 'closed');
    await until(stream.ended);
    assert.equal(registry.info('s1'), null);
    assert.ok(fake.calls.includes(`close ${containerName}`));
    assert.equal((await http.call('DELETE', '/api/browser-sessions/s1')).status, 404);
    assert.equal((await http.call('GET', '/api/browser-sessions/s1/frame')).status, 404);
    assert.equal((await openStream(http.base, 's1')).res.status, 404);
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/resume')).status, 404);
  } finally {
    await http.close();
  }
});

test('POST /api/browser-sessions opens a public address with 201 and a generated id, and refuses a bad body, a private address, a foreign origin or a duplicate', async () => {
  const entries: Parameters<NonNullable<BrowserSessionHttpOptions['logger']>>[0][] = [];
  const { fake, registry, http } = await setup({}, entry => entries.push(entry));
  try {
    const created = await http.call('POST', '/api/browser-sessions', { body: { url: 'https://example.com/' } });
    assert.equal(created.status, 201);
    const reply = await body(created);
    assert.equal(reply.ok, true);
    assert.match(reply.session?.id ?? '', /^pc-[0-9a-f]{8}$/);
    assert.deepEqual([reply.session?.mode, reply.session?.url, reply.session?.approval], ['observing', 'https://example.com/', null]);
    assert.equal(JSON.stringify(reply).includes('mino-bss-'), false, 'the reply never names the container');
    const named = await http.call('POST', '/api/browser-sessions', { body: { url: 'https://example.com/a', sessionId: 'mon-poste' } });
    assert.equal(named.status, 201);
    assert.equal((await body(named)).session?.id, 'mon-poste');
    const starts = () => fake.calls.filter(call => call.startsWith('start')).length;
    assert.equal(starts(), 2);
    const refused: [Response, number, string][] = [
      [await http.call('POST', '/api/browser-sessions', { body: { url: 'https://example.com/', sessionId: 'mon-poste' } }), 409, 'exists'],
      [await http.call('POST', '/api/browser-sessions', { body: { url: 'http://127.0.0.1:4317/' } }), 400, 'bad_url'],
      [await http.call('POST', '/api/browser-sessions', { body: { url: 'file:///etc/passwd' } }), 400, 'bad_url'],
      [await http.call('POST', '/api/browser-sessions', { body: { url: 'https://example.com/', sessionId: '../x' } }), 400, 'bad_input'],
      [await http.call('POST', '/api/browser-sessions', { body: { url: 'https://example.com/', extra: true } }), 400, 'bad_input'],
      [await http.call('POST', '/api/browser-sessions', { headers: { 'content-type': 'text/plain' }, body: { url: 'https://example.com/' } }), 415, 'unsupported'],
      [await http.call('POST', '/api/browser-sessions', { headers: { origin: 'http://evil.example' }, body: { url: 'https://example.com/' } }), 403, 'forbidden'],
      [await http.call('DELETE', '/api/browser-sessions'), 405, 'method'],
    ];
    for (const [res, status, code] of refused) {
      assert.equal(res.status, status, code);
      assert.equal((await body(res)).code, code);
    }
    assert.equal(starts(), 2, 'no refused POST starts a container');
    assert.deepEqual(registry.list().map(session => session.sessionId).sort(), ['mon-poste', reply.session!.id].sort());
    assert.deepEqual(entries.filter(entry => entry.route === 'POST ').map(entry => entry.status), [201, 201, 409, 400, 400, 400, 400, 415, 403]);
  } finally {
    await http.close();
  }
});

test('POST /:id/approval answers the agent step shown on the page; the session view and its stream carry it, and an old id gets 404', async () => {
  const { registry, http, open } = await setup();
  let stream: Awaited<ReturnType<typeof openStream>> | undefined;
  try {
    await open('s1');
    stream = await openStream(http.base, 's1');
    const waiting = askClick(registry, 's1', '#ok');
    const shown = await stream.next('session', data => data.approval !== null && data.approval !== undefined);
    const approval = shown.approval as BrowserSessionApproval;
    assert.deepEqual([approval.action, approval.detail, approval.target], ['click', 'Cliquer sur le bouton « Valider ». But du Bot : « tester le geste »', SHOWN_TARGET],
      'the PC shows the node the click is bound to, by its role, name, row and zone');
    // The panel also reads the pending step from the list, without a schema, when no stream is open on the session.
    const listed = (await (await http.call('GET', '/api/browser-sessions')).json() as { sessions: BrowserSessionView[] }).sessions;
    const pending = listed.find(session => session.id === 's1')?.approval;
    assert.deepEqual([Object.keys(pending ?? {}).sort(), pending?.id, pending?.action, pending?.detail, pending?.target],
      [APPROVAL_FIELDS, approval.id, 'click', 'Cliquer sur le bouton « Valider ». But du Bot : « tester le geste »', SHOWN_TARGET]);
    assert(Number.isFinite(pending?.requestedAt));
    // A write that answers with the session while the step waits carries it whole: waking an open session changes nothing else.
    const woke = await body(await http.call('POST', '/api/browser-sessions/s1/resume'));
    assert.deepEqual([woke.ok, woke.session?.approval], [true, pending]);
    // A release without a lease, while nobody holds the session, answers the session as it is, the waiting step with it.
    const released = await http.call('POST', '/api/browser-sessions/s1/release', { body: {} });
    const freed = await released.json() as Reply & { snapshot?: unknown; uncertainActions?: unknown };
    const relisted = (await (await http.call('GET', '/api/browser-sessions')).json() as { sessions: BrowserSessionView[] }).sessions;
    assert.deepEqual([released.status, freed.ok, freed.snapshot, freed.uncertainActions], [200, true, null, []]);
    assert.deepEqual([Object.keys(freed.session ?? {}).sort(), freed.session?.approval], [SESSION_FIELDS, pending]);
    assert.deepEqual(freed.session, relisted.find(session => session.id === 's1'), 'the whole session, as the list gives it');
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/approval', { body: { approvalId: approval.id, approve: 'yes' } })).status, 400);
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/approval', { body: { approvalId: 'autre', approve: true } })).status, 404);
    const foreign = await http.call('POST', '/api/browser-sessions/s1/approval', { headers: { origin: 'http://evil.example' }, body: { approvalId: approval.id, approve: true } });
    assert.equal(foreign.status, 403);
    const answered = await http.call('POST', '/api/browser-sessions/s1/approval', { body: { approvalId: approval.id, approve: true } });
    assert.equal(answered.status, 200);
    // The page reads the session of an approval only from a reply with `ok: true`, then shows its id, mode, URL,
    // generation and viewers in place of the listed session (`src/browser-session/panel.tsx`).
    const reply = await body(answered);
    const session = reply.session;
    assert.deepEqual([reply.ok, Object.keys(session ?? {}).sort()], [true, SESSION_FIELDS], 'a whole session view');
    assert.deepEqual([session?.id, session?.mode, session?.url, session?.generation, session?.viewerCount, session?.approval],
      ['s1', shown.mode, 'https://example.com/', shown.generation, 1, null]);
    assert(Number.isFinite(session?.lastActivityAt) && Number.isInteger(session?.frameSeq) && typeof session?.hasFrame === 'boolean');
    const token = await waiting;
    assert.deepEqual(token, { ok: true, value: { approvalId: approval.id } }, 'the waiting step gets its token; the HTTP reply never carried one');
    assert.equal(JSON.stringify(reply).includes('approvalId'), false);
    await stream.next('session', data => data.approval === null);
    const again = await http.call('POST', '/api/browser-sessions/s1/approval', { body: { approvalId: approval.id, approve: true } });
    assert.equal(again.status, 404);
  } finally {
    // A failed check must not leave the step waiting on its 120-second timer: closing the sessions settles it at once.
    stream?.close();
    await registry.closeAll();
    await http.close();
  }
});

test('the session view carries its last gesture receipt, never a page text; POST /:id/unlock lifts an unknown one once', async () => {
  const receipt: BrowserSessionReceipt = { id: 'rcp_1', action: 'click', state: 'unknown', sentAt: '2026-12-20T10:00:00.000Z', endedAt: '2026-12-20T10:00:01.000Z', locked: true };
  const asked: string[] = [];
  const { registry, http, open } = await setup({}, undefined, {
    latest: (sessionId, instance) => { asked.push(`${sessionId} ${instance}`); return sessionId === 's1' ? receipt : null; },
    clear: (sessionId, receiptId) => {
      if (sessionId !== 's1' || receiptId !== receipt.id || !receipt.locked) return false;
      receipt.locked = false;
      return true;
    },
  });
  try {
    await open('s1');
    await open('s2');
    const listed = (await (await http.call('GET', '/api/browser-sessions')).json() as { sessions: BrowserSessionView[] }).sessions;
    const first = listed.find(session => session.id === 's1')!;
    assert.deepEqual(first.receipt, { ...receipt, locked: true }, 'the PC sees the state, the times and the lock');
    assert.equal(listed.find(session => session.id === 's2')?.receipt, null);
    assert.ok(asked.includes(`s1 ${first.instance}`), 'the receipt is read for the instance the PC sees');
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/unlock', { body: { receiptId: 7 } })).status, 400);
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/unlock', { headers: { origin: 'http://evil.example' }, body: { receiptId: 'rcp_1' } })).status, 403);
    assert.equal(receipt.locked, true, 'a refused call lifts nothing');
    const unlocked = await http.call('POST', '/api/browser-sessions/s1/unlock', { body: { receiptId: 'rcp_1' } });
    const reply = await body(unlocked);
    assert.deepEqual([unlocked.status, reply.ok, Object.keys(reply.session ?? {}).sort(), reply.session?.receipt?.locked], [200, true, SESSION_FIELDS, false]);
    const again = await http.call('POST', '/api/browser-sessions/s1/unlock', { body: { receiptId: 'rcp_1' } });
    assert.deepEqual([again.status, (await body(again)).code], [404, 'not_found'], 'a receipt that locks nothing any more');
    assert.equal((await http.call('POST', '/api/browser-sessions/inconnue/unlock', { body: { receiptId: 'rcp_1' } })).status, 404);
  } finally {
    await registry.closeAll();
    await http.close();
  }
});

test('an unlock reaches the stream of the session at once: the panel that watches it sees the lock go, with no other change', async () => {
  const receipt: BrowserSessionReceipt = { id: 'rcp_1', action: 'click', state: 'unknown', sentAt: '2026-12-20T10:00:00.000Z', endedAt: '2026-12-20T10:00:01.000Z', locked: true };
  const { registry, http, open } = await setup({}, undefined, {
    latest: sessionId => (sessionId === 's1' ? { ...receipt } : null),
    clear: (sessionId, receiptId) => {
      if (sessionId !== 's1' || receiptId !== receipt.id || !receipt.locked) return false;
      receipt.locked = false;
      return true;
    },
  });
  let stream: Awaited<ReturnType<typeof openStream>> | undefined;
  try {
    await open('s1');
    stream = await openStream(http.base, 's1');
    await stream.next('session', data => (data.receipt as BrowserSessionReceipt | null)?.locked === true);
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/unlock', { body: { receiptId: 'rcp_1' } })).status, 200);
    const shown = await stream.next('session', data => (data.receipt as BrowserSessionReceipt | null)?.locked === false, 1_000);
    assert.deepEqual(shown.receipt, { ...receipt, locked: false });
  } finally {
    stream?.close();
    await registry.closeAll();
    await http.close();
  }
});

test('without a receipt store, the view says no receipt and the unlock route finds nothing', async () => {
  const { registry, http, open } = await setup();
  try {
    await open('s1');
    const listed = (await (await http.call('GET', '/api/browser-sessions')).json() as { sessions: BrowserSessionView[] }).sessions;
    assert.equal(listed[0]?.receipt, null);
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/unlock', { body: { receiptId: 'rcp_1' } })).status, 404);
  } finally {
    await registry.closeAll();
    await http.close();
  }
});

test('the suspend reply tells the real session: a step the Bot asks while Podman freezes is refused busy and never comes back in it', async () => {
  const { fake, registry, http, open } = await setup();
  let thaw = () => {};
  const frozen = new Promise<void>(resolve => { thaw = resolve; });
  let pausing = false;
  fake.driver.pause = async () => { pausing = true; await frozen; return true; };
  try {
    await open('s1');
    const suspending = http.call('POST', '/api/browser-sessions/s1/suspend');
    await until(() => pausing, 2_000);
    const asked = await askClick(registry, 's1', '#ok', undefined, 500);
    assert.deepEqual([asked.ok, !asked.ok && asked.code], [false, 'busy'], 'the Bot gets busy at once instead of a step the PC could answer');
    assert.equal(registry.list().find(session => session.sessionId === 's1')?.approval, null);
    thaw();
    const suspended = await suspending;
    const reply = await body(suspended);
    const listed = (await (await http.call('GET', '/api/browser-sessions')).json() as { sessions: BrowserSessionView[] }).sessions;
    assert.deepEqual([suspended.status, reply.ok, reply.session?.mode, reply.session?.approval], [200, true, 'paused', null]);
    assert.deepEqual(reply.session, listed.find(session => session.id === 's1'), 'the whole session, as the list gives it');
  } finally {
    thaw();
    await registry.closeAll();
    await http.close();
  }
});

test('an invalid or traversing session id never reaches the registry', async () => {
  const { fake, http, open } = await setup();
  try {
    await open('s1');
    for (const path of ['/api/browser-sessions/..%2F..%2Fetc%2Fpasswd/frame', `/api/browser-sessions/${'a'.repeat(81)}/frame`, '/api/browser-sessions/s1/frame/extra', '/api/browser-sessions/a.b']) {
      const res = await http.call(path.endsWith('a.b') ? 'DELETE' : 'GET', path);
      assert.equal(res.status, 400, path);
      assert.equal((await body(res)).code, 'bad_input');
    }
    const raw = await new Promise<number>((resolve, reject) => {
      request(`${http.base}/api/browser-sessions/../../etc/passwd`, { headers: { 'x-mino-csrf': CSRF } }, res => { res.resume(); resolve(res.statusCode ?? 0); })
        .on('error', reject).end();
    });
    assert.ok(raw === 400 || raw === 404, `raw traversal answered ${raw}`);
    assert.deepEqual(fake.reached(), []);
  } finally {
    await http.close();
  }
});

test('a session closed while a stream wakes it answers 409 JSON, never 200, and leaves no listener or viewer', async () => {
  let release = () => {};
  const faults: Faults = {};
  const { fake, registry, http, open, subscriptions } = await setup(faults);
  try {
    const { containerName } = await open('s1');
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/suspend')).status, 200);
    faults.hold = new Promise<void>(resolve => { release = resolve; });

    const pending = fetch(`${http.base}/api/browser-sessions/s1/stream`, { headers: { 'x-mino-csrf': CSRF } });
    await until(() => fake.calls.includes(`unpause ${containerName}`) && subscriptions() === 1);
    const closing = registry.close('s1');
    const res = await pending;
    assert.equal(res.status, 409, 'no 200 header went out before the wake');
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    assert.equal((await body(res)).code, 'closed');
    assert.equal(subscriptions(), 0, 'the onChange listener left with the close, not after the wake');
    release();
    assert.ok((await closing).ok);
    assert.equal(registry.info('s1'), null);
  } finally {
    release();
    await http.close();
  }
});

test('a page that leaves while its stream wakes the session gets nothing written and leaves no viewer', async () => {
  let release = () => {};
  const faults: Faults = {};
  const { fake, registry, http, open, subscriptions } = await setup(faults);
  try {
    const { containerName } = await open('s1');
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/suspend')).status, 200);
    faults.hold = new Promise<void>(resolve => { release = resolve; });
    const controller = new AbortController();
    const pending = fetch(`${http.base}/api/browser-sessions/s1/stream`, { headers: { 'x-mino-csrf': CSRF }, signal: controller.signal }).catch(() => null);
    await until(() => fake.calls.includes(`unpause ${containerName}`) && registry.info('s1')?.viewers.length === 1);
    controller.abort();
    assert.equal(await pending, null);
    await until(() => registry.info('s1')?.viewers.length === 0 && subscriptions() === 0);
    release();
    await until(() => registry.info('s1')?.mode === 'observing');
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/suspend')).status, 200, 'the session can sleep again');
  } finally {
    release();
    await http.close();
  }
});

test('a Podman failure never puts the container name in an HTTP or SSE reply; the logger keeps the detail', async () => {
  const logged: string[] = [];
  const faults: Faults = {};
  const { http, open, subscriptions } = await setup(faults, entry => { if (entry.detail) logged.push(entry.detail); });
  try {
    const { containerName } = await open('s1');
    const failed = async (res: Response) => {
      assert.equal(res.status, 502);
      const text = await res.text();
      assert.ok(!text.includes(containerName) && !text.includes('mino-bss'), text);
      assert.deepEqual(JSON.parse(text), { ok: false, code: 'failed', error: FAILED_MESSAGE });
    };
    faults.pause = true;
    await failed(await http.call('POST', '/api/browser-sessions/s1/suspend'));
    faults.pause = false;
    assert.equal((await http.call('POST', '/api/browser-sessions/s1/suspend')).status, 200);
    faults.unpause = true;
    await failed(await http.call('POST', '/api/browser-sessions/s1/resume'));
    await failed((await openStream(http.base, 's1')).res);
    assert.equal(subscriptions(), 0);
    faults.close = true;
    await failed(await http.call('DELETE', '/api/browser-sessions/s1'));
    assert.equal(logged.length, 4);
    assert.ok(logged.every(detail => detail.includes(containerName)), 'the server log keeps the container name');
  } finally {
    await http.close();
  }
});

test('a failed message from the registry, whatever it holds, never reaches the page', async () => {
  const { registry, open, http: plain } = await setup();
  await plain.close();
  const SECRET = 'mino-session-secret-container-name';
  const leak = async () => ({ ok: false as const, code: 'failed' as const, message: `podman: ${SECRET} /home/user/.local/share/containers` });
  const http = await serve({ ...registry, suspend: leak, resume: leak, close: leak, addViewer: leak });
  try {
    await open('s1');
    const replies = [
      await http.call('POST', '/api/browser-sessions/s1/suspend'),
      await http.call('POST', '/api/browser-sessions/s1/resume'),
      await http.call('DELETE', '/api/browser-sessions/s1'),
      (await openStream(http.base, 's1')).res,
    ];
    for (const res of replies) {
      assert.equal(res.status, 502);
      const text = await res.text();
      assert.ok(!text.includes(SECRET) && !text.includes('/home/'), text);
      assert.equal((JSON.parse(text) as Reply).error, FAILED_MESSAGE);
    }
  } finally {
    await http.close();
  }
});

/** The HTTP status of each refusal the registry can return. `satisfies` makes a new registry code fail the build until it is listed here. */
const REGISTRY_REFUSALS = {
  not_found: 404, exists: 409, closed: 409, observe_only: 403, busy: 409, limit: 429, bad_url: 400, other_host: 409, bad_input: 400,
  failed: 502, timeout: 504, takeover_pending: 409, human_control: 409, conflict: 409, pause_timeout: 504, pause_failed: 409,
  stale_lease: 409, stale_session: 409, clipboard_disabled: 403, denied: 403, bad_target: 422, stale_target: 409,
} satisfies Record<SessionCode, number>;

test('a stream of a session in closed mode answers 409 closed', async () => {
  const { registry, open, http: plain } = await setup();
  await plain.close();
  const closed: BrowserSessionRegistry['info'] = id => {
    const found = registry.info(id);
    return found && { ...found, mode: 'closed' };
  };
  const http = await serve({ ...registry, info: closed });
  try {
    await open('s1');
    const { res } = await openStream(http.base, 's1');
    assert.deepEqual([res.status, (await body(res)).code], [409, 'closed']);
  } finally {
    await http.close();
  }
});

test('each refusal of the registry keeps its HTTP status and its code', async () => {
  const { registry, open, http: plain } = await setup();
  await plain.close();
  let code: SessionCode = 'not_found';
  const refuse = async () => ({ ok: false as const, code, message: 'Refus du registre.' });
  const http = await serve({ ...registry, suspend: refuse });
  try {
    await open('s1');
    for (const [name, status] of Object.entries(REGISTRY_REFUSALS)) {
      code = name as SessionCode;
      const res = await http.call('POST', '/api/browser-sessions/s1/suspend');
      assert.deepEqual([res.status, (await body(res)).code], [status, name]);
    }
  } finally {
    await http.close();
  }
});

const IMAGE = process.env.MINO_BROWSER_IMAGE?.trim() ?? '';
const podman = (...args: string[]) => spawnSync('podman', args, { encoding: 'utf8' });
const skip = !IMAGE ? 'MINO_BROWSER_IMAGE n’est pas défini : le flux HTTP d’une vraie session Chromium n’est pas vérifié.'
  : podman('info', '--format', '{{.Host.Security.Rootless}}').stdout.trim() !== 'true' ? 'Podman rootless est absent.'
  : podman('image', 'exists', IMAGE).status !== 0 ? `L’image ${IMAGE} est absente.`
  : false;
const instanceId = `live-bss-http-${randomUUID()}`;
const labeled = () => podman('ps', '-a', '--filter', `label=${BROWSER_SESSION_LABEL}=${instanceId}`, '--format', '{{.Names}}').stdout.trim().split('\n').filter(Boolean);
const live = skip ? null : createBrowserSessionRegistry({ driver: podmanSessionDriver({ image: IMAGE, instanceId, stopGraceMs: 2_000 }), allowDataUrlsForTest: true });
after(async () => {
  if (!live) return;
  await live.closeAll();
  assert.deepEqual(labeled(), [], 'no session container of this run is left');
});

const PAGE = `data:text/html;charset=utf-8,${encodeURIComponent('<!doctype html><body style="margin:0;background:#2a6"><h1>poste isolé</h1></body>')}`;

test('a real Chromium session streams PNG frames over HTTP, refuses input, sleeps only with no viewer, wakes on a new stream and leaves no container', { skip }, async () => {
  const registry = live!;
  const http = await serve(registry);
  try {
    const opened = await registry.open('live-http', PAGE);
    assert.ok(opened.ok, JSON.stringify(opened));
    if (!opened.ok) return;
    const { containerName } = opened.value;
    const state = () => podman('inspect', '--format', '{{.State.Status}}', containerName).stdout.trim();

    const stream = await openStream(http.base, 'live-http');
    assert.equal(stream.res.status, 200);
    const frame = await stream.next('frame', () => true, 15_000);
    const bytes = Buffer.from(frame.png as string, 'base64');
    assert.ok(bytes.subarray(0, 8).equals(PNG_MAGIC), 'the SSE frame is a PNG');
    assert.deepEqual([frame.width, frame.height], [1280, 800]);
    assert.ok(bytes.length > 1_000, `a real screencast frame, ${bytes.length} bytes`);

    const binary = await openBinary(http.base, 'live-http/stream');
    try {
      const raw = await binary.next('frame');
      assert.ok(raw.png?.subarray(0, 8).equals(PNG_MAGIC));
      assert.deepEqual([raw.data.width, raw.data.height], [1280, 800]);
      if (raw.data.frameSeq === frame.frameSeq) assert.deepEqual(raw.png, bytes);
    } finally {
      binary.close();
    }
    await until(() => registry.info('live-http')?.viewers.length === 1);

    const input = await http.call('POST', '/api/browser-sessions/live-http/input', { body: { kind: 'keyboard', key: 'a', type: 'down' } });
    assert.equal(input.status, 403);
    assert.equal((await body(input)).code, 'observe_only');
    const busy = await http.call('POST', '/api/browser-sessions/live-http/suspend');
    assert.equal(busy.status, 409);
    assert.equal((await body(busy)).code, 'busy');
    assert.equal(state(), 'running');

    stream.close();
    await until(() => registry.info('live-http')?.viewers.length === 0);
    const paused = await http.call('POST', '/api/browser-sessions/live-http/suspend');
    assert.equal(paused.status, 200);
    assert.equal(state(), 'paused', 'podman froze the real container');

    const again = await openStream(http.base, 'live-http');
    const woke = await again.next('session', data => data.mode === 'observing', 15_000);
    assert.equal(woke.viewerCount, 1);
    assert.equal(state(), 'running', 'a new stream thawed the container');
    await again.next('frame', () => true, 15_000);

    const closed = await http.call('DELETE', '/api/browser-sessions/live-http');
    assert.equal(closed.status, 200);
    await until(again.ended, 15_000);
    assert.deepEqual(labeled(), [], 'DELETE removed the container');
  } finally {
    await http.close();
  }
});

test('a stream that asks for the binary type gets the same session JSON and the raw PNG bytes in order; any other Accept keeps text/event-stream', async () => {
  const { registry, http, open } = await setup();
  try {
    const { frame } = await open('s1');
    frame(1);
    const binary = await openBinary(http.base, 's1/stream');
    assert.equal(binary.res.statusCode, 200);
    assert.equal(binary.res.headers['content-type'], BROWSER_STREAM_BINARY);
    assert.equal(binary.res.headers['cache-control'], 'no-cache, no-transform');
    assert.equal(binary.res.headers.vary, 'accept');
    const first = await binary.next('frame');
    assert.deepEqual(binary.events.map(e => e.event), ['session', 'frame'], 'the session comes before the first frame');
    assert.deepEqual(Object.keys(first.data), ['frameSeq', 'width', 'height', 'capturedAt']);
    assert.deepEqual([first.data.frameSeq, first.data.width, first.data.height], [1, 640, 480]);
    assert.ok(first.png?.equals(png(640, 480, 1)));

    const sse = await openStream(http.base, 's1');
    await sse.next('frame');
    const waiting = askClick(registry, 's1', '#ok');
    const asked = (data: Record<string, unknown>) => Boolean(data.approval) && data.viewerCount === 2;
    const [shown, seen] = [await binary.next('session', asked), await sse.next('session', asked)];
    assert.deepEqual(shown.data, seen, 'the same session JSON, « » included');
    frame(2);
    const [bytes, text] = [await binary.next('frame', data => data.frameSeq === 2), await sse.next('frame', data => data.frameSeq === 2)];
    const { png: base64, ...meta } = text;
    assert.deepEqual(bytes.data, meta);
    assert.ok(bytes.png?.equals(Buffer.from(base64 as string, 'base64')));

    for (const accept of ['*/*', 'application/*', 'application/vnd.ezrabot.browser.v10', 'text/event-stream',
      `${BROWSER_STREAM_BINARY};q=0`, `text/event-stream, ${BROWSER_STREAM_BINARY}; Q=0.000`]) {
      const other = await openStream(http.base, 's1', { 'x-mino-csrf': CSRF, accept });
      try {
        assert.equal(other.res.headers.get('content-type'), 'text/event-stream; charset=utf-8', accept);
        await other.next('frame');
      } finally {
        other.close();
      }
    }
    await until(() => registry.info('s1')?.viewers.length === 2);
    const listed = await openBinary(http.base, 's1/stream', `text/event-stream, ${BROWSER_STREAM_BINARY.toUpperCase()};q=0.9`);
    assert.equal(listed.res.headers['content-type'], BROWSER_STREAM_BINARY);
    listed.close();

    const answered = await http.call('POST', '/api/browser-sessions/s1/approval', { body: { approvalId: (shown.data.approval as BrowserSessionApproval).id, approve: false } });
    assert.equal(answered.status, 200);
    await waiting;
    await binary.next('session', data => data.approval === null);
    assert.equal((await http.call('DELETE', '/api/browser-sessions/s1')).status, 200);
    await binary.next('session', data => data.mode === 'closed');
    await until(binary.ended);
    assert.equal(binary.leftover(), 0, 'the stream ends on a whole event');
    sse.close();
  } finally {
    await registry.closeAll();
    await http.close();
  }
});

test('a binary viewer that stops reading gets fewer frames, each whole, ending on the newest', async () => {
  const { fake, registry, http, open } = await setup();
  try {
    const { containerName } = await open('s1');
    const push = fake.frames.get(containerName)!;
    const big = (seq: number) => Buffer.concat([png(640, 480, seq), Buffer.alloc(1024 * 1024, seq)]);
    const binary = await openBinary(http.base, 's1/stream');
    await binary.next('session');
    binary.res.pause();
    const sent = 40;
    for (let seq = 1; seq <= sent; seq++) {
      push(big(seq));
      await new Promise(resolve => setImmediate(resolve));
    }
    binary.res.resume();
    await binary.next('frame', data => data.frameSeq === sent);
    const frames = binary.events.filter(e => e.event === 'frame');
    const seqs = frames.map(e => e.data.frameSeq as number);
    assert.ok(frames.length < sent, `${frames.length} frames for ${sent} sent`);
    assert.deepEqual(seqs, [...new Set(seqs)].sort((x, y) => x - y), 'in order, none twice');
    for (const [at, frame] of frames.entries()) assert.ok(frame.png?.equals(big(seqs[at]!)), `frame ${seqs[at]} whole`);
    binary.close();
    await until(() => registry.info('s1')?.viewers.length === 0);
  } finally {
    await registry.closeAll();
    await http.close();
  }
});

test('a binary stream with a controller id frees its viewer and its control when it closes', async () => {
  const { registry, http, open } = await setup();
  try {
    await open('s1');
    const binary = await openBinary(http.base, 's1/stream?controllerId=alice');
    await binary.next('session');
    const taken = await http.call('POST', '/api/browser-sessions/s1/takeover', { body: { controllerId: 'alice' } });
    assert.equal(taken.status, 200);
    await binary.next('session', data => data.mode === 'control');
    binary.close();
    await until(() => registry.info('s1')?.viewers.length === 0 && registry.info('s1')?.mode === 'observing');
  } finally {
    await registry.closeAll();
    await http.close();
  }
});

const V2_ACCEPT = `${BROWSER_STREAM_PATCH}, ${BROWSER_STREAM_BINARY}`;
const PATTERN = Buffer.alloc(4 * 1024 * 1024).map((_, at) => (at * 31 + (at >> 9)) & 0xff);
const patternPng = (bytes: number, edits: [offset: number, byte: number][] = [], width = 640) => {
  const out = Buffer.from(PATTERN.subarray(0, bytes));
  png(width, 480).copy(out);
  for (const [at, value] of edits) out[at] = value;
  return out;
};

function rebuilt(events: BinaryEvent[]) {
  const frames: { seq: number; png: Buffer }[] = [];
  for (const { event, data, header, png: body } of events) {
    if (event === 'frame') frames.push({ seq: data.frameSeq as number, png: body! });
    if (event !== 'patch') continue;
    const base = frames.at(-1)!;
    assert.equal(header.base, base.seq, `patch ${data.frameSeq as number} names the frame before it`);
    const out = Buffer.alloc(header.size as number);
    base.png.copy(out, 0, 0, Math.min(out.length, base.png.length));
    let at = 0;
    for (const [offset, size] of header.ranges as [number, number][]) at += body!.copy(out, offset, at, at + size);
    assert.equal(at, header.length);
    frames.push({ seq: data.frameSeq as number, png: out });
  }
  return frames;
}

test('v2: a large frame with a small change goes as its changed 16 KiB ranges, and every viewer rebuilds the exact bytes', async () => {
  const { fake, registry, http, open } = await setup();
  try {
    const { containerName } = await open('s1');
    const push = fake.frames.get(containerName)!;
    const v2 = await openBinary(http.base, 's1/stream', V2_ACCEPT);
    assert.equal(v2.res.headers['content-type'], BROWSER_STREAM_PATCH);
    assert.equal(v2.res.headers.vary, 'accept');
    const v1 = await openBinary(http.base, 's1/stream');
    assert.equal(v1.res.headers['content-type'], BROWSER_STREAM_BINARY);
    await v2.next('session');
    const MIB = 1024 * 1024;
    const edited: [number, number][] = [[100, 1], [163_845, 2], [180_229, 3]];
    const sent = [
      patternPng(MIB),
      patternPng(MIB, [[500_000, 7]]),
      patternPng(MIB, edited),
      patternPng(MIB, edited),
      patternPng(MIB + 20_000, edited),
      patternPng(900_000, edited),
      patternPng(900_000, edited, 641),
      png(641, 480, 9),
      patternPng(600 * 1024, [], 641),
      patternPng(600 * 1024, [[300_000, 1]], 641),
      patternPng(3 * MIB, [], 641),
      patternPng(3 * MIB, Array.from({ length: 70 }, (_, at) => [at * 2 * 16_384 + 50, 1]), 641),
      patternPng(3 * MIB, [], 641).fill(5, 40),
    ];
    let late: Awaited<ReturnType<typeof openBinary>> | null = null;
    for (const [at, frame] of sent.entries()) {
      push(frame);
      await until(() => v2.events.some(e => e.data.frameSeq === at + 1) && v1.events.some(e => e.data.frameSeq === at + 1));
      if (at === 2) {
        late = await openBinary(http.base, 's1/stream', V2_ACCEPT);
        await until(() => late!.events.some(e => e.data.frameSeq === 3));
      }
    }
    await until(() => late!.events.some(e => e.data.frameSeq === sent.length));
    const kinds = v2.events.filter(e => e.event !== 'session').map(e => e.event);
    assert.deepEqual(kinds, ['frame', 'patch', 'patch', 'patch', 'patch', 'patch', 'frame', 'frame', 'frame', 'frame', 'frame', 'frame', 'frame'],
      'first, other dimensions, small, after small, 70 ranges and mostly changed frames go whole');
    const patches = v2.events.filter(e => e.event === 'patch').map(({ header: { ranges, size, length } }) => ({ ranges, size, length }));
    assert.deepEqual(patches, [
      { ranges: [[491_520, 16_384]], size: MIB, length: 16_384 },
      { ranges: [[0, 16_384], [163_840, 32_768], [491_520, 16_384]], size: MIB, length: 65_536 },
      { ranges: [], size: MIB, length: 0 },
      { ranges: [[MIB, 20_000]], size: MIB + 20_000, length: 20_000 },
      { ranges: [], size: 900_000, length: 0 },
    ]);
    assert.ok(v2.events.filter(e => e.event === 'patch').every(e => (e.png?.length ?? 0) === e.header.length));
    const whole = sent.map((png, at) => ({ seq: at + 1, png }));
    assert.deepEqual(rebuilt(v2.events), whole, 'every frame byte for byte');
    assert.deepEqual(v1.events.filter(e => e.event === 'frame').map(e => ({ seq: e.data.frameSeq, png: e.png })), whole, 'v1 keeps whole frames');
    assert.deepEqual(late!.events.filter(e => e.event !== 'session').map(e => e.event)[0], 'frame', 'a late viewer starts from a whole frame');
    assert.deepEqual(rebuilt(late!.events), whole.slice(2), 'a late viewer patches from its own frames');
    for (const viewer of [v2, v1, late!]) viewer.close();
    await until(() => registry.info('s1')?.viewers.length === 0);
  } finally {
    await registry.closeAll();
    await http.close();
  }
});

test('v2 includes exactly 64 ranges and exactly three quarters of the PNG, then falls back above that', async () => {
  const { fake, registry, http, open } = await setup();
  try {
    const { containerName } = await open('s1');
    const push = fake.frames.get(containerName)!;
    const viewer = await openBinary(http.base, 's1/stream', V2_ACCEPT);
    const block = 16_384;
    const first = patternPng(128 * block);
    const striped = Buffer.from(first);
    for (let i = 0; i < 128; i += 2) striped[i * block + 50] = first[i * block + 50]! ^ 1;
    const limit = Buffer.from(striped).fill(1, 40, 96 * block);
    const over = Buffer.from(limit).fill(2, 40, 96 * block + 1);
    const images = [first, striped, limit, over];
    for (const [i, image] of images.entries()) {
      push(image);
      await until(() => viewer.events.some(e => e.event !== 'session' && e.data.frameSeq === i + 1));
    }
    const frames = viewer.events.filter(e => e.event !== 'session');
    assert.deepEqual(frames.map(e => e.event), ['frame', 'patch', 'patch', 'frame']);
    assert.equal((frames[1]!.header.ranges as unknown[]).length, 64);
    assert.equal(frames[2]!.header.length, 96 * block);
    assert.deepEqual(rebuilt(frames).map(f => f.png), images);
    viewer.close();
  } finally {
    await registry.closeAll();
    await http.close();
  }
});

test('v2: a viewer that stops reading patches only from frames it received, and a reconnection starts whole', async () => {
  const { fake, registry, http, open } = await setup();
  try {
    const { containerName } = await open('s1');
    const push = fake.frames.get(containerName)!;
    const MIB = 1024 * 1024;
    const sent = Array.from({ length: 40 }, (_, at) => patternPng(3 * MIB).fill(at + 1, 64 + at * 16_384, at * 16_384 + 1.5 * MIB));
    const viewer = await openBinary(http.base, 's1/stream', V2_ACCEPT);
    await viewer.next('session');
    viewer.res.pause();
    for (const frame of sent) {
      push(frame);
      await new Promise(resolve => setImmediate(resolve));
    }
    viewer.res.resume();
    await until(() => viewer.events.some(e => e.data.frameSeq === sent.length));
    const frames = rebuilt(viewer.events);
    assert.ok(frames.length < sent.length, `${frames.length} frames for ${sent.length} sent`);
    assert.ok(viewer.events.some(e => e.event === 'patch'), 'patches still go after a skip');
    for (const { seq, png } of frames) assert.ok(png.equals(sent[seq - 1]!), `frame ${seq} byte for byte`);
    viewer.close();
    await until(() => registry.info('s1')?.viewers.length === 0);

    const again = await openBinary(http.base, 's1/stream', V2_ACCEPT);
    await until(() => again.events.some(e => e.data.frameSeq === sent.length));
    push(Buffer.from(sent.at(-1)!).fill(0, 50, 60));
    await until(() => again.events.some(e => e.data.frameSeq === sent.length + 1));
    assert.deepEqual(again.events.filter(e => e.event !== 'session').map(e => e.event), ['frame', 'patch']);
    assert.equal(again.events.at(-1)!.header.base, sent.length);
    again.close();
  } finally {
    await registry.closeAll();
    await http.close();
  }
});

test('v2 goes only to a stream that asks for it with a positive weight', async () => {
  const { registry, http, open } = await setup();
  try {
    const { frame } = await open('s1');
    frame(1);
    const types = new Map([
      [V2_ACCEPT, BROWSER_STREAM_PATCH],
      [`${BROWSER_STREAM_BINARY}, ${BROWSER_STREAM_PATCH};q=0.5`, BROWSER_STREAM_PATCH],
      [`${BROWSER_STREAM_PATCH};q=0, ${BROWSER_STREAM_BINARY}`, BROWSER_STREAM_BINARY],
      [`${BROWSER_STREAM_PATCH};q=0`, 'text/event-stream; charset=utf-8'],
      ['application/vnd.ezrabot.browser.v20', 'text/event-stream; charset=utf-8'],
    ]);
    for (const [accept, type] of types) {
      const viewer = await openBinary(http.base, 's1/stream', accept);
      assert.equal(viewer.res.headers['content-type'], type, accept);
      viewer.close();
      await until(() => registry.info('s1')?.viewers.length === 0);
    }
  } finally {
    await registry.closeAll();
    await http.close();
  }
});
