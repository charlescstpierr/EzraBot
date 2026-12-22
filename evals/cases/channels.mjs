import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ChannelConfigError, isAllowedChannelSender } from '../../server/dist/src/channel-adapter.js';
import { createChannelRuntime, createThreadReplyHandler, parseChannelAllowlist, takeChannelConfig } from '../../server/dist/src/channel-runtime.js';
import { createWorker } from '../../server/dist/src/worker.js';
import { listenLoopback, openSpace } from '../lib/server.mjs';

const category = 'channels';
const TOKEN = '987654321:EVAL-jeton_synthetique-ne-fuit-pas';
const ADA = '424242';
const BOB = '515151';
const STRANGER = '777777';
const FAST = { backoffMs: { initial: 10, max: 20 }, pollTimeoutSeconds: 0 };
const POLL_DELAY_MS = 20;
const READY = { state: 'ready', account: 'chatgpt', models: [{ id: 'faux', displayName: 'Faux', isDefault: true, efforts: ['low'], defaultEffort: 'low', speeds: [] }] };

const update = (id, user, text) => ({
  update_id: id,
  message: { message_id: id * 10, from: { id: Number(user), is_bot: false, username: `u${user}` }, chat: { id: Number(user), type: 'private' }, text },
});

async function until(check, what, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Condition jamais remplie : ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

// `replay` makes the Bot API ignore the poll offset and hand every update out again on each poll.
async function fakeTelegram(context) {
  const telegram = {
    updates: [], calls: [], replay: false,
    polls: () => telegram.calls.filter(c => c.method === 'getUpdates').length,
    sends: () => telegram.calls.filter(c => c.method === 'sendMessage').map(c => c.body),
  };
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const method = /^\/bot[^/]+\/(\w+)$/.exec(req.url ?? '')?.[1] ?? '';
    const body = JSON.parse(Buffer.concat(parts).toString() || '{}');
    telegram.calls.push({ method, body });
    const reply = value => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: value }));
    if (method === 'getMe') return reply({ id: Number(TOKEN.split(':')[0]), is_bot: true, first_name: 'Évaluation' });
    if (method === 'sendMessage') return reply({ message_id: 9000 + telegram.calls.length });
    if (method !== 'getUpdates') return res.writeHead(404).end();
    const batch = telegram.updates.filter(u => telegram.replay || u.update_id >= (body.offset ?? 0));
    setTimeout(() => reply(batch), POLL_DELAY_MS);
  });
  telegram.url = `http://127.0.0.1:${await listenLoopback(context, server)}`;
  return telegram;
}

const echoEngine = {
  status: () => READY, catalog: async () => READY, close: async () => {}, onUsage: () => () => {},
  run: async ({ turn, onThread, onTurn, depart }) => {
    onThread('fil');
    onTurn('tour');
    const departure = depart();
    if (!departure.ok) return { kind: 'failed', code: 'admission_refused', message: departure.reason };
    return { kind: 'succeeded', reply: { reply: `Réponse à : ${turn.input.split('\n').at(-1)}`, deliverable: null }, used: { model: 'faux', effort: 'low', speed: 'standard' }, threadId: 'fil', turnId: 'tour' };
  },
};

async function channelSpace(context, { allowlist, botId = null }) {
  const s = openSpace(context, { prefix: 'channels' });
  const telegram = await fakeTelegram(context);
  const worker = createWorker({ store: s.store, engines: { chat: echoEngine, doc: echoEngine } });
  context.defer(() => worker.close());
  const config = takeChannelConfig({ EZRABOT_TELEGRAM_TOKEN: TOKEN, EZRABOT_TELEGRAM_ALLOWLIST: allowlist, EZRABOT_TELEGRAM_API_BASE: telegram.url, EZRABOT_CHANNELS_INSECURE_LOOPBACK_FOR_TEST: '1' });
  const runtime = createChannelRuntime({
    config, ledger: s.store.channels, ...FAST,
    onMessage: createThreadReplyHandler({ store: s.store, worker, botFor: () => botId }),
  });
  context.defer(() => runtime.stop());
  const asked = () => s.store.view().messages.filter(m => m.role === 'user');
  // Two more polls: the batch handed out by the first one was fully read before the second was asked for.
  const twoMorePolls = async what => {
    const target = telegram.polls() + 2;
    await until(() => telegram.polls() >= target, what);
    await worker.idle();
  };
  return { s, telegram, runtime, asked, twoMorePolls };
}

export default [
  {
    id: 'channels.telegram-ingress-thread', category,
    title: 'Un message Telegram autorisé entre une seule fois dans le fil du Bot visé, même rejoué ou après un redémarrage',
    async run(context) {
      const { telegram, runtime, asked, s, twoMorePolls } = await channelSpace(context, { allowlist: `user:${ADA}`, botId: 'pixel' });
      const hello = update(6, ADA, 'bonjour Pixel');
      telegram.updates.push(update(5, STRANGER, 'INCONNU_NON_AUTORISE'), hello, hello);
      telegram.replay = true;
      const [status] = await runtime.start();
      assert.equal(status.state, 'running');
      await until(() => telegram.sends().length === 1, 'the reply is sent');
      await twoMorePolls('the same updates handed out again');
      assert.equal((await runtime.stopChannel('telegram')).running, false);
      assert.equal((await runtime.startChannel('telegram')).running, true);
      await twoMorePolls('the same updates handed out after the restart');

      const messages = asked();
      assert.deepEqual(messages.map(m => [m.threadBotId, m.text]), [['pixel', `[Telegram · u${ADA}] bonjour Pixel`]], 'one message despite the replays');
      assert(!s.store.view().messages.some(m => m.threadBotId === 'nova'), 'the thread of another Bot gets nothing');
      assert(!s.store.view().messages.some(m => m.text.includes('INCONNU_NON_AUTORISE')));
      const sends = telegram.sends();
      assert.equal(sends.length, 1, 'one reply despite the replays');
      assert.deepEqual([sends[0].chat_id, sends[0].reply_to_message_id], [ADA, 60]);
      assert.match(sends[0].text, /^Réponse à : .*bonjour Pixel/);
      return { thread: 'pixel', polls: telegram.polls(), messages: messages.length, replies: sends.length };
    },
  },
  {
    id: 'channels.allowlist-refuses-strangers', category,
    title: 'Une liste vide ou malformée ne laisse passer personne, et un canal sans liste n’ouvre aucune connexion',
    async run(context) {
      const decisions = {
        empty: isAllowedChannelSender({ chatIds: [], userIds: [] }, { chatId: ADA, senderId: ADA }),
        allowedUser: isAllowedChannelSender({ chatIds: [], userIds: [ADA] }, { chatId: ADA, senderId: ADA }),
        otherUser: isAllowedChannelSender({ chatIds: [], userIds: [ADA] }, { chatId: STRANGER, senderId: STRANGER }),
        allowedUserInOtherChat: isAllowedChannelSender({ chatIds: ['-1001'], userIds: [ADA] }, { chatId: '-2002', senderId: ADA }),
        allowedChatOtherUser: isAllowedChannelSender({ chatIds: ['-1001'], userIds: [ADA] }, { chatId: '-1001', senderId: STRANGER }),
      };
      assert.deepEqual(decisions, { empty: false, allowedUser: true, otherUser: false, allowedUserInOtherChat: false, allowedChatOtherUser: false });
      const malformed = ['chat:', 'user:', 'chat:a:b', ':42', 'user:<script>', TOKEN];
      for (const entry of malformed) assert.throws(() => parseChannelAllowlist(entry), ChannelConfigError, entry);

      const { telegram, runtime, asked } = await channelSpace(context, { allowlist: '' });
      telegram.updates.push(update(5, ADA, 'personne ne doit lire ceci'));
      const [status] = await runtime.start();
      assert.deepEqual([status.state, status.running, status.allowlistCount], ['disabled', false, 0]);
      assert.equal((await runtime.startChannel('telegram')).running, false, 'an explicit start keeps it closed');
      assert.deepEqual([telegram.calls.length, asked().length], [0, 0], 'no poll, no message');
      return { decisions, malformedRefused: malformed.length, emptyChannel: status.state };
    },
  },
  {
    id: 'channels.revoked-and-stopped', category,
    title: 'Un expéditeur retiré de la liste n’entre plus, et un canal arrêté ne lit plus rien avant sa reprise',
    async run(context) {
      const { telegram, runtime, asked } = await channelSpace(context, { allowlist: `user:${ADA}` });
      const texts = () => asked().map(m => m.text.replace(/^\[Telegram · \w+\] /, ''));
      telegram.updates.push(update(6, ADA, 'ADA_AVANT_RETRAIT'));
      await runtime.start();
      await until(() => telegram.sends().length === 1, 'the first reply');
      const changed = await runtime.configure('telegram', { allowlist: { chatIds: [], userIds: [BOB] } });
      assert.equal(changed.running, true);
      telegram.updates.push(update(7, ADA, 'ADA_APRES_RETRAIT'), update(8, BOB, 'BOB_AUTORISE'));
      await until(() => telegram.sends().length === 2, 'the reply to Bob');
      assert.deepEqual(texts(), ['ADA_AVANT_RETRAIT', 'BOB_AUTORISE']);

      const stopped = await runtime.stopChannel('telegram');
      assert.deepEqual([stopped.state, stopped.running], ['stopped', false]);
      const polls = telegram.polls();
      telegram.updates.push(update(9, BOB, 'BOB_PENDANT_ARRET'));
      assert.equal(telegram.polls(), polls, 'a stopped channel has no poll in flight');
      assert(!texts().includes('BOB_PENDANT_ARRET'));
      assert.equal((await runtime.startChannel('telegram')).running, true);
      await until(() => telegram.sends().length === 3, 'the message held during the stop is read after the restart');
      assert.deepEqual(texts(), ['ADA_AVANT_RETRAIT', 'BOB_AUTORISE', 'BOB_PENDANT_ARRET'], 'the revoked sender never entered');
      return { admitted: texts().length, stopped: stopped.state };
    },
  },
];
