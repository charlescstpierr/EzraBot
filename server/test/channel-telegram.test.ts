import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
  CHANNEL_LIMITS,
  ChannelConfigError,
  ChannelOutboxGuard,
  ChannelRequestError,
  TRUNCATION_MARKER,
  isAllowedChannelSender,
  redactError,
  redactSecret,
  splitOutboundText,
  type ChannelAdapter,
  type ChannelInboundMessage,
} from '../src/channel-adapter.js';
import { createTelegramAdapter, runTelegramPollingLoop, type TelegramAdapterOptions } from '../src/channel-telegram.js';

const TOKEN = '987654321:TEST-secret_token-ne-doit-jamais-fuir';
const NOW = new Date('2026-12-06T10:00:00.000Z');
const CHAT = '-1001234';
const USER = '42';

type Call = { token: string; method: string; body: Record<string, unknown> };
type Handler = (call: Call, res: ServerResponse, req: IncomingMessage) => void;

async function mockTelegram(handlers: Record<string, Handler>) {
  const calls: Call[] = [];
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const match = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '');
    const call = { token: decodeURIComponent(match?.[1] ?? ''), method: match?.[2] ?? '', body: JSON.parse(Buffer.concat(parts).toString() || '{}') };
    calls.push(call);
    const handler = handlers[call.method];
    if (handler) handler(call, res, req);
    else reply(res, 404, { ok: false, description: 'Not Found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

const message = (updateId: number, overrides: { chat?: number; user?: number; isBot?: boolean; text?: string | null } = {}) => ({
  update_id: updateId,
  message: {
    message_id: updateId * 10,
    from: { id: overrides.user ?? Number(USER), is_bot: overrides.isBot ?? false, first_name: 'Ada', username: 'ada' },
    chat: { id: overrides.chat ?? Number(CHAT), type: 'supergroup' },
    date: 1_765_000_000,
    ...(overrides.text === null ? { sticker: { file_id: 'x' } } : { text: overrides.text ?? `bonjour ${updateId}` }),
  },
});

function adapter(url: string, overrides: Partial<TelegramAdapterOptions> = {}) {
  return createTelegramAdapter({
    accountId: 'perso',
    botToken: TOKEN,
    apiBaseUrl: url,
    allowInsecureLoopbackForTest: true,
    allowedChatIds: [CHAT],
    allowedUserIds: [USER],
    pollTimeoutSeconds: 0,
    requestTimeoutMs: 2_000,
    now: () => NOW,
    ...overrides,
  });
}

const target = { chatId: CHAT, threadKey: null, replyToMessageId: null };
const signal = () => new AbortController().signal;

test('the allowlist refuses everything when empty and requires every non-empty list', () => {
  const sender = { chatId: CHAT, senderId: USER };
  assert.equal(isAllowedChannelSender({ chatIds: [], userIds: [] }, sender), false);
  assert.equal(isAllowedChannelSender({ chatIds: [CHAT], userIds: [] }, sender), true);
  assert.equal(isAllowedChannelSender({ chatIds: [], userIds: [USER] }, sender), true);
  assert.equal(isAllowedChannelSender({ chatIds: [CHAT], userIds: ['7'] }, sender), false);
  assert.equal(isAllowedChannelSender({ chatIds: ['-1'], userIds: [USER] }, sender), false);
});

test('outbound text splits on newlines, then spaces, then anywhere, without losing a character', () => {
  const text = `${'a'.repeat(30)}\n${'b'.repeat(15)} ${'c'.repeat(60)}`;
  const chunks = splitOutboundText(text, 40);
  assert.equal(chunks.join(''), text);
  assert.ok(chunks.every((chunk) => chunk.length <= 40));
  assert.deepEqual(chunks.slice(0, 2), [`${'a'.repeat(30)}\n`, `${'b'.repeat(15)} `]);
  const emoji = '😀'.repeat(30);
  const emojiChunks = splitOutboundText(emoji, 7);
  assert.equal(emojiChunks.join(''), emoji);
  assert.ok(emojiChunks.every((chunk) => !/^[\udc00-\udfff]|[\ud800-\udbff]$/.test(chunk)), 'no surrogate pair is cut');
  assert.deepEqual(splitOutboundText('', 10), []);
});

test('redaction removes the raw and URL-encoded token, with percent escapes in either case', () => {
  const lower = encodeURIComponent(TOKEN).replace('%3A', '%3a');
  assert.notEqual(lower, encodeURIComponent(TOKEN));
  assert.equal(redactSecret(`GET /bot${TOKEN}/x et ${encodeURIComponent(TOKEN)} et ${lower}`, [TOKEN, '']), 'GET /bot[secret]/x et [secret] et [secret]');
  assert.equal(redactSecret('a.b*c (a.b*c) axbyc', ['a.b*c']), '[secret] ([secret]) axbyc', 'regex characters in a secret match literally');
});

test('redactError strips the token from the message, the stack, the name and every Error.cause', () => {
  const lower = encodeURIComponent(TOKEN).replace('%3A', '%3a');
  const original = new ChannelRequestError(`haut ${TOKEN}`, true, 5);
  original.cause = new Error(`milieu ${lower}`, { cause: { toString: () => `bas ${TOKEN}` } });
  const redacted = redactError(original, [TOKEN]);
  assert.ok(redacted instanceof ChannelRequestError && redacted.retryable && redacted.retryAfterMs === 5);
  const texts: string[] = [];
  for (let current: unknown = redacted; current instanceof Error; current = current.cause) texts.push(current.message, current.stack ?? '');
  assert.deepEqual(texts.filter((_, i) => i % 2 === 0), ['haut [secret]', 'milieu [secret]', 'bas [secret]']);
  assert.ok(texts.every((text) => !text.includes(TOKEN) && !text.includes(lower)));
  assert.equal(redactError(null, [TOKEN]).message, 'null');
  const named = new Error('x');
  named.name = `Nom ${TOKEN}`;
  const redactedName = redactError(named, [TOKEN]);
  assert.equal(redactedName.name, 'Nom [secret]');
  assert.ok(!String(redactedName).includes(TOKEN) && !(redactedName.stack ?? '').includes(TOKEN));
});

test('the API base must be HTTPS unless the test flag allows plain HTTP on a loopback literal', () => {
  const base = { accountId: 'perso', botToken: TOKEN, allowedChatIds: [CHAT], allowedUserIds: [] };
  for (const [apiBaseUrl, flag] of [
    ['http://127.0.0.1:8081', false],
    ['http://api.telegram.org', true],
    ['http://localhost:8081', true],
    ['https://moi:pass@api.telegram.org', false],
    ['https://api.telegram.org/?x=1', false],
  ] as const) {
    assert.throws(() => createTelegramAdapter({ ...base, apiBaseUrl, allowInsecureLoopbackForTest: flag }), (error: unknown) => {
      assert.ok(error instanceof ChannelConfigError, apiBaseUrl);
      assert.ok(!error.message.includes(TOKEN));
      return true;
    });
  }
  assert.doesNotThrow(() => createTelegramAdapter(base));
  assert.doesNotThrow(() => createTelegramAdapter({ ...base, apiBaseUrl: 'http://127.0.0.1:8081', allowInsecureLoopbackForTest: true }));
  assert.throws(() => createTelegramAdapter({ ...base, botToken: '../../etc' }), ChannelConfigError);
});

test('a poll advances the cursor past bot, non-text, refused and malformed updates and keeps only allowed text', async () => {
  const updates = [
    message(100, { isBot: true }),
    message(101, { text: null }),
    message(102, { chat: -999 }),
    message(103),
    { update_id: 104, edited_message: { message_id: 1 } },
    { update_id: 105, message: { message_id: 2, chat: { id: Number(CHAT) }, text: 'sans auteur' } },
    { pas_un_update: true },
  ];
  const mock = await mockTelegram({ getUpdates: (_call, res) => reply(res, 200, { ok: true, result: updates }) });
  try {
    const result = await adapter(mock.url).poll('99', signal());
    assert.equal(result.nextCursor, '106');
    assert.deepEqual(result.items, [{
      adapter: 'telegram',
      accountId: 'perso',
      updateId: '103',
      messageId: '1030',
      chatId: CHAT,
      threadKey: null,
      senderId: USER,
      senderName: 'ada',
      text: 'bonjour 103',
      receivedAt: NOW.toISOString(),
      conversation: 'room',
      untrusted: true,
    }] satisfies ChannelInboundMessage[]);
    assert.deepEqual(mock.calls[0]?.body, { offset: 99, timeout: 0, allowed_updates: ['message'] });

    const first = await adapter(mock.url).poll(null, signal());
    assert.equal(first.nextCursor, '106');
    assert.equal('offset' in (mock.calls[1]?.body ?? {}), false);
  } finally {
    await mock.close();
  }
});

test('only a private chat with its own sender is direct; any other, odd or absent chat type is a room', async () => {
  const typed = (updateId: number, chat: Record<string, unknown>) => ({ ...message(updateId), message: { ...message(updateId).message, chat } });
  const updates = [
    typed(1, { id: Number(USER), type: 'private' }),
    typed(2, { id: 4343, type: 'private' }),
    typed(3, { id: Number(USER), type: 'group' }),
    typed(4, { id: Number(USER) }),
    typed(5, { id: Number(USER), type: 'supergroup' }),
    typed(6, { id: Number(USER), type: 'channel' }),
  ];
  const mock = await mockTelegram({ getUpdates: (_call, res) => reply(res, 200, { ok: true, result: updates }) });
  try {
    const { items } = await adapter(mock.url, { allowedChatIds: [], allowedUserIds: [USER] }).poll(null, signal());
    assert.deepEqual(items.map((item) => [item.updateId, item.conversation]), [['1', 'direct'], ['2', 'room'], ['3', 'room'], ['4', 'room'], ['5', 'room'], ['6', 'room']]);
  } finally {
    await mock.close();
  }
});

test('an odd chat type keeps the message as a room, and a private chat is direct only with its own positive sender', async () => {
  const typed = (updateId: number, chat: Record<string, unknown>, from = Number(USER)) =>
    ({ ...message(updateId), message: { ...message(updateId).message, from: { ...message(updateId).message.from, id: from }, chat } });
  const updates = [
    typed(1, { id: Number(USER), type: null }),
    typed(2, { id: Number(USER), type: 4 }),
    typed(3, { id: Number(USER), type: { kind: 'private' } }),
    typed(4, { id: Number(USER), type: 'private'.repeat(20) }),
    typed(5, { id: -100123, type: 'private' }, -100123),
    typed(6, { id: 0, type: 'private' }, 0),
    typed(7, { id: Number(USER), type: 'private' }),
  ];
  const mock = await mockTelegram({ getUpdates: (_call, res) => reply(res, 200, { ok: true, result: updates }) });
  try {
    const { items } = await adapter(mock.url, { allowedChatIds: [], allowedUserIds: [USER, '-100123', '0'] }).poll(null, signal());
    assert.deepEqual(items.map((item) => [item.updateId, item.conversation, item.text]), [
      ['1', 'room', 'bonjour 1'], ['2', 'room', 'bonjour 2'], ['3', 'room', 'bonjour 3'], ['4', 'room', 'bonjour 4'],
      ['5', 'room', 'bonjour 5'], ['6', 'room', 'bonjour 6'], ['7', 'direct', 'bonjour 7'],
    ]);
  } finally {
    await mock.close();
  }
});

test('an empty allowlist drops every message but still advances the cursor; an empty batch keeps it, and long inbound text is bounded with a marker', async () => {
  let batch: unknown[] = [message(7), message(8)];
  const mock = await mockTelegram({ getUpdates: (_call, res) => reply(res, 200, { ok: true, result: batch }) });
  try {
    assert.deepEqual(await adapter(mock.url, { allowedChatIds: [], allowedUserIds: [] }).poll(null, signal()), { items: [], nextCursor: '9' });
    batch = [];
    assert.deepEqual(await adapter(mock.url).poll('55', signal()), { items: [], nextCursor: '55' });
    batch = [message(55, { text: 'x'.repeat(CHANNEL_LIMITS.maxInboundChars * 2) })];
    const [item] = (await adapter(mock.url).poll('55', signal())).items;
    assert.equal(item?.text.length, CHANNEL_LIMITS.maxInboundChars);
    assert.ok(item?.text.endsWith(TRUNCATION_MARKER));
  } finally {
    await mock.close();
  }
});

test('a long reply is sent as ordered chunks within the Telegram limit, replying with the first only', async () => {
  let next = 500;
  const mock = await mockTelegram({ sendMessage: (_call, res) => reply(res, 200, { ok: true, result: { message_id: next++ } }) });
  try {
    const text = Array.from({ length: 300 }, (_, i) => `ligne ${i} ${'z'.repeat(20)}`).join('\n');
    const result = await adapter(mock.url).send({ chatId: CHAT, threadKey: '9', replyToMessageId: '1030' }, text, 'cle-1', signal());
    const bodies = mock.calls.map((call) => call.body);
    assert.ok(bodies.length >= 2);
    assert.deepEqual(result, { ok: true, remoteMessageIds: bodies.map((_, i) => String(500 + i)) });
    assert.equal(bodies.map((body) => body.text).join(''), text);
    assert.ok(bodies.every((body) => String(body.text).length <= 4096 && body.chat_id === CHAT && body.message_thread_id === 9));
    assert.equal(bodies[0]?.reply_to_message_id, 1030);
    assert.ok(bodies.slice(1).every((body) => !('reply_to_message_id' in body)));
    assert.equal(mock.calls[0]?.token, TOKEN);
  } finally {
    await mock.close();
  }
});

test('a clear rejection fails, while a timeout, a dropped socket or a 5xx after dispatch is unknown and never resent', async () => {
  let mode: 'reject' | 'hang' | 'drop' | 'error' = 'reject';
  const mock = await mockTelegram({
    sendMessage: (_call, res, req) => {
      if (mode === 'reject') reply(res, 400, { ok: false, description: `Bad Request: chat not found for bot${TOKEN}` });
      if (mode === 'drop') req.socket.destroy();
      if (mode === 'error') reply(res, 502, { ok: false, description: `gateway ${TOKEN}` });
    },
  });
  try {
    const telegram = adapter(mock.url, { requestTimeoutMs: 200 });
    const rejected = await telegram.send(target, 'bonjour', 'k1', signal());
    assert.equal(rejected.ok, false);
    assert.equal(!rejected.ok && rejected.outcome, 'failed');
    assert.ok(!rejected.ok && rejected.reason.includes('chat not found') && !rejected.reason.includes(TOKEN));

    for (const current of ['hang', 'drop', 'error'] as const) {
      mode = current;
      const before = mock.calls.length;
      const result = await telegram.send(target, 'bonjour', `k-${current}`, signal());
      assert.equal(!result.ok && result.outcome, 'unknown', current);
      assert.ok(!result.ok && !result.reason.includes(TOKEN), current);
      assert.equal(mock.calls.length, before + 1, `${current}: exactly one request`);
    }
  } finally {
    await mock.close();
  }
});

test('a chunk rejected after an earlier chunk was posted makes the whole send unknown', async () => {
  let count = 0;
  const mock = await mockTelegram({
    sendMessage: (_call, res) => (count++ === 0 ? reply(res, 200, { ok: true, result: { message_id: 1 } }) : reply(res, 400, { ok: false, description: 'Bad Request' })),
  });
  try {
    const result = await adapter(mock.url).send(target, 'a'.repeat(5000), 'k', signal());
    assert.deepEqual(result.ok ? null : [result.outcome, result.reason.startsWith('1/2 morceaux envoyés')], ['unknown', true]);
    assert.equal(mock.calls.length, 2);
  } finally {
    await mock.close();
  }
});

test('an invalid target, empty text, refused connection or pre-aborted signal fails before anything is posted', async () => {
  const mock = await mockTelegram({});
  const closedUrl = mock.url;
  await mock.close();
  const telegram = adapter(closedUrl);
  const outcomes = [
    await telegram.send({ ...target, chatId: 'abc' }, 'x', 'k', signal()),
    await telegram.send(target, '  \n ', 'k', signal()),
    await telegram.send(target, 'x', '', signal()),
    await telegram.send(target, 'x', 'k', AbortSignal.abort()),
    await telegram.send(target, 'x', 'k', signal()),
  ];
  assert.deepEqual(outcomes.map((result) => !result.ok && result.outcome), ['failed', 'failed', 'failed', 'failed', 'failed']);
  assert.equal(mock.calls.length, 0);
});

test('a refused or unreadable poll throws a redacted error that says whether to retry', async () => {
  let status = 401;
  let retryAfter = 3;
  const mock = await mockTelegram({ getUpdates: (_call, res) => reply(res, status, { ok: false, description: `Unauthorized ${TOKEN}`, parameters: { retry_after: retryAfter } }) });
  try {
    const telegram = adapter(mock.url);
    for (const [code, retryable, retryAfterMs] of [[401, false, null], [429, true, 3_000], [503, true, 3_000]] as const) {
      status = code;
      await assert.rejects(telegram.poll(null, signal()), (error: unknown) => {
        assert.ok(error instanceof ChannelRequestError);
        assert.equal(error.retryable, retryable);
        assert.equal(code === 401 ? null : error.retryAfterMs, retryAfterMs);
        assert.ok(!error.message.includes(TOKEN) && error.message.includes('[secret]'));
        return true;
      });
    }
    await assert.rejects(telegram.poll('pas-un-nombre', signal()), (error: unknown) => error instanceof ChannelRequestError && !error.retryable);
    status = 429;
    for (const [seconds, expected] of [[90, 90_000], [7_200, CHANNEL_LIMITS.maxRetryAfterMs]] as const) {
      retryAfter = seconds;
      await assert.rejects(telegram.poll(null, signal()), (error: unknown) => error instanceof ChannelRequestError && error.retryable && error.retryAfterMs === expected, 'a retry_after past the backoff ceiling is honored exactly, and only capped at one hour');
    }
    assert.equal(CHANNEL_LIMITS.maxRetryAfterMs, 3_600_000);
  } finally {
    await mock.close();
  }
});

test('the polling loop backs off on 503, saves the cursor after each batch, and stops on abort', async () => {
  let polls = 0;
  const offsets: unknown[] = [];
  const mock = await mockTelegram({
    getUpdates: (call, res) => {
      offsets.push(call.body.offset);
      polls += 1;
      if (polls <= 2) return reply(res, 503, { ok: false, description: 'Service Unavailable' });
      if (polls === 3) return reply(res, 200, { ok: true, result: [message(10), message(11, { isBot: true })] });
      if (polls === 4) return reply(res, 200, { ok: true, result: [message(12)] });
    },
  });
  const controller = new AbortController();
  const received: string[] = [];
  const saved: string[] = [];
  const waits: number[] = [];
  try {
    const loop = runTelegramPollingLoop({
      adapter: adapter(mock.url),
      cursor: () => saved.at(-1) ?? null,
      signal: controller.signal,
      backoffMs: { initial: 10, max: 15 },
      onMessage: (item) => { received.push(item.updateId); },
      saveCursor: (cursor) => {
        assert.equal(received.length, cursor === '12' ? 1 : 2, 'messages are handed over before their cursor is saved');
        saved.push(cursor);
      },
      onError: (error, wait) => {
        assert.ok(!error.message.includes(TOKEN));
        waits.push(wait);
      },
    });
    while (polls < 5) await new Promise((resolve) => setTimeout(resolve, 5));
    const started = Date.now();
    controller.abort();
    await loop;
    assert.ok(Date.now() - started < 1_000, 'abort ends a hanging long poll at once');
    assert.deepEqual(waits, [10, 15]);
    assert.deepEqual(received, ['10', '12']);
    assert.deepEqual(saved, ['12', '13']);
    assert.deepEqual(offsets, [undefined, undefined, undefined, 12, 13]);
  } finally {
    await mock.close();
  }
});

test('the polling loop stops with a redacted error when the token is refused', async () => {
  const mock = await mockTelegram({ getUpdates: (_call, res) => reply(res, 401, { ok: false, description: `Unauthorized ${TOKEN}` }) });
  try {
    await assert.rejects(
      runTelegramPollingLoop({ adapter: adapter(mock.url), cursor: () => null, signal: signal(), onMessage: () => {}, saveCursor: () => {} }),
      (error: unknown) => error instanceof ChannelRequestError && !error.message.includes(TOKEN),
    );
  } finally {
    await mock.close();
  }
});

test('the outbox guard never resends an unknown or sent key until an operator releases it', async () => {
  let mode: 'hang' | 'ok' = 'hang';
  const mock = await mockTelegram({
    sendMessage: (_call, res) => {
      if (mode === 'ok') reply(res, 200, { ok: true, result: { message_id: 77 } });
    },
  });
  try {
    const guard = new ChannelOutboxGuard(adapter(mock.url, { requestTimeoutMs: 150 }));
    assert.equal(guard.releaseUnknown('k'), false);
    const first = await guard.send(target, 'bonjour', 'k', signal());
    assert.equal(!first.ok && first.outcome, 'unknown');
    mode = 'ok';
    const again = await guard.send(target, 'bonjour', 'k', signal());
    assert.equal(!again.ok && again.outcome, 'unknown');
    assert.equal(mock.calls.length, 1, 'an unknown send is not retried automatically');

    assert.equal(guard.releaseUnknown('k'), true);
    assert.deepEqual(await guard.send(target, 'bonjour', 'k', signal()), { ok: true, remoteMessageIds: ['77'] });
    assert.deepEqual(await guard.send(target, 'bonjour', 'k', signal()), { ok: true, remoteMessageIds: ['77'] });
    assert.equal(mock.calls.length, 2, 'a sent key returns its first result');
  } finally {
    await mock.close();
  }
});

test('an abort after the request is sent is unknown, whether its reason looks like a refused connection or is null', async () => {
  const mock = await mockTelegram({ sendMessage: () => {} });
  try {
    for (const reason of [Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } }), null]) {
      const controller = new AbortController();
      const sent = mock.calls.length;
      const pending = adapter(mock.url).send(target, 'bonjour', 'k', controller.signal);
      while (mock.calls.length === sent) await new Promise((resolve) => setTimeout(resolve, 5));
      controller.abort(reason);
      assert.deepEqual(await pending, { ok: false, outcome: 'unknown', reason: 'annulé après l’envoi' }, String(reason));
    }
  } finally {
    await mock.close();
  }
});

const fakeAdapter = (accountId: string, send: ChannelAdapter['send']): ChannelAdapter => ({ kind: 'telegram', accountId, send });

test('a rejecting adapter leaves the outbox key unknown, so an operator can release it', async () => {
  let rejects = true;
  let calls = 0;
  const guard = new ChannelOutboxGuard(fakeAdapter('perso', async () => {
    calls += 1;
    if (rejects) throw new Error(`boom ${TOKEN}`);
    return { ok: true, remoteMessageIds: ['9'] };
  }));
  const first = await guard.send(target, 'x', 'k', signal());
  assert.equal(!first.ok && first.outcome, 'unknown');
  assert.ok(!first.ok && !first.reason.includes(TOKEN));
  assert.equal(!(await guard.send(target, 'x', 'k', signal())).ok, true);
  assert.equal(calls, 1, 'not retried automatically');
  assert.equal(guard.releaseUnknown('k'), true);
  rejects = false;
  assert.deepEqual(await guard.send(target, 'x', 'k', signal()), { ok: true, remoteMessageIds: ['9'] });
});

test('outbox keys of different accounts never collide, even when the account or key holds a colon', async () => {
  const store = new Map();
  const sent: string[] = [];
  const send = (accountId: string): ChannelAdapter['send'] => async (_target, _text, key) => {
    sent.push(`${accountId}|${key}`);
    return { ok: true, remoteMessageIds: [accountId] };
  };
  const first = new ChannelOutboxGuard(fakeAdapter('a:b', send('a:b')), store);
  const second = new ChannelOutboxGuard(fakeAdapter('a', send('a')), store);
  assert.deepEqual(await first.send(target, 'x', 'c', signal()), { ok: true, remoteMessageIds: ['a:b'] });
  assert.deepEqual(await second.send(target, 'x', 'b:c', signal()), { ok: true, remoteMessageIds: ['a'] });
  assert.deepEqual(sent, ['a:b|c', 'a|b:c']);
  assert.equal(store.size, 2);
});
