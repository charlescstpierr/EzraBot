import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { test } from 'node:test';
import { CHANNEL_LIMITS, ChannelConfigError, ChannelRequestError, type ChannelInboundMessage } from '../src/channel-adapter.js';
import { createSlackAdapter, type SlackAdapterOptions } from '../src/channel-slack.js';

const APP_TOKEN = 'xapp-1-A0TEST-secret-app-token';
const BOT_TOKEN = 'xoxb-1-secret-bot-token';
const NOW = new Date('2026-12-06T10:00:00.000Z');
const CHANNEL = 'C0ALLOW';
const USER = 'U0ALLOW';
const BOT_USER = 'U0BOT';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  const header = length < 126 ? Buffer.from([0x80 | opcode, length])
    : length < 65_536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
    : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(length)); return b; })()]);
  return Buffer.concat([header, payload]);
}

class MockSocket {
  readonly texts: string[] = [];
  closeCode: number | null = null;
  tcpClosed = false;
  /** A peer that never answers the client's close frame. */
  ignoreClose = false;
  #buffer = Buffer.alloc(0);
  #listeners: Array<() => void> = [];

  constructor(private readonly socket: Socket) {
    socket.on('data', (data: Buffer) => this.#read(data));
    socket.on('error', () => {});
    socket.on('end', () => {
      this.tcpClosed = true;
      socket.end();
    });
  }

  sendJson(value: unknown): void {
    this.socket.write(frame(0x1, Buffer.from(JSON.stringify(value))));
  }

  onChange(listener: () => void): void {
    this.#listeners.push(listener);
  }

  get acks(): string[] {
    return this.texts.map((text) => (JSON.parse(text) as { envelope_id?: string }).envelope_id ?? '');
  }

  #read(data: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, data]);
    for (;;) {
      if (this.#buffer.length < 2) return;
      const opcode = this.#buffer[0]! & 0x0f;
      let length = this.#buffer[1]! & 0x7f;
      let offset = 2;
      if (length === 126) { length = this.#buffer.readUInt16BE(2); offset = 4; }
      if (length === 127) { length = Number(this.#buffer.readBigUInt64BE(2)); offset = 10; }
      if (this.#buffer.length < offset + 4 + length) return;
      const mask = this.#buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(this.#buffer.subarray(offset + 4, offset + 4 + length).map((byte, i) => byte ^ mask[i % 4]!));
      this.#buffer = this.#buffer.subarray(offset + 4 + length);
      if (opcode === 0x1) this.texts.push(payload.toString('utf8'));
      if (opcode === 0x9) this.socket.write(frame(0xa, payload));
      if (opcode === 0x8) {
        this.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        if (!this.ignoreClose) this.socket.end(frame(0x8, payload.subarray(0, 2)));
      }
      for (const listener of this.#listeners) listener();
    }
  }
}

type ApiCall = { method: string; authorization: string; body: string };
type ApiHandler = (call: ApiCall, res: ServerResponse, req: IncomingMessage) => void;

async function mockSlack(api: Record<string, ApiHandler>, onSocket: (socket: MockSocket, index: number) => void = () => {}) {
  const calls: ApiCall[] = [];
  const sockets: MockSocket[] = [];
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const call = { method: (req.url ?? '').replace(/^\/api\//, ''), authorization: req.headers.authorization ?? '', body: Buffer.concat(parts).toString() };
    calls.push(call);
    const handler = api[call.method];
    if (handler) handler(call, res, req);
    else reply(res, 404, { ok: false, error: 'unknown_method' });
  });
  server.on('upgrade', (req: IncomingMessage, socket: Socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${WS_GUID}`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const mock = new MockSocket(socket);
    sockets.push(mock);
    onSocket(mock, sockets.length - 1);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    api: `http://127.0.0.1:${port}/api`,
    socketUrl: `ws://127.0.0.1:${port}/socket?ticket=secret-ticket`,
    calls,
    sockets,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

async function until(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function adapter(api: string, overrides: Partial<SlackAdapterOptions> = {}) {
  return createSlackAdapter({
    accountId: 'equipe',
    appToken: APP_TOKEN,
    botToken: BOT_TOKEN,
    botUserId: BOT_USER,
    apiBaseUrl: api,
    allowInsecureLoopbackForTest: true,
    allowedChannelIds: [CHANNEL],
    allowedUserIds: [USER],
    requestTimeoutMs: 1_000,
    backoffMs: { initial: 10, max: 20 },
    now: () => NOW,
    ...overrides,
  });
}

const eventsApi = (envelopeId: string, eventId: string, event: Record<string, unknown>) => ({
  envelope_id: envelopeId,
  type: 'events_api',
  accepts_response_payload: false,
  payload: { type: 'event_callback', event_id: eventId, event: { type: 'message', channel: CHANNEL, user: USER, text: 'salut', ts: '1700000000.000100', ...event } },
});

const target = { chatId: CHANNEL, threadKey: null, replyToMessageId: null };
const signal = () => new AbortController().signal;

test('the Socket Mode lifecycle acks every envelope, filters loops and strangers, reconnects on disconnect and closes on abort', async () => {
  const first = [
    eventsApi('e1', 'Ev1', {}),
    eventsApi('e2', 'Ev2', { bot_id: 'B0OTHER' }),
    eventsApi('e3', 'Ev3', { subtype: 'message_changed' }),
    eventsApi('e4', 'Ev4', { user: BOT_USER }),
    eventsApi('e5', 'Ev5', { channel: 'C0OTHER' }),
    eventsApi('e6', 'Ev6', { user: 'U0STRANGER' }),
    { ...eventsApi('e7', 'Ev1', {}), retry_attempt: 1, retry_reason: 'timeout' },
    { envelope_id: 'e8', type: 'events_api', payload: { event_id: 'Ev8', event: { type: 'reaction_added', user: USER } } },
  ];
  const mock = await mockSlack(
    { 'apps.connections.open': (call, res) => reply(res, 200, call.authorization === `Bearer ${APP_TOKEN}` ? { ok: true, url: mock.socketUrl } : { ok: false, error: 'invalid_auth' }) },
    (socket, index) => {
      socket.sendJson({ type: 'hello', num_connections: 1 });
      if (index === 0) {
        for (const envelope of first) socket.sendJson(envelope);
        socket.onChange(() => {
          if (socket.texts.length === first.length) socket.sendJson({ type: 'disconnect', reason: 'refresh_requested' });
        });
      } else {
        socket.sendJson(eventsApi('e9', 'Ev9', { text: 'dans le fil', ts: '1700000000.000900', thread_ts: '1700000000.000100' }));
      }
    },
  );
  const controller = new AbortController();
  const received: ChannelInboundMessage[] = [];
  try {
    const running = adapter(mock.api).connect((item) => { received.push(item); }, controller.signal);
    await until(() => mock.sockets[1]?.acks.includes('e9') === true && received.length === 2, 'second connection delivers');
    controller.abort();
    await running;
    await until(() => mock.sockets[1]?.closeCode !== null, 'client close frame');

    assert.deepEqual(mock.sockets[0]?.acks, first.map((envelope) => envelope.envelope_id));
    assert.equal(mock.sockets[1]?.closeCode, 1000);
    assert.equal(mock.calls.filter((call) => call.method === 'apps.connections.open').length, 2);
    assert.deepEqual(received, [
      { adapter: 'slack', accountId: 'equipe', updateId: 'Ev1', messageId: '1700000000.000100', chatId: CHANNEL, threadKey: null, senderId: USER, senderName: null, text: 'salut', receivedAt: NOW.toISOString(), conversation: 'room', untrusted: true },
      { adapter: 'slack', accountId: 'equipe', updateId: 'Ev9', messageId: '1700000000.000900', chatId: CHANNEL, threadKey: '1700000000.000100', senderId: USER, senderName: null, text: 'dans le fil', receivedAt: NOW.toISOString(), conversation: 'room', untrusted: true },
    ]);
  } finally {
    controller.abort();
    await mock.close();
  }
});

test('only an im in a D conversation is direct; any other, odd or absent channel type is a room', async () => {
  const events = [
    eventsApi('e1', 'Ev1', { channel: 'D0DIRECT', channel_type: 'im' }),
    eventsApi('e2', 'Ev2', { channel: 'C0ROOM', channel_type: 'im' }),
    eventsApi('e3', 'Ev3', { channel: 'D0DIRECT' }),
    eventsApi('e4', 'Ev4', { channel: 'G0GROUP', channel_type: 'mpim' }),
    eventsApi('e5', 'Ev5', { channel: 'C0ROOM', channel_type: 'channel' }),
  ];
  const mock = await mockSlack(
    { 'apps.connections.open': (_call, res) => reply(res, 200, { ok: true, url: mock.socketUrl }) },
    (socket) => { for (const event of events) socket.sendJson(event); },
  );
  const controller = new AbortController();
  const received: ChannelInboundMessage[] = [];
  try {
    const running = adapter(mock.api, { allowedChannelIds: [] }).connect((item) => { received.push(item); }, controller.signal);
    await until(() => received.length === events.length, 'all delivered');
    controller.abort();
    await running;
    assert.deepEqual(received.map((item) => [item.updateId, item.conversation]), [['Ev1', 'direct'], ['Ev2', 'room'], ['Ev3', 'room'], ['Ev4', 'room'], ['Ev5', 'room']]);
  } finally {
    controller.abort();
    await mock.close();
  }
});

test('an odd channel type keeps the message as a room', async () => {
  const events = [
    eventsApi('e1', 'Ev1', { channel: 'D0DIRECT', channel_type: null }),
    eventsApi('e2', 'Ev2', { channel: 'D0DIRECT', channel_type: 4 }),
    eventsApi('e3', 'Ev3', { channel: 'D0DIRECT', channel_type: { kind: 'im' } }),
    eventsApi('e4', 'Ev4', { channel: 'D0DIRECT', channel_type: 'im'.repeat(50) }),
    eventsApi('e5', 'Ev5', { channel: 'D0DIRECT', channel_type: 'im' }),
  ];
  const mock = await mockSlack(
    { 'apps.connections.open': (_call, res) => reply(res, 200, { ok: true, url: mock.socketUrl }) },
    (socket) => { for (const event of events) socket.sendJson(event); },
  );
  const controller = new AbortController();
  const received: ChannelInboundMessage[] = [];
  try {
    const running = adapter(mock.api, { allowedChannelIds: [] }).connect((item) => { received.push(item); }, controller.signal);
    await until(() => received.some((item) => item.updateId === 'Ev5'), 'the last event delivered');
    controller.abort();
    await running;
    assert.deepEqual(received.map((item) => [item.updateId, item.conversation, item.text]),
      [['Ev1', 'room', 'salut'], ['Ev2', 'room', 'salut'], ['Ev3', 'room', 'salut'], ['Ev4', 'room', 'salut'], ['Ev5', 'direct', 'salut']]);
  } finally {
    controller.abort();
    await mock.close();
  }
});

test('an empty allowlist acks but delivers nothing', async () => {
  const mock = await mockSlack(
    { 'apps.connections.open': (_call, res) => reply(res, 200, { ok: true, url: mock.socketUrl }) },
    (socket) => { socket.sendJson(eventsApi('e1', 'Ev1', {})); },
  );
  const controller = new AbortController();
  const received: ChannelInboundMessage[] = [];
  try {
    const running = adapter(mock.api, { allowedChannelIds: [], allowedUserIds: [] }).connect((item) => { received.push(item); }, controller.signal);
    await until(() => mock.sockets[0]?.acks.includes('e1') === true, 'ack');
    controller.abort();
    await running;
    assert.deepEqual(received, []);
  } finally {
    await mock.close();
  }
});

test('a handler failure closes the socket and rejects connect', async () => {
  const mock = await mockSlack(
    { 'apps.connections.open': (_call, res) => reply(res, 200, { ok: true, url: mock.socketUrl }) },
    (socket) => { socket.sendJson(eventsApi('e1', 'Ev1', {})); },
  );
  try {
    await assert.rejects(adapter(mock.api).connect(() => { throw new Error('store indisponible'); }, signal()), /store indisponible/);
    await until(() => mock.sockets[0]?.closeCode === 1000, 'client close frame');
  } finally {
    await mock.close();
  }
});

test('an event acked while the handler is busy survives a disconnect and is handed over after the reconnect', async () => {
  const mock = await mockSlack(
    { 'apps.connections.open': (_call, res) => reply(res, 200, { ok: true, url: mock.socketUrl }) },
    (socket, index) => {
      socket.sendJson({ type: 'hello', num_connections: 1 });
      if (index === 0) {
        socket.sendJson(eventsApi('e1', 'Ev1', { text: 'premier' }));
        socket.sendJson(eventsApi('e2', 'Ev2', { text: 'second', ts: '1700000000.000200' }));
      }
    },
  );
  const controller = new AbortController();
  const received: string[] = [];
  let release!: () => void;
  const firstHandled = new Promise<void>((resolve) => { release = resolve; });
  try {
    const running = adapter(mock.api).connect(async (item) => {
      received.push(item.updateId);
      if (item.updateId === 'Ev1') await firstHandled;
    }, controller.signal);
    await until(() => mock.sockets[0]?.acks.join() === 'e1,e2' && received.length === 1, 'both acked while Ev1 is still running');
    mock.sockets[0]!.sendJson({ type: 'disconnect', reason: 'refresh_requested' });
    await until(() => mock.sockets[0]?.closeCode === 1000, 'first socket closed');
    await until(() => mock.sockets.length === 2, 'reconnected while Ev1 is still running');
    release();
    await until(() => received.length === 2, 'Ev2 handed over after the reconnect');
    controller.abort();
    await running;
    assert.deepEqual(received, ['Ev1', 'Ev2']);
  } finally {
    release();
    controller.abort();
    await mock.close();
  }
});

test('abort settles connect within a bounded time and drops the TCP socket when the peer ignores close and the handler hangs', async () => {
  const mock = await mockSlack(
    { 'apps.connections.open': (_call, res) => reply(res, 200, { ok: true, url: mock.socketUrl }) },
    (socket) => {
      socket.ignoreClose = true;
      socket.sendJson({ type: 'hello', num_connections: 1 });
      socket.sendJson(eventsApi('e1', 'Ev1', {}));
    },
  );
  const controller = new AbortController();
  let started = false;
  try {
    const running = adapter(mock.api).connect(() => {
      started = true;
      return new Promise<void>(() => {});
    }, controller.signal);
    await until(() => started, 'handler blocked');
    const abortedAt = Date.now();
    controller.abort();
    await running;
    const elapsed = Date.now() - abortedAt;
    assert.ok(elapsed < 3 * CHANNEL_LIMITS.socketCloseTimeoutMs, `connect settled in ${elapsed} ms`);
    await until(() => mock.sockets[0]?.tcpClosed === true, 'client dropped the TCP connection');
    assert.equal(mock.sockets[0]?.closeCode, 1000);
  } finally {
    controller.abort();
    await mock.close();
  }
});

test('a handler error rejects connect with its message and Error.cause chain redacted', async () => {
  const mock = await mockSlack(
    { 'apps.connections.open': (_call, res) => reply(res, 200, { ok: true, url: mock.socketUrl }) },
    (socket) => { socket.sendJson(eventsApi('e1', 'Ev1', {})); },
  );
  try {
    await assert.rejects(
      adapter(mock.api).connect(() => {
        throw new Error(`échec ${APP_TOKEN}`, { cause: new Error(`couche ${BOT_TOKEN}`, { cause: `brut ${APP_TOKEN}` }) });
      }, signal()),
      (error: unknown) => {
        const chain: string[] = [];
        for (let current: unknown = error; current instanceof Error; current = current.cause) chain.push(current.message, current.stack ?? '');
        assert.equal(chain.length, 6, 'the three-level cause chain is kept');
        assert.ok((error as Error).message.startsWith('échec [secret]'));
        for (const text of chain) {
          assert.ok(!text.includes(APP_TOKEN) && !text.includes(BOT_TOKEN), text);
        }
        return true;
      },
    );
  } finally {
    await mock.close();
  }
});

test('connections.open retries transient errors with backoff and stops on a refused token, redacting both tokens', async () => {
  let opens = 0;
  const mock = await mockSlack({
    'apps.connections.open': (_call, res) => {
      opens += 1;
      if (opens <= 2) return reply(res, 503, { ok: false, error: `upstream ${APP_TOKEN} ${BOT_TOKEN}` });
      reply(res, 200, { ok: false, error: 'invalid_auth' });
    },
  });
  const waits: number[] = [];
  try {
    await assert.rejects(
      adapter(mock.api, {
        onError: (error, wait) => {
          assert.ok(error.message.includes('[secret] [secret]') && !error.message.includes(APP_TOKEN) && !error.message.includes(BOT_TOKEN));
          waits.push(wait);
        },
      }).connect(() => {}, signal()),
      (error: unknown) => {
        assert.ok(error instanceof ChannelRequestError && !error.retryable);
        assert.ok(error.message.includes('invalid_auth'));
        return true;
      },
    );
    assert.deepEqual(waits, [10, 20]);
  } finally {
    await mock.close();
  }
});

test('only wss socket URLs are accepted, and plain ws only on loopback under the test flag', async () => {
  const mock = await mockSlack({ 'apps.connections.open': (_call, res) => reply(res, 200, { ok: true, url: 'ws://slack.example.com/socket' }) });
  try {
    await assert.rejects(adapter(mock.api).connect(() => {}, signal()), (error: unknown) => error instanceof ChannelRequestError && !error.retryable);
  } finally {
    await mock.close();
  }
  assert.throws(() => adapter('http://127.0.0.1:9/api', { allowInsecureLoopbackForTest: false }), ChannelConfigError);
  assert.throws(() => adapter('https://slack.com/api', { appToken: BOT_TOKEN }), ChannelConfigError);
  assert.throws(() => adapter('https://slack.com/api', { botToken: APP_TOKEN }), ChannelConfigError);
});

test('a long reply is posted as ordered chunks in the thread with the bot token', async () => {
  let ts = 0;
  const mock = await mockSlack({ 'chat.postMessage': (_call, res) => reply(res, 200, { ok: true, channel: CHANNEL, ts: `1700000001.00000${ts++}` }) });
  try {
    const text = Array.from({ length: 400 }, (_, i) => `ligne ${i} ${'s'.repeat(30)}`).join('\n');
    const result = await adapter(mock.api).send({ chatId: CHANNEL, threadKey: null, replyToMessageId: '1700000000.000100' }, text, 'cle', signal());
    const bodies = mock.calls.map((call) => JSON.parse(call.body) as { channel: string; text: string; thread_ts?: string });
    assert.ok(bodies.length >= 4);
    assert.deepEqual(result, { ok: true, remoteMessageIds: bodies.map((_, i) => `1700000001.00000${i}`) });
    assert.equal(bodies.map((body) => body.text).join(''), text);
    assert.ok(bodies.every((body) => body.text.length <= 3900 && body.channel === CHANNEL && body.thread_ts === '1700000000.000100'));
    assert.ok(mock.calls.every((call) => call.authorization === `Bearer ${BOT_TOKEN}`));
  } finally {
    await mock.close();
  }
});

test('Slack rejections fail, while 5xx, internal_error and a dropped socket are unknown, all redacted and sent once', async () => {
  let mode: 'not_found' | 'rate' | 'server' | 'internal' | 'drop' = 'not_found';
  const mock = await mockSlack({
    'chat.postMessage': (_call, res, req) => {
      if (mode === 'not_found') reply(res, 200, { ok: false, error: `channel_not_found ${BOT_TOKEN}` });
      if (mode === 'rate') reply(res, 429, { ok: false, error: 'ratelimited' });
      if (mode === 'server') reply(res, 500, { ok: false, error: `boom ${BOT_TOKEN} ${APP_TOKEN}` });
      if (mode === 'internal') reply(res, 200, { ok: false, error: 'internal_error' });
      if (mode === 'drop') req.socket.destroy();
    },
  });
  try {
    const slack = adapter(mock.api);
    for (const [current, outcome] of [['not_found', 'failed'], ['rate', 'failed'], ['server', 'unknown'], ['internal', 'unknown'], ['drop', 'unknown']] as const) {
      mode = current;
      const before = mock.calls.length;
      const result = await slack.send(target, 'bonjour', `k-${current}`, signal());
      assert.equal(!result.ok && result.outcome, outcome, current);
      assert.ok(!result.ok && !result.reason.includes(BOT_TOKEN) && !result.reason.includes(APP_TOKEN), current);
      assert.equal(mock.calls.length, before + 1, current);
    }
    const invalid = await slack.send({ ...target, chatId: '#general' }, 'x', 'k', signal());
    assert.equal(!invalid.ok && invalid.outcome, 'failed');
  } finally {
    await mock.close();
  }
});
