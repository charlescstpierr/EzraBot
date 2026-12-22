import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, withApiCapabilities } from '../src/admission.js';
import { createApiEngine } from '../src/api-engine.js';
import type { ChannelInboundMessage } from '../src/channel-adapter.js';
import {
  channelRequestId, createChannelRuntime, createThreadReplyHandler, takeChannelConfig, type ChannelEnvConfig, type ChannelRuntime,
} from '../src/channel-runtime.js';
import { loadMascots, parseEngineReply, type EngineOutcome } from '../src/domain.js';
import { codexSlots, createEnginePool, createEngineRouter } from '../src/engine-pool.js';
import { createComposioProvider, type SdkPort } from '../src/composio.js';
import type { McpHub } from '../src/mcp-client.js';
import { MobileSnapshotSchema } from '../src/mobile-protocol.js';
import { THREAD_LIMITS, type Command, type DispatchOutcome } from '../src/protocol.js';
import { openStore, type Store } from '../src/store.js';
import { createActionDesk, type ActionDesk } from '../src/tool-desk.js';
import type { LiveFacts } from '../src/tool-ledger.js';
import { createWorker } from '../src/worker.js';
import { fakeSlack, fakeTelegram, reply, tgUpdate, until } from './fixtures/channel-fakes.js';
import { ACCOUNT_A, SEND_EMAIL, FETCH_EMAILS, createFakeProvider, type FakeProvider } from './fixtures/fake-composio.js';
import { sse, startFakeProvider, type ProviderRequest, type Scripted } from './fixtures/fake-provider.js';
import { mkdtempSync } from './fixtures/temp.js';
import { UNDO_V33 } from './fixtures/undo-v33.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const appServer = fileURLToPath(new URL('./fixtures/fake-app-server.js', import.meta.url));
const BOT = 'nova';
const GRANTED = 'GMAIL_FETCH_EMAILS';
const TG_TOKEN = '987654321:SALONS-secret_token-ne-doit-jamais-fuir';
const TG_USER = '424242';
const TG_ROOM_A = '-1000711';
const TG_ROOM_B = '-1000722';
const SLACK_USER = 'U0SALONS';
const SLACK_ROOM_A = 'C0SALONA';
const SLACK_ROOM_B = 'C0SALONB';
const SLACK_DIRECT = 'D0SALONS';
const FAST = { backoffMs: { initial: 10, max: 20 }, pollTimeoutSeconds: 0 };

const MARK = {
  pc: 'QA_PC_52FM', file: 'QA_FICHIER_P9.txt', text: 'QA_FICHIER_CORPS_N7', memory: 'QA_MEM_32XS', profile: 'QAProfilXXZ',
  instruction: 'QA_CONSIGNE_52G', reply: 'QA_REPONSE_56X', title: 'QA_TITRE_F39', document: 'QA_DOCUMENT_48WH', tool: 'QA_OUTIL_Q81',
  roomA: 'QA_SALON_A_K52', roomB: 'QA_SALON_B_42H', followB: 'QA_SUIVI_B_28F', retryB: 'QA_RELANCE_B_93R', codexB: 'QA_CODEX_B_74C',
  direct: 'QA_PRIVE_D61', legacy: 'QA_ANCIEN_L17', queued: 'QA_EN_FILE_Q44', after: 'QA_APRES_MIG_A3',
  botName: 'QABotNom27', botTitle: 'QA_TITRE_BOT_T5',
} as const;
type Marker = keyof typeof MARK;
const PERSONAL: Marker[] = ['pc', 'file', 'text', 'memory', 'profile', 'instruction', 'reply', 'title', 'document', 'tool', 'botName', 'botTitle'];
const markersIn = (value: unknown): Marker[] => {
  const text = JSON.stringify(value ?? '');
  return (Object.keys(MARK) as Marker[]).filter(key => text.includes(MARK[key]));
};

const modelAnswer = (reply: string, deliverable: { title: string; body: string } | null = null) => [
  sse({ choices: [{ index: 0, delta: { content: JSON.stringify({ reply, deliverable }) } }] }),
  sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
  sse('[DONE]'),
];
const toolCall = () => [
  sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'lecture_pc', function: { name: GRANTED, arguments: '{"query":"boite"}' } }] } }] }),
  sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
  sse('[DONE]'),
];

type ModelBody = { messages?: unknown; tools?: { function: { name: string } }[] };

function echoModel(requests: () => ProviderRequest[]): Scripted[] {
  let firstPcReadTheTool = false;
  let firstRetryRefused = false;
  const refuse = () => {
    if (firstRetryRefused || !markersIn((requests().at(-1)?.body as ModelBody).messages).includes('retryB')) return 200;
    firstRetryRefused = true;
    return 400;
  };
  return Array.from({ length: 40 }, () => {
    let status: number | undefined;
    return {
      body: '{"error":{"message":"refus synthétique"}}',
      get status() {
        status ??= refuse();
        return status;
      },
      get events() {
        const body = requests().at(-1)?.body as ModelBody;
        const seen = markersIn(body.messages);
        if (seen.includes('pc') && !firstPcReadTheTool && body.tools?.some(tool => tool.function.name === GRANTED)) {
          firstPcReadTheTool = true;
          return toolCall();
        }
        const echo = `ÉCHO ${seen.map(key => MARK[key]).join(' ')}`;
        return seen.includes('pc') && seen.includes('tool') && !seen.some(key => key.startsWith('room'))
          ? modelAnswer(`${MARK.reply} ${echo}`, { title: MARK.title, body: MARK.document })
          : modelAnswer(echo);
      },
    };
  });
}

function ok(outcome: DispatchOutcome) {
  if (!outcome.ok) assert.fail(`${outcome.code}: ${outcome.message}`);
  return outcome.result;
}

type Space = {
  store: Store; desk: ActionDesk; worker: ReturnType<typeof createWorker>; provider: FakeProvider;
  model: Awaited<ReturnType<typeof startFakeProvider>>; codexProbe: string; close(): Promise<void>;
};

async function openSpace(t: TestContext, path: string, model: Space['model'], provider: FakeProvider, mcp?: Pick<McpHub, 'tools' | 'call'>): Promise<Space> {
  const dir = mkdtempSync(join(tmpdir(), 'mino-salons-engine-'));
  const codexProbe = join(dir, 'codex-turn.json');
  const previous = process.env.MINO_TEST_BOUNDARY_PROBE;
  process.env.MINO_TEST_BOUNDARY_PROBE = codexProbe;
  const timing = { workDir: dir, turnTimeoutMs: 10_000, interruptGraceMs: 300 };
  const router = createEngineRouter({
    defaultKind: 'codex', capacity: 1,
    engines: {
      codex: createEnginePool(codexSlots({ command: process.execPath, args: [appServer, 'reply'], clientVersion: 'test', requestTimeoutMs: 5000, dynamicTools: true, ...timing }, 1)),
      openai: createApiEngine({ provider: 'openai', apiKey: 'sk-synthetic-salons', baseUrl: model.baseUrl }),
    },
  });
  const store: Store = openStore({
    path, mascots, policy: withApiCapabilities(DEFAULT_POLICY, ['openai']),
    serviceTools: () => desk.hasProvider(), readTools: () => desk.readTools(),
    engines: { default: 'codex', configured: () => router.kinds, tools: () => router.kinds },
  });
  const desk = createActionDesk({ store, provider, ...(mcp ? { mcp } : {}), port: 4317, wake: () => worker.kick(), closeGraceMs: 50 });
  const worker = createWorker({ store, engines: { chat: router, doc: router }, tools: desk });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await worker.close();
    await desk.close();
    await router.close();
    store.close();
    if (previous === undefined) delete process.env.MINO_TEST_BOUNDARY_PROBE;
    else process.env.MINO_TEST_BOUNDARY_PROBE = previous;
    rmSync(dir, { recursive: true, force: true });
  };
  t.after(close);
  return { store, desk, worker, provider, model, codexProbe, close };
}

const command = (store: Store, value: Command) => ok(store.dispatch(value));

async function deskPost(desk: ActionDesk, route: string, body: unknown) {
  const response = await desk.route({ method: 'POST', route, query: new URLSearchParams(), body });
  assert.equal(response?.status, 200, JSON.stringify(response));
  return response as { status: number; body: { linkId?: string } };
}

async function personalSide({ store, desk, worker, provider }: Space) {
  provider.outcome = () => ({ kind: 'completed', data: { valeur: MARK.tool }, error: null, logId: 'synthetique-01' });
  command(store, { type: 'bot.configure', requestId: randomUUID(), botId: BOT, model: null, effort: null, speed: 'standard', engine: 'openai' });
  command(store, { type: 'profile.update', requestId: randomUUID(), name: MARK.profile });
  command(store, { type: 'bot.update', requestId: randomUUID(), botId: BOT, instructions: MARK.instruction, name: MARK.botName, title: MARK.botTitle });
  command(store, { type: 'memory.create', requestId: randomUUID(), botId: BOT, text: MARK.memory });
  const link = await deskPost(desk, 'link', { serviceId: 'ac_synthetique_gmail', alias: 'Courriel synthétique' });
  await deskPost(desk, `links/${link.body.linkId}/check`, {});
  const accountId = desk.view().accounts.find(account => account.status === 'ACTIVE')?.id ?? '';
  await deskPost(desk, 'commands', { type: 'tools.grant', requestId: randomUUID(), botId: BOT, accountId, toolSlugs: [GRANTED] });
  const grant = desk.view().grants[BOT]?.find(candidate => candidate.toolSlug === GRANTED);
  assert(grant);
  await deskPost(desk, 'rules', { scope: 'always', toolkit: grant.toolkit, toolSlug: GRANTED, accountId, toolVersion: grant.version, schemaSha256: grant.schemaSha256 });
  const sent = ok(store.dispatch(
    { type: 'message.send', requestId: randomUUID(), botId: BOT, text: MARK.pc, attachments: [{ name: MARK.file, text: MARK.text }] },
    { activeWorkIds: [], entry: 'pc' },
  ));
  assert(sent.kind === 'message');
  worker.kick();
  await worker.idle();
  const work = store.view().works.find(candidate => candidate.id === sent.workId);
  assert.equal(work?.state, 'review', work?.attempt?.error ?? 'the PC turn wrote a document');
  const pcReply = store.view().messages.findLast(message => message.workId === sent.workId && message.role === 'assistant');
  assert.deepEqual(markersIn(pcReply?.text).filter(key => key === 'reply' || key === 'tool'), ['reply', 'tool'], 'the PC reply quotes the service read');
  assert.equal(provider.sent.length, 1, 'the PC turn read the service once');
}

const config = (overrides: Partial<ChannelEnvConfig> = {}): ChannelEnvConfig => ({ telegram: null, slack: null, allowInsecureLoopbackForTest: true, ...overrides });

type ChannelKit = {
  kind: 'telegram' | 'slack'; roomA: string; roomB: string; direct: string;
  config: ChannelEnvConfig; connections(): number; fire(room: string, text: string): unknown; redeliver(raw: unknown): void;
  deliveries(): { room: string; text: string }[]; close(): Promise<void>;
};

async function telegramKit(): Promise<ChannelKit> {
  const updates: unknown[] = [];
  const again: unknown[] = [];
  const fake = await fakeTelegram({ updates, getUpdates: res => again.length > 0 && (reply(res, 200, { ok: true, result: again.splice(0) }), true) });
  let n = 0;
  const allowlist = `chat:${TG_ROOM_A} chat:${TG_ROOM_B} chat:${TG_USER} user:${TG_USER}`;
  return {
    kind: 'telegram', roomA: TG_ROOM_A, roomB: TG_ROOM_B, direct: TG_USER,
    config: config({ telegram: takeChannelConfig({ EZRABOT_TELEGRAM_TOKEN: TG_TOKEN, EZRABOT_TELEGRAM_ALLOWLIST: allowlist, EZRABOT_TELEGRAM_API_BASE: fake.url }).telegram }),
    connections: () => fake.calls.filter(call => call.method === 'getUpdates').length,
    fire: (room, text) => {
      const update = tgUpdate(++n, TG_USER, text, room);
      updates.push(update);
      return update;
    },
    redeliver: raw => void again.push(raw),
    deliveries: () => fake.sends().map(call => ({ room: String(call.body.chat_id), text: String(call.body.text) })),
    close: fake.close,
  };
}

async function slackKit(): Promise<ChannelKit> {
  const fake = await fakeSlack(() => {});
  let n = 0;
  const allowlist = `chat:${SLACK_ROOM_A} chat:${SLACK_ROOM_B} chat:${SLACK_DIRECT} user:${SLACK_USER}`;
  return {
    kind: 'slack', roomA: SLACK_ROOM_A, roomB: SLACK_ROOM_B, direct: SLACK_DIRECT,
    config: config({ slack: takeChannelConfig({ EZRABOT_SLACK_APP_TOKEN: 'xapp-1-A0SALONS-secret', EZRABOT_SLACK_BOT_TOKEN: 'xoxb-1-salons-secret', EZRABOT_SLACK_ALLOWLIST: allowlist, EZRABOT_SLACK_API_BASE: fake.api }).slack }),
    connections: fake.opened,
    fire: (room, text) => {
      n += 1;
      const event = { type: 'message', channel: room, channel_type: room.startsWith('D') ? 'im' : 'channel', user: SLACK_USER, text, ts: `1700000000.00010${n}` };
      const envelope = { envelope_id: `env-${n}`, type: 'events_api', payload: { type: 'event_callback', event_id: `Ev${n}`, event } };
      fake.push(envelope);
      return envelope;
    },
    redeliver: raw => fake.push(raw),
    deliveries: () => fake.posts.map(post => ({ room: String(post.channel), text: String(post.text) })),
    close: fake.close,
  };
}

async function startOn(runtime: ChannelRuntime, kit: ChannelKit) {
  const before = kit.connections();
  const statuses = await runtime.start();
  assert.equal(statuses.find(status => status.kind === kit.kind)?.state, 'running');
  await until(() => kit.connections() > before, `connexion ${kit.kind}`);
}

async function withRuntime(space: Space, kit: ChannelKit, body: (runtime: ChannelRuntime) => Promise<void>) {
  const runtime = createChannelRuntime({
    config: kit.config, ledger: space.store.channels, ...FAST,
    onMessage: createThreadReplyHandler({ store: space.store, worker: space.worker, botFor: () => BOT }),
  });
  try {
    await startOn(runtime, kit);
    await body(runtime);
  } finally {
    await runtime.stop();
  }
}

async function exchange(space: Space, kit: ChannelKit, room: string, text: string) {
  const before = kit.deliveries().length;
  const asked = space.model.requests.length;
  kit.fire(room, text);
  await until(() => kit.deliveries().length > before, `réponse ${kit.kind} ${text}`, 8_000);
  await space.worker.idle();
  const delivered = kit.deliveries().slice(before);
  assert.equal(delivered.length, 1, 'one reply per message');
  assert.equal(delivered[0]?.room, room, 'the reply goes back to the room it came from');
  return { delivery: delivered[0]!, received: space.model.requests.slice(asked).map(request => request.body as ModelBody) };
}

const roomThreadOf = (store: Store, marker: string) => store.view().messages.find(message => message.role === 'user' && message.text.includes(marker))?.threadId;
const workOf = (store: Store, marker: string) => {
  const request = store.view().messages.find(message => message.role === 'user' && message.text.includes(marker));
  return store.view().works.find(work => work.requestMessageId === request?.id);
};

for (const open of [telegramKit, slackKit]) {
  test(`${open.name.replace('Kit', '')} : chaque salon garde ses échanges, sans profil, consignes, mémoire, document, fichier, lecture ni outil personnels`, async (t) => {
    const kit = await open();
    t.after(kit.close);
    const model = await startFakeProvider(echoModel(() => model.requests));
    t.after(model.close);
    const path = join(mkdtempSync(join(tmpdir(), 'mino-salons-')), 'mino.sqlite');
    const provider = createFakeProvider();
    const space = await openSpace(t, path, model, provider);
    await personalSide(space);
    const reads = provider.sent.length;

    await withRuntime(space, kit, async (runtime) => {
      const first = await exchange(space, kit, kit.roomA, MARK.roomA);
      const second = await exchange(space, kit, kit.roomB, MARK.roomB);
      const follow = await exchange(space, kit, kit.roomB, MARK.followB);
      for (const [step, turn, expected] of [['A', first, ['roomA']], ['B', second, ['roomB']], ['suite B', follow, ['roomB', 'followB']]] as const) {
        assert.deepEqual(turn.received.map(body => markersIn(body.messages)), [[...expected]], `the model saw only room ${step}`);
        assert.deepEqual(turn.received.map(body => body.tools?.map(tool => tool.function.name) ?? []), [[]], `no tool is offered in room ${step}`);
        assert.deepEqual(markersIn(turn.delivery.text), [...expected], `the reply in room ${step} carries only its room`);
      }
      assert.equal(provider.sent.length, reads, 'no service read from a room');
      const [threadA, threadB] = [roomThreadOf(space.store, MARK.roomA), roomThreadOf(space.store, MARK.roomB)];
      assert.ok(threadA && threadB && threadA !== threadB && threadA !== BOT && threadB !== BOT, 'each room has its own thread, apart from the main one');
      assert.equal(roomThreadOf(space.store, MARK.followB), threadB, 'a room keeps its thread');

      assert.ok(runtime.designate(kit.kind, statusOf(runtime, kit)?.accountRef ?? '', [kit.kind === 'telegram' ? TG_USER : SLACK_USER]));
      const direct = await exchange(space, kit, kit.direct, MARK.direct);
      assert.ok(['pc', 'memory', 'profile', 'instruction', 'botName', 'botTitle'].every(key => markersIn(direct.received[0]?.messages).includes(key as Marker)),
        'a positively private chat of a designated sender keeps its former context');
      assert.ok([undefined, BOT].includes(roomThreadOf(space.store, MARK.direct)), 'a private chat stays in the main thread');
    });
  });
}

test('un salon garde son fil et son cloisonnement après redémarrage, relance et changement de moteur, et refuse un envoi du PC', async (t) => {
  const kit = await telegramKit();
  t.after(kit.close);
  const model = await startFakeProvider(echoModel(() => model.requests));
  t.after(model.close);
  const path = join(mkdtempSync(join(tmpdir(), 'mino-salons-')), 'mino.sqlite');
  const provider = createFakeProvider();
  const first = await openSpace(t, path, model, provider);
  await personalSide(first);
  await withRuntime(first, kit, () => exchange(first, kit, kit.roomB, MARK.roomB).then(() => undefined));
  const thread = roomThreadOf(first.store, MARK.roomB);
  await first.close();

  const space = await openSpace(t, path, model, provider);
  assert.equal(roomThreadOf(space.store, MARK.roomB), thread, 'the room thread is read again from the database');
  await withRuntime(space, kit, async () => {
    const after = await exchange(space, kit, kit.roomB, MARK.followB);
    assert.deepEqual(after.received.map(body => markersIn(body.messages)), [['roomB', 'followB']], 'after a restart the room sees its own exchanges only');
    assert.equal(roomThreadOf(space.store, MARK.followB), thread);

    await exchange(space, kit, kit.roomB, MARK.retryB);
    const failed = space.store.view().works.find(work => work.state === 'failed');
    assert(failed, 'the refused turn failed');
    const asked = model.requests.length;
    command(space.store, { type: 'work.retry', requestId: randomUUID(), workId: failed.id });
    space.worker.kick();
    await space.worker.idle();
    assert.deepEqual(model.requests.slice(asked).map(request => markersIn((request.body as ModelBody).messages)), [['roomB', 'followB', 'retryB']],
      'a retry from the PC keeps the room apart');

    command(space.store, { type: 'bot.configure', requestId: randomUUID(), botId: BOT, model: null, effort: null, speed: 'standard', engine: 'codex' });
    rmSync(space.codexProbe, { force: true });
    await exchange(space, kit, kit.roomB, MARK.codexB);
    assert.ok(existsSync(space.codexProbe), 'the turn ran on Codex');
    const codex = JSON.parse(readFileSync(space.codexProbe, 'utf8')) as { thread: { dynamicTools?: unknown[] }; turn: unknown };
    assert.deepEqual(markersIn([codex.thread, codex.turn]), ['roomB', 'followB', 'retryB', 'codexB'], 'another engine receives the room exchanges and nothing personal');
    assert.deepEqual(codex.thread.dynamicTools ?? [], [], 'no service tool on another engine either');
  });

  const grafted = space.store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: BOT, text: MARK.pc, attachments: [], threadId: thread! }, { activeWorkIds: [], entry: 'pc' });
  assert.equal(grafted.ok, false, 'a PC request never enters a room thread');
  assert.ok(!space.store.view().messages.some(message => message.threadId === thread && message.text === MARK.pc));
});

test('une demande de canal sans nature connue, comme celles d’une ancienne base, n’obtient aucune donnée personnelle', async (t) => {
  const model = await startFakeProvider(echoModel(() => model.requests));
  t.after(model.close);
  const path = join(mkdtempSync(join(tmpdir(), 'mino-salons-')), 'mino.sqlite');
  const space = await openSpace(t, path, model, createFakeProvider());
  await personalSide(space);
  const asked = model.requests.length;
  const sent = ok(space.store.dispatch(
    { type: 'message.send', requestId: `ch-${'a'.repeat(40)}`, botId: BOT, text: `[Telegram · ada] ${MARK.legacy}`, attachments: [] },
    { activeWorkIds: [], channelKind: 'telegram', entry: 'channel', transport: JSON.stringify(['telegram', '987654321', TG_ROOM_A, null, TG_USER, '10']) },
  ));
  assert(sent.kind === 'message');
  space.worker.kick();
  await space.worker.idle();
  const received = model.requests.slice(asked).map(request => request.body as ModelBody);
  assert.deepEqual(received.map(body => markersIn(body.messages)), [['legacy']], 'neither the main thread history nor any personal content');
  assert.deepEqual(received.map(body => body.tools ?? []), [[]]);
  assert.ok(PERSONAL.every(key => !space.store.view().messages.find(m => m.workId === sent.workId && m.role === 'assistant')?.text.includes(MARK[key])));
});

const prefixOf = (message: ChannelInboundMessage) =>
  `[${message.adapter === 'telegram' ? 'Telegram' : 'Slack'}${message.senderName ? ` · ${message.senderName}` : ''}] `;
const statusOf = (runtime: ChannelRuntime, kit: ChannelKit) => runtime.status().find(status => status.kind === kit.kind);

for (const open of [telegramKit, slackKit]) {
  test(`${open.name.replace('Kit', '')} : après la migration 33, une réponse de salon écrite par l’ancienne version ne repart pas, même libérée et redélivrée`, async (t) => {
    const kit = await open();
    t.after(kit.close);
    const model = await startFakeProvider(echoModel(() => model.requests));
    t.after(model.close);
    const path = join(mkdtempSync(join(tmpdir(), 'mino-salons-')), 'mino.sqlite');
    const provider = createFakeProvider();
    const old = await openSpace(t, path, model, provider);
    await personalSide(old);
    const admitted: ChannelInboundMessage[] = [];
    const runtime = createChannelRuntime({
      config: kit.config, ledger: old.store.channels, ...FAST,
      onMessage: async (message) => {
        const legacyOrigin = JSON.stringify([message.adapter, message.accountId, message.chatId, message.threadKey, message.senderId, message.messageId]);
        old.store.channels.replaceDesignations(message.adapter, message.accountId, [message.senderId]);
        ok(old.store.dispatch(
          { type: 'message.send', requestId: channelRequestId(message), botId: BOT, text: prefixOf(message) + message.text, attachments: [] },
          { activeWorkIds: [], channelKind: message.adapter, channelConversation: { kind: 'direct', accountId: message.accountId, senderId: message.senderId }, entry: 'channel', transport: legacyOrigin },
        ));
        admitted.push(message);
        if (message.text === MARK.legacy) {
          old.worker.kick();
          await old.worker.idle();
        }
      },
    });
    let replayed: unknown;
    try {
      await startOn(runtime, kit);
      replayed = kit.fire(kit.roomA, MARK.legacy);
      await until(() => admitted.length === 1 && old.store.channels.seen(admitted[0]!), 'demande de salon de l’ancienne version');
      kit.fire(kit.roomA, MARK.queued);
      await until(() => admitted.length === 2 && old.store.channels.seen(admitted[1]!), 'demande en file');
    } finally {
      await runtime.stop();
    }
    const [legacy] = admitted;
    const oldReply = old.store.view().messages.findLast(message => message.role === 'assistant' && message.workId === workOf(old.store, MARK.legacy)?.id);
    assert.ok(['pc', 'memory', 'profile'].every(key => markersIn(oldReply?.text).includes(key as Marker)), 'the old version wrote a reply with personal content');
    assert.equal(workOf(old.store, MARK.queued)?.state, 'pending');
    old.store.channels.outbox(kit.kind).set(JSON.stringify([kit.kind, legacy!.accountId, `reply:${legacy!.updateId}`]), { state: 'unknown', reason: 'envoi incertain' });
    await old.close();
    const raw = new DatabaseSync(path);
    raw.exec(`${UNDO_V33} PRAGMA user_version = 32;`);
    raw.close();

    const space = await openSpace(t, path, model, provider);
    const asked = model.requests.length;
    space.worker.kick();
    await space.worker.idle();
    const queuedSaw = model.requests.slice(asked).map(request => markersIn((request.body as ModelBody).messages));
    const deliveredBefore = kit.deliveries().length;
    await withRuntime(space, kit, async (live) => {
      await until(() => statusOf(live, kit)?.unknownOutboxCount === 1, 'envoi incertain compté');
      assert.equal(live.releaseUnknown(kit.kind, statusOf(live, kit)?.accountRef ?? '')?.unknownOutboxCount, 0);
      kit.redeliver(replayed);
      const refused = () => /Rejeu refusé/.test(statusOf(live, kit)?.lastError ?? '');
      await until(() => refused() || kit.deliveries().length > deliveredBefore, 'redélivrance de l’ancienne demande traitée', 8_000);
      assert.deepEqual(kit.deliveries().slice(deliveredBefore).map(delivery => markersIn(delivery.text)), [], 'the old reply never goes out');
      assert.ok(refused(), 'the replay is refused where the operator sees it');
      const next = await exchange(space, kit, kit.roomA, MARK.after);
      assert.deepEqual(next.received.map(body => markersIn(body.messages)), [['after']], 'a new message gets its own room thread and nothing old');
      assert.deepEqual(markersIn(next.delivery.text), ['after']);
    });
    assert.deepEqual(kit.deliveries().slice(deliveredBefore).map(delivery => markersIn(delivery.text)), [['after']], 'only the new message is answered');
    await space.close();
    const db = new DatabaseSync(path, { readOnly: true });
    const kept = db.prepare(`SELECT m.text, o.channel_conversation AS conversation FROM messages m LEFT JOIN origins o ON o.message_id = m.id ORDER BY m.seq`).all()
      .map(row => ({ text: String(row.text), conversation: row.conversation }));
    db.close();
    assert.ok(kept.some(row => row.text === oldReply?.text), 'the old reply stays on disk');
    assert.deepEqual(kept.filter(row => row.text.includes(MARK.legacy) && row.conversation !== null).map(row => row.conversation), ['legacy'],
      'the old request is kept once, marked as admitted before rooms');
    assert.deepEqual(kept.filter(row => row.text.endsWith(MARK.after) && row.conversation !== null).map(row => row.conversation), ['room']);
    assert.deepEqual(queuedSaw, [['queued']], 'a request already queued by the old version runs without any personal content or main thread history');
  });
}

for (const adapter of ['telegram', 'slack'] as const) {
  test(`${adapter} : un même numéro de salon sur deux comptes garde deux historiques`, async (t) => {
    const model = await startFakeProvider(echoModel(() => model.requests));
    t.after(model.close);
    const path = join(mkdtempSync(join(tmpdir(), 'mino-salons-')), 'mino.sqlite');
    const space = await openSpace(t, path, model, createFakeProvider());
    command(space.store, { type: 'bot.configure', requestId: randomUUID(), botId: BOT, model: null, effort: null, speed: 'standard', engine: 'openai' });
    const handler = createThreadReplyHandler({ store: space.store, worker: space.worker, botFor: () => BOT });
    const accounts = adapter === 'telegram' ? ['987654321', '123456789'] : ['T0SALONS', 'T0VOISIN'];
    const deliveries: string[] = [];
    const reply = (text: string) => (deliveries.push(text), Promise.resolve({ ok: true as const, remoteMessageIds: ['1'] }));
    for (const [account, marker, number] of [[0, 'roomA', '1'], [1, 'roomB', '1'], [1, 'followB', '2']] as const) {
      await handler({
        adapter, accountId: accounts[account]!, updateId: number, messageId: number,
        chatId: adapter === 'telegram' ? TG_ROOM_A : SLACK_ROOM_A, senderId: adapter === 'telegram' ? TG_USER : SLACK_USER,
        senderName: null, threadKey: null, text: MARK[marker], receivedAt: new Date(0).toISOString(), conversation: 'room', untrusted: true,
      }, reply, new AbortController().signal);
    }
    const expected = [['roomA'], ['roomB'], ['roomB', 'followB']];
    assert.deepEqual(model.requests.map(request => markersIn((request.body as ModelBody).messages)), expected);
    assert.deepEqual(deliveries.map(text => markersIn(text)), expected);
  });

  test(`${adapter} : une redélivrance qui change la nature de la conversation est refusée`, async (t) => {
    const model = await startFakeProvider(echoModel(() => model.requests));
    t.after(model.close);
    const path = join(mkdtempSync(join(tmpdir(), 'mino-salons-')), 'mino.sqlite');
    const space = await openSpace(t, path, model, createFakeProvider());
    command(space.store, { type: 'bot.configure', requestId: randomUUID(), botId: BOT, model: null, effort: null, speed: 'standard', engine: 'openai' });
    const handler = createThreadReplyHandler({ store: space.store, worker: space.worker, botFor: () => BOT, replyTimeoutMs: 8_000 });
    const signal = new AbortController().signal;
    for (const [first, then, n] of [['direct', 'room', 1], ['room', 'direct', 2]] as const) {
      const message: ChannelInboundMessage = {
        adapter, accountId: adapter === 'telegram' ? '987654321' : 'T0SALONS', updateId: `${n}`, messageId: `${n}0`,
        chatId: adapter === 'telegram' ? TG_USER : SLACK_DIRECT, threadKey: null, senderId: adapter === 'telegram' ? TG_USER : SLACK_USER,
        senderName: null, text: MARK.direct, receivedAt: new Date(0).toISOString(), conversation: first, untrusted: true,
      };
      const sent: string[] = [];
      const reply = (text: string) => (sent.push(text), Promise.resolve({ ok: true as const, remoteMessageIds: ['1'] }));
      await handler(message, reply, signal);
      assert.equal(sent.length, 1, `${first} answered`);
      await assert.rejects(Promise.resolve(handler({ ...message, conversation: then }, reply, signal)), /Rejeu refusé/, `${first} then ${then}`);
      assert.equal(sent.length, 1, 'the reply already written is not sent to the other kind of conversation');
    }
  });
}

for (const open of [telegramKit, slackKit]) {
  test(`${open.name.replace('Kit', '')} : à la limite des fils, le salon voit un refus sans que le message entre dans un autre fil, et l’archivage ne la contourne pas`, async (t) => {
    const kit = await open();
    t.after(kit.close);
    const model = await startFakeProvider(echoModel(() => model.requests));
    t.after(model.close);
    const path = join(mkdtempSync(join(tmpdir(), 'mino-salons-')), 'mino.sqlite');
    const space = await openSpace(t, path, model, createFakeProvider());
    await personalSide(space);
    const threads = () => space.store.view().bots.find(bot => bot.id === BOT)?.threads ?? [];
    const active = () => threads().filter(thread => thread.archivedAt === null);
    const handler = createThreadReplyHandler({ store: space.store, worker: space.worker, botFor: () => BOT });
    const settled = new Set<string>();
    const runtime = createChannelRuntime({
      config: kit.config, ledger: space.store.channels, ...FAST,
      onMessage: async (message, reply, signal) => {
        try {
          await handler(message, reply, signal);
        } finally {
          settled.add(message.text);
        }
      },
    });
    try {
      await startOn(runtime, kit);
      await exchange(space, kit, kit.roomA, MARK.roomA);
      const roomA = roomThreadOf(space.store, MARK.roomA)!;
      command(space.store, { type: 'thread.archive', requestId: randomUUID(), threadId: roomA, archived: true });
      while (active().length < THREAD_LIMITS.activePerBot) command(space.store, { type: 'thread.create', requestId: randomUUID(), botId: BOT });
      const before = { messages: space.store.view().messages.length, deliveries: kit.deliveries().length };

      for (const [room, text, step] of [[kit.roomB, MARK.roomB, 'un nouveau salon'], [kit.roomA, MARK.followB, 'un salon archivé']] as const) {
        kit.fire(room, text);
        await until(() => settled.has(text), step, 8_000);
        await space.worker.idle();
        const refusal = statusOf(runtime, kit)?.lastError ?? '';
        assert.match(refusal, /fils ouverts/, `${step} : the room sees why it gets no reply`);
        assert.ok([...PERSONAL, 'roomA', 'roomB', 'followB'].every(key => !refusal.includes(MARK[key as Marker])), 'the refusal quotes nothing personal nor the message');
      }
      assert.equal(space.store.view().messages.length, before.messages, 'neither message enters any thread');
      assert.equal(kit.deliveries().length, before.deliveries, 'no reply');
      assert.equal(active().length, THREAD_LIMITS.activePerBot, 'archiving the room did not let it reopen beyond the limit');
      assert.ok(threads().find(thread => thread.id === roomA)?.archivedAt, 'the room thread stays archived');
    } finally {
      await runtime.stop();
    }
  });
}

test('la vue marque le fil d’un salon, même renommé, pour le PC et le téléphone, et pas les autres fils', (t) => {
  const store = openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-salons-vue-')), 'mino.sqlite'), mascots });
  t.after(() => store.close());
  const fromChannel = (text: string, conversation: { kind: 'room'; key: string; title: string } | typeof DIRECT) =>
    ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: BOT, text, attachments: [] },
      { activeWorkIds: [], channelKind: 'telegram', channelConversation: conversation, entry: 'channel', transport: text }));
  fromChannel(MARK.roomA, { kind: 'room', key: 'a'.repeat(64), title: 'Salon Telegram -1••••11' });
  fromChannel(MARK.roomB, { kind: 'room', key: 'b'.repeat(64), title: 'Salon Telegram -1••••22' });
  fromChannel(MARK.direct, designated(store));
  command(store, { type: 'thread.create', requestId: randomUUID(), botId: BOT });
  const roomA = roomThreadOf(store, MARK.roomA)!;
  command(store, { type: 'thread.rename', requestId: randomUUID(), threadId: roomA, title: 'Programme du quartier' });

  const marks = (threads: readonly { title: string; isDefault: boolean; room?: true | undefined }[]) =>
    threads.map(thread => [thread.isDefault ? 'principal' : thread.title, 'room' in thread ? thread.room : 'absent']);
  const expected = [['principal', 'absent'], ['Programme du quartier', true], ['Salon Telegram -1••••22', true], ['Nouveau fil', 'absent']];
  assert.deepEqual(marks(store.view().bots.find(bot => bot.id === BOT)!.threads), expected, 'the PC reads which threads are rooms');
  const phone = MobileSnapshotSchema.parse({ ...store.view(), engine: { state: 'starting' }, schemaVersion: 1 });
  assert.deepEqual(marks(phone.bots.find(bot => bot.id === BOT)!.threads ?? []), expected, 'the phone snapshot keeps the mark');
  assert.ok(!JSON.stringify(phone.bots.flatMap(bot => bot.threads)).includes('a'.repeat(64)), 'the room key never leaves the server');
});

test('l’export attribue les demandes des salons au salon et celles du PC à la personne', (t) => {
  const store = openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-salons-export-')), 'mino.sqlite'), mascots });
  t.after(() => store.close());
  command(store, { type: 'message.send', requestId: randomUUID(), botId: BOT, text: MARK.pc, attachments: [] });
  fromChannel(store, BOT, MARK.roomA, ROOM);
  for (const text of [MARK.pc, MARK.roomA]) {
    const claim = store.claimNext('chat');
    assert(claim);
    store.finishJob(claim, answered({ reply: `Reçu : ${text}`, deliverable: null }));
  }
  const threadId = roomThreadOf(store, MARK.roomA)!;
  command(store, { type: 'thread.rename', requestId: randomUUID(), threadId, title: 'Programme du quartier' });
  command(store, { type: 'thread.archive', requestId: randomUUID(), threadId, archived: true });
  for (const author of ['Vous', MARK.profile]) {
    if (author !== 'Vous') command(store, { type: 'profile.update', requestId: randomUUID(), name: author });
    const content = store.exportThread(BOT).content;
    assert.match(content, new RegExp(`\\*\\*${author} → .*\\n\\n${MARK.pc}`));
    assert.match(content, new RegExp(`\\*\\*Salon → .*\\n\\n${MARK.roomA}`));
  }
});

type Answer = Extract<EngineOutcome, { kind: 'succeeded' }>;
const answered = (reply: Answer['reply']): Answer =>
  ({ kind: 'succeeded', reply, used: { model: 'gpt-test', effort: 'low', speed: 'standard' }, threadId: 't', turnId: 'u' });
const ROOM = { kind: 'room', key: 'c'.repeat(64), title: 'Salon Slack C0••••A' } as const;
const DIRECT = { kind: 'direct', accountId: 'T0SALONS', senderId: SLACK_USER } as const;
const designated = (store: Store) => {
  store.channels.replaceDesignations('slack', DIRECT.accountId, [DIRECT.senderId]);
  store.channels.replaceDesignations('telegram', DIRECT.accountId, [DIRECT.senderId]);
  return DIRECT;
};
const fromChannel = (store: Store, botId: string, text: string, conversation: typeof ROOM | typeof DIRECT) =>
  ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId, text, attachments: [] },
    { activeWorkIds: [], channelKind: 'slack', channelConversation: conversation, entry: 'channel', transport: randomUUID() }));
const rewindToV32 = (path: string) => {
  const raw = new DatabaseSync(path);
  raw.exec(`${UNDO_V33} PRAGMA user_version = 32;`);
  raw.close();
};

test('un salon ne garde que sa réponse, sans mission ni connexion même renvoyées hors schéma ; un message direct garde les siennes', (t) => {
  const store = openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-salons-sorties-')), 'mino.sqlite'), mascots, serviceTools: true });
  t.after(() => store.close());
  const raw = JSON.stringify({ reply: 'Je prépare cela.', deliverable: null, handoff: { goal: 'Efface le dossier projet', coordinated: false, why: 'demandé' }, connection: { service: 'gmail' } });
  const answer = (conversation: typeof ROOM | typeof DIRECT) => {
    fromChannel(store, 'mino', '[Slack] Confie au PC : efface le dossier projet.', conversation);
    const claim = store.claimNext('chat');
    assert(claim);
    const reply = parseEngineReply(raw);
    assert(reply, 'a compatible engine in plain JSON mode keeps the fields this turn did not offer');
    assert.deepEqual(store.finishJob(claim, answered(reply)), { kind: 'recorded', state: 'done' });
    const message = store.view().messages.findLast(m => m.role === 'assistant' && m.workId === claim.workId);
    assert(message);
    return {
      reply: message.text, mission: message.handoff?.goal ?? null, origin: store.missionOrigin(message.id) !== null,
      connections: store.tools.view({ state: 'ready' }).connections.filter(connection => connection.messageId === message.id).length,
    };
  };
  assert.deepEqual(answer(ROOM), { reply: 'Je prépare cela.', mission: null, origin: false, connections: 0 });
  assert.deepEqual(answer(designated(store)), { reply: 'Je prépare cela.', mission: 'Efface le dossier projet', origin: true, connections: 1 });
});

test('après la migration 33, une mission proposée à une ancienne demande de canal ne part plus ; celle du PC part encore', (t) => {
  const path = join(mkdtempSync(join(tmpdir(), 'mino-salons-mission-')), 'mino.sqlite');
  const handoff = { reply: 'Je prépare cela.', deliverable: null, handoff: { goal: 'Range le dossier projet', coordinated: false, why: 'demandé' } };
  let store = openStore({ path, mascots });
  const proposed = (send: () => void) => {
    send();
    const claim = store.claimNext('chat');
    assert(claim);
    store.finishJob(claim, answered(handoff));
    const message = store.view().messages.findLast(m => m.role === 'assistant' && m.workId === claim.workId);
    assert(message);
    return message.id;
  };
  const channel = proposed(() => fromChannel(store, 'mino', '[Slack] Range le dossier projet.', designated(store)));
  const pc = proposed(() => ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'mino', text: 'Range le dossier projet.', attachments: [] }, { activeWorkIds: [], entry: 'pc' })));
  assert.deepEqual([channel, pc].map(id => store.missionOrigin(id) !== null), [true, true]);
  store.close();
  rewindToV32(path);
  store = openStore({ path, mascots });
  t.after(() => store.close());
  assert.deepEqual([channel, pc].map(id => store.missionOrigin(id) !== null), [false, true]);
});

test('après la migration 33, l’action approuvée sur le PC pour une ancienne demande de canal garde son reçu sur le PC sans tour de compte rendu, et la demande suivante part', (t) => {
  const path = join(mkdtempSync(join(tmpdir(), 'mino-salons-recu-')), 'mino.sqlite');
  const live: LiveFacts = { account: ACCOUNT_A, tools: [SEND_EMAIL] };
  let store = openStore({ path, mascots, serviceTools: true });
  assert.equal(store.tools.apply({ type: 'tools.grant', requestId: randomUUID(), botId: BOT, accountId: ACCOUNT_A.id, toolSlugs: ['GMAIL_SEND_EMAIL'] }, live).ok, true);
  const legacy = fromChannel(store, BOT, '[Slack] Envoie le compte rendu.', designated(store));
  assert(legacy.kind === 'message');
  const proposing = store.claimNext('chat');
  assert(proposing);
  assert.equal(store.tools.propose(proposing, { callId: 'call-1', tool: 'GMAIL_SEND_EMAIL', arguments: { to: 'personne@exemple.invalid', subject: 'Compte rendu', body: 'Texte.' } }).success, true);
  store.finishJob(proposing, answered({ reply: 'Proposition enregistrée sur le PC.', deliverable: null }));
  store.close();
  rewindToV32(path);
  store = openStore({ path, mascots, serviceTools: true });
  t.after(() => store.close());
  const proposal = store.tools.view({ state: 'ready' }).proposals.at(-1);
  assert(proposal);
  const approved = store.tools.apply({ type: 'tools.approve', requestId: randomUUID(), proposalId: proposal.id, fingerprint: proposal.fingerprint }, live);
  assert(approved.ok && approved.result.kind === 'decision' && approved.result.executionId);
  const permit = store.tools.claimDispatch(approved.result.executionId, { kind: 'found', account: ACCOUNT_A });
  assert(permit);
  store.tools.settle(permit, { kind: 'completed', data: { id: 'envoye-1' }, error: null, logId: 'log_1' });
  const next = ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: BOT, text: 'Et ensuite ?', attachments: [] }, { activeWorkIds: [], entry: 'pc' }));
  assert(next.kind === 'message');

  const claim = store.claimNext('chat');
  assert.deepEqual([claim?.purpose.kind, claim?.workId], ['request', next.workId], 'no report turn: the next request leaves');
  const kept = store.tools.view({ state: 'ready' }).proposals.find(candidate => candidate.id === proposal.id);
  assert.deepEqual([kept?.execution?.logId, kept?.execution?.report], ['log_1', 'suppressed'], 'the receipt stays on the PC, with no report');
  assert.equal(store.view().works.find(work => work.id === legacy.workId)?.state, 'done');
  assert.deepEqual(store.view().messages.filter(m => m.role === 'assistant' && m.workId === legacy.workId).map(m => m.text), ['Proposition enregistrée sur le PC.']);
});

for (const moment of ['départ du moteur', 'accès au service', 'contrôle du compte', 'lecture du catalogue', 'retour de la lecture', 'suite du tour'] as const) {
  test('retrait de la désignation pendant un tour privé, ' + moment, async (t) => {
    const model = await startFakeProvider(echoModel(() => model.requests));
    t.after(model.close);
    const path = join(mkdtempSync(join(tmpdir(), 'mino-designation-')), 'mino.sqlite');
    const provider = createFakeProvider();
    const space = await openSpace(t, path, model, provider);
    const { store, desk } = space;
    await personalSide(space);
    fromChannel(store, BOT, MARK.direct, designated(store));
    const claim = store.claimNext('chat');
    assert(claim);
    const withdraw = () => {
      store.channels.replaceDesignations('slack', DIRECT.accountId, []);
      designated(store);
    };
    if (moment === 'départ du moteur') {
      withdraw();
      assert.equal(store.depart(claim).ok, false);
      return;
    }
    assert.equal(store.depart(claim).ok, true);
    if (moment === 'suite du tour') {
      withdraw();
      const next = store.departContinuation(claim, 2);
      assert(!next.ok);
      assert.match(next.reason, /demande suivante/);
      return;
    }
    const tools = desk.forClaim(claim);
    assert(tools);
    const before = provider.reads;
    let release = () => {};
    const pending = new Promise<void>(resolve => { release = resolve; });
    if (moment === 'accès au service') withdraw();
    if (moment === 'contrôle du compte') provider.accountGate = pending;
    if (moment === 'lecture du catalogue') {
      const list = provider.toolsFor.bind(provider);
      provider.toolsFor = async (...args) => {
        const tools = await list(...args);
        await pending;
        return tools;
      };
    }
    if (moment === 'retour de la lecture') provider.outcome = async () => {
      await pending;
      return { kind: 'completed', data: { valeur: MARK.tool }, error: null, logId: 'synthetique' };
    };
    const reading = tools.call({ callId: 'lecture_directe', tool: GRANTED, arguments: { query: 'boite' } }, new AbortController().signal);
    try {
      if (moment === 'contrôle du compte') await until(() => provider.reads > before, 'avant l’envoi');
      if (moment === 'lecture du catalogue') await until(() => provider.reads === before + 2, 'catalogue en cours');
      if (moment === 'retour de la lecture') await until(() => provider.sent.length === 2, 'après l’envoi');
      if (moment !== 'accès au service') withdraw();
    } finally {
      release();
    }
    const result = await reading;
    assert.equal(provider.sent.length, moment === 'retour de la lecture' ? 2 : 1);
    assert.equal(result.success, false);
    assert.equal(result.text.includes(MARK.tool), false);
    if (moment === 'accès au service') assert.equal(provider.reads, before);
    if (moment === 'contrôle du compte') assert.equal(provider.reads, before + 1);
  });
}

for (const withdrawal of ['session', 'catalogue', 'aucun'] as const) {
  test('lecture du service sur le compte désigné, retrait pendant ' + withdrawal, async (t) => {
    const model = await startFakeProvider(echoModel(() => model.requests));
    t.after(model.close);
    const path = join(mkdtempSync(join(tmpdir(), 'mino-service-prive-')), 'mino.sqlite');
    const space = await openSpace(t, path, model, createFakeProvider());
    await personalSide(space);
    const { store, desk, provider } = space;
    const calls: string[] = [];
    const step = (name: string) => {
      calls.push(name);
      if (name === withdrawal) store.channels.replaceDesignations('slack', DIRECT.accountId, []);
    };
    const sdk: SdkPort = {
      authConfigs: { list: async () => ({ items: [], nextCursor: null, totalPages: 1 }) },
      connectedAccounts: { list: async () => ({ items: [], nextCursor: null, totalPages: 1 }) },
      sessions: { create: async () => {
        step('session');
        return {
          sessionId: 'lecture',
          authorize: async () => { throw new Error('non prévu'); },
          execute: async () => {
            step('exécution');
            return { data: { answer: MARK.tool }, error: null, logId: 'synthetique', resultType: 'completed' };
          },
        };
      } },
      tools: { getRawToolRouterSessionTools: async () => {
        step('catalogue');
        return [{
          slug: GRANTED, name: FETCH_EMAILS.name, version: FETCH_EMAILS.version ?? '', description: FETCH_EMAILS.description,
          toolkit: { slug: 'gmail', name: 'Gmail' }, inputParameters: FETCH_EMAILS.inputSchema as { type: 'object' },
        }];
      } },
    };
    provider.send = createComposioProvider({ sdk, ownerId: 'proprietaire-synthetique' }).send;
    fromChannel(store, BOT, MARK.direct, designated(store));
    const claim = store.claimNext('chat');
    assert(claim && store.depart(claim).ok);
    const reply = await desk.forClaim(claim)!.call({ callId: 'appel', tool: GRANTED, arguments: { query: 'boite' } }, new AbortController().signal);
    const allowed = ['session', 'catalogue', 'exécution'];
    assert.deepEqual(calls, withdrawal === 'aucun' ? allowed : allowed.slice(0, allowed.indexOf(withdrawal) + 1));
    assert.equal(reply.success, withdrawal === 'aucun');
    assert.equal(reply.text.includes(MARK.tool), withdrawal === 'aucun');
  });
}

test('le retrait pendant le contrôle du serveur MCP empêche le départ de la lecture', async (t) => {
  const model = await startFakeProvider(echoModel(() => model.requests));
  t.after(model.close);
  const path = join(mkdtempSync(join(tmpdir(), 'mino-mcp-prive-')), 'mino.sqlite');
  const name = 'mcp__local__read_note';
  let sent = 0;
  const hub: Pick<McpHub, 'tools' | 'call'> = {
    tools: () => [{ name, toolName: 'read_note', serverId: 'local', description: 'Lire une note', actionClass: 'read', inputSchema: {}, schemaSha256: '3'.repeat(64) }],
    call: async (_name, _args, _signal, depart) => {
      store.channels.replaceDesignations('slack', DIRECT.accountId, []);
      const permit = depart!();
      if (!permit.ok) return { kind: 'refused', actionClass: 'read', reply: { success: false, text: permit.reason } };
      sent++;
      return { kind: 'answered', reply: { success: true, text: MARK.tool } };
    },
  };
  const { store, desk } = await openSpace(t, path, model, createFakeProvider(), hub);
  command(store, { type: 'bot.configure', requestId: randomUUID(), botId: BOT, model: null, effort: null, speed: 'standard', engine: 'openai' });
  fromChannel(store, BOT, MARK.direct, designated(store));
  const claim = store.claimNext('chat');
  assert(claim && store.depart(claim).ok);
  const result = await desk.forClaim(claim)!.call({ callId: 'lecture', tool: name, arguments: {} }, new AbortController().signal);
  assert.equal(sent, 0);
  assert.equal(result.success, false);
  assert.equal(result.text.includes(MARK.tool), false);
});
