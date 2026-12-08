import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ChannelInboundMessage, ChannelSendResult } from '../src/channel-adapter.js';
import { ChannelConfigError } from '../src/channel-adapter.js';
import { ChannelsReplySchema } from '../src/channel-protocol.js';
import {
  createChannelRuntime,
  createThreadReplyHandler,
  parseChannelAllowlist,
  takeChannelConfig,
  type ChannelEnvConfig,
  type ChannelInboundHandler,
  type ChannelRuntime,
} from '../src/channel-runtime.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import type { Engine, RunInput } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import type { EngineStatus } from '../src/protocol.js';
import { openStore } from '../src/store.js';
import { createWorker } from '../src/worker.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TG_TOKEN = '987654321:RUNTIME-secret_token-ne-doit-jamais-fuir';
const APP_TOKEN = 'xapp-1-A0RUN-secret-app-token';
const BOT_TOKEN = 'xoxb-1-runtime-secret-bot-token';
const TG_USER = '424242';
const TG_STRANGER = '777777';
const SLACK_CHANNEL = 'C0RUNALLOW';
const SLACK_USER = 'U0RUNALLOW';
const CSRF = 'c'.repeat(64);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const FAST = { backoffMs: { initial: 10, max: 20 }, pollTimeoutSeconds: 0 };

async function until(condition: () => boolean, label: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((r) => server.close(() => r()));
}

const tgUpdate = (updateId: number, user: string, text: string) => ({
  update_id: updateId,
  message: { message_id: updateId * 10, from: { id: Number(user), is_bot: false, username: 'ada' }, chat: { id: Number(user), type: 'private' }, text },
});

type TgCall = { token: string; method: string; body: Record<string, unknown> };

/** A local Bot API: hands out `updates` once per poll cursor, then empty batches, and answers `sendMessage` with `send`. */
async function fakeTelegram(options: { updates?: unknown[]; send?: (call: TgCall, res: ServerResponse) => void; getUpdates?: (res: ServerResponse) => boolean } = {}) {
  const calls: TgCall[] = [];
  let next = 1;
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const match = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '');
    const call = { token: decodeURIComponent(match?.[1] ?? ''), method: match?.[2] ?? '', body: JSON.parse(Buffer.concat(parts).toString() || '{}') as Record<string, unknown> };
    calls.push(call);
    if (call.method === 'getUpdates') {
      if (options.getUpdates?.(res)) return;
      const offset = typeof call.body.offset === 'number' ? call.body.offset : 0;
      const batch = (options.updates ?? []).filter((u) => (u as { update_id: number }).update_id >= offset);
      if (batch.length === 0) return void setTimeout(() => reply(res, 200, { ok: true, result: [] }), 20);
      return reply(res, 200, { ok: true, result: batch });
    }
    if (call.method === 'sendMessage') {
      if (options.send) return options.send(call, res);
      return reply(res, 200, { ok: true, result: { message_id: 9000 + next++ } });
    }
    reply(res, 404, { ok: false, description: 'Not Found' });
  });
  const url = await listen(server);
  return { url, calls, sends: () => calls.filter((c) => c.method === 'sendMessage'), close: () => closeServer(server) };
}

function frame(opcode: number, payload: Buffer): Buffer {
  const header = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length]) : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

/** A local Slack Web API plus a minimal RFC 6455 Socket Mode peer (short frames only). */
async function fakeSlack(onSocket: (send: (value: unknown) => void) => void) {
  const posts: Array<Record<string, unknown>> = [];
  const acks: string[] = [];
  const authorizations: string[] = [];
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    authorizations.push(req.headers.authorization ?? '');
    const method = (req.url ?? '').replace(/^\/api\//, '');
    if (method === 'apps.connections.open') return reply(res, 200, { ok: true, url: `${url.replace('http', 'ws')}/socket?ticket=secret-ticket` });
    if (method === 'chat.postMessage') {
      posts.push(JSON.parse(Buffer.concat(parts).toString()) as Record<string, unknown>);
      return reply(res, 200, { ok: true, ts: `1700000001.00010${posts.length}` });
    }
    reply(res, 404, { ok: false, error: 'unknown_method' });
  });
  server.on('upgrade', (req: IncomingMessage, socket: Socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${WS_GUID}`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    socket.on('data', (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 6) {
        const opcode = buffer[0]! & 0x0f;
        const length = buffer[1]! & 0x7f;
        if (buffer.length < 6 + length) return;
        const mask = buffer.subarray(2, 6);
        const payload = Buffer.from(buffer.subarray(6, 6 + length).map((byte, i) => byte ^ mask[i % 4]!));
        buffer = buffer.subarray(6 + length);
        if (opcode === 0x1) acks.push((JSON.parse(payload.toString()) as { envelope_id: string }).envelope_id);
        if (opcode === 0x8) socket.end(frame(0x8, payload.subarray(0, 2)));
      }
    });
    const send = (value: unknown) => socket.write(frame(0x1, Buffer.from(JSON.stringify(value))));
    send({ type: 'hello' });
    onSocket(send);
  });
  const url = await listen(server);
  return { api: `${url}/api`, posts, acks, authorizations, close: () => closeServer(server) };
}

const slackEvent = (n: number, user: string, text: string) => ({
  envelope_id: `env-${n}`,
  type: 'events_api',
  payload: { type: 'event_callback', event_id: `Ev${n}`, event: { type: 'message', channel: SLACK_CHANNEL, user, text, ts: `1700000000.00010${n}` } },
});

const config = (overrides: Partial<ChannelEnvConfig> = {}): ChannelEnvConfig => ({ telegram: null, slack: null, allowInsecureLoopbackForTest: true, ...overrides });
const telegram = (url: string, allowlist = `user:${TG_USER}`) =>
  takeChannelConfig({ EZRABOT_TELEGRAM_TOKEN: TG_TOKEN, EZRABOT_TELEGRAM_ALLOWLIST: allowlist, EZRABOT_TELEGRAM_API_BASE: url, EZRABOT_CHANNELS_INSECURE_LOOPBACK_FOR_TEST: '1' });

const READY: EngineStatus = { state: 'ready', account: 'chatgpt', models: [{ id: 'fake', displayName: 'Fake', isDefault: true, efforts: ['low'], defaultEffort: 'low', speeds: [] }] };

/** Answers every chat turn with a fixed text that quotes the request. */
function echoEngine(): Engine {
  return {
    status: () => READY,
    catalog: async () => READY,
    close: async () => {},
    onUsage: () => () => {},
    run: ({ turn, onStage, onThread, onTurn, depart }: RunInput) => new Promise<EngineOutcome>((done) => {
      onThread('t1');
      onTurn('u1');
      onStage('writing');
      const departure = depart();
      if (!departure.ok) return done({ kind: 'failed', code: 'admission_refused', message: departure.reason });
      const request = turn.input.split('\n').at(-1) ?? '';
      done({ kind: 'succeeded', reply: { reply: `Réponse à : ${request}`, deliverable: null }, used: { model: 'fake', effort: 'low', speed: 'standard' }, threadId: 't1', turnId: 'u1' });
    }),
  };
}

function openLocalStore() {
  return openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-channels-')), 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const url = await listen(probe);
  await closeServer(probe);
  return Number(new URL(url).port);
}

async function httpWith(channels: ChannelRuntime | undefined) {
  const port = await freePort();
  const store = openLocalStore();
  const engine = echoEngine();
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const server = createHttpServer({ store, worker, engine, port, root, csrfToken: CSRF, ...(channels ? { channels } : {}) });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    close: async () => {
      await worker.close();
      await closeServer(server);
      store.close();
    },
  };
}

test('la configuration se lit dans l’environnement et la liste vide garde le canal fermé', async () => {
  assert.deepEqual(parseChannelAllowlist('chat:-1001, user:42 43 user:42'), { chatIds: ['-1001'], userIds: ['42', '43'] });
  assert.deepEqual(parseChannelAllowlist(undefined), { chatIds: [], userIds: [] });
  assert.throws(() => parseChannelAllowlist('user:<script>'), ChannelConfigError);
  // A malformed entry must never count as an identifier: it would bypass the empty-allowlist refusal.
  for (const entry of ['chat:', 'user:', 'channel:C123', 'chat:a:b', ':42', 'chat::1']) {
    assert.throws(() => parseChannelAllowlist(entry), ChannelConfigError, entry);
  }
  assert.throws(() => takeChannelConfig({ EZRABOT_TELEGRAM_TOKEN: TG_TOKEN, EZRABOT_TELEGRAM_ALLOWLIST: 'chat:' }), ChannelConfigError);
  assert.throws(() => takeChannelConfig({ EZRABOT_SLACK_APP_TOKEN: APP_TOKEN }), ChannelConfigError);
  assert.deepEqual(takeChannelConfig({}), { telegram: null, slack: null, allowInsecureLoopbackForTest: false });

  const tg = await fakeTelegram();
  const runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url, '').telegram }), onMessage: () => assert.fail('aucun message attendu'), ...FAST });
  const [status] = await runtime.start();
  assert.equal(status?.state, 'disabled');
  assert.equal(status?.running, false);
  assert.equal(status?.allowlistCount, 0);
  assert.match(status?.reason ?? '', /Liste autorisée vide/);
  assert.equal((await runtime.startChannel('telegram')).running, false);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(tg.calls.length, 0, 'un canal sans liste autorisée n’ouvre aucune connexion');
  assert.deepEqual(runtime.status().map((s) => s.state), ['disabled', 'unconfigured']);
  await runtime.stop();
  await tg.close();
});

test('Telegram : un message autorisé entre dans le fil, la réponse repart une fois, un inconnu est ignoré', async () => {
  const tg = await fakeTelegram({ updates: [tgUpdate(5, TG_STRANGER, 'je ne suis pas autorisé'), tgUpdate(6, TG_USER, 'bonjour EzraBot')] });
  const store = openLocalStore();
  const engine = echoEngine();
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage: createThreadReplyHandler({ store, worker }), ...FAST });
  const [status] = await runtime.start();
  assert.equal(status?.state, 'running');
  await until(() => tg.sends().length === 1, 'réponse Telegram');
  const view = store.view();
  const asked = view.messages.filter((m) => m.role === 'user');
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.text, '[Telegram · ada] bonjour EzraBot');
  assert.ok(!view.messages.some((m) => m.text.includes('pas autorisé')));
  const sent = tg.sends()[0]!;
  assert.equal(sent.body.chat_id, TG_USER);
  assert.equal(sent.body.reply_to_message_id, 60);
  assert.match(String(sent.body.text), /^Réponse à : .*bonjour EzraBot/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(tg.sends().length, 1, 'aucune réponse en double');
  await runtime.stop();
  assert.equal(runtime.status()[0]?.running, false);
  assert.equal(runtime.status()[0]?.state, 'stopped');
  await worker.close();
  store.close();
  await tg.close();
});

test('ChannelOutboxGuard : une issue unknown ne déclenche jamais un second envoi, même après redémarrage du canal', async () => {
  const tg = await fakeTelegram({ updates: [tgUpdate(9, TG_USER, 'salut')], send: (_call, res) => reply(res, 502, { ok: false, description: 'Bad Gateway' }) });
  const results: ChannelSendResult[] = [];
  const seen: ChannelInboundMessage[] = [];
  const onMessage: ChannelInboundHandler = async (message, send) => {
    seen.push(message);
    results.push(await send('première réponse'));
    results.push(await send('première réponse'));
  };
  const runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage, ...FAST });
  await runtime.start();
  await until(() => results.length === 2, 'deux tentatives');
  assert.deepEqual(results.map((r) => (r.ok ? 'ok' : r.outcome)), ['unknown', 'unknown']);
  assert.equal(tg.sends().length, 1);
  // A restart forgets the in-memory cursor: Telegram hands the same update again.
  await runtime.stopChannel('telegram');
  await runtime.startChannel('telegram');
  await until(() => results.length === 4, 'mise à jour rejouée');
  assert.deepEqual(results.slice(2).map((r) => (r.ok ? 'ok' : r.outcome)), ['unknown', 'unknown']);
  assert.equal(seen.length, 2);
  assert.equal(tg.sends().length, 1, 'la clé incertaine reste bloquée');
  await runtime.stop();
  await tg.close();
});

test('un démarrage demandé pendant l’arrêt attend la fin de l’arrêt et laisse le canal en marche', async () => {
  const tg = await fakeTelegram();
  const runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage: () => {}, ...FAST });
  await runtime.start();
  await until(() => tg.calls.length > 0, 'premier sondage');
  const [stopped, started] = await Promise.all([runtime.stopChannel('telegram'), runtime.startChannel('telegram')]);
  assert.equal(stopped.running, false);
  assert.equal(started.running, true);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(runtime.status()[0]?.running, true, 'le canal reste en marche après l’arrêt précédent');
  await runtime.stop();
  await tg.close();
});

test('stop() pendant start() ne laisse aucun canal en marche, et plus rien ne redémarre', async () => {
  const tg = await fakeTelegram();
  const slack = await fakeSlack(() => {});
  const runtime = createChannelRuntime({
    config: config({
      telegram: telegram(tg.url).telegram,
      slack: takeChannelConfig({ EZRABOT_SLACK_APP_TOKEN: APP_TOKEN, EZRABOT_SLACK_BOT_TOKEN: BOT_TOKEN, EZRABOT_SLACK_ALLOWLIST: SLACK_USER, EZRABOT_SLACK_API_BASE: slack.api }).slack,
    }),
    onMessage: () => {},
    ...FAST,
  });
  const starting = runtime.start();
  await runtime.stop();
  await starting;
  assert.deepEqual(runtime.status().map((s) => s.running), [false, false]);
  assert.equal((await runtime.startChannel('slack')).running, false);
  const calls = tg.calls.length + slack.authorizations.length;
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(runtime.status().map((s) => s.running), [false, false]);
  assert.equal(tg.calls.length + slack.authorizations.length, calls, 'aucune connexion après stop()');
  await tg.close();
  await slack.close();
});

test('une clé de réponse reste sous la limite d’idempotence, même pour un identifiant Slack très long', async () => {
  const longId = `Ev${'x'.repeat(198)}`;
  const slack = await fakeSlack((send) => send({ ...slackEvent(3, SLACK_USER, 'long'), payload: { ...slackEvent(3, SLACK_USER, 'long').payload, event_id: longId } }));
  const results: ChannelSendResult[] = [];
  const runtime = createChannelRuntime({
    config: config({ slack: takeChannelConfig({ EZRABOT_SLACK_APP_TOKEN: APP_TOKEN, EZRABOT_SLACK_BOT_TOKEN: BOT_TOKEN, EZRABOT_SLACK_ALLOWLIST: SLACK_USER, EZRABOT_SLACK_API_BASE: slack.api }).slack }),
    onMessage: async (message, send) => {
      assert.equal(message.updateId, longId);
      results.push(await send('réponse'));
    },
    ...FAST,
  });
  await runtime.start();
  await until(() => results.length === 1, 'réponse longue');
  assert.equal(results[0]?.ok, true);
  assert.equal(slack.posts.length, 1);
  await runtime.stop();
  await slack.close();
});

test('Slack : Socket Mode livre un message autorisé, acquitte tout et répond dans le fil', async () => {
  const slack = await fakeSlack((send) => {
    send(slackEvent(1, 'U0STRANGER', 'intrus'));
    send(slackEvent(2, SLACK_USER, 'bonjour Slack'));
  });
  const seen: string[] = [];
  const results: ChannelSendResult[] = [];
  const runtime = createChannelRuntime({
    config: config({ slack: takeChannelConfig({ EZRABOT_SLACK_APP_TOKEN: APP_TOKEN, EZRABOT_SLACK_BOT_TOKEN: BOT_TOKEN, EZRABOT_SLACK_ALLOWLIST: `chat:${SLACK_CHANNEL} user:${SLACK_USER}`, EZRABOT_SLACK_API_BASE: slack.api }).slack }),
    onMessage: async (message, send) => {
      seen.push(message.text);
      results.push(await send(`écho : ${message.text}`));
    },
    ...FAST,
  });
  await runtime.start();
  await until(() => results.length === 1 && slack.acks.length === 2, 'réponse Slack');
  assert.deepEqual(seen, ['bonjour Slack']);
  assert.deepEqual(slack.acks, ['env-1', 'env-2']);
  assert.deepEqual(slack.posts, [{ channel: SLACK_CHANNEL, text: 'écho : bonjour Slack', thread_ts: '1700000000.000102' }]);
  assert.ok(slack.authorizations.includes(`Bearer ${APP_TOKEN}`) && slack.authorizations.includes(`Bearer ${BOT_TOKEN}`));
  assert.equal(runtime.status()[1]?.state, 'running');
  await runtime.stop();
  assert.equal(runtime.status()[1]?.state, 'stopped');
  await slack.close();
});

test('aucun secret dans GET /api/channels ni dans les erreurs', async () => {
  const tg = await fakeTelegram({ getUpdates: (res) => (reply(res, 401, { ok: false, description: `Unauthorized for ${TG_TOKEN} (${encodeURIComponent(TG_TOKEN)})` }), true) });
  const runtime = createChannelRuntime({
    config: config({
      telegram: telegram(tg.url, `user:${TG_USER} chat:-1009876543`).telegram,
      slack: takeChannelConfig({ EZRABOT_SLACK_APP_TOKEN: 'xapp-bad token', EZRABOT_SLACK_BOT_TOKEN: BOT_TOKEN, EZRABOT_SLACK_ALLOWLIST: SLACK_USER }).slack,
    }),
    onMessage: () => {},
    ...FAST,
  });
  await runtime.start();
  await until(() => runtime.status()[0]?.state === 'error', 'erreur Telegram');
  const http = await httpWith(runtime);
  const response = await fetch(`${http.base}/api/channels`, { headers: { 'x-mino-csrf': CSRF } });
  assert.equal(response.status, 200);
  const raw = await response.text();
  const parsed = ChannelsReplySchema.parse(JSON.parse(raw));
  for (const secret of [TG_TOKEN, encodeURIComponent(TG_TOKEN), 'RUNTIME-secret', APP_TOKEN, 'xapp-bad', BOT_TOKEN, TG_USER, '-1009876543', SLACK_USER]) {
    assert.ok(!raw.includes(secret), `fuite : ${secret}`);
  }
  const [tgStatus, slackStatus] = parsed.channels;
  assert.equal(tgStatus?.state, 'error');
  assert.match(tgStatus?.lastError ?? '', /401.*\[secret\]/);
  assert.deepEqual(tgStatus?.maskedAllowlist, ['chat:-1••••43', 'user:42••••42']);
  assert.equal(tgStatus?.allowlistCount, 2);
  assert.equal(slackStatus?.state, 'disabled');
  assert.match(slackStatus?.reason ?? '', /Configuration refusée/);
  await runtime.stop();
  await http.close();
  await tg.close();
});

test('/api/channels reste réservé à la page locale', async () => {
  const tg = await fakeTelegram();
  const runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage: () => {}, ...FAST });
  const http = await httpWith(runtime);
  const local = { origin: http.base, 'x-mino-csrf': CSRF, 'content-type': 'application/json' };
  const post = (path: string, headers: Record<string, string>) => fetch(`${http.base}${path}`, { method: 'POST', headers, body: '{}' });

  assert.equal((await fetch(`${http.base}/api/channels`)).status, 403);
  assert.equal((await fetch(`${http.base}/api/channels`, { headers: { 'x-mino-csrf': 'x'.repeat(64) } })).status, 403);
  assert.equal((await post('/api/channels/telegram/start', { ...local, origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/api/channels/telegram/start', { 'x-mino-csrf': CSRF, 'content-type': 'application/json' })).status, 403);
  assert.equal((await post('/api/channels/telegram/start', { origin: http.base, 'content-type': 'application/json' })).status, 403);
  assert.equal((await post('/api/channels/telegram/start', { ...local, 'content-type': 'text/plain' })).status, 415);
  assert.equal(runtime.status()[0]?.running, false, 'aucun refus ne démarre le canal');
  assert.equal((await post('/api/channels/discord/start', local)).status, 404);
  assert.equal((await fetch(`${http.base}/api/channels/telegram/start`, { headers: local })).status, 405);

  const started = ChannelsReplySchema.parse(await (await post('/api/channels/telegram/start', local)).json());
  assert.equal(started.channels[0]?.running, true);
  await until(() => tg.calls.some((c) => c.method === 'getUpdates'), 'premier sondage');
  const stopped = ChannelsReplySchema.parse(await (await post('/api/channels/telegram/stop', local)).json());
  assert.equal(stopped.channels[0]?.running, false);
  assert.equal(stopped.channels[0]?.state, 'stopped');

  const none = await httpWith(undefined);
  assert.equal((await fetch(`${none.base}/api/channels`, { headers: { 'x-mino-csrf': CSRF } })).status, 503);
  await none.close();
  await runtime.stop();
  await http.close();
  await tg.close();
});
