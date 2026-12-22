import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, withApiCapabilities } from '../src/admission.js';
import { createApiEngine } from '../src/api-engine.js';
import type { ChannelInboundMessage, ChannelKind } from '../src/channel-adapter.js';
import { createChannelRuntime, createThreadReplyHandler, takeChannelConfig, type ChannelEnvConfig, type ChannelRuntime } from '../src/channel-runtime.js';
import { loadMascots } from '../src/domain.js';
import { ChannelsReplySchema } from '../src/channel-protocol.js';
import { createEngineRouter } from '../src/engine-pool.js';
import { createHttpServer } from '../src/http.js';
import { MobileSnapshotSchema } from '../src/mobile-protocol.js';
import { THREAD_LIMITS, type Command, type DispatchOutcome } from '../src/protocol.js';
import { openStore, type Store } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { closeServer, fakeSlack, fakeTelegram, listen, reply as answer, until } from './fixtures/channel-fakes.js';
import { sse, startFakeProvider, type Scripted } from './fixtures/fake-provider.js';
import { pcSession, sessionFetch } from './fixtures/pc-session.js';
import { mkdtempSync } from './fixtures/temp.js';
import { UNDO_V34 } from './fixtures/undo-v34.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BOT = 'nova';
const IDS = {
  telegram: { accounts: ['987654321', '123456789'], owner: '424242', peer: '515151', room: '-1000711', direct: (sender: string) => sender },
  slack: { accounts: ['T0RUN:U0RUNBOT', 'T0NEXT:U0NEXTBOT'], owner: 'U0OWNER', peer: 'U0PEER', room: 'C0SALON', direct: (sender: string) => `D${sender.slice(1)}` },
} as const;

const MARK = {
  pc: 'QA_PC_D41', memory: 'QA_MEM_D52', profile: 'QAProfilD63', instruction: 'QA_CONSIGNE_D74', botName: 'QABotD85',
  owner: 'QA_PROPRIO_E11', owner2: 'QA_PROPRIO_E12', peer: 'QA_AUTRE_E21', peer2: 'QA_AUTRE_E22', foreign: 'QA_AUTRE_COMPTE_E31',
  group: 'QA_GROUPE_E41', back: 'QA_RETOUR_E51', revoked: 'QA_RETIRE_E61', after: 'QA_APRES_E71', queued: 'QA_EN_FILE_E81', flight: 'QA_EN_VOL_E91',
} as const;
type Marker = keyof typeof MARK;
const PERSONAL: Marker[] = ['pc', 'memory', 'profile', 'instruction', 'botName'];
const markersIn = (value: unknown): Marker[] => {
  const text = JSON.stringify(value ?? '');
  return (Object.keys(MARK) as Marker[]).filter(key => text.includes(MARK[key]));
};
const personalIn = (value: unknown) => markersIn(value).filter(key => PERSONAL.includes(key));

type ModelBody = { messages?: unknown; tools?: unknown[] };
type Model = Awaited<ReturnType<typeof startFakeProvider>>;

const echoModel = (requests: () => Model['requests'], gated?: { marker: Marker; gate: Promise<void> }, textBeforeMarkers = ''): Scripted[] =>
  Array.from({ length: 40 }, () => ({
    get pauseBefore() {
      return gated && markersIn((requests().at(-1)?.body as ModelBody).messages).includes(gated.marker) ? 0 : -1;
    },
    gate: gated?.gate ?? Promise.resolve(),
    get events() {
      const seen = markersIn((requests().at(-1)?.body as ModelBody).messages);
      const reply = { reply: `${textBeforeMarkers}ÉCHO ${seen.map(key => MARK[key]).join(' ')}`, deliverable: null };
      return [
        sse({ choices: [{ index: 0, delta: { content: JSON.stringify(reply) } }] }),
        sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        sse('[DONE]'),
      ];
    },
  }));

function ok(outcome: DispatchOutcome) {
  if (!outcome.ok) assert.fail(`${outcome.code}: ${outcome.message}`);
  return outcome.result;
}
const command = (store: Store, value: Command) => ok(store.dispatch(value));

type Space = { store: Store; worker: ReturnType<typeof createWorker>; router: ReturnType<typeof createEngineRouter>; close(): Promise<void> };

function openSpace(t: TestContext, path: string, model: Model): Space {
  const router = createEngineRouter({
    defaultKind: 'openai', capacity: 1,
    engines: { openai: createApiEngine({ provider: 'openai', apiKey: 'sk-synthetic-designations', baseUrl: model.baseUrl }) },
  });
  const store = openStore({
    path, mascots, policy: withApiCapabilities(DEFAULT_POLICY, ['openai']),
    engines: { default: 'openai', configured: () => router.kinds, tools: () => router.kinds },
  });
  const worker = createWorker({ store, engines: { chat: router, doc: router } });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await worker.close();
    await router.close();
    store.close();
  };
  t.after(close);
  return { store, worker, router, close };
}

async function personalSide({ store, worker }: Space) {
  command(store, { type: 'bot.configure', requestId: randomUUID(), botId: BOT, model: null, effort: null, speed: 'standard', engine: 'openai' });
  command(store, { type: 'profile.update', requestId: randomUUID(), name: MARK.profile });
  command(store, { type: 'bot.update', requestId: randomUUID(), botId: BOT, instructions: MARK.instruction, name: MARK.botName });
  command(store, { type: 'memory.create', requestId: randomUUID(), botId: BOT, text: MARK.memory });
  ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: BOT, text: MARK.pc, attachments: [] }, { activeWorkIds: [], entry: 'pc' }));
  worker.kick();
  await worker.idle();
}

let updates = 0;
function inbound(adapter: ChannelKind, account: 0 | 1, sender: 'owner' | 'peer', text: string, where: 'direct' | 'room' = 'direct'): ChannelInboundMessage {
  const ids = IDS[adapter];
  const senderId = ids[sender];
  const n = String(++updates);
  return {
    adapter, accountId: ids.accounts[account], updateId: n, messageId: n, chatId: where === 'direct' ? ids.direct(senderId) : ids.room,
    threadKey: null, senderId, senderName: null, text, receivedAt: new Date(0).toISOString(), conversation: where, untrusted: true,
  };
}

const handlerOf = (space: Space) => createThreadReplyHandler({ store: space.store, worker: space.worker, botFor: () => BOT, replyTimeoutMs: 8_000 });
const recorder = () => {
  const sent: string[] = [];
  return { sent, reply: (text: string) => (sent.push(text), Promise.resolve({ ok: true as const, remoteMessageIds: ['1'] })) };
};

async function exchange(space: Space, model: Model, message: ChannelInboundMessage) {
  const asked = model.requests.length;
  const { sent, reply } = recorder();
  await handlerOf(space)(message, reply, new AbortController().signal);
  await space.worker.idle();
  const received = model.requests.slice(asked).map(request => markersIn((request.body as ModelBody).messages));
  return { received, sent: sent.map(markersIn), thread: threadOf(space.store, message.text) };
}

const threadOf = (store: Store, marker: string) =>
  store.view().messages.find(candidate => candidate.role === 'user' && candidate.text.includes(marker))?.threadId;

for (const adapter of ['telegram', 'slack'] as const) {
  test(`${adapter} : sans désignation, chaque correspondant privé garde ses échanges à part, sans contexte personnel`, async (t) => {
    const model = await startFakeProvider(echoModel(() => model.requests));
    t.after(model.close);
    const space = openSpace(t, join(mkdtempSync(join(tmpdir(), 'mino-designation-')), 'mino.sqlite'), model);
    await personalSide(space);

    const owner = await exchange(space, model, inbound(adapter, 0, 'owner', MARK.owner));
    const peer = await exchange(space, model, inbound(adapter, 0, 'peer', MARK.peer));
    const peerAgain = await exchange(space, model, inbound(adapter, 0, 'peer', MARK.peer2));
    const foreign = await exchange(space, model, inbound(adapter, 1, 'owner', MARK.foreign));
    for (const [step, turn, expected] of [
      ['owner', owner, ['owner']], ['peer', peer, ['peer']], ['peer again', peerAgain, ['peer', 'peer2']], ['other account', foreign, ['foreign']],
    ] as const) {
      assert.deepEqual(turn.received, [[...expected]], `${step}: the model saw only this correspondent's exchanges`);
      assert.deepEqual(turn.sent, [[...expected]], `${step}: the reply carries nothing personal`);
    }
    const threads = [owner.thread, peer.thread, foreign.thread];
    assert.ok(threads.every(thread => thread !== BOT), 'no undesignated private chat enters the main thread');
    assert.equal(new Set(threads).size, 3, 'one thread per account and sender');
    assert.equal(peerAgain.thread, peer.thread, 'a correspondent keeps its own thread');
    const phone = MobileSnapshotSchema.parse({ ...space.store.view(), engine: { state: 'starting' }, schemaVersion: 1 });
    const marked = phone.bots.find(bot => bot.id === BOT)?.threads?.filter(thread => threads.includes(thread.id)).map(thread => thread.room);
    assert.deepEqual(marked, [true, true, true], 'the phone keeps these threads apart and read-only');
  });
}

test('un fil privé à part se distingue d’un salon par la donnée, même renommé, sur le PC, le téléphone et l’export', async (t) => {
  const model = await startFakeProvider(echoModel(() => model.requests));
  t.after(model.close);
  const space = openSpace(t, join(mkdtempSync(join(tmpdir(), 'mino-designation-')), 'mino.sqlite'), model);
  const telegram = await exchange(space, model, inbound('telegram', 0, 'peer', MARK.peer));
  const slack = await exchange(space, model, inbound('slack', 0, 'peer', MARK.peer2));
  const group = await exchange(space, model, inbound('telegram', 0, 'owner', MARK.group, 'room'));
  for (const [thread, title] of [[telegram.thread, 'Salon du quartier'], [group.thread, 'Privé Telegram 51••••51']] as const) {
    command(space.store, { type: 'thread.rename', requestId: randomUUID(), threadId: thread ?? '', title });
  }
  const kinds = (threads: readonly { id: string; room?: true | undefined; privateChat?: true | undefined }[] | undefined) =>
    [telegram.thread, slack.thread, group.thread].map(id => threads?.find(thread => thread.id === id)).map(thread => [thread?.room, thread?.privateChat]);
  const expected = [[true, true], [true, true], [true, undefined]];
  assert.deepEqual(kinds(space.store.view().bots.find(bot => bot.id === BOT)?.threads), expected, 'the PC tells a private chat from a room by its mark');
  const phone = MobileSnapshotSchema.parse({ ...space.store.view(), engine: { state: 'starting' }, schemaVersion: 1 });
  assert.deepEqual(kinds(phone.bots.find(bot => bot.id === BOT)?.threads), expected, 'so does the phone');

  const send = space.store.dispatch({
    type: 'message.send', requestId: randomUUID(), botId: BOT, threadId: telegram.thread!, text: 'Bonjour', attachments: [],
  }, { activeWorkIds: [], entry: 'pc' });
  assert(!send.ok);
  assert.match(send.message, /conversation privée/);
  assert.doesNotMatch(send.message, /salon/);

  const lines = space.store.exportThread(BOT).content.split('\n');
  const authorOf = (marker: string) => lines[lines.findIndex(line => line.includes(marker)) - 2]?.split(' → ')[0];
  assert.deepEqual([MARK.peer, MARK.peer2, MARK.group].map(authorOf), ['**Conversation privée', '**Conversation privée', '**Salon'],
    'the export names a private chat apart from a room, whatever its title');
});

const designate = (store: Store, adapter: ChannelKind, account: 0 | 1, senders: ('owner' | 'peer')[]) =>
  store.channels.replaceDesignations(adapter, IDS[adapter].accounts[account], senders.map(sender => IDS[adapter][sender]));
const freshPath = () => join(mkdtempSync(join(tmpdir(), 'mino-designation-')), 'mino.sqlite');

for (const adapter of ['telegram', 'slack'] as const) {
  test(`${adapter} : une désignation ne vaut que pour son expéditeur sur son compte, survit au redémarrage, et son retrait sépare la suite`, async (t) => {
    const model = await startFakeProvider(echoModel(() => model.requests));
    t.after(model.close);
    const path = freshPath();
    let space = openSpace(t, path, model);
    await personalSide(space);
    designate(space.store, adapter, 0, ['owner']);

    const owner = await exchange(space, model, inbound(adapter, 0, 'owner', MARK.owner));
    const peer = await exchange(space, model, inbound(adapter, 0, 'peer', MARK.peer));
    const group = await exchange(space, model, inbound(adapter, 0, 'owner', MARK.group, 'room'));
    const foreign = await exchange(space, model, inbound(adapter, 1, 'owner', MARK.foreign));
    await space.close();
    space = openSpace(t, path, model);
    const owner2 = await exchange(space, model, inbound(adapter, 0, 'owner', MARK.owner2));
    const peer2 = await exchange(space, model, inbound(adapter, 0, 'peer', MARK.peer2));
    designate(space.store, adapter, 0, []);
    const revoked = await exchange(space, model, inbound(adapter, 0, 'owner', MARK.revoked));
    const after = await exchange(space, model, inbound(adapter, 0, 'owner', MARK.after));
    designate(space.store, adapter, 0, ['owner']);
    const back = await exchange(space, model, inbound(adapter, 0, 'owner', MARK.back));

    const steps = [
      ['designated', owner, [...PERSONAL, 'owner']], ['peer', peer, ['peer']], ['group', group, ['group']], ['other account', foreign, ['foreign']],
      ['after restart', owner2, [...PERSONAL, 'owner', 'owner2']], ['peer after restart', peer2, ['peer', 'peer2']],
      ['revoked', revoked, ['revoked']], ['still revoked', after, ['revoked', 'after']], ['designated again', back, [...PERSONAL, 'owner', 'owner2', 'back']],
    ] as const;
    for (const [step, turn, expected] of steps) {
      const order = (keys: readonly Marker[]) => [...keys].sort();
      assert.deepEqual(turn.received.map(order), [order(expected)], `${step}: what the model received`);
      assert.deepEqual(turn.sent.map(order), [order(expected)], `${step}: what went back`);
    }
    assert.ok([owner, owner2, back].every(turn => turn.thread === BOT), 'a designated sender writes in the main thread');
    const apart = [peer, group, foreign, revoked];
    assert.ok(apart.every(turn => turn.thread !== BOT), 'everything else has its own thread');
    assert.equal(new Set(apart.map(turn => turn.thread)).size, 4);
    assert.deepEqual([peer2.thread, after.thread], [peer.thread, revoked.thread], 'each kept-apart chat continues in its thread');
    assert.ok(space.store.view().messages.some(message => message.text.includes(MARK.revoked)), 'the local history stays');
  });

  test(`${adapter} : une redélivrance qui change la désignation est refusée sans rien envoyer`, async (t) => {
    const model = await startFakeProvider(echoModel(() => model.requests));
    t.after(model.close);
    const space = openSpace(t, freshPath(), model);
    await personalSide(space);
    const signal = new AbortController().signal;
    for (const [first, then] of [[['owner'], []], [[], ['owner']]] as const) {
      designate(space.store, adapter, 0, [...first]);
      const message = inbound(adapter, 0, 'owner', first.length ? MARK.owner : MARK.peer);
      const { sent, reply } = recorder();
      await handlerOf(space)(message, reply, signal);
      await space.worker.idle();
      assert.equal(sent.length, 1, 'the first delivery is answered');
      designate(space.store, adapter, 0, [...then]);
      await assert.rejects(Promise.resolve(handlerOf(space)(message, reply, signal)), /Rejeu refusé/);
      assert.equal(sent.length, 1, 'the reply already written never goes out again');
    }
  });

  test(`${adapter} : retirer l’accès personnel ne coupe pas une réponse de salon en cours`, async (t) => {
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const model = await startFakeProvider(echoModel(() => model.requests, { marker: 'flight', gate }));
    t.after(model.close);
    const space = openSpace(t, freshPath(), model);
    await personalSide(space);
    designate(space.store, adapter, 0, ['owner']);
    const { sent, reply } = recorder();
    const message = inbound(adapter, 0, 'owner', MARK.flight, 'room');
    const running = Promise.resolve(handlerOf(space)(message, reply, new AbortController().signal));
    try {
      await until(() => model.requests.some(request => markersIn((request.body as ModelBody).messages).includes('flight')), 'tour du salon');
      designate(space.store, adapter, 0, []);
    } finally {
      release();
    }
    await running;
    assert.equal(sent.length, 1);
    assert.deepEqual(personalIn(sent), []);
    assert.ok(markersIn(sent).includes('flight'));
  });

  test(`${adapter} : un retrait pendant l’attente ou pendant le tour retient la réponse, et la demande en file ne voit rien de personnel`, async (t) => {
    let open = () => {};
    const gate = new Promise<void>(resolve => { open = resolve; });
    const model = await startFakeProvider(echoModel(() => model.requests, { marker: 'flight', gate }));
    t.after(model.close);
    const space = openSpace(t, freshPath(), model);
    await personalSide(space);
    designate(space.store, adapter, 0, ['owner']);
    const signal = new AbortController().signal;

    const queued = recorder();
    const idle = createThreadReplyHandler({ store: space.store, worker: { sync() {} }, botFor: () => BOT, replyTimeoutMs: 8_000 });
    const waiting = Promise.resolve(idle(inbound(adapter, 0, 'owner', MARK.queued), queued.reply, signal));
    await until(() => space.store.view().messages.some(message => message.text.includes(MARK.queued)), 'demande en file');
    designate(space.store, adapter, 0, []);
    const asked = model.requests.length;
    space.worker.kick();
    await assert.rejects(waiting, /Réponse retenue/);
    assert.deepEqual(model.requests.slice(asked).map(request => markersIn((request.body as ModelBody).messages)), [['queued']],
      'a request still queued at the withdrawal runs without the personal context');
    assert.deepEqual(queued.sent, []);

    designate(space.store, adapter, 0, ['owner']);
    const flight = recorder();
    const running = Promise.resolve(handlerOf(space)(inbound(adapter, 0, 'owner', MARK.flight), flight.reply, signal));
    await until(() => model.requests.some(request => markersIn((request.body as ModelBody).messages).includes('flight')), 'tour en cours');
    designate(space.store, adapter, 0, []);
    open();
    await assert.rejects(running, /Réponse retenue/);
    await space.worker.idle();
    assert.deepEqual(flight.sent, [], 'a reply written with the personal context never reaches a sender withdrawn meanwhile');
  });
}

test('le magasin refuse une demande privée dont l’expéditeur n’est pas désigné sur ce compte', (t) => {
  const store = openStore({ path: freshPath(), mascots });
  t.after(() => store.close());
  const ask = (accountId: string, senderId: string) => store.dispatch(
    { type: 'message.send', requestId: randomUUID(), botId: BOT, text: `[Telegram] ${MARK.owner}`, attachments: [] },
    { activeWorkIds: [], channelKind: 'telegram', channelConversation: { kind: 'direct', accountId, senderId }, entry: 'channel', transport: randomUUID() },
  );
  designate(store, 'telegram', 0, ['owner']);
  const { accounts, owner, peer } = IDS.telegram;
  assert.deepEqual([ask(accounts[0], peer), ask(accounts[1], owner)].map(outcome => outcome.ok ? 'ok' : outcome.code), ['invalid_transition', 'invalid_transition']);
  assert.equal(ask(accounts[0], owner).ok, true);
  assert.equal(store.view().messages.length, 1, 'only the designated sender’s request was admitted');
});

test('après la migration 34, personne n’est désigné : une ancienne demande privée en file ne voit rien de personnel et son rejeu est refusé', async (t) => {
  const model = await startFakeProvider(echoModel(() => model.requests));
  t.after(model.close);
  const path = freshPath();
  const old = openSpace(t, path, model);
  await personalSide(old);
  designate(old.store, 'telegram', 0, ['owner']);
  const message = inbound('telegram', 0, 'owner', MARK.queued);
  const idle = createThreadReplyHandler({ store: old.store, worker: { sync() {} }, botFor: () => BOT, replyTimeoutMs: 50 });
  await idle(message, recorder().reply, new AbortController().signal);
  await old.close();
  const raw = new DatabaseSync(path);
  raw.exec(`${UNDO_V34} PRAGMA user_version = 33;`);
  raw.close();

  const space = openSpace(t, path, model);
  assert.deepEqual(space.store.channels.designations('telegram', IDS.telegram.accounts[0]), [], 'the migration designates nobody');
  const asked = model.requests.length;
  space.worker.kick();
  await space.worker.idle();
  assert.deepEqual(model.requests.slice(asked).map(request => markersIn((request.body as ModelBody).messages)), [['queued']]);
  const { sent, reply } = recorder();
  await assert.rejects(Promise.resolve(handlerOf(space)(message, reply, new AbortController().signal)), /Rejeu refusé/);
  assert.deepEqual(sent, []);
  assert.ok(space.store.view().messages.some(m => m.text.includes(MARK.queued) && m.threadId === BOT), 'the old request stays where it was');
  await space.close();
  const db = new DatabaseSync(path, { readOnly: true });
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 35);
  db.close();
});

const FAST = { backoffMs: { initial: 10, max: 20 }, pollTimeoutSeconds: 0 };
const TG_TOKEN = `${IDS.telegram.accounts[0]}:DESIGNATION-secret_token`;

async function platformOf(adapter: ChannelKind, onSend = () => {}) {
  const { owner, peer } = IDS[adapter];
  const allowlist = `user:${owner} user:${peer}`;
  const env: ChannelEnvConfig = { telegram: null, slack: null, allowInsecureLoopbackForTest: true };
  let n = 0;
  if (adapter === 'telegram') {
    const updates: unknown[] = [];
    let sent = 0;
    const fake = await fakeTelegram({ updates, send: (_call, res) => (onSend(), answer(res, 200, { ok: true, result: { message_id: 9000 + ++sent } })) });
    const tg = takeChannelConfig({ EZRABOT_TELEGRAM_TOKEN: TG_TOKEN, EZRABOT_TELEGRAM_ALLOWLIST: allowlist, EZRABOT_TELEGRAM_API_BASE: fake.url }).telegram;
    return {
      config: { ...env, telegram: tg },
      fire: (sender: string, text: string) => void updates.push({
        update_id: ++n, message: { message_id: n, from: { id: Number(sender), is_bot: false, first_name: 'Synthétique' }, chat: { id: Number(sender), type: 'private' }, text },
      }),
      listening: () => fake.calls.some(call => call.method === 'getUpdates'),
      deliveries: () => fake.sends().map(call => ({ chat: String(call.body.chat_id), text: String(call.body.text) })),
      close: fake.close,
    };
  }
  const fake = await fakeSlack(() => {}, () => (onSend(), 200));
  const slack = takeChannelConfig({ EZRABOT_SLACK_APP_TOKEN: 'xapp-1-A0DESIGN-secret', EZRABOT_SLACK_BOT_TOKEN: 'xoxb-1-design-secret', EZRABOT_SLACK_ALLOWLIST: allowlist, EZRABOT_SLACK_API_BASE: fake.api }).slack;
  return {
    config: { ...env, slack },
    fire: (sender: string, text: string) => {
      n += 1;
      const event = { type: 'message', channel: IDS.slack.direct(sender), channel_type: 'im', user: sender, text, ts: `1700000000.00020${n}` };
      fake.push({ envelope_id: `env-${n}`, type: 'events_api', payload: { type: 'event_callback', event_id: `EvD${n}`, event } });
    },
    listening: () => fake.opened() > 0,
    deliveries: () => fake.posts.map(post => ({ chat: String(post.channel), text: String(post.text) })),
    close: fake.close,
  };
}

for (const adapter of ['telegram', 'slack'] as const) {
  test(`${adapter} : de bout en bout, la personne désignée depuis la carte du PC reçoit son contexte et l’autre correspondant le sien seulement`, async (t) => {
    const platform = await platformOf(adapter);
    t.after(platform.close);
    const model = await startFakeProvider(echoModel(() => model.requests));
    t.after(model.close);
    const space = openSpace(t, freshPath(), model);
    await personalSide(space);
    const runtime: ChannelRuntime = createChannelRuntime({ config: platform.config, ledger: space.store.channels, ...FAST, onMessage: handlerOf(space) });
    try {
      await runtime.start();
      await designateAndAsk(runtime, space, model, platform, adapter);
    } finally {
      await runtime.stop();
    }
  });
}

async function designateAndAsk(runtime: ChannelRuntime, space: Space, model: Model, platform: Awaited<ReturnType<typeof platformOf>>, adapter: ChannelKind) {
  const card = () => runtime.status().find(status => status.kind === adapter);
  await until(() => card()?.accountRef != null && platform.listening(), 'compte vérifié et connexion ouverte');
  assert.equal(runtime.designate(adapter, 'carte-perimee', [IDS[adapter].owner]), null, 'a stale card designates nobody');
  assert.deepEqual(runtime.designate(adapter, card()?.accountRef ?? '', [IDS[adapter].owner])?.personalCount, 1);
  assert.ok(!JSON.stringify(card()).includes(IDS[adapter].owner), 'the card never shows the full identifier');

  for (const [sender, marker, expected] of [['owner', 'owner', [...PERSONAL, 'owner']], ['peer', 'peer', ['peer']]] as const) {
    const before = platform.deliveries().length;
    const asked = model.requests.length;
    platform.fire(IDS[adapter][sender], MARK[marker]);
    await until(() => platform.deliveries().length > before, `réponse ${marker}`, 8_000);
    await space.worker.idle();
    const order = (keys: readonly Marker[]) => [...keys].sort();
    assert.deepEqual(model.requests.slice(asked).map(request => order(markersIn((request.body as ModelBody).messages))), [order(expected)]);
    const delivered = platform.deliveries().slice(before);
    assert.deepEqual(delivered.map(delivery => [delivery.chat, order(markersIn(delivery.text))]), [[IDS[adapter].direct(IDS[adapter][sender]), order(expected)]]);
  }
}

for (const adapter of ['telegram', 'slack'] as const) {
  test(`${adapter} : un retrait puis une nouvelle désignation ne rendent pas le contexte personnel à une demande admise avant le retrait`, async (t) => {
    let open = () => {};
    const gate = new Promise<void>(resolve => { open = resolve; });
    const model = await startFakeProvider(echoModel(() => model.requests, { marker: 'flight', gate }));
    t.after(model.close);
    const path = freshPath();
    let space = openSpace(t, path, model);
    await personalSide(space);
    const signal = new AbortController().signal;
    const withdrawThenRestore = () => {
      designate(space.store, adapter, 0, []);
      designate(space.store, adapter, 0, ['owner']);
    };
    const queuedFor = (text: string) => {
      const queued = recorder();
      const idle = createThreadReplyHandler({ store: space.store, worker: { sync() {} }, botFor: () => BOT, replyTimeoutMs: 8_000 });
      const waiting = Promise.resolve(idle(inbound(adapter, 0, 'owner', text), queued.reply, signal));
      return { queued, waiting, shown: () => until(() => space.store.view().messages.some(message => message.text.includes(text)), 'demande en file') };
    };
    designate(space.store, adapter, 0, ['owner']);

    const kept = queuedFor(MARK.owner2);
    await kept.shown();
    designate(space.store, adapter, 0, ['owner', 'peer']);
    space.worker.kick();
    await kept.waiting;
    assert.deepEqual(personalIn(kept.queued.sent).sort(), [...PERSONAL].sort(), 'designating someone else keeps the owner’s queued request personal');

    const answered = inbound(adapter, 0, 'owner', MARK.owner);
    const first = recorder();
    await handlerOf(space)(answered, first.reply, signal);
    await space.worker.idle();

    const later = queuedFor(MARK.queued);
    await later.shown();
    withdrawThenRestore();
    const asked = model.requests.length;
    space.worker.kick();
    await assert.rejects(later.waiting, /Réponse retenue/);
    assert.deepEqual(personalIn(model.requests.slice(asked).map(request => (request.body as ModelBody).messages)), [],
      'a request queued before the withdrawal stays outside the personal context once restored');

    const flying = inbound(adapter, 0, 'owner', MARK.flight);
    const flight = recorder();
    const running = Promise.resolve(handlerOf(space)(flying, flight.reply, signal));
    await until(() => model.requests.some(request => markersIn((request.body as ModelBody).messages).includes('flight')), 'tour en cours');
    withdrawThenRestore();
    open();
    await assert.rejects(running, /Réponse retenue/);
    await space.worker.idle();

    await assert.rejects(Promise.resolve(handlerOf(space)(answered, first.reply, signal)), /Rejeu refusé/);
    await assert.rejects(Promise.resolve(handlerOf(space)(flying, flight.reply, signal)), /Rejeu refusé/);
    await space.close();
    space = openSpace(t, path, model);
    await assert.rejects(Promise.resolve(handlerOf(space)(flying, flight.reply, signal)), /Rejeu refusé/, 'after a restart too');
    assert.deepEqual([first.sent.length, later.queued.sent, flight.sent], [1, [], []], 'nothing written before the withdrawal goes out');

    const back = await exchange(space, model, inbound(adapter, 0, 'owner', MARK.back));
    assert.deepEqual(back.received.flat().filter(key => PERSONAL.includes(key)).sort(), [...PERSONAL].sort(),
      'a new request after the restoration is personal again');
    assert.equal(back.sent.length, 1);
  });

  test(`${adapter} : un retrait entre deux morceaux d’une longue réponse arrête l’envoi et laisse l’envoi incertain visible`, async (t) => {
    let posts = 0;
    let card = '';
    const runtime: { current?: ChannelRuntime } = {};
    const platform = await platformOf(adapter, () => {
      posts += 1;
      if (posts === 1) assert.ok(runtime.current?.designate(adapter, card, []));
    });
    t.after(platform.close);
    const model = await startFakeProvider(echoModel(() => model.requests, undefined, `${'a'.repeat(4_200)} `));
    t.after(model.close);
    const space = openSpace(t, freshPath(), model);
    await personalSide(space);
    let handled = false;
    let fullReply: string | undefined;
    const handleWithServerTimeout = createThreadReplyHandler({ store: space.store, worker: space.worker, botFor: () => BOT });
    const status = () => runtime.current?.status().find(row => row.kind === adapter);
    let interruption: string | undefined;
    const observeInterruption = () => {
      const error = status()?.lastError;
      if (posts === 1 && error?.startsWith('Réponse interrompue')) interruption = error;
      return interruption !== undefined;
    };
    runtime.current = createChannelRuntime({
      config: platform.config, ledger: space.store.channels, ...FAST,
      log: observeInterruption,
      onMessage: async (message, send, signal) => {
        try {
          await handleWithServerTimeout(message, send, signal);
        } finally {
          handled = true;
        }
      },
    });
    const stopListening = space.store.onChange(() => {
      fullReply ??= space.store.view().messages.find(message => message.role === 'assistant' && message.text.includes(MARK.owner))?.text;
    });
    try {
      await runtime.current.start();
      await until(() => status()?.accountRef != null && platform.listening(), 'compte vérifié et connexion ouverte');
      card = status()?.accountRef ?? '';
      assert.ok(runtime.current.designate(adapter, card, [IDS[adapter].owner]));
      platform.fire(IDS[adapter].owner, MARK.owner);
      await until(() => handled || fullReply !== undefined, 'réponse fabriquée', 30_000);
      await until(() => handled, 'remise terminée', 8_000);
      assert.equal(posts, 1, 'no part leaves after the withdrawal');
      assert.deepEqual(platform.deliveries().map(delivery => personalIn(delivery.text)), [[]]);
      assert.deepEqual(personalIn(fullReply).sort(), [...PERSONAL].sort(), 'the parts held back carry the personal context');
      await until(observeInterruption, 'interruption visible après le retrait');
      const afterWithdrawal = status();
      assert.equal(afterWithdrawal?.state, 'running');
      if (afterWithdrawal.lastError !== interruption) {
        assert.equal(adapter, 'telegram');
        assert.match(afterWithdrawal.lastError ?? '', /^getUpdates : erreur réseau/);
      }
      assert.equal(afterWithdrawal.unknownOutboxCount, 1, 'the cut reply stays uncertain and is never sent again on its own');
    } finally {
      stopListening();
      await runtime.current.stop();
    }
  });
}

test('/api/channels/:channel/personal désigne sur le compte vérifié de la carte, refuse noms et cartes périmées, et ne suit pas un autre compte', async (t) => {
  const fake = await fakeTelegram();
  t.after(fake.close);
  const model = await startFakeProvider(echoModel(() => model.requests));
  t.after(model.close);
  const space = openSpace(t, freshPath(), model);
  const env = takeChannelConfig({ EZRABOT_TELEGRAM_TOKEN: TG_TOKEN, EZRABOT_TELEGRAM_ALLOWLIST: `user:${IDS.telegram.owner}`, EZRABOT_TELEGRAM_API_BASE: fake.url });
  const runtime = createChannelRuntime({ config: { telegram: env.telegram, slack: null, allowInsecureLoopbackForTest: true }, ledger: space.store.channels, ...FAST, onMessage: () => {} });
  const probe = createServer();
  const port = Number(new URL(await listen(probe)).port);
  await closeServer(probe);
  const csrf = 'd'.repeat(64);
  const server = createHttpServer({ sessions: pcSession(port).sessions, store: space.store, worker: space.worker, engine: space.router, port, root: ROOT, csrfToken: csrf, channels: runtime });
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  try {
    await runtime.start();
    const card = () => runtime.status()[0];
    const identified = (ref?: string | null) => until(() => (card()?.accountRef ?? ref) !== ref && fake.calls.some(call => call.method === 'getUpdates'), 'compte vérifié');
    await identified(null);
    const post = (body: unknown) => sessionFetch(`http://127.0.0.1:${port}/api/channels/telegram/personal`, {
      method: 'POST', headers: { origin: `http://127.0.0.1:${port}`, 'x-mino-csrf': csrf, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const first = card()?.accountRef;
    for (const senderIds of [['@ada'], ['ada'], [`user:${IDS.telegram.owner}`], [IDS.telegram.room], ['U0OWNER']]) {
      assert.equal((await post({ accountRef: first, senderIds })).status, 400, JSON.stringify(senderIds));
    }
    assert.equal((await post({ accountRef: 'carte-perimee', senderIds: [IDS.telegram.owner] })).status, 409);
    assert.equal((await post({ senderIds: [IDS.telegram.owner] })).status, 400, 'no card, no designation');
    assert.deepEqual(space.store.channels.designations('telegram', IDS.telegram.accounts[0]), [], 'every refusal left nothing behind');

    const saved = await post({ accountRef: first, senderIds: [IDS.telegram.owner, IDS.telegram.owner] });
    const text = await saved.text();
    assert.equal(saved.status, 200);
    assert.ok(!text.includes(IDS.telegram.owner) && !text.includes(TG_TOKEN), 'the reply holds neither the identifier nor the token');
    assert.deepEqual(ChannelsReplySchema.parse(JSON.parse(text)).channels.map(channel => [channel.kind, channel.personalCount, channel.maskedPersonal]),
      [['telegram', 1, ['user:42••••42']], ['slack', 0, []]]);

    const unusable = await post({ accountRef: first, senderIds: [String(Number.MAX_SAFE_INTEGER + 1)] });
    assert.equal(unusable.status, 400);
    assert.deepEqual(space.store.channels.designations('telegram', IDS.telegram.accounts[0]), [IDS.telegram.owner]);

    await runtime.setCredentials({ kind: 'telegram', token: `${IDS.telegram.accounts[1]}:AUTRE-secret_token` });
    await identified(first);
    assert.equal(card()?.personalCount, 0, 'another bot account has no designation');
    assert.equal((await post({ accountRef: first, senderIds: [] })).status, 409, 'the card of the former account changes nothing');
    await runtime.setCredentials({ kind: 'telegram', token: TG_TOKEN });
    await identified(card()?.accountRef ?? null);
    assert.equal(card()?.personalCount, 1, 'the account keeps its designation when it comes back');
    assert.equal((await post({ accountRef: card()?.accountRef, senderIds: [] })).status, 200);
    assert.deepEqual(space.store.channels.designations('telegram', IDS.telegram.accounts[0]), [], 'an empty list removes every designation');
  } finally {
    await runtime.stop();
    await closeServer(server);
  }
});

for (const outcome of ['failed', 'unknown'] as const) {
  test('livraison non confirmée au retrait de la désignation, ' + outcome, async (t) => {
    const model = await startFakeProvider(echoModel(() => model.requests));
    t.after(model.close);
    const space = openSpace(t, freshPath(), model);
    await personalSide(space);
    designate(space.store, 'telegram', 0, ['owner']);
    const message = inbound('telegram', 0, 'owner', MARK.owner);
    const refused = handlerOf(space)(message, async () => {
      designate(space.store, 'telegram', 0, []);
      return { ok: false, outcome, reason: outcome === 'failed' ? 'HTTP 400' : 'HTTP 500' };
    }, new AbortController().signal);
    const reason = outcome === 'failed' ? /Réponse retenue.*Rien n’a été envoyé/ : /Réponse interrompue.*incertaine/;
    await assert.rejects(Promise.resolve(refused), reason);
  });
}

test('une limite de fils dans une conversation privée ne renvoie pas vers un salon', async (t) => {
  const model = await startFakeProvider([]);
  t.after(model.close);
  const space = openSpace(t, freshPath(), model);
  const count = space.store.view().bots.find(bot => bot.id === BOT)!.threads.length;
  for (let n = count; n < THREAD_LIMITS.activePerBot; n++) {
    command(space.store, { type: 'thread.create', requestId: randomUUID(), botId: BOT });
  }
  const message = inbound('slack', 0, 'peer', MARK.peer);
  const refused = handlerOf(space)(message, recorder().reply, new AbortController().signal);
  await assert.rejects(Promise.resolve(refused), error =>
    error instanceof Error && error.message.includes('fils ouverts') && !error.message.includes('salon'));
});
