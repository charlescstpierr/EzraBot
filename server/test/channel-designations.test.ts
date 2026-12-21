import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DEFAULT_POLICY, withApiCapabilities } from '../src/admission.js';
import { createApiEngine } from '../src/api-engine.js';
import type { ChannelInboundMessage, ChannelKind } from '../src/channel-adapter.js';
import { createThreadReplyHandler } from '../src/channel-runtime.js';
import { loadMascots } from '../src/domain.js';
import { createEngineRouter } from '../src/engine-pool.js';
import { MobileSnapshotSchema } from '../src/mobile-protocol.js';
import type { Command, DispatchOutcome } from '../src/protocol.js';
import { openStore, type DispatchContext, type Store } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { sse, startFakeProvider } from './fixtures/fake-provider.js';
import { mkdtempSync } from './fixtures/temp.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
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

/** Answers each turn with the markers it received, so a reply shows what reached the model. */
const echoModel = (requests: () => Model['requests']) =>
  Array.from({ length: 40 }, () => ({
    get events() {
      const seen = markersIn((requests().at(-1)?.body as ModelBody).messages);
      const reply = { reply: `ÉCHO ${seen.map(key => MARK[key]).join(' ')}`, deliverable: null };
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

type Space = { store: Store; worker: ReturnType<typeof createWorker>; close(): Promise<void> };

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
  return { store, worker, close };
}

/** The owner's own data: a profile, instructions, a memory and an answered PC exchange in the main thread. */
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

/** Sends one message through the channel handler and returns what the model received and what went back. */
async function exchange(space: Space, model: Model, message: ChannelInboundMessage) {
  const handler = createThreadReplyHandler({ store: space.store, worker: space.worker, botFor: () => BOT, replyTimeoutMs: 8_000 });
  const asked = model.requests.length;
  const sent: string[] = [];
  await handler(message, text => (sent.push(text), Promise.resolve({ ok: true as const, remoteMessageIds: ['1'] })), new AbortController().signal);
  await space.worker.idle();
  const received = model.requests.slice(asked).map(request => markersIn((request.body as ModelBody).messages));
  return { received, sent: sent.map(markersIn), thread: threadOf(space.store, message.text) };
}

const threadOf = (store: Store, marker: string) => {
  const message = store.view().messages.find(candidate => candidate.role === 'user' && candidate.text.includes(marker));
  return message?.threadId ?? null;
};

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
    assert.ok(threads.every(thread => thread !== null && thread !== BOT), 'no undesignated private chat enters the main thread');
    assert.equal(new Set(threads).size, 3, 'one thread per account and sender');
    assert.equal(peerAgain.thread, peer.thread, 'a correspondent keeps its own thread');
    const phone = MobileSnapshotSchema.parse({ ...space.store.view(), engine: { state: 'starting' }, schemaVersion: 1 });
    const marked = phone.bots.find(bot => bot.id === BOT)?.threads?.filter(thread => threads.includes(thread.id)).map(thread => thread.room);
    assert.deepEqual(marked, [true, true, true], 'the phone keeps these threads apart and read-only');
  });
}

test('une demande privée sans compte ni expéditeur vérifiés est refusée', async (t) => {
  const model = await startFakeProvider(echoModel(() => model.requests));
  t.after(model.close);
  const space = openSpace(t, join(mkdtempSync(join(tmpdir(), 'mino-designation-')), 'mino.sqlite'), model);
  await personalSide(space);
  const anonymous = { kind: 'direct' } as NonNullable<DispatchContext['channelConversation']>;
  const outcome = space.store.dispatch(
    { type: 'message.send', requestId: randomUUID(), botId: BOT, text: `[Telegram] ${MARK.owner}`, attachments: [] },
    { activeWorkIds: [], channelKind: 'telegram', channelConversation: anonymous, entry: 'channel', transport: randomUUID() },
  );
  assert.equal(outcome.ok, false, 'a private request names the verified account and sender it came from');
});
