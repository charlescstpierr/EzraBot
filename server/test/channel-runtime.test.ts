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

function release(runtime: ChannelRuntime, kind: 'telegram' | 'slack') {
  return runtime.releaseUnknown(kind, runtime.status().find((status) => status.kind === kind)?.accountRef ?? '');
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

/** A local Bot API: hands out `updates` once per poll cursor, then empty batches, and answers `sendMessage` with `send`. */
async function fakeTelegram(options: {
  updates?: unknown[];
  send?: (call: TgCall, res: ServerResponse) => void;
  getUpdates?: (res: ServerResponse, call: TgCall) => boolean;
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
      if (options.getUpdates?.(res, call)) return;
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

const SLACK_IDENTITY = { ok: true, url: 'https://synth.slack.com/', team: 'Synth', user: 'ezrabot', team_id: 'T0RUN', user_id: 'U0RUNBOT', bot_id: 'B0RUNBOT' };

async function fakeSlack(
  onSocket: (send: (value: unknown) => void, appAuthorization: string) => void,
  postStatus: (attempt: number) => number = () => 200,
  authTest: (authorization: string, res: ServerResponse) => void = (_authorization, res) => reply(res, 200, SLACK_IDENTITY),
) {
  const posts: Array<Record<string, unknown>> = [];
  const postedWith: string[] = [];
  const acks: string[] = [];
  const authorizations: string[] = [];
  const methods: string[] = [];
  let appAuthorization = '';
  let live: (value: unknown) => void = () => {};
  let opened = 0;
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    authorizations.push(req.headers.authorization ?? '');
    const method = (req.url ?? '').replace(/^\/api\//, '');
    methods.push(method);
    if (method === 'auth.test') return authTest(req.headers.authorization ?? '', res);
    if (method === 'apps.connections.open') {
      appAuthorization = req.headers.authorization ?? '';
      return reply(res, 200, { ok: true, url: `${url.replace('http', 'ws')}/socket?ticket=secret-ticket` });
    }
    if (method === 'chat.postMessage') {
      postedWith.push(req.headers.authorization ?? '');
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
    live = send;
    opened += 1;
    send({ type: 'hello' });
    onSocket(send, appAuthorization);
  });
  const url = await listen(server);
  return { api: `${url}/api`, posts, postedWith, acks, authorizations, methods, opened: () => opened, push: (value: unknown) => live(value), close: () => closeServer(server) };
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
  const releaseWith = (body: unknown) => fetch(`${http.base}/api/channels/telegram/release-unknown`, { method: 'POST', headers: local, body: JSON.stringify(body) });
  assert.equal((await releaseWith({})).status, 400, 'sans référence de compte, rien n’est libéré');
  assert.equal((await releaseWith({ accountRef: stopped.channels[0]?.accountRef })).status, 200, 'la carte du compte arrêté reste valable');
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
  const card = runtime.status()[0]?.accountRef;
  const released = ChannelsReplySchema.parse(await (await fetch(`${http.base}/api/channels/telegram/release-unknown`, { method: 'POST', headers: local, body: JSON.stringify({ accountRef: card }) })).json());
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

  release(runtime, 'telegram');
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

function closing(t: TestContext) {
  const steps: Array<() => unknown> = [];
  t.after(async () => { for (const step of steps.reverse()) await step(); });
  return <T>(value: T, close: (value: T) => unknown): T => {
    steps.push(() => close(value));
    return value;
  };
}

function threadSetup(store = openLocalStore(), replyWithTurnNumber = false) {
  const engine = echoEngine();
  const counter = { turns: 0 };
  const counted: Engine = {
    ...engine,
    run: async (input) => {
      const turn = ++counter.turns;
      const outcome = await engine.run(input);
      return replyWithTurnNumber && outcome.kind === 'succeeded' ? { ...outcome, reply: { ...outcome.reply, reply: `#${turn}` } } : outcome;
    },
  };
  const worker = createWorker({ store, engines: { chat: counted, doc: counted } });
  return { store, worker, counter };
}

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

const telegramSeen = (store: ReturnType<typeof openStore>, updateId: string) =>
  store.channels.seen({ adapter: 'telegram', accountId: '987654321', updateId });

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
  await until(() => telegramSeen(store, '940'), 'reçu 940 enregistré');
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
  release(runtime, 'telegram');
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
  release(runtime, 'telegram');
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
  release(runtime, 'slack');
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

const SLACK_ACCOUNT = 'T0RUN:U0RUNBOT';
const APP_TOKEN_B = 'xapp-1-B0RUN-secret-app-token-b';
const BOT_TOKEN_B = 'xoxb-1-runtime-secret-bot-token-b';
const BOT_TOKEN_ROTATED = 'xoxb-1-runtime-rotated-bot-token';
const slackConfig = (api: string, tokens = { appToken: APP_TOKEN, botToken: BOT_TOKEN }) =>
  takeChannelConfig({ EZRABOT_SLACK_APP_TOKEN: tokens.appToken, EZRABOT_SLACK_BOT_TOKEN: tokens.botToken, EZRABOT_SLACK_ALLOWLIST: SLACK_USER, EZRABOT_SLACK_API_BASE: api }).slack;
const slackSeen = (store: ReturnType<typeof openStore>, updateId: string) =>
  ['default', SLACK_ACCOUNT].some((accountId) => store.channels.seen({ adapter: 'slack', accountId, updateId }));
const dbPath = () => join(mkdtempSync(join(tmpdir(), 'mino-channels-')), 'mino.sqlite');
const failFirst = (attempt: number) => (attempt === 1 ? 500 : 200);
const tgFailFirst = () => {
  let attempts = 0;
  return (_call: TgCall, res: ServerResponse) => (attempts++ === 0 ? reply(res, 502, { ok: false, description: 'Bad Gateway' }) : reply(res, 200, { ok: true, result: { message_id: 300 + attempts } }));
};

function lives(path: string, channels: () => ChannelEnvConfig, cut = false) {
  let turns = 0;
  return {
    turns: () => turns,
    async run(step: (life: { store: ReturnType<typeof openStore>; runtime: ChannelRuntime; handled: { count: number } }) => Promise<void>) {
      const store = openStore({ path, mascots: loadMascots(join(root, 'assets/mascots.json')) });
      const { worker, counter } = threadSetup(store);
      const { onMessage, handled } = counting(createThreadReplyHandler({ store, worker }));
      const runtime = createChannelRuntime({ config: channels(), onMessage, ...FAST, ledger: cut ? cursorCut(store.channels) : store.channels });
      try {
        await runtime.start();
        await step({ store, runtime, handled });
      } finally {
        await runtime.stop();
        await worker.idle();
        turns += counter.turns;
        await worker.close();
        store.close();
      }
    },
  };
}

test('Telegram : un rejeu refusé après libération ne laisse aucun reçu, et la redélivrance d’origine repart une fois après réouverture', async (t) => {
  const keep = closing(t);
  const original = tgUpdate(940, TG_USER, 'QUESTION_UN', ROOM_ONE);
  const updates: unknown[] = [original];
  const tg = keep(await fakeTelegram({ updates, send: tgFailFirst() }), (server) => server.close());
  const message = { adapter: 'telegram' as const, accountId: '987654321', updateId: '940' };
  const server = lives(dbPath(), () => config({ telegram: telegram(tg.url).telegram }), true);
  await server.run(async ({ store, runtime, handled }) => {
    await until(() => runtime.status()[0]?.unknownOutboxCount === 1 && handled.count === 1 && store.channels.seen(message), 'envoi incertain');
    release(runtime, 'telegram');
  });
  updates.splice(0, updates.length, tgUpdate(940, TG_USER, 'QUESTION_UN', ROOM_TWO));
  await server.run(async ({ store, runtime, handled }) => {
    await until(() => handled.count === 1, 'rejeu contradictoire traité');
    await new Promise((r) => setTimeout(r, 50));
    assert.match(runtime.status()[0]?.lastError ?? '', /Rejeu refusé/);
    assert.equal(store.channels.seen(message), false, 'le refus ne laisse aucun reçu');
  });
  updates.splice(0, updates.length, original);
  await server.run(async ({ handled }) => {
    await until(() => handled.count === 1 && tg.sends().length === 2, 'rejeu d’origine renvoyé');
  });
  assert.deepEqual(tg.sends().map((c) => String(c.body.chat_id)), [ROOM_ONE, ROOM_ONE], 'un seul renvoi, vers le salon d’origine');
  assert.equal(tg.sends()[1]?.body.text, tg.sends()[0]?.body.text, 'la réponse déjà écrite');
  assert.equal(server.turns(), 1, 'aucun nouveau tour');
});

test('Slack : un rejeu refusé après libération ne laisse aucun reçu, et la redélivrance d’origine repart une fois après réouverture', async (t) => {
  const keep = closing(t);
  const originalThread = '1700000000.000099';
  let thread = originalThread;
  const event = () => {
    const base = slackEvent(7, SLACK_USER, 'ALPHA');
    return { ...base, payload: { ...base.payload, event: { ...base.payload.event, thread_ts: thread } } };
  };
  const slack = keep(await fakeSlack((send) => send(event()), failFirst), (server) => server.close());
  const server = lives(dbPath(), () => config({ slack: slackConfig(slack.api) }));
  await server.run(async ({ store, runtime, handled }) => {
    await until(() => runtime.status()[1]?.unknownOutboxCount === 1 && handled.count === 1 && slackSeen(store, 'Ev7'), 'envoi incertain');
    release(runtime, 'slack');
  });
  thread = '1700000000.000088';
  await server.run(async ({ store, runtime, handled }) => {
    await until(() => handled.count === 1, 'autre fil traité');
    await new Promise((r) => setTimeout(r, 50));
    assert.match(runtime.status()[1]?.lastError ?? '', /Rejeu refusé/);
    assert.equal(slackSeen(store, 'Ev7'), false, 'le refus ne laisse aucun reçu');
  });
  thread = originalThread;
  await server.run(async ({ handled }) => {
    await until(() => handled.count === 1 && slack.posts.length === 2, 'rejeu d’origine renvoyé');
  });
  assert.deepEqual(slack.posts.map((post) => post.thread_ts), [originalThread, originalThread], 'un seul renvoi, dans le fil d’origine');
  assert.equal(slack.posts[1]?.text, slack.posts[0]?.text, 'la réponse déjà écrite');
  assert.equal(server.turns(), 1, 'aucun nouveau tour');
});

test('Telegram : après libération, la boucle en marche laisse repasser la redélivrance une seule fois', async (t) => {
  const keep = closing(t);
  const update = tgUpdate(31, TG_USER, 'réponds-moi');
  let redeliver = false;
  const tg = keep(await fakeTelegram({
    updates: [update], send: tgFailFirst(),
    getUpdates: (res) => (redeliver ? (reply(res, 200, { ok: true, result: [update] }), true) : false),
  }), (server) => server.close());
  const { store, worker, counter } = threadSetup(keep(openLocalStore(), (opened) => opened.close()));
  keep(worker, (opened) => opened.close());
  const runtime = keep(createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage: createThreadReplyHandler({ store, worker }), ...FAST, ledger: store.channels }), (opened) => opened.stop());
  const message = { adapter: 'telegram' as const, accountId: '987654321', updateId: '31' };
  await runtime.start();
  await until(() => runtime.status()[0]?.unknownOutboxCount === 1 && store.channels.seen(message), 'envoi incertain');
  release(runtime, 'telegram');
  redeliver = true;
  await until(() => tg.sends().length === 2, 'réponse renvoyée sans redémarrage');
  await until(() => store.channels.seen(message), 'reçu écrit');
  const calls = tg.calls.length;
  await until(() => tg.calls.length >= calls + 3, 'redélivrances suivantes');
  await worker.idle();
  assert.equal(tg.sends().length, 2, 'une seule nouvelle tentative');
  assert.equal(tg.sends()[1]?.body.text, tg.sends()[0]?.body.text);
  assert.equal(counter.turns, 1);
});

test('Slack : après libération, la connexion ouverte laisse repasser la redélivrance une seule fois', async (t) => {
  const keep = closing(t);
  const slack = keep(await fakeSlack((send) => send(slackEvent(4, SLACK_USER, 'réponds')), failFirst), (server) => server.close());
  const { store, worker, counter } = threadSetup(keep(openLocalStore(), (opened) => opened.close()));
  keep(worker, (opened) => opened.close());
  const runtime = keep(createChannelRuntime({ config: config({ slack: slackConfig(slack.api) }), onMessage: createThreadReplyHandler({ store, worker }), ...FAST, ledger: store.channels }), (opened) => opened.stop());
  await runtime.start();
  await until(() => runtime.status()[1]?.unknownOutboxCount === 1 && slackSeen(store, 'Ev4'), 'envoi incertain');
  release(runtime, 'slack');
  slack.push(slackEvent(4, SLACK_USER, 'réponds'));
  await until(() => slack.posts.length === 2, 'réponse renvoyée sans reconnexion');
  await until(() => slackSeen(store, 'Ev4'), 'reçu écrit');
  slack.push(slackEvent(4, SLACK_USER, 'réponds'));
  await until(() => slack.acks.length === 3, 'troisième accusé');
  await new Promise((r) => setTimeout(r, 50));
  await worker.idle();
  assert.equal(slack.posts.length, 2, 'une seule nouvelle tentative');
  assert.equal(slack.posts[1]?.text, slack.posts[0]?.text);
  assert.equal(counter.turns, 1);
});

test('les doublons simultanés restent écartés pendant leur traitement, sur Telegram comme sur Slack', async (t) => {
  const keep = closing(t);
  const update = tgUpdate(51, TG_USER, 'double');
  const tg = keep(await fakeTelegram({ updates: [update, update] }), (server) => server.close());
  const slack = keep(await fakeSlack((send) => { send(slackEvent(8, SLACK_USER, 'double')); send(slackEvent(8, SLACK_USER, 'double')); }), (server) => server.close());
  const channels = ledger();
  const handled: string[] = [];
  let finish = () => {};
  const gate = new Promise<void>((done) => { finish = done; });
  const runtime = keep(createChannelRuntime({
    config: config({ telegram: telegram(tg.url).telegram, slack: slackConfig(slack.api) }),
    onMessage: async (message) => { handled.push(`${message.adapter}:${message.updateId}`); await gate; },
    ...FAST, ledger: channels,
  }), (opened) => opened.stop());
  keep(null, () => finish());
  await runtime.start();
  await until(() => handled.length === 2 && slack.acks.length === 2, 'messages reçus');
  slack.push(slackEvent(8, SLACK_USER, 'double'));
  await until(() => slack.acks.length === 3, 'redélivrance pendant le traitement');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([...handled].sort(), ['slack:Ev8', 'telegram:51']);
  finish();
  await until(() => channels.seen({ adapter: 'telegram', accountId: '987654321', updateId: '51' }) && ['default', SLACK_ACCOUNT].some((accountId) => channels.seen({ adapter: 'slack', accountId, updateId: 'Ev8' })), 'reçus écrits');
  slack.push(slackEvent(8, SLACK_USER, 'double'));
  await until(() => slack.acks.length === 4, 'redélivrance après le traitement');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(handled.length, 2, 'aucun second traitement');
});

test('Telegram : un numéro déjà reçu il y a plus de 24 h est refusé de façon visible, en service comme après redémarrage', async (t) => {
  const keep = closing(t);
  const original = tgUpdate(940, TG_USER, 'PREMIER');
  const renumbered = (updateId: number) => ({
    update_id: updateId,
    message: { message_id: 77, from: { id: Number(TG_USER), is_bot: false, username: 'ada' }, chat: { id: Number(ROOM_TWO), type: 'group' }, text: 'COLLISION_PRIVEE' },
  });
  const updates: unknown[] = [original];
  let redeliver = false;
  const tg = keep(await fakeTelegram({ updates, getUpdates: (res) => (redeliver ? (reply(res, 200, { ok: true, result: [original] }), true) : false) }), (server) => server.close());
  let clock = Date.parse('2026-12-21T10:00:00.000Z');
  const path = dbPath();
  const logs: Record<string, unknown>[] = [];
  const open = () => {
    const store = openStore({ path, mascots: loadMascots(join(root, 'assets/mascots.json')), now: () => new Date(clock).toISOString() });
    const { worker, counter } = threadSetup(store);
    const runtime = createChannelRuntime({ config: config({ telegram: telegram(tg.url).telegram }), onMessage: createThreadReplyHandler({ store, worker }), log: (entry) => logs.push(entry), ...FAST, ledger: store.channels });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await runtime.stop();
      await worker.close();
      store.close();
    };
    keep(null, close);
    return { store, worker, counter, runtime, close };
  };
  const refusal = (life: ReturnType<typeof open>) => life.runtime.status()[0]?.lastError ?? '';

  let life = open();
  await life.runtime.start();
  await until(() => tg.sends().length === 1 && tg.calls.some((c) => c.body.offset === 941), 'premier curseur confirmé');
  await until(() => telegramSeen(life.store, '940'), 'reçu 940 enregistré');
  redeliver = true;
  const calls = tg.calls.length;
  await until(() => tg.calls.length >= calls + 3, 'doublon ordinaire');
  redeliver = false;
  await life.worker.idle();
  assert.equal(refusal(life), '', 'un doublon de moins de 24 h reste silencieux');

  updates.splice(0, updates.length, renumbered(940));
  clock += 24 * 3_600_000 + 1;
  await until(() => /24 h/.test(refusal(life)), 'collision signalée en service');
  updates.splice(0, updates.length, tgUpdate(950, TG_USER, 'SECOND'));
  await until(() => tg.sends().length === 2 && tg.calls.some((c) => c.body.offset === 951), 'seconde demande');
  await until(() => telegramSeen(life.store, '950'), 'reçu 950 enregistré');
  await life.worker.idle();
  assert.equal(life.counter.turns, 2);
  await life.close();

  clock += 24 * 3_600_000 + 1;
  updates.splice(0, updates.length, renumbered(950));
  life = open();
  await life.runtime.start();
  await until(() => /24 h/.test(refusal(life)), 'collision signalée après redémarrage');
  await life.worker.idle();
  assert.equal(tg.sends().length, 2, 'aucune nouvelle réponse');
  assert.equal(life.counter.turns, 0, 'aucun nouveau tour');
  for (const text of [refusal(life), JSON.stringify(logs)]) {
    assert.ok(!text.includes('COLLISION_PRIVEE') && !text.includes(ROOM_TWO) && !text.includes('950'), `aucune donnée du message : ${text}`);
  }
  assert.ok(!life.store.view().messages.some((m) => m.text.includes('COLLISION_PRIVEE')));
});

test('Telegram : seuls les envois incertains du compte identifié sont comptés et libérés', async (t) => {
  const keep = closing(t);
  const byToken: Record<string, unknown[]> = { [TG_TOKEN]: [tgUpdate(940, TG_USER, 'A', ROOM_ONE)], [OTHER_TOKEN]: [tgUpdate(10, TG_USER, 'B', ROOM_TWO)] };
  const sent: Record<string, number> = {};
  const heldMe: ServerResponse[] = [];
  let holdOther = false;
  const tg = keep(await fakeTelegram({
    getMe: (call, res) => (holdOther && call.token === OTHER_TOKEN ? (heldMe.push(res), true) : false),
    getUpdates: (res, call) => {
      const offset = typeof call.body.offset === 'number' ? call.body.offset : 0;
      const batch = (byToken[call.token] ?? []).filter((u) => (u as { update_id: number }).update_id >= offset);
      setTimeout(() => reply(res, 200, { ok: true, result: batch }), batch.length ? 0 : 20);
      return true;
    },
    send: (call, res) => {
      sent[call.token] = (sent[call.token] ?? 0) + 1;
      return sent[call.token] === 1 ? reply(res, 502, { ok: false, description: 'Bad Gateway' }) : reply(res, 200, { ok: true, result: { message_id: 500 } });
    },
  }), (server) => server.close());
  const { store, worker } = threadSetup(keep(openLocalStore(), (opened) => opened.close()));
  keep(worker, (opened) => opened.close());
  const runtime = keep(createChannelRuntime({ config: telegram(tg.url), onMessage: createThreadReplyHandler({ store, worker }), ...FAST, ledger: store.channels }), (opened) => opened.stop());
  const a = { adapter: 'telegram' as const, accountId: '987654321', updateId: '940' };
  const b = { adapter: 'telegram' as const, accountId: '123456780', updateId: '10' };
  const stateOf = (account: string, key: string) => store.channels.outbox('telegram').get(JSON.stringify(['telegram', account, key]))?.state;
  const count = () => runtime.status()[0]?.unknownOutboxCount;

  await runtime.start();
  await until(() => sent[TG_TOKEN] === 1 && store.channels.seen(a), 'envoi incertain du compte A');
  store.channels.outbox('telegram').set(JSON.stringify(['telegram', 'default', 'reply:5']), { state: 'unknown', reason: 'ancienne base' });
  await runtime.stopChannel('telegram');
  assert.equal(count(), 1, 'après un arrêt volontaire, seul le compte appris est compté');
  await runtime.startChannel('telegram');

  const cardA = runtime.status()[0]?.accountRef;
  holdOther = true;
  await runtime.setCredentials({ kind: 'telegram', token: OTHER_TOKEN });
  await until(() => heldMe.length === 1, 'identification du compte B en cours');
  assert.equal(count(), 0, 'avant l’identification, aucun compte n’est supposé');
  assert.equal(runtime.releaseUnknown('telegram', cardA ?? ''), null, 'la carte du compte A ne libère rien');
  assert.deepEqual([stateOf('987654321', 'reply:940'), store.channels.seen(a)], ['unknown', true], 'rien n’est libéré avant l’identification');

  holdOther = false;
  reply(heldMe[0]!, 200, { ok: true, result: { id: 123456780, is_bot: true, first_name: 'B' } });
  await until(() => sent[OTHER_TOKEN] === 1 && store.channels.seen(b), 'envoi incertain du compte B');
  assert.equal(count(), 1, 'seul le compte B est compté');
  release(runtime, 'telegram');
  assert.deepEqual([stateOf('123456780', 'reply:10'), store.channels.seen(b)], [undefined, false], 'le compte B est libéré');
  assert.deepEqual([stateOf('987654321', 'reply:940'), store.channels.seen(a)], ['unknown', true], 'le compte A reste bloqué');
  assert.equal(stateOf('default', 'reply:5'), 'unknown', 'une ligne héritée sans compte n’est jamais libérée');

  await runtime.removeCredentials('telegram');
  assert.equal(count(), 0, 'sans identifiants, aucun compte');
  await runtime.setCredentials({ kind: 'telegram', token: TG_TOKEN });
  await until(() => count() === 1, 'compte A identifié de nouveau');
});

const identityFor = (authorization: string, res: ServerResponse) =>
  reply(res, 200, authorization === `Bearer ${BOT_TOKEN_B}` ? { ...SLACK_IDENTITY, team_id: 'T0AUTRE', user_id: 'U0AUTREBOT', bot_id: 'B0AUTREBOT' } : SLACK_IDENTITY);

async function slackSwitch(t: TestContext, events: (appAuthorization: string) => unknown, postStatus?: (attempt: number) => number) {
  const keep = closing(t);
  const slack = keep(await fakeSlack((send, app) => send(events(app)), postStatus, identityFor), (server) => server.close());
  const { store, worker, counter } = threadSetup(keep(openLocalStore(), (opened) => opened.close()), true);
  keep(worker, (opened) => opened.close());
  const { onMessage, handled } = counting(createThreadReplyHandler({ store, worker }));
  const runtime = keep(createChannelRuntime({ config: config({ slack: slackConfig(slack.api) }), onMessage, ...FAST, ledger: store.channels }), (opened) => opened.stop());
  await runtime.start();
  return { slack, store, worker, counter, handled, runtime };
}

const questionA = { envelope_id: 'env-1', type: 'events_api', payload: { type: 'event_callback', event_id: 'Ev1', event: { type: 'message', channel: SLACK_CHANNEL, user: SLACK_USER, text: 'QUESTION_A', ts: '1700000001.000100' } } };

test('Slack : un autre espace ne renvoie jamais la réponse du premier, même au même event_id après libération', async (t) => {
  const s = await slackSwitch(t, () => questionA, failFirst);
  await until(() => s.runtime.status()[1]?.unknownOutboxCount === 1 && s.handled.count === 1 && slackSeen(s.store, 'Ev1'), 'envoi incertain');
  release(s.runtime, 'slack');
  await s.runtime.setCredentials({ kind: 'slack', appToken: APP_TOKEN_B, botToken: BOT_TOKEN_B });
  await until(() => s.handled.count === 2, 'événement du second espace');
  await s.worker.idle();
  await until(() => s.slack.posts.length === 2, 'réponse du second espace');
  assert.deepEqual(s.slack.posts.map((post) => post.text), ['#1', '#2'], 'deux tours distincts');
  assert.deepEqual(s.slack.postedWith, [`Bearer ${BOT_TOKEN}`, `Bearer ${BOT_TOKEN_B}`]);
  assert.equal(s.counter.turns, 2);
});

test('Slack : sans event_id, une enveloppe au même identifiant dans un autre espace n’est pas écartée', async (t) => {
  const s = await slackSwitch(t, (app) => ({
    envelope_id: 'env-42', type: 'events_api',
    payload: {
      type: 'event_callback',
      event: app === `Bearer ${APP_TOKEN_B}`
        ? { type: 'message', channel: 'C0SALONB', user: SLACK_USER, text: 'MESSAGE_B', ts: '1700000002.000200' }
        : { type: 'message', channel: SLACK_CHANNEL, user: SLACK_USER, text: 'MESSAGE_A', ts: '1700000001.000100' },
    },
  }));
  await until(() => s.slack.posts.length === 1 && slackSeen(s.store, 'env-42'), 'réponse du premier espace');
  await s.runtime.setCredentials({ kind: 'slack', appToken: APP_TOKEN_B, botToken: BOT_TOKEN_B });
  await until(() => s.slack.posts.length === 2, 'réponse du second espace');
  assert.deepEqual(s.slack.posts.map((post) => [post.channel, post.text]), [[SLACK_CHANNEL, '#1'], ['C0SALONB', '#2']]);
  assert.equal(s.slack.postedWith[1], `Bearer ${BOT_TOKEN_B}`);
});

test('Slack : un nouveau jeton de la même installation garde ses reçus et renvoie la réponse déjà écrite après libération', async (t) => {
  const s = await slackSwitch(t, () => questionA, failFirst);
  await until(() => s.runtime.status()[1]?.unknownOutboxCount === 1 && s.handled.count === 1 && slackSeen(s.store, 'Ev1'), 'envoi incertain');
  release(s.runtime, 'slack');
  await s.runtime.setCredentials({ kind: 'slack', appToken: APP_TOKEN, botToken: BOT_TOKEN_ROTATED });
  await until(() => s.slack.posts.length === 2, 'réponse renvoyée');
  await s.worker.idle();
  assert.deepEqual(s.slack.posts.map((post) => post.text), ['#1', '#1']);
  assert.equal(s.slack.postedWith[1], `Bearer ${BOT_TOKEN_ROTATED}`);
  assert.equal(s.counter.turns, 1);
});

test('Slack : auth.test identifie l’installation avant la socket ; un refus, une identité illisible ou un arrêt n’en ouvrent aucune', async (t) => {
  const keep = closing(t);
  const cases: Array<[string, (res: ServerResponse) => void]> = [
    ['invalid_auth', (res) => reply(res, 200, { ok: false, error: 'invalid_auth' })],
    ['sans équipe', (res) => reply(res, 200, { ok: true, user_id: 'U0RUNBOT', bot_id: 'B0RUNBOT' })],
    ['sans bot', (res) => reply(res, 200, { ok: true, team_id: 'T0RUN' })],
    ['illisible', (res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{')],
  ];
  for (const [label, answer] of cases) {
    const slack = keep(await fakeSlack(() => {}, undefined, (_authorization, res) => answer(res)), (server) => server.close());
    const runtime = keep(createChannelRuntime({ config: config({ slack: slackConfig(slack.api) }), onMessage: () => assert.fail('aucun message attendu'), ...FAST, ledger: ledger() }), (opened) => opened.stop());
    await runtime.start();
    await until(() => runtime.status()[1]?.state === 'error', `erreur ${label}`);
    assert.deepEqual(slack.methods, ['auth.test'], `${label} : aucune socket sans identité`);
    assert.ok(!(runtime.status()[1]?.lastError ?? '').includes(BOT_TOKEN), label);
    await runtime.stop();
  }

  let failures = 1;
  const flaky = keep(await fakeSlack(() => {}, undefined, (_authorization, res) => (failures-- > 0 ? reply(res, 503, { ok: false, error: 'service_unavailable' }) : reply(res, 200, SLACK_IDENTITY))), (server) => server.close());
  const retried = keep(createChannelRuntime({ config: config({ slack: slackConfig(flaky.api) }), onMessage: () => {}, ...FAST, ledger: ledger() }), (opened) => opened.stop());
  await retried.start();
  await until(() => flaky.methods.includes('apps.connections.open'), 'socket après le second auth.test');
  assert.deepEqual(flaky.methods.slice(0, 3), ['auth.test', 'auth.test', 'apps.connections.open']);
  await retried.stop();

  const hanging = keep(await fakeSlack(() => {}, undefined, () => {}), (server) => server.close());
  const stopped = keep(createChannelRuntime({ config: config({ slack: slackConfig(hanging.api) }), onMessage: () => {}, ...FAST, ledger: ledger() }), (opened) => opened.stop());
  await stopped.start();
  await until(() => hanging.methods.includes('auth.test'), 'identification en cours');
  const started = Date.now();
  await stopped.stop();
  assert.ok(Date.now() - started < 1_000, 'l’arrêt n’attend pas la fin de auth.test');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(hanging.methods, ['auth.test'], 'aucune socket après l’arrêt');
  assert.equal(stopped.status()[1]?.state, 'stopped');
});

test('Slack : un événement d’une autre installation est écarté, un auteur externe d’un salon partagé ne l’est pas', async (t) => {
  const keep = closing(t);
  const event = (n: number, text: string, payload: Record<string, unknown>, inner: Record<string, unknown> = {}) => {
    const base = slackEvent(n, SLACK_USER, text);
    return { ...base, payload: { ...base.payload, ...payload, event: { ...base.payload.event, ...inner } } };
  };
  const ours = { enterprise_id: null, team_id: 'T0RUN', user_id: 'U0RUNBOT', is_bot: true, is_enterprise_install: false };
  const slack = keep(await fakeSlack((send) => {
    send(event(1, 'AUTRE_INSTALLATION', { team_id: 'T0AUTRE', authorizations: [{ ...ours, team_id: 'T0AUTRE', user_id: 'U0AUTREBOT' }] }));
    send(event(2, 'AUTRE_BOT', { team_id: 'T0RUN', authorizations: [{ ...ours, user_id: 'U0AUTREBOT' }] }));
    send(event(3, 'SLACK_CONNECT', { team_id: 'T0EXTERNE', authorizations: [ours] }, { team: 'T0EXTERNE', user_team: 'T0EXTERNE', source_team: 'T0EXTERNE' }));
    send(event(4, 'SANS_AUTORISATION', {}));
  }), (server) => server.close());
  const seen: string[] = [];
  const runtime = keep(createChannelRuntime({ config: config({ slack: slackConfig(slack.api) }), onMessage: (message) => { seen.push(message.text); }, ...FAST, ledger: ledger() }), (opened) => opened.stop());
  await runtime.start();
  await until(() => slack.acks.length === 4, 'événements acquittés');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(seen, ['SLACK_CONNECT', 'SANS_AUTORISATION']);
});

test('Slack : une ancienne commande sous « default » n’est ni comptée, ni libérée, ni rejouée', async (t) => {
  const keep = closing(t);
  const slack = keep(await fakeSlack(() => {}), (server) => server.close());
  const { store, worker, counter } = threadSetup(keep(openLocalStore(), (opened) => opened.close()));
  keep(worker, (opened) => opened.close());
  const legacy = channelRequestId({ adapter: 'slack', accountId: 'default', updateId: 'Ev5' });
  const outcome = store.dispatch({ type: 'message.send', requestId: legacy, botId: store.view().activeBotId, text: '[Slack] QUESTION_UN', attachments: [] },
    { activeWorkIds: [], channelKind: 'slack', entry: 'channel' });
  assert.equal(outcome.ok, true);
  worker.sync();
  await worker.idle();
  const legacyKey = JSON.stringify(['slack', 'default', 'reply:Ev5']);
  store.channels.outbox('slack').set(legacyKey, { state: 'unknown', reason: 'ancienne base' });
  store.channels.remember({ adapter: 'slack', accountId: 'default', updateId: 'Ev5' });
  const { onMessage, handled } = counting(createThreadReplyHandler({ store, worker }));
  const runtime = keep(createChannelRuntime({ config: config({ slack: slackConfig(slack.api) }), onMessage, ...FAST, ledger: store.channels }), (opened) => opened.stop());
  await runtime.start();
  await until(() => slack.opened() === 1, 'socket ouverte');
  assert.equal(runtime.status()[1]?.unknownOutboxCount, 0, 'une ligne sans compte n’est attribuée à aucune installation');
  release(runtime, 'slack');
  assert.equal(store.channels.outbox('slack').get(legacyKey)?.state, 'unknown');
  slack.push(slackEvent(5, SLACK_USER, 'QUESTION_UN'));
  await until(() => handled.count === 1, 'rejeu hérité traité');
  await worker.idle();
  assert.equal(slack.posts.length, 0, 'aucune réponse ancienne ne part');
  assert.equal(counter.turns, 1, 'aucun nouveau tour');
  assert.match(runtime.status()[1]?.lastError ?? '', /Rejeu refusé/);
});

const BOT_TOKEN_THIRD = 'xoxb-1-runtime-third-bot-token';
const { user_id: _withoutUser, ...BOT_ID_ONLY } = SLACK_IDENTITY;
const { bot_id: _withoutBot, ...USER_ID_ONLY } = SLACK_IDENTITY;

test('Slack : la rotation du même bot garde son compte avec user_id seul, et bot_id seul n’ouvre aucune socket ni seconde demande', async (t) => {
  const keep = closing(t);
  const answers: Record<string, unknown> = {
    [`Bearer ${BOT_TOKEN}`]: SLACK_IDENTITY, [`Bearer ${BOT_TOKEN_ROTATED}`]: USER_ID_ONLY, [`Bearer ${BOT_TOKEN_THIRD}`]: BOT_ID_ONLY,
  };
  const slack = keep(await fakeSlack((send) => send(questionA), undefined, (authorization, res) => reply(res, 200, answers[authorization])), (server) => server.close());
  const { store, worker, counter } = threadSetup(keep(openLocalStore(), (opened) => opened.close()));
  keep(worker, (opened) => opened.close());
  const { onMessage, handled } = counting(createThreadReplyHandler({ store, worker }));
  const runtime = keep(createChannelRuntime({ config: config({ slack: slackConfig(slack.api) }), onMessage, ...FAST, ledger: store.channels }), (opened) => opened.stop());
  await runtime.start();
  await until(() => slack.posts.length === 1 && slackSeen(store, 'Ev1'), 'première réponse');

  await runtime.setCredentials({ kind: 'slack', appToken: APP_TOKEN, botToken: BOT_TOKEN_ROTATED });
  await until(() => slack.acks.length === 2, 'redélivrance acquittée après la rotation');
  await new Promise((r) => setTimeout(r, 50));
  await worker.idle();
  assert.equal(runtime.status()[1]?.state, 'running', 'user_id seul identifie le même bot');
  assert.deepEqual([slack.posts.length, counter.turns, handled.count], [1, 1, 1], 'aucune seconde demande');

  await runtime.setCredentials({ kind: 'slack', appToken: APP_TOKEN, botToken: BOT_TOKEN_THIRD });
  await until(() => runtime.status()[1]?.state === 'error', 'bot_id seul refusé');
  assert.match(runtime.status()[1]?.lastError ?? '', /user_id/);
  assert.equal(slack.opened(), 2, 'aucune socket sans user_id');
  await worker.idle();
  assert.deepEqual([slack.posts.length, counter.turns, handled.count], [1, 1, 1], 'aucune seconde demande');
});

test('Slack : auth.test sans user_id, ou une organisation sans enterprise_id, est refusé de façon explicite', async (t) => {
  const keep = closing(t);
  const cases: Array<[string, unknown, RegExp]> = [
    ['bot_id seul', BOT_ID_ONLY, /user_id/],
    ['organisation sans enterprise_id', { ...SLACK_IDENTITY, is_enterprise_install: true }, /enterprise_id/],
    ['espace sans team_id', { ok: true, enterprise_id: 'E0GRID', user_id: 'U0RUNBOT', bot_id: 'B0RUNBOT' }, /team_id/],
  ];
  for (const [label, identity, reason] of cases) {
    const slack = keep(await fakeSlack(() => {}, undefined, (_authorization, res) => reply(res, 200, identity)), (server) => server.close());
    const runtime = keep(createChannelRuntime({ config: config({ slack: slackConfig(slack.api) }), onMessage: () => assert.fail('aucun message attendu'), ...FAST, ledger: ledger() }), (opened) => opened.stop());
    await runtime.start();
    await until(() => runtime.status()[1]?.state === 'error', `erreur ${label}`);
    assert.deepEqual(slack.methods, ['auth.test'], `${label} : aucune socket`);
    assert.match(runtime.status()[1]?.lastError ?? '', reason, label);
    await runtime.stop();
  }
});

test('Slack : un événement n’est admis que si une de ses autorisations nomme l’installation, par espace ou par organisation', async (t) => {
  const keep = closing(t);
  const claim = (fields: Record<string, unknown>) => ({ enterprise_id: null, team_id: null, user_id: null, is_bot: true, ...fields });
  const workspace = { ok: true, team_id: 'T0RUN', user_id: 'U0RUNBOT', bot_id: 'B0RUNBOT' };
  const cases: Array<{ label: string; identity: unknown; account: string; events: Array<[string, unknown[] | undefined]>; admitted: string[] }> = [
    {
      label: 'espace', identity: workspace, account: 'T0RUN:U0RUNBOT',
      events: [
        ['VIDE', []],
        ['CHAMPS_VIDES', [claim({})]],
        ['AUTRE_ESPACE', [claim({ team_id: 'T0AUTRE', is_enterprise_install: false })]],
        ['AUTRE_ORGANISATION', [claim({ enterprise_id: 'E0AUTRE', is_enterprise_install: true })]],
        ['INDICATION_CONTRAIRE', [claim({ team_id: 'T0RUN', user_id: 'U0RUNBOT', is_enterprise_install: true })]],
        ['AUTRE_BOT', [claim({ team_id: 'T0RUN', user_id: 'U0AUTREBOT' })]],
        ['CONNECT_DEUX_INSTALLATIONS', [claim({ team_id: 'T0AUTRE', user_id: 'U0AUTREBOT' }), claim({ team_id: 'T0RUN', user_id: 'U0RUNBOT', is_enterprise_install: false })]],
        ['SANS_UTILISATEUR', [claim({ team_id: 'T0RUN' })]],
        ['SANS_AUTORISATION', undefined],
      ],
      admitted: ['CONNECT_DEUX_INSTALLATIONS', 'SANS_UTILISATEUR', 'SANS_AUTORISATION'],
    },
    {
      label: 'espace d’une organisation', identity: { ...workspace, enterprise_id: 'E0GRID' }, account: 'T0RUN:U0RUNBOT',
      events: [
        ['ORGANISATION_ETRANGERE', [claim({ enterprise_id: 'E0AUTRE', team_id: 'T0RUN', user_id: 'U0RUNBOT' })]],
        ['MEME_ESPACE', [claim({ enterprise_id: 'E0GRID', team_id: 'T0RUN', user_id: 'U0RUNBOT', is_enterprise_install: false })]],
      ],
      admitted: ['MEME_ESPACE'],
    },
    {
      label: 'organisation', identity: { ...workspace, enterprise_id: 'E0RUN', is_enterprise_install: true }, account: 'E0RUN:U0RUNBOT',
      events: [
        ['ESPACE_HORS_ORGANISATION', [claim({ team_id: 'T0AUTRE', is_enterprise_install: false })]],
        ['INSTALLATION_D_ESPACE', [claim({ team_id: 'T0RUN', user_id: 'U0RUNBOT', is_enterprise_install: false })]],
        ['AUTRE_ORGANISATION', [claim({ enterprise_id: 'E0AUTRE', is_enterprise_install: true })]],
        ['ORGANISATION', [claim({ enterprise_id: 'E0RUN', user_id: 'U0RUNBOT', is_enterprise_install: true })]],
      ],
      admitted: ['ORGANISATION'],
    },
  ];
  for (const { label, identity, account, events, admitted } of cases) {
    const slack = keep(await fakeSlack((send) => events.forEach(([text, authorizations], n) => {
      const base = slackEvent(n + 1, SLACK_USER, text);
      send({ ...base, payload: { ...base.payload, team_id: 'T0EXTERNE', ...(authorizations ? { authorizations } : {}) } });
    }), undefined, (_authorization, res) => reply(res, 200, identity)), (server) => server.close());
    const seen: Array<[string, string]> = [];
    const runtime = keep(createChannelRuntime({ config: config({ slack: slackConfig(slack.api) }), onMessage: (message) => { seen.push([message.text, message.accountId]); }, ...FAST, ledger: ledger() }), (opened) => opened.stop());
    await runtime.start();
    await until(() => slack.acks.length === events.length, `${label} : événements acquittés`);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(seen, admitted.map((text) => [text, account]), label);
    await runtime.stop();
  }
});

test('dès l’appel de setCredentials ou removeCredentials, rien n’est compté ni libéré jusqu’au compte suivant', async (t) => {
  const keep = closing(t);
  const tg = keep(await fakeTelegram({
    getUpdates: (res, call) => {
      const offset = typeof call.body.offset === 'number' ? call.body.offset : 0;
      const batch = call.token === TG_TOKEN && offset <= 940 ? [tgUpdate(940, TG_USER, 'A', ROOM_ONE)] : [];
      setTimeout(() => reply(res, 200, { ok: true, result: batch }), batch.length ? 0 : 20);
      return true;
    },
    send: (_call, res) => reply(res, 502, { ok: false, description: 'Bad Gateway' }),
  }), (server) => server.close());
  const { store, worker } = threadSetup(keep(openLocalStore(), (opened) => opened.close()));
  keep(worker, (opened) => opened.close());
  const runtime = keep(createChannelRuntime({ config: telegram(tg.url), onMessage: createThreadReplyHandler({ store, worker }), ...FAST, ledger: store.channels }), (opened) => opened.stop());
  const a = { adapter: 'telegram' as const, accountId: '987654321', updateId: '940' };
  const keyA = JSON.stringify(['telegram', '987654321', 'reply:940']);
  const blockedA = () => [store.channels.outbox('telegram').get(keyA)?.state, store.channels.seen(a)];
  const card = () => runtime.status()[0]!;
  await runtime.start();
  await until(() => card().unknownOutboxCount === 1 && store.channels.seen(a), 'envoi incertain du compte A');
  const refA = card().accountRef;

  const switching = runtime.setCredentials({ kind: 'telegram', token: OTHER_TOKEN });
  assert.deepEqual([card().unknownOutboxCount, card().accountRef], [0, null], 'dès l’appel, la carte ne montre plus le compte A');
  assert.equal(typeof refA, 'string');
  assert.equal(runtime.releaseUnknown('telegram', refA!), null, 'avant même la file des opérations');
  assert.equal(runtime.releaseUnknown('telegram', undefined as unknown as string), null, 'sans compte affiché, une référence absente ne libère rien');
  await Promise.resolve();
  assert.equal(card().unknownOutboxCount, 0, 'après une micro-tâche');
  const back = runtime.setCredentials({ kind: 'telegram', token: TG_TOKEN });
  await switching;
  assert.deepEqual([card().unknownOutboxCount, card().accountRef], [0, null], 'un second changement attendu garde la carte vide');
  assert.equal(runtime.releaseUnknown('telegram', refA!), null);
  assert.deepEqual(blockedA(), ['unknown', true], 'rien n’est libéré pendant les changements');
  await back;
  await until(() => card().unknownOutboxCount === 1, 'compte A identifié de nouveau');
  const refAgain = card().accountRef!;
  assert.notEqual(refAgain, refA, 'chaque changement de jetons invalide la référence');

  await runtime.stopChannel('telegram');
  assert.equal(card().accountRef, refAgain, 'un arrêt volontaire garde le compte connu');
  const removing = runtime.removeCredentials('telegram');
  assert.deepEqual([card().unknownOutboxCount, card().accountRef], [0, null]);
  assert.equal(runtime.releaseUnknown('telegram', refAgain), null);
  await removing;
  assert.deepEqual(blockedA(), ['unknown', true]);

  await runtime.setCredentials({ kind: 'telegram', token: TG_TOKEN });
  await runtime.startChannel('telegram');
  await until(() => card().unknownOutboxCount === 1, 'compte A identifié une troisième fois');
  await runtime.stopChannel('telegram');
  assert.ok(runtime.releaseUnknown('telegram', card().accountRef!), 'le même compte arrêté normalement reste libérable');
  assert.deepEqual(blockedA(), [undefined, false]);
});

test('un échec tardif du compte A n’écrase pas l’état du compte B et n’apparaît dans aucun journal', async (t) => {
  const keep = closing(t);
  const MARKER = 'MARQUEUR-SYNTHETIQUE-COMPTE-A';
  const tg = keep(await fakeTelegram({
    getUpdates: (res, call) => {
      const offset = typeof call.body.offset === 'number' ? call.body.offset : 0;
      const batch = call.token === TG_TOKEN && offset <= 700 ? [tgUpdate(700, TG_USER, 'A', ROOM_ONE)] : [];
      setTimeout(() => reply(res, 200, { ok: true, result: batch }), batch.length ? 0 : 20);
      return true;
    },
  }), (server) => server.close());
  let fail: ((error: Error) => void) | null = null;
  const log: Record<string, unknown>[] = [];
  const runtime = keep(createChannelRuntime({
    config: telegram(tg.url), ledger: ledger(), log: (entry) => log.push(entry), ...FAST,
    onMessage: () => new Promise<void>((_resolve, reject) => { fail = reject; }),
  }), (opened) => opened.stop());
  await runtime.start();
  await until(() => fail !== null, 'travail du compte A en cours');
  await runtime.setCredentials({ kind: 'telegram', token: OTHER_TOKEN });
  await until(() => tg.calls.some((call) => call.token === OTHER_TOKEN && call.method === 'getUpdates'), 'compte B en marche');
  fail!(new Error(`Échec tardif ${MARKER}`));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([runtime.status()[0]?.state, runtime.status()[0]?.lastError], ['running', null], 'l’état du compte B reste le sien');
  assert.ok(!JSON.stringify(log).includes(MARKER), 'aucune donnée du compte A dans le journal');
});

test('release-unknown : la carte du compte A ne libère rien du compte B, et la carte relue libère B seul', async (t) => {
  const keep = closing(t);
  const byToken: Record<string, unknown> = { [TG_TOKEN]: tgUpdate(41, TG_USER, 'demande A', ROOM_ONE), [OTHER_TOKEN]: tgUpdate(42, TG_USER, 'demande B', ROOM_TWO) };
  const tg = keep(await fakeTelegram({
    getUpdates: (res, call) => {
      const update = byToken[call.token] as { update_id: number } | undefined;
      const offset = typeof call.body.offset === 'number' ? call.body.offset : 0;
      const batch = update && offset <= update.update_id ? [update] : [];
      setTimeout(() => reply(res, 200, { ok: true, result: batch }), batch.length ? 0 : 20);
      return true;
    },
    send: (_call, res) => reply(res, 502, { ok: false, description: 'issue synthétique inconnue' }),
  }), (server) => server.close());
  const { store, worker } = threadSetup(keep(openLocalStore(), (opened) => opened.close()));
  keep(worker, (opened) => opened.close());
  const runtime = keep(createChannelRuntime({ config: telegram(tg.url), onMessage: createThreadReplyHandler({ store, worker }), ...FAST, ledger: store.channels }), (opened) => opened.stop());
  const http = keep(await httpWith(runtime), (opened) => opened.close());
  const local = { origin: http.base, 'x-mino-csrf': CSRF, 'content-type': 'application/json' };
  const readCard = async () => ChannelsReplySchema.parse(await (await fetch(`${http.base}/api/channels`, { headers: { 'x-mino-csrf': CSRF } })).json()).channels[0]!;
  const releaseFrom = (body: unknown) => fetch(`${http.base}/api/channels/telegram/release-unknown`, { method: 'POST', headers: local, body: JSON.stringify(body) });
  const snapshot = (accountId: string, updateId: string) => ({
    state: store.channels.outbox('telegram').get(JSON.stringify(['telegram', accountId, `reply:${updateId}`]))?.state ?? null,
    receipt: store.channels.seen({ adapter: 'telegram', accountId, updateId }),
  });
  const both = () => ({ A: snapshot('987654321', '41'), B: snapshot('123456780', '42') });
  await runtime.start();
  await until(() => both().A.receipt && runtime.status()[0]?.unknownOutboxCount === 1, 'envoi incertain du compte A');
  const cardA = await readCard();
  await runtime.setCredentials({ kind: 'telegram', token: OTHER_TOKEN });
  await until(() => both().B.receipt && runtime.status()[0]?.unknownOutboxCount === 1, 'envoi incertain du compte B');
  const before = both();
  assert.deepEqual(before, { A: { state: 'unknown', receipt: true }, B: { state: 'unknown', receipt: true } });

  const stale = await releaseFrom({ accountRef: cardA.accountRef });
  assert.equal(stale.status, 409, 'la carte du compte A est périmée');
  assert.match(((await stale.json()) as { message: string }).message, /compte/);
  assert.deepEqual(both(), before, 'rien n’est libéré');
  assert.equal((await releaseFrom({})).status, 400, 'sans référence, rien n’est libéré');
  assert.deepEqual(both(), before);

  const cardB = await readCard();
  assert.ok(cardB.accountRef && cardB.accountRef !== cardA.accountRef, 'la carte relue désigne le compte B');
  assert.equal((await releaseFrom({ accountRef: cardB.accountRef })).status, 200);
  assert.deepEqual(both(), { A: before.A, B: { state: null, receipt: false } }, 'seul le compte B est libéré');
});

test('GET /api/channels : pendant l’identification, la carte n’a ni compte ni envoi compté, puis montre ceux du compte identifié', async (t) => {
  const keep = closing(t);
  let heldMe: ServerResponse | null = null;
  const tg = keep(await fakeTelegram({ getMe: (_call, res) => { heldMe = res; return true; } }), (server) => server.close());
  const store = keep(openLocalStore(), (opened) => opened.close());
  store.channels.outbox('telegram').set(JSON.stringify(['telegram', '987654321', 'reply:41']), { state: 'unknown', reason: 'issue synthétique inconnue' });
  const runtime = keep(createChannelRuntime({ config: telegram(tg.url), ledger: store.channels, onMessage: () => {}, ...FAST }), (opened) => opened.stop());
  const http = keep(await httpWith(runtime), (opened) => opened.close());
  const readCard = async () => ChannelsReplySchema.parse(await (await fetch(`${http.base}/api/channels`, { headers: { 'x-mino-csrf': CSRF } })).json()).channels[0]!;
  await runtime.start();
  await until(() => heldMe !== null, 'identification en attente');
  const identifying = await readCard();
  assert.deepEqual([identifying.running, identifying.accountRef, identifying.unknownOutboxCount], [true, null, 0]);
  reply(heldMe!, 200, { ok: true, result: { id: 987654321, is_bot: true, first_name: 'A' } });
  await until(() => tg.calls.some(({ method }) => method === 'getUpdates'), 'identification terminée');
  const identified = await readCard();
  assert.equal(typeof identified.accountRef, 'string');
  assert.equal(identified.unknownOutboxCount, 1);
});

test('Slack : un salon autorisé reste lié à l’installation qui reçoit l’événement', async (t) => {
  const workspace = { ok: true, team_id: 'T0ICI', user_id: 'U0BOT', enterprise_id: 'E0ICI' };
  const own = { team_id: 'T0ICI', user_id: 'U0BOT', enterprise_id: 'E0ICI' };
  for (const organization of [false, true]) {
    await t.test(organization ? 'organisation' : 'espace de travail', async (t) => {
      const keep = closing(t);
      const identity = { ...workspace, is_enterprise_install: organization };
      const events = [
        ['SANS_ORGANISATION', { context_team_id: 'T0MEMBRE', context_enterprise_id: null }],
        ['INSTALLATION_CONFIRMEE', { context_enterprise_id: null, authorizations: [own] }],
        ['AUTRE_ORGANISATION', { context_enterprise_id: 'E0AUTRE' }],
        ['ORGANISATION_CONTRADICTOIRE', { context_enterprise_id: 'E0AUTRE', authorizations: [own] }],
        ['CONTEXTE_ILLISIBLE', { context_team_id: 42 }],
        ['AUTRE_ESPACE', { context_team_id: 'T0MEMBRE', context_enterprise_id: 'E0ICI', authorizations: [own] }],
        ['CONNECT', { context_team_id: 'T0ICI', context_enterprise_id: 'E0ICI', authorizations: [own] }],
      ] as const;
      const slack = keep(await fakeSlack((send) => {
        send(slackEvent(1, identity.user_id, 'MESSAGE_DU_BOT'));
        for (const [i, [text, context]] of events.entries()) {
          const frame = slackEvent(i + 2, SLACK_USER, text);
          send({ ...frame, payload: { ...frame.payload, team_id: 'T0EXTERNE', ...context } });
        }
        send(slackEvent(events.length + 2, SLACK_USER, 'TEMOIN'));
      }, undefined, (_auth, res) => reply(res, 200, identity)), (server) => server.close());
      const channel = slackConfig(slack.api);
      assert.ok(channel);
      const seen: string[] = [];
      const runtime = keep(createChannelRuntime({
        config: config({ slack: { ...channel, allowlist: { chatIds: [SLACK_CHANNEL], userIds: [] } } }),
        onMessage: (message) => { seen.push(message.text); }, ledger: ledger(), ...FAST,
      }), (opened) => opened.stop());
      await runtime.start();
      await until(() => slack.acks.length === events.length + 2 && seen.includes('TEMOIN'), 'dernier événement de la file reçu');
      assert.deepEqual(seen, organization
        ? ['INSTALLATION_CONFIRMEE', 'AUTRE_ESPACE', 'CONNECT', 'TEMOIN']
        : ['INSTALLATION_CONFIRMEE', 'CONNECT', 'TEMOIN']);
    });
  }
});
