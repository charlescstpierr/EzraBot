import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, withApiCapabilities } from '../src/admission.js';
import { createApiEngine } from '../src/api-engine.js';
import { createChannelRuntime, createThreadReplyHandler, takeChannelConfig, type ChannelEnvConfig } from '../src/channel-runtime.js';
import { loadMascots } from '../src/domain.js';
import { codexSlots, createEnginePool, createEngineRouter } from '../src/engine-pool.js';
import type { Command, DispatchOutcome } from '../src/protocol.js';
import { openStore, type Store } from '../src/store.js';
import { createActionDesk, type ActionDesk } from '../src/tool-desk.js';
import { createWorker } from '../src/worker.js';
import { fakeSlack, fakeTelegram, tgUpdate, until } from './fixtures/channel-fakes.js';
import { createFakeProvider, type FakeProvider } from './fixtures/fake-composio.js';
import { sse, startFakeProvider, type ProviderRequest, type Scripted } from './fixtures/fake-provider.js';
import { mkdtempSync } from './fixtures/temp.js';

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

/** One synthetic marker per kind of content. Personal ones must never reach a room; a room's must never reach another. */
const MARK = {
  pc: 'QA_PC_52FM', file: 'QA_FICHIER_P9.txt', text: 'QA_FICHIER_CORPS_N7', memory: 'QA_MEM_32XS', profile: 'QAProfilXXZ',
  instruction: 'QA_CONSIGNE_52G', reply: 'QA_REPONSE_56X', title: 'QA_TITRE_F39', document: 'QA_DOCUMENT_48WH', tool: 'QA_OUTIL_Q81',
  roomA: 'QA_SALON_A_K52', roomB: 'QA_SALON_B_42H', followB: 'QA_SUIVI_B_28F', retryB: 'QA_RELANCE_B_93R', codexB: 'QA_CODEX_B_74C',
  direct: 'QA_PRIVE_D61', legacy: 'QA_ANCIEN_L17',
} as const;
type Marker = keyof typeof MARK;
const PERSONAL: Marker[] = ['pc', 'file', 'text', 'memory', 'profile', 'instruction', 'reply', 'title', 'document', 'tool'];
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

/**
 * The model double: it answers each request by naming the markers it received, so a delivery shows what the turn saw.
 * The first PC request reads the granted tool once, then the PC turn writes a reply and a document. The first request
 * that carries the retry marker is refused, so its work fails and can be retried.
 */
function echoModel(requests: () => ProviderRequest[]): Scripted[] {
  let read = false;
  let refused = false;
  const refuse = () => {
    if (refused || !markersIn((requests().at(-1)?.body as ModelBody).messages).includes('retryB')) return 200;
    refused = true;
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
        if (seen.includes('pc') && !read && body.tools?.some(tool => tool.function.name === GRANTED)) {
          read = true;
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

/** A real store, worker, action desk and engine router on one database file: the API engine talks to a local model double. */
async function openSpace(t: TestContext, path: string, model: Space['model'], provider: FakeProvider): Promise<Space> {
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
  const desk = createActionDesk({ store, provider, port: 4317, wake: () => worker.kick(), closeGraceMs: 50 });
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

/**
 * Fills the person's side with every kind of personal content: profile, custom instructions, a memory, a PC request
 * with a file, a service read approved in advance, and the reply with its document.
 */
async function personalSide({ store, desk, worker, provider }: Space) {
  provider.outcome = () => ({ kind: 'completed', data: { valeur: MARK.tool }, error: null, logId: 'synthetique-01' });
  command(store, { type: 'bot.configure', requestId: randomUUID(), botId: BOT, model: null, effort: null, speed: 'standard', engine: 'openai' });
  command(store, { type: 'profile.update', requestId: randomUUID(), name: MARK.profile });
  command(store, { type: 'bot.update', requestId: randomUUID(), botId: BOT, instructions: MARK.instruction });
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
  config: ChannelEnvConfig; ready(): boolean; fire(room: string, text: string): void; deliveries(): { room: string; text: string }[]; close(): Promise<void>;
};

async function telegramKit(): Promise<ChannelKit> {
  const updates: unknown[] = [];
  const fake = await fakeTelegram({ updates });
  let n = 0;
  const allowlist = `chat:${TG_ROOM_A} chat:${TG_ROOM_B} chat:${TG_USER} user:${TG_USER}`;
  return {
    kind: 'telegram', roomA: TG_ROOM_A, roomB: TG_ROOM_B, direct: TG_USER,
    config: config({ telegram: takeChannelConfig({ EZRABOT_TELEGRAM_TOKEN: TG_TOKEN, EZRABOT_TELEGRAM_ALLOWLIST: allowlist, EZRABOT_TELEGRAM_API_BASE: fake.url }).telegram }),
    ready: () => true,
    fire: (room, text) => void updates.push(tgUpdate(++n, TG_USER, text, room)),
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
    ready: () => fake.opened() > 0,
    fire: (room, text) => {
      n += 1;
      const event = { type: 'message', channel: room, channel_type: room.startsWith('D') ? 'im' : 'channel', user: SLACK_USER, text, ts: `1700000000.00010${n}` };
      fake.push({ envelope_id: `env-${n}`, type: 'events_api', payload: { type: 'event_callback', event_id: `Ev${n}`, event } });
    },
    deliveries: () => fake.posts.map(post => ({ room: String(post.channel), text: String(post.text) })),
    close: fake.close,
  };
}

/** Runs the real channel runtime on the space, aimed at `nova`, until `body` returns. */
async function withRuntime(space: Space, kit: ChannelKit, body: () => Promise<void>) {
  const runtime = createChannelRuntime({
    config: kit.config, ledger: space.store.channels, ...FAST,
    onMessage: createThreadReplyHandler({ store: space.store, worker: space.worker, botFor: () => BOT }),
  });
  try {
    const statuses = await runtime.start();
    assert.equal(statuses.find(status => status.kind === kit.kind)?.state, 'running');
    await until(kit.ready, `connexion ${kit.kind}`);
    await body();
  } finally {
    await runtime.stop();
  }
}

/** Sends one message from a room and waits for its single reply there. Returns that delivery and what the model received. */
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

    await withRuntime(space, kit, async () => {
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

      const direct = await exchange(space, kit, kit.direct, MARK.direct);
      assert.ok(['pc', 'memory', 'profile', 'instruction'].every(key => markersIn(direct.received[0]?.messages).includes(key as Marker)),
        'a positively private chat keeps its former context');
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
