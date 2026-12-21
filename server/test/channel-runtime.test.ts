import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { ChannelInboundMessage, ChannelSendResult } from '../src/channel-adapter.js';
import { ChannelConfigError } from '../src/channel-adapter.js';
import { ChannelsReplySchema } from '../src/channel-protocol.js';
import {
  channelRequestId,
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
import { pcSession, sessionFetch as fetch } from './fixtures/pc-session.js';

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
const ledgerStores: { close(): void }[] = [];
after(() => { for (const store of ledgerStores) store.close(); });
/** A fresh durable channel ledger, closed after the file. */
function ledger() {
  const store = openLocalStore();
  ledgerStores.push(store);
  return store.channels;
}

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

const tgUpdate = (updateId: number, user: string, text: string, chat = user) => ({
  update_id: updateId,
  message: { message_id: updateId * 10, from: { id: Number(user), is_bot: false, username: 'ada' }, chat: { id: Number(chat), type: chat === user ? 'private' : 'group' }, text },
});

type TgCall = { token: string; method: string; body: Record<string, unknown> };

/**
 * A local Bot API: hands out `updates` once per poll cursor, then empty batches, and answers `sendMessage` with `send`.
 * `getMe` names the bot after the token's prefix unless `getMe` answers first.
 */
async function fakeTelegram(options: {
  updates?: unknown[];
  send?: (call: TgCall, res: ServerResponse) => void;
  getUpdates?: (res: ServerResponse) => boolean;
  getMe?: (call: TgCall, res: ServerResponse) => boolean;
} = {}) {
  const calls: TgCall[] = [];
  let next = 1;
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const match = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '');
    const call = { token: decodeURIComponent(match?.[1] ?? ''), method: match?.[2] ?? '', body: JSON.parse(Buffer.concat(parts).toString() || '{}') as Record<string, unknown> };
    calls.push(call);
    if (call.method === 'getMe') {
      if (options.getMe?.(call, res)) return;
      return reply(res, 200, { ok: true, result: { id: Number(call.token.split(':')[0]), is_bot: true, first_name: 'Synthétique' } });
    }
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
async function fakeSlack(onSocket: (send: (value: unknown) => void) => void, postStatus: (attempt: number) => number = () => 200) {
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
      const status = postStatus(posts.length);
      if (status !== 200) return reply(res, status, { ok: false, error: 'internal_error' });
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
  const server = createHttpServer({ sessions: pcSession(port).sessions, store, worker, engine, port, root, csrfToken: CSRF, ...(channels ? { channels } : {}) });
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
  for (const entry of ['chat:', 'user:', 'channel:C123', 'chat:a:b', ':42', 'chat::1', BOT_TOKEN, `user:${APP_TOKEN}`, 'chat:XOXP-1-2', 'xoxs-1', 'xoxa-2', 'xoxr-3']) {
    assert.throws(() => parseChannelAllowlist(entry), ChannelConfigError, entry);
  }
  assert.throws(() => takeChannelConfig({ EZRABOT_TELEGRAM_TOKEN: TG_TOKEN, EZRABOT_TELEGRAM_ALLOWLIST: 'chat:' }), ChannelConfigError);
  assert.throws(() => takeChannelConfig({ EZRABOT_SLACK_APP_TOKEN: APP_TOKEN }), ChannelConfigError);
  assert.deepEqual(takeChannelConfig({}), { telegram: null, slack: null, allowInsecureLoopbackForTest: false });
  const env: NodeJS.ProcessEnv = { PATH: '/bin', EZRABOT_TELEGRAM_TOKEN: TG_TOKEN, EZRABOT_SLACK_APP_TOKEN: APP_TOKEN, EZRABOT_SLACK_BOT_TOKEN: BOT_TOKEN, EZRABOT_SLACK_ALLOWLIST: SLACK_USER };
  assert.equal(takeChannelConfig(env).slack?.botToken, BOT_TOKEN);
  assert.deepEqual(env, { PATH: '/bin', EZRABOT_SLACK_ALLOWLIST: SLACK_USER }, 'les jetons quittent l’environnement du serveur dès leur lecture');

  const tg = await fakeTelegram();
  const runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url, '').telegram }), onMessage: () => assert.fail('aucun message attendu'), ...FAST, ledger: ledger() });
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
  const runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage: createThreadReplyHandler({ store, worker }), ...FAST, ledger: store.channels });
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
  const runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage, ...FAST, ledger: ledger() });
  await runtime.start();
  await until(() => results.length === 2, 'deux tentatives');
  assert.deepEqual(results.map((r) => (r.ok ? 'ok' : r.outcome)), ['unknown', 'unknown']);
  assert.equal(tg.sends().length, 1);
  // The cursor and the receipt are durable: a restart of the channel does not hand the same update again.
  const polls = () => tg.calls.filter((c) => c.method === 'getUpdates').length;
  await runtime.stopChannel('telegram');
  const before = polls();
  await runtime.startChannel('telegram');
  await until(() => polls() >= before + 2, 'nouveaux sondages');
  assert.equal(seen.length, 1);
  assert.equal(tg.sends().length, 1, 'la clé incertaine reste bloquée');
  assert.equal(runtime.status()[0]?.unknownOutboxCount, 1);
  await runtime.stop();
  await tg.close();
});

test('un démarrage demandé pendant l’arrêt attend la fin de l’arrêt et laisse le canal en marche', async () => {
  const tg = await fakeTelegram();
  const runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage: () => {}, ...FAST, ledger: ledger() });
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
    ...FAST, ledger: ledger(),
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
    ...FAST, ledger: ledger(),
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
    ...FAST, ledger: ledger(),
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
    ...FAST, ledger: ledger(),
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
  const runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage: () => {}, ...FAST, ledger: ledger() });
  const http = await httpWith(runtime);
  const local = { origin: http.base, 'x-mino-csrf': CSRF, 'content-type': 'application/json' };
  const post = (path: string, headers: Record<string, string>) => fetch(`${http.base}${path}`, { method: 'POST', headers, body: '{}' });

  assert.equal((await fetch(`${http.base}/api/channels`)).status, 403);
  assert.equal((await fetch(`${http.base}/api/channels`, { headers: { 'x-mino-csrf': 'x'.repeat(64) } })).status, 403);
  assert.equal((await post('/api/channels/telegram/start', { ...local, origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/api/channels/telegram/start', { 'x-mino-csrf': CSRF, 'content-type': 'application/json' })).status, 403);
  assert.equal((await post('/api/channels/telegram/start', { origin: http.base, 'content-type': 'application/json' })).status, 403);
  assert.equal((await post('/api/channels/telegram/start', { ...local, 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post('/api/channels/telegram/start', { ...local, 'content-type': 'application/jsonx' })).status, 415);
  assert.equal((await post('/api/channels/telegram/start', { ...local, 'content-type': 'application/json-patch+json' })).status, 415);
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

test('/api/channels/:channel/config garde la liste et le Bot en SQLite, sans jeton, et ils survivent au redémarrage', async () => {
  const tg = await fakeTelegram();
  const path = join(mkdtempSync(join(tmpdir(), 'mino-channels-')), 'mino.sqlite');
  const mascotsFile = loadMascots(join(root, 'assets/mascots.json'));
  let store = openStore({ path, mascots: mascotsFile });
  const botId = store.view().bots.at(-1)!.id;
  let runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url, '').telegram }), onMessage: () => {}, ...FAST, ledger: store.channels });
  const http = await httpWith(runtime);
  const local = { origin: http.base, 'x-mino-csrf': CSRF, 'content-type': 'application/json' };
  const configure = (body: unknown, headers: Record<string, string> = local) =>
    fetch(`${http.base}/api/channels/telegram/config`, { method: 'POST', headers, body: JSON.stringify(body) });

  assert.equal((await runtime.start())[0]?.state, 'disabled', 'aucune liste : le canal reste fermé');
  assert.equal((await configure({ allowlist: ['user:42'], botId: null }, { ...local, origin: 'https://evil.example' })).status, 403);
  for (const allowlist of [['chat:'], ['user:42 chat:1'], ['user:42,43'], ['channel:C1'], ['user:<x>'], [BOT_TOKEN], [`user:${APP_TOKEN}`]]) {
    assert.equal((await configure({ allowlist, botId: null })).status, 400, JSON.stringify(allowlist));
  }
  assert.equal((await configure({ allowlist: ['user:42'], botId: 'inconnu' })).status, 400);
  assert.equal((await configure({ allowlist: ['user:42'], botId: null, token: TG_TOKEN })).status, 400, 'aucun champ en plus');

  const response = await configure({ allowlist: ['chat:-100123', 'user:424242'], botId });
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.ok(!text.includes(TG_TOKEN) && !text.includes('-100123') && !text.includes('424242'), 'aucun jeton ni identifiant complet');
  const [saved] = ChannelsReplySchema.parse(JSON.parse(text)).channels;
  assert.deepEqual([saved?.allowlistCount, saved?.botId, saved?.unknownOutboxCount, saved?.state], [2, botId, 0, 'running'], 'activé et enfin autorisé : le canal démarre');
  const aimed = ChannelsReplySchema.parse(await (await configure({ botId: null })).json());
  assert.deepEqual([aimed.channels[0]?.allowlistCount, aimed.channels[0]?.botId], [2, null], 'un champ absent garde sa valeur');
  assert.equal((await configure({})).status, 400);
  await configure({ botId });
  const stopped = ChannelsReplySchema.parse(await (await fetch(`${http.base}/api/channels/telegram/stop`, { method: 'POST', headers: local, body: '{}' })).json());
  assert.equal(stopped.channels[0]?.enabled, false);
  assert.equal((await fetch(`${http.base}/api/channels/telegram/release-unknown`, { method: 'POST', headers: local, body: '{}' })).status, 200);
  await runtime.stop();
  await http.close();
  store.close();
  const raw = new DatabaseSync(path);
  const settingsRows = JSON.stringify(raw.prepare('SELECT * FROM channel_settings').all());
  assert.ok(!settingsRows.includes(TG_TOKEN) && !settingsRows.includes(BOT_TOKEN) && !settingsRows.includes(APP_TOKEN));
  raw.close();

  store = openStore({ path, mascots: mascotsFile });
  runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url, '').telegram }), onMessage: () => {}, ...FAST, ledger: store.channels });
  const [after] = await runtime.start();
  assert.deepEqual([after?.allowlistCount, after?.botId, after?.enabled, after?.running], [2, botId, false, false], 'arrêté depuis le PC, il reste arrêté');
  assert.equal((await runtime.startChannel('telegram')).running, true, 'la liste sauvée remplace la liste vide de l’environnement');
  await runtime.stop();
  store.close();
  await tg.close();
});

test('changer le Bot seul ne relance pas le canal ; une première liste autorisée le démarre', async () => {
  const tg = await fakeTelegram();
  const store = openLocalStore();
  const botId = store.view().bots.at(-1)!.id;
  const log: Record<string, unknown>[] = [];
  const runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url, '').telegram }), onMessage: () => {}, log: (entry) => log.push(entry), ...FAST, ledger: store.channels });
  assert.equal((await runtime.start())[0]?.state, 'disabled');
  const started = await runtime.configure('telegram', { allowlist: { chatIds: [], userIds: [TG_USER] } });
  assert.equal(started?.running, true, 'activé et enfin autorisé : le canal démarre sans action manuelle');
  await until(() => tg.calls.some((c) => c.method === 'getUpdates'), 'premier sondage');

  log.length = 0;
  const aimed = await runtime.configure('telegram', { botId });
  assert.deepEqual([aimed?.running, aimed?.botId, store.channels.settings('telegram')?.botId], [true, botId, botId]);
  assert.deepEqual(log.filter((entry) => entry.state === 'stopped'), [], 'le Bot seul n’arrête pas la boucle');

  await runtime.stopChannel('telegram');
  assert.equal((await runtime.configure('telegram', { allowlist: { chatIds: [], userIds: ['55'] } }))?.running, false, 'arrêté depuis le PC, il reste arrêté');
  await runtime.stop();
  store.close();
  await tg.close();
});

test('une réponse abandonnée par l’arrêt ne laisse aucun reçu', async () => {
  const tg = await fakeTelegram({ updates: [tgUpdate(21, TG_USER, 'lent')] });
  const channels = ledger();
  let received: ChannelInboundMessage | null = null;
  const runtime = createChannelRuntime({
    config: config({ telegram: telegram(tg.url).telegram }),
    onMessage: (message, _reply, signal) => new Promise<void>((done) => {
      received = message;
      signal.addEventListener('abort', () => done(), { once: true });
    }),
    ...FAST, ledger: channels,
  });
  await runtime.start();
  await until(() => received !== null, 'message reçu');
  await runtime.stop();
  assert.equal(channels.seen(received!), false, 'la réponse abandonnée reste à faire');
  await tg.close();
});

test('release-unknown : la réponse bloquée repart une fois, sans nouveau tour, après l’action de l’opérateur', async () => {
  let redeliver = false;
  let served = 0;
  let attempts = 0;
  const update = tgUpdate(31, TG_USER, 'réponds-moi');
  const tg = await fakeTelegram({
    updates: [update],
    // The first send ends in a 502: its outcome is unknown. Later sends succeed.
    send: (_call, res) => (attempts++ === 0 ? reply(res, 502, { ok: false, description: 'Bad Gateway' }) : reply(res, 200, { ok: true, result: { message_id: 9100 + attempts } })),
    // Telegram hands the same update again, as after a lost acknowledgement.
    getUpdates: (res) => {
      if (!redeliver) return false;
      served += 1;
      reply(res, 200, { ok: true, result: [update] });
      return true;
    },
  });
  const store = openLocalStore();
  const engine = echoEngine();
  let turns = 0;
  const counted: Engine = { ...engine, run: (input) => { turns += 1; return engine.run(input); } };
  const worker = createWorker({ store, engines: { chat: counted, doc: counted } });
  const runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage: createThreadReplyHandler({ store, worker }), ...FAST, ledger: store.channels });
  const http = await httpWith(runtime);
  const message = { adapter: 'telegram' as const, accountId: '987654321', updateId: '31' };
  await runtime.start();
  await until(() => runtime.status()[0]?.unknownOutboxCount === 1 && store.channels.seen(message), 'envoi incertain');
  assert.equal(tg.sends().length, 1);

  // The polling loop keeps its own receipts: a new loop, as after a restart, sees the redelivered update. A poll of
  // the stopped loop may still reach the fake, so the update is handed out until the new loop has polled twice.
  const redeliverAfterRestart = async () => {
    await runtime.stopChannel('telegram');
    served = 0;
    redeliver = true;
    await runtime.startChannel('telegram');
    await until(() => served >= 2, 'doublon livré');
    redeliver = false;
  };
  await redeliverAfterRestart();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(tg.sends().length, 1, 'tant que l’opérateur n’a rien fait, le doublon reste bloqué');

  const local = { origin: http.base, 'x-mino-csrf': CSRF, 'content-type': 'application/json' };
  const released = ChannelsReplySchema.parse(await (await fetch(`${http.base}/api/channels/telegram/release-unknown`, { method: 'POST', headers: local, body: '{}' })).json());
  assert.equal(released.channels[0]?.unknownOutboxCount, 0);
  assert.equal(store.channels.seen(message), false, 'le reçu du message libéré est oublié');

  await redeliverAfterRestart();
  await until(() => tg.sends().length === 2, 'réponse renvoyée');
  assert.equal(tg.sends()[1]?.body.text, tg.sends()[0]?.body.text, 'la même réponse, déjà écrite');
  await until(() => store.channels.seen(message), 'reçu écrit');
  await redeliverAfterRestart();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(tg.sends().length, 2, 'une seule nouvelle tentative');
  assert.equal(turns, 1, 'aucun nouveau tour de modèle');
  const view = store.view();
  assert.equal(view.messages.filter((m) => m.role === 'user').length, 1);
  assert.equal(view.messages.filter((m) => m.role === 'assistant').length, 1);
  await runtime.stop();
  await http.close();
  await worker.close();
  store.close();
  await tg.close();
});

test('release-unknown puis changement de Bot : le doublon renvoie la réponse déjà écrite, sans conflit ni nouveau tour', async () => {
  let redeliver = false;
  let served = 0;
  let attempts = 0;
  const update = tgUpdate(41, TG_USER, 'réponds-moi');
  const tg = await fakeTelegram({
    updates: [update],
    send: (_call, res) => (attempts++ === 0 ? reply(res, 502, { ok: false, description: 'Bad Gateway' }) : reply(res, 200, { ok: true, result: { message_id: 9200 + attempts } })),
    getUpdates: (res) => {
      if (!redeliver) return false;
      served += 1;
      reply(res, 200, { ok: true, result: [update] });
      return true;
    },
  });
  const store = openLocalStore();
  const [botA, botB] = store.view().bots.map((bot) => bot.id);
  assert.ok(botA && botB && botA !== botB, 'deux Bots');
  const engine = echoEngine();
  let turns = 0;
  const counted: Engine = { ...engine, run: (input) => { turns += 1; return engine.run(input); } };
  const worker = createWorker({ store, engines: { chat: counted, doc: counted } });
  const log: Record<string, unknown>[] = [];
  const runtime = createChannelRuntime({
    config: config({ telegram: telegram(tg.url).telegram }),
    onMessage: createThreadReplyHandler({ store, worker, log: (entry) => log.push(entry), botFor: (kind) => store.channels.settings(kind)?.botId ?? null }),
    ...FAST, ledger: store.channels,
  });
  const message = { adapter: 'telegram' as const, accountId: '987654321', updateId: '41' };
  await runtime.configure('telegram', { botId: botA });
  await runtime.start();
  await until(() => runtime.status()[0]?.unknownOutboxCount === 1 && store.channels.seen(message), 'envoi incertain');
  assert.equal(tg.sends().length, 1);

  runtime.releaseUnknown('telegram');
  await runtime.configure('telegram', { botId: botB });
  await runtime.stopChannel('telegram');
  served = 0;
  redeliver = true;
  await runtime.startChannel('telegram');
  await until(() => served >= 2, 'doublon livré');
  redeliver = false;

  await until(() => tg.sends().length === 2, 'réponse renvoyée');
  assert.equal(tg.sends()[1]?.body.text, tg.sends()[0]?.body.text, 'la réponse du Bot A, déjà écrite');
  await until(() => store.channels.seen(message), 'reçu écrit');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(tg.sends().length, 2, 'une seule nouvelle tentative');
  assert.equal(turns, 1, 'aucun nouveau tour de modèle');
  assert.deepEqual(log.filter((entry) => entry.event === 'channel-message' && entry.ok === false), [], 'aucun conflit de commande');
  const view = store.view();
  assert.equal(view.messages.filter((m) => m.role === 'user').length, 1);
  assert.equal(view.messages.filter((m) => m.role === 'assistant').length, 1);
  await runtime.stop();
  await worker.close();
  store.close();
  await tg.close();
});

const OTHER_TOKEN = '123456780:AUTRE-secret_token-ne-doit-jamais-fuir';
const ROTATED_TOKEN = '987654321:ROTATION-secret_token-ne-doit-jamais-fuir';
const ROOM_ONE = '-100102';
const ROOM_TWO = '-100511';

/** Closes what a test opened, last first, even when an assertion fails. */
function closing(t: TestContext) {
  const steps: Array<() => unknown> = [];
  t.after(async () => { for (const step of steps.reverse()) await step(); });
  return <T>(value: T, close: (value: T) => unknown): T => {
    steps.push(() => close(value));
    return value;
  };
}

/** The real store and worker, with an engine that counts its turns. */
function threadSetup(store = openLocalStore()) {
  const engine = echoEngine();
  const counter = { turns: 0 };
  const counted: Engine = { ...engine, run: (input) => { counter.turns += 1; return engine.run(input); } };
  const worker = createWorker({ store, engines: { chat: counted, doc: counted } });
  return { store, worker, counter };
}

/** Counts the messages the handler finished with, whether it answered, refused or threw. */
function counting(handler: ChannelInboundHandler) {
  const handled = { count: 0 };
  const onMessage: ChannelInboundHandler = async (message, reply, signal) => {
    try {
      await handler(message, reply, signal);
    } finally {
      handled.count += 1;
    }
  };
  return { onMessage, handled };
}

/** The store's channel ledger, whose first cursor write fails as if the server stopped before it. */
function cursorCut(channels: ReturnType<typeof ledger>) {
  let cut = true;
  return {
    ...channels,
    saveCursor(...args: Parameters<typeof channels.saveCursor>) {
      if (cut) {
        cut = false;
        throw new Error('coupure avant l’écriture du curseur');
      }
      channels.saveCursor(...args);
    },
  };
}

test('Telegram : un autre compte ne reprend pas le curseur du premier, même après réouverture de la base', async (t) => {
  const keep = closing(t);
  const updates: unknown[] = [tgUpdate(940, TG_USER, 'premier')];
  const tg = keep(await fakeTelegram({ updates }), (server) => server.close());
  const path = join(mkdtempSync(join(tmpdir(), 'mino-channels-')), 'mino.sqlite');
  const mascotsFile = loadMascots(join(root, 'assets/mascots.json'));
  const received: string[] = [];
  const onMessage: ChannelInboundHandler = async (message, answer) => {
    received.push(message.text);
    await answer(`Réponse ${message.text}`);
  };
  const run = (store: ReturnType<typeof openStore>, token: string) =>
    createChannelRuntime({ config: config({ telegram: { ...telegram(tg.url).telegram!, token } }), onMessage, ...FAST, ledger: store.channels });
  let store = openStore({ path, mascots: mascotsFile });
  let runtime = run(store, TG_TOKEN);
  keep(null, async () => {
    await runtime.stop();
    store.close();
  });
  await runtime.start();
  await until(() => tg.sends().length === 1 && tg.calls.some((c) => c.body.offset === 941), 'premier curseur confirmé');
  await runtime.stop();
  store.close();

  store = openStore({ path, mascots: mascotsFile });
  updates.splice(0, updates.length, tgUpdate(37, TG_USER, 'suivant'));
  runtime = run(store, OTHER_TOKEN);
  await runtime.start();
  const polls = () => tg.calls.filter((c) => c.token === OTHER_TOKEN && c.method === 'getUpdates');
  await until(() => received.includes('suivant') || polls().length >= 4, 'sondages du second compte');
  assert.equal(polls()[0]?.body.offset, undefined, 'le second compte ne reçoit pas le curseur du premier');
  assert.deepEqual(received, ['premier', 'suivant'], 'la demande 37 du second compte est traitée');
  await until(() => tg.sends().length === 2, 'réponse au second compte');
  assert.equal(tg.sends()[1]?.body.text, 'Réponse suivant');
});

test('Telegram : une rotation du secret du même compte garde le curseur et ne crée aucune seconde demande', async (t) => {
  const keep = closing(t);
  const update = tgUpdate(940, TG_USER, 'premier');
  let redeliver = false;
  const tg = keep(await fakeTelegram({ updates: [update], getUpdates: (res) => (redeliver ? (reply(res, 200, { ok: true, result: [update] }), true) : false) }), (server) => server.close());
  const { store, worker, counter } = threadSetup(keep(openLocalStore(), (opened) => opened.close()));
  keep(worker, (opened) => opened.close());
  const { onMessage, handled } = counting(createThreadReplyHandler({ store, worker }));
  const runtime = keep(createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage, ...FAST, ledger: store.channels }), (opened) => opened.stop());
  await runtime.start();
  await until(() => tg.sends().length === 1 && tg.calls.some((c) => c.body.offset === 941), 'premier curseur confirmé');
  await runtime.stopChannel('telegram');
  redeliver = true;
  await runtime.setCredentials({ kind: 'telegram', token: ROTATED_TOKEN });
  await runtime.startChannel('telegram');
  const polls = () => tg.calls.filter((c) => c.token === ROTATED_TOKEN && c.method === 'getUpdates');
  await until(() => polls().length >= 3, 'sondages après rotation');
  assert.equal(polls()[0]?.body.offset, 941, 'le même compte garde son curseur');
  await worker.idle();
  assert.equal(handled.count, 1, 'la mise à jour déjà traitée est ignorée');
  assert.equal(counter.turns, 1);
  assert.equal(tg.sends().length, 1, 'aucune seconde réponse');
});

test('Telegram : après un envoi incertain libéré, un autre compte au même numéro ne reçoit jamais la réponse du premier salon', async (t) => {
  const keep = closing(t);
  const updates: unknown[] = [tgUpdate(940, TG_USER, 'QUESTION_UN', ROOM_ONE)];
  let attempts = 0;
  const tg = keep(await fakeTelegram({
    updates,
    send: (_call, res) => (attempts++ === 0 ? reply(res, 502, { ok: false, description: 'Bad Gateway' }) : reply(res, 200, { ok: true, result: { message_id: 300 + attempts } })),
  }), (server) => server.close());
  const { store, worker, counter } = threadSetup(keep(openLocalStore(), (opened) => opened.close()));
  keep(worker, (opened) => opened.close());
  const { onMessage, handled } = counting(createThreadReplyHandler({ store, worker }));
  const runtime = keep(createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage, ...FAST, ledger: cursorCut(store.channels) }), (opened) => opened.stop());
  await runtime.start();
  await until(() => runtime.status()[0]?.unknownOutboxCount === 1 && handled.count === 1, 'envoi incertain');
  runtime.releaseUnknown('telegram');
  await runtime.stopChannel('telegram');
  updates.splice(0, updates.length, tgUpdate(940, TG_USER, 'QUESTION_DEUX', ROOM_TWO));
  await runtime.setCredentials({ kind: 'telegram', token: OTHER_TOKEN });
  await runtime.startChannel('telegram');
  await until(() => handled.count === 2, 'demande du second compte');
  await worker.idle();
  await until(() => tg.sends().length === 2, 'réponse au second salon');
  const posts = tg.sends().map((c) => [String(c.body.chat_id), String(c.body.text)] as const);
  assert.ok(!posts.some(([chat, text]) => chat === ROOM_TWO && text.includes('QUESTION_UN')), `aucune réponse du premier salon dans le second : ${JSON.stringify(posts)}`);
  assert.match(posts[1]?.[1] ?? '', /QUESTION_DEUX/);
  assert.equal(posts[1]?.[0], ROOM_TWO);
  assert.equal(counter.turns, 2, 'la demande du second compte a son propre tour');
});

test('Telegram : le même numéro rejoué vers un autre salon après libération est refusé, sans envoi ni nouveau tour', async (t) => {
  const keep = closing(t);
  const updates: unknown[] = [tgUpdate(940, TG_USER, 'QUESTION_UN', ROOM_ONE)];
  let attempts = 0;
  const tg = keep(await fakeTelegram({
    updates,
    send: (_call, res) => (attempts++ === 0 ? reply(res, 502, { ok: false, description: 'Bad Gateway' }) : reply(res, 200, { ok: true, result: { message_id: 300 + attempts } })),
  }), (server) => server.close());
  const { store, worker, counter } = threadSetup(keep(openLocalStore(), (opened) => opened.close()));
  keep(worker, (opened) => opened.close());
  const { onMessage, handled } = counting(createThreadReplyHandler({ store, worker }));
  const runtime = keep(createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage, ...FAST, ledger: cursorCut(store.channels) }), (opened) => opened.stop());
  await runtime.start();
  await until(() => runtime.status()[0]?.unknownOutboxCount === 1 && handled.count === 1, 'envoi incertain');
  runtime.releaseUnknown('telegram');
  await runtime.stopChannel('telegram');
  updates.splice(0, updates.length, tgUpdate(940, TG_USER, 'QUESTION_UN', ROOM_TWO));
  await runtime.startChannel('telegram');
  await until(() => handled.count === 2, 'rejeu contradictoire traité');
  await worker.idle();
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(tg.sends().map((c) => String(c.body.chat_id)), [ROOM_ONE], 'rien ne part vers le second salon');
  assert.equal(counter.turns, 1, 'aucun nouveau tour');
  assert.match(runtime.status()[0]?.lastError ?? '', /Rejeu refusé/);
});

test('Telegram : une ancienne base sans identité de compte refuse le rejeu au lieu de répondre', async (t) => {
  const keep = closing(t);
  const tg = keep(await fakeTelegram({ updates: [tgUpdate(940, TG_USER, 'QUESTION_UN', ROOM_TWO)] }), (server) => server.close());
  const { store, worker, counter } = threadSetup(keep(openLocalStore(), (opened) => opened.close()));
  keep(worker, (opened) => opened.close());
  const legacy = channelRequestId({ adapter: 'telegram', accountId: 'default', updateId: '940' } as ChannelInboundMessage);
  const outcome = store.dispatch({ type: 'message.send', requestId: legacy, botId: store.view().activeBotId, text: '[Telegram · ada] QUESTION_UN', attachments: [] },
    { activeWorkIds: [], channelKind: 'telegram', entry: 'channel' });
  assert.equal(outcome.ok, true);
  worker.sync();
  await worker.idle();
  assert.equal(counter.turns, 1);
  const { onMessage, handled } = counting(createThreadReplyHandler({ store, worker }));
  const runtime = keep(createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage, ...FAST, ledger: store.channels }), (opened) => opened.stop());
  await runtime.start();
  await until(() => handled.count === 1, 'mise à jour héritée traitée');
  await worker.idle();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(tg.sends().length, 0, 'aucune réponse ancienne ne part');
  assert.equal(counter.turns, 1, 'aucun nouveau tour');
  assert.match(runtime.status()[0]?.lastError ?? '', /Rejeu refusé/);
});

test('Telegram : getMe identifie le compte avant tout sondage, et un refus ou une identité illisible arrête le canal', async (t) => {
  const keep = closing(t);
  const cases: Array<[string, (res: ServerResponse) => void]> = [
    ['401', (res) => reply(res, 401, { ok: false, description: `Unauthorized ${TG_TOKEN}` })],
    ['humain', (res) => reply(res, 200, { ok: true, result: { id: 987654321, is_bot: false, first_name: 'Ada' } })],
    ['id absent', (res) => reply(res, 200, { ok: true, result: { is_bot: true, first_name: 'Bot' } })],
    ['id flottant', (res) => reply(res, 200, { ok: true, result: { id: 527.5, is_bot: true, first_name: 'Bot' } })],
    ['id hors limite', (res) => reply(res, 200, { ok: true, result: { id: Number.MAX_SAFE_INTEGER + 1, is_bot: true, first_name: 'Bot' } })],
    ['id négatif', (res) => reply(res, 200, { ok: true, result: { id: -5, is_bot: true, first_name: 'Bot' } })],
    ['illisible', (res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{')],
  ];
  for (const [label, answer] of cases) {
    const tg = keep(await fakeTelegram({ updates: [tgUpdate(5, TG_USER, 'bonjour')], getMe: (_call, res) => (answer(res), true) }), (server) => server.close());
    const runtime = keep(createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage: () => assert.fail('aucun message attendu'), ...FAST, ledger: ledger() }), (opened) => opened.stop());
    await runtime.start();
    await until(() => runtime.status()[0]?.state === 'error', `erreur ${label}`);
    assert.ok(tg.calls.some((c) => c.method === 'getMe'), label);
    assert.ok(!tg.calls.some((c) => c.method === 'getUpdates'), `${label} : aucun sondage sans identité`);
    assert.ok(!(runtime.status()[0]?.lastError ?? '').includes(TG_TOKEN), label);
    await runtime.stop();
    await tg.close();
  }
});

test('Telegram : getMe réessaie après une erreur passagère, et un arrêt pendant l’identification ne sonde jamais', async (t) => {
  const keep = closing(t);
  let failures = 1;
  const tg = keep(await fakeTelegram({ getMe: (_call, res) => (failures-- > 0 ? (reply(res, 503, { ok: false, description: 'Service Unavailable' }), true) : false) }), (server) => server.close());
  const runtime = keep(createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage: () => {}, ...FAST, ledger: ledger() }), (opened) => opened.stop());
  await runtime.start();
  await until(() => tg.calls.some((c) => c.method === 'getUpdates'), 'sondage après le second getMe');
  assert.deepEqual(tg.calls.slice(0, 3).map((c) => c.method), ['getMe', 'getMe', 'getUpdates']);
  assert.equal(runtime.status()[0]?.state, 'running');
  await runtime.stop();
  await tg.close();

  const hanging = keep(await fakeTelegram({ getMe: () => true }), (server) => server.close());
  const stopped = keep(createChannelRuntime({ config: config({ telegram: telegram(hanging.url).telegram }), onMessage: () => {}, ...FAST, ledger: ledger() }), (opened) => opened.stop());
  await stopped.start();
  await until(() => hanging.calls.some((c) => c.method === 'getMe'), 'identification en cours');
  const started = Date.now();
  await stopped.stop();
  assert.ok(Date.now() - started < 1_000, 'l’arrêt n’attend pas la fin de getMe');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(hanging.calls.map((c) => c.method), ['getMe'], 'aucun sondage après l’arrêt');
  assert.equal(stopped.status()[0]?.state, 'stopped');
  await hanging.close();
});

test('Telegram : un curseur inchangé depuis 24 h n’est plus envoyé, même sans redémarrage', async (t) => {
  const keep = closing(t);
  const updates: unknown[] = [tgUpdate(940, TG_USER, 'premier')];
  const tg = keep(await fakeTelegram({ updates }), (server) => server.close());
  let clock = Date.parse('2026-12-21T10:00:00.000Z');
  const store = keep(openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-channels-')), 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')), now: () => new Date(clock).toISOString() }), (opened) => opened.close());
  const received: string[] = [];
  const runtime = keep(createChannelRuntime({
    config: config({ telegram: telegram(tg.url).telegram }),
    onMessage: async (message, answer) => { received.push(message.updateId); await answer('reçu'); },
    ...FAST, ledger: store.channels,
  }), (opened) => opened.stop());
  await runtime.start();
  await until(() => tg.calls.some((c) => c.body.offset === 941), 'curseur confirmé');
  clock += 24 * 3_600_000 - 1;
  const fresh = tg.calls.length;
  await until(() => tg.calls.length >= fresh + 2, 'sondages avant 24 h');
  assert.ok(tg.calls.slice(fresh).every((c) => c.method !== 'getUpdates' || c.body.offset === 941), 'avant 24 h, le curseur reste');
  clock += 1;
  updates.splice(0, updates.length, tgUpdate(37, TG_USER, 'après une semaine'));
  await until(() => received.includes('37'), 'mise à jour renumérotée reçue');
  await until(() => tg.calls.some((c) => c.body.offset === 38), 'nouveau curseur confirmé');
  assert.deepEqual(received, ['940', '37']);
});

test('Slack : un événement rejoué vers un autre salon après libération est refusé, sans envoi ni nouveau tour', async (t) => {
  const keep = closing(t);
  let channel = SLACK_CHANNEL;
  const event = () => ({ ...slackEvent(1, SLACK_USER, 'QUESTION_UN'), payload: { ...slackEvent(1, SLACK_USER, 'QUESTION_UN').payload, event: { ...slackEvent(1, SLACK_USER, 'QUESTION_UN').payload.event, channel } } });
  const slack = keep(await fakeSlack((send) => send(event()), (attempt) => (attempt === 1 ? 500 : 200)), (server) => server.close());
  const { store, worker, counter } = threadSetup(keep(openLocalStore(), (opened) => opened.close()));
  keep(worker, (opened) => opened.close());
  const { onMessage, handled } = counting(createThreadReplyHandler({ store, worker }));
  const runtime = keep(createChannelRuntime({
    config: config({ slack: takeChannelConfig({ EZRABOT_SLACK_APP_TOKEN: APP_TOKEN, EZRABOT_SLACK_BOT_TOKEN: BOT_TOKEN, EZRABOT_SLACK_ALLOWLIST: SLACK_USER, EZRABOT_SLACK_API_BASE: slack.api }).slack }),
    onMessage, ...FAST, ledger: store.channels,
  }), (opened) => opened.stop());
  await runtime.start();
  await until(() => runtime.status()[1]?.unknownOutboxCount === 1 && handled.count === 1, 'envoi incertain');
  runtime.releaseUnknown('slack');
  await runtime.stopChannel('slack');
  channel = 'C0AUTRESALON';
  await runtime.startChannel('slack');
  await until(() => handled.count === 2, 'rejeu contradictoire traité');
  await worker.idle();
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(slack.posts.map((p) => p.channel), [SLACK_CHANNEL], 'rien ne part vers l’autre salon');
  assert.equal(counter.turns, 1, 'aucun nouveau tour');
  assert.match(runtime.status()[1]?.lastError ?? '', /Rejeu refusé/);
});
