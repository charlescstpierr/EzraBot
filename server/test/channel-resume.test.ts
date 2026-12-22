import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { ChannelKind } from '../src/channel-adapter.js';
import { createChannelRuntime, createThreadReplyHandler, parseChannelAllowlist, takeChannelConfig, type ChannelEnvConfig, type ChannelRuntime } from '../src/channel-runtime.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import type { Engine, RunInput } from '../src/engine.js';
import { LIMITS, type Command, type EngineStatus } from '../src/protocol.js';
import { openStore, type Store } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { SLACK_IDENTITY, fakeSlack, fakeTelegram, reply, until } from './fixtures/channel-fakes.js';
import { mkdtempSync } from './fixtures/temp.js';
import { UNDO_V37 } from './fixtures/undo-v37.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const KINDS = ['telegram', 'slack'] as const;
const BOT = 'nova';
const ASKED = 'QA_DEMANDE_A940';
const MODEL_REPLY = 'QA_REPONSE_B941';
const FAST = { backoffMs: { initial: 10, max: 20 }, pollTimeoutSeconds: 0 };
const READY: EngineStatus = { state: 'ready', account: 'chatgpt', models: [{ id: 'fake', displayName: 'Fake', isDefault: true, efforts: ['low'], defaultEffort: 'low', speeds: [] }] };

const IDS = {
  telegram: {
    account: '987654321', user: '424242', otherUser: '535353', room: '-100940940', otherRoom: '-100511511', direct: '424242', thread: '33', otherThread: '44', message: '9400', otherMessage: '9500',
    tokens: { first: '987654321:REPRISE-premier_secret', rotated: '987654321:REPRISE-second_secret', other: '123456780:REPRISE-autre_secret' },
  },
  slack: {
    account: 'T0RUN:U0RUNBOT', user: 'U0REPRISE', otherUser: 'U0VOISIN', room: 'C0REPRISE', otherRoom: 'C0AUTRE', direct: 'D0REPRISE', thread: '1700000000.000033', otherThread: '1700000000.000044',
    message: '1700000000.000940', otherMessage: '1700000000.000950',
    tokens: { first: 'xoxb-1-reprise-premier', rotated: 'xoxb-1-reprise-second', other: 'xoxb-2-reprise-autre' },
  },
} as const;
type Token = 'first' | 'rotated' | 'other';
type Post = { room: string; thread: string; text: string };

async function telegramPlatform() {
  const ids = IDS.telegram;
  const updates: unknown[] = [];
  const held: ServerResponse[] = [];
  let holdFrom = Infinity;
  let served = 0;
  let refusePoll = false;
  const fake = await fakeTelegram({
    getUpdates: (res, call) => {
      if (refusePoll) {
        reply(res, 400, { ok: false, description: 'réception refusée' });
        return true;
      }
      const offset = typeof call.body.offset === 'number' ? call.body.offset : 0;
      const batch = offset > 940 || call.token === ids.tokens.other ? [] : [...updates];
      if (batch.length) served += 1;
      setTimeout(() => reply(res, 200, { ok: true, result: batch }), batch.length ? 0 : 20);
      return true;
    },
    send: (_call, res) => (fake.sends().length >= holdFrom ? void held.push(res) : reply(res, 200, { ok: true, result: { message_id: 9000 + fake.sends().length } })),
  });
  return {
    config: (token: Token, allowlist: string): ChannelEnvConfig => ({
      telegram: { kind: 'telegram', token: ids.tokens[token], allowlist: parseChannelAllowlist(allowlist), apiBaseUrl: fake.url }, slack: null, allowInsecureLoopbackForTest: true,
    }),
    refusePolling: () => { refusePoll = true; },
    ask: (room: string, long = false) => void updates.splice(0, updates.length, {
      update_id: 940,
      message: {
        message_id: Number(ids.message), from: { id: Number(ids.user), is_bot: false, first_name: long ? 'a'.repeat(59) + '😀' : 'ada' }, text: ASKED,
        ...(room === ids.direct ? { chat: { id: Number(room), type: 'private' } } : { chat: { id: Number(room), type: 'supergroup' }, message_thread_id: Number(ids.thread) }),
      },
    }),
    confirmed: () => fake.calls.some((call) => call.method === 'getUpdates' && call.body.offset === 941),
    listening: (token: Token) => fake.calls.some((call) => call.method === 'getUpdates' && call.token === ids.tokens[token]),
    connections: () => fake.calls.filter((call) => call.method === 'getMe').length,
    served: () => served,
    posts: (): Post[] => fake.sends().map(({ body }) => ({ room: String(body.chat_id), thread: String(body.message_thread_id ?? ''), text: String(body.text) })),
    holdFrom: (n: number) => { holdFrom = n; },
    answerHeld: (code: number) => {
      holdFrom = Infinity;
      reply(held.shift()!, code, code === 200 ? { ok: true, result: { message_id: 9001 } } : { ok: false, description: 'envoi refusé' });
    },
    close: fake.close,
  };
}

async function slackPlatform(): Promise<Awaited<ReturnType<typeof telegramPlatform>>> {
  const ids = IDS.slack;
  let sends = 0;
  const fake = await fakeSlack(() => {}, () => 200, (authorization, res) =>
    reply(res, 200, authorization === `Bearer ${ids.tokens.other}` ? { ...SLACK_IDENTITY, team_id: 'T0AUTRE', user_id: 'U0AUTREBOT' } : SLACK_IDENTITY));
  const posts = () => fake.posts.map((body) => ({ room: String(body.channel), thread: String(body.thread_ts ?? ''), text: String(body.text) }));
  return {
    config: (token, allowlist) => ({
      telegram: null, allowInsecureLoopbackForTest: true,
      slack: { kind: 'slack', appToken: 'xapp-1-A0REPRISE-secret', botToken: ids.tokens[token], allowlist: parseChannelAllowlist(allowlist), apiBaseUrl: fake.api },
    }),
    refusePolling: () => assert.fail('Slack ne fait pas de polling'),
    ask: (room, long) => {
      sends += 1;
      const direct = room === ids.direct;
      const text = long ? ASKED.padEnd(LIMITS.messageChars - '[Slack] '.length - 1, 'a') + '😀' : ASKED;
      fake.push({
        envelope_id: `env-${sends}`, type: 'events_api',
        payload: { type: 'event_callback', event_id: 'Ev940', event: { type: 'message', channel: room, channel_type: direct ? 'im' : 'channel', user: ids.user, text, ts: ids.message, ...(direct ? {} : { thread_ts: ids.thread }) } },
      });
    },
    confirmed: () => fake.acks.includes('env-1'),
    listening: (token) => fake.authorizations.includes(`Bearer ${ids.tokens[token]}`) && fake.opened() > 0,
    connections: fake.opened,
    served: () => fake.acks.length,
    posts,
    holdFrom: () => assert.fail('la doublure Slack ne retient aucun envoi'),
    answerHeld: () => assert.fail('la doublure Slack ne retient aucun envoi'),
    close: fake.close,
  };
}

type Platform = Awaited<ReturnType<typeof telegramPlatform>> & { stops: (() => Promise<void>)[] };
const platformOf = async (t: TestContext, kind: ChannelKind): Promise<Platform> => {
  const platform = { ...await (kind === 'telegram' ? telegramPlatform() : slackPlatform()), stops: [] as Platform['stops'] };
  t.after(async () => {
    for (const stop of platform.stops) await stop();
    await platform.close();
  });
  return platform;
};

function fixedEngine(turns: { count: number }, text: string): Engine {
  return {
    status: () => READY, catalog: async () => READY, close: async () => {}, onUsage: () => () => {},
    run: async ({ onThread, onTurn, onStage, depart }: RunInput): Promise<EngineOutcome> => {
      turns.count += 1;
      onThread('t1');
      onTurn('u1');
      onStage('writing');
      const departure = depart();
      if (!departure.ok) return { kind: 'failed', code: 'admission_refused', message: departure.reason };
      return { kind: 'succeeded', reply: { reply: text, deliverable: null }, used: { model: 'fake', effort: 'low', speed: 'standard' }, threadId: 't1', turnId: 'u1' };
    },
  };
}

type Boot = { token?: Token; allowlist?: string; path?: string; replyTimeoutMs?: number };
type Life = { store: Store; runtime: ChannelRuntime; work(): Promise<void>; status(): ReturnType<ChannelRuntime['status']>[number]; stop(): Promise<void> };

function serverOf(kind: ChannelKind, platform: Platform, text = MODEL_REPLY) {
  const ids = IDS[kind];
  const path = join(mkdtempSync(join(tmpdir(), 'mino-reprise-')), 'mino.sqlite');
  const turns = { count: 0 };
  const boot = ({ token = 'first', allowlist = `user:${ids.user}`, path: from = path, replyTimeoutMs = 10_000 }: Boot = {}): Life => {
    const store = openStore({ path: from, mascots });
    store.recoverInterrupted();
    const engine = fixedEngine(turns, text);
    const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
    const runtime = createChannelRuntime({
      config: platform.config(token, allowlist), ledger: store.channels, ...FAST,
      onMessage: createThreadReplyHandler({ store, worker: { sync() {} }, botFor: () => BOT, replyTimeoutMs }),
    });
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      await runtime.stop();
      await worker.close();
      store.close();
    };
    platform.stops.push(stop);
    return {
      store, runtime, stop,
      work: async () => {
        worker.kick();
        await worker.idle();
      },
      status: () => runtime.status().find((status) => status.kind === kind)!,
    };
  };
  const identified = (life: Life) => until(() => life.status().accountRef !== null, 'compte identifié');
  return {
    path, turns, boot, identified,
    async admit(room: string = ids.room, before: (life: Life) => void = () => {}) {
      const life = boot();
      await life.runtime.start();
      await identified(life);
      await until(() => platform.listening('first'), 'connexion ouverte');
      before(life);
      platform.ask(room);
      await until(() => workOf(life.store) !== undefined && platform.confirmed(), 'demande admise puis confirmée par la plateforme');
      assert.equal(workOf(life.store)?.state, 'pending');
      await life.stop();
      assert.deepEqual([platform.posts().length, turns.count], [0, 0], 'rien n’est encore calculé ni envoyé');
    },
    async live(options: Boot = {}, step: (life: Life) => Promise<void> = async () => {}) {
      const life = boot(options);
      await life.work();
      await life.runtime.start();
      await identified(life);
      await step(life);
      await pause();
      const seen = { lastError: life.status().lastError, unknown: life.status().unknownOutboxCount };
      await life.stop();
      return seen;
    },
  };
}

const signalled = (life: Life, pattern: RegExp) => until(() => pattern.test(life.status().lastError ?? ''), `signal ${pattern.source}`);
const pause = () => new Promise((resolve) => setTimeout(resolve, 60));
const workOf = (store: Store) => {
  const request = store.view().messages.find((message) => message.role === 'user' && message.text.includes(ASKED));
  return store.view().works.find((work) => work.requestMessageId === request?.id);
};
const command = (store: Store, value: Command) => {
  const outcome = store.dispatch(value, { activeWorkIds: [], entry: 'pc' });
  assert.ok(outcome.ok, outcome.ok ? '' : outcome.message);
};

function raw<T>(path: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    return read(db);
  } finally {
    db.close();
  }
}
const channelRows = (path: string) => raw(path, (db) => JSON.stringify(
  db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'channel_%'`).all().map(({ name }) => db.prepare(`SELECT * FROM ${String(name)}`).all()),
));
const bytesHold = (path: string, value: string) => ['', '-wal'].some((suffix) => existsSync(path + suffix) && readFileSync(path + suffix).includes(value));
const alter = (path: string, sql: string, ...values: string[]) => raw(path, (db) => assert.equal(db.prepare(sql).run(...values).changes, 1));

const homePost = (kind: ChannelKind, text = MODEL_REPLY): Post => ({ room: IDS[kind].room, thread: IDS[kind].thread, text });

for (const kind of KINDS) {
  const ids = IDS[kind];

  test(`${kind} : la migration depuis la version 36 conserve la demande sans inventer de destination`, async (t) => {
    const platform = await platformOf(t, kind);
    const server = serverOf(kind, platform);
    await server.admit();
    raw(server.path, (db) => db.exec(`${UNDO_V37} PRAGMA user_version = 36;`));
    const migrated = server.boot();
    assert.equal(workOf(migrated.store)?.state, 'pending');
    assert.deepEqual(migrated.store.channels.owed(kind), []);
    await migrated.stop();
    await server.live();
    assert.equal(server.turns.count, 1);
    assert.deepEqual(platform.posts(), []);
    raw(server.path, (db) => {
      assert.equal(db.prepare('SELECT count(*) AS n FROM channel_withheld_replies').get()?.n, 0);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    });
  });

  for (const moment of ['en file', 'déjà écrite'] as const) {
    test(`${kind} : la réponse ${moment} à l’arrêt part une seule fois dans son fil, malgré une nouvelle clé et deux redémarrages`, async (t) => {
      const platform = await platformOf(t, kind);
      const server = serverOf(kind, platform);
      await server.admit();
      const kept = bytesHold(server.path, ids.room);
      for (const secret of [ASKED, ...Object.values(ids.tokens)]) assert.ok(!channelRows(server.path).includes(secret), `aucune copie : ${secret}`);
      if (moment === 'déjà écrite') {
        const offline = server.boot();
        await offline.work();
        await offline.stop();
      }
      assert.equal((await server.live({ token: 'rotated' }, () => until(() => platform.posts().length === 1, 'réponse reprise'))).lastError, null);
      assert.ok(kept, 'la destination a survécu à l’arrêt');
      assert.ok(!bytesHold(server.path, ids.room), 'la destination livrée est effacée du disque');
      await server.live({ token: 'rotated' });
      assert.deepEqual(platform.posts(), [homePost(kind)]);
      assert.equal(server.turns.count, 1, 'un seul tour');
    });
  }

  test(`${kind} : une redélivrance pendant la reprise ne double ni le tour ni l’envoi`, async (t) => {
    const platform = await platformOf(t, kind);
    const server = serverOf(kind, platform);
    await server.admit();
    if (kind === 'telegram') alter(server.path, `UPDATE channel_cursors SET cursor = ?`, '940');
    const life = server.boot();
    await life.runtime.start();
    await until(() => platform.listening('first') && life.status().accountRef !== null, 'connexion ouverte');
    await pause();
    const before = platform.served();
    if (kind === 'slack') platform.ask(ids.room);
    await until(() => platform.served() > (kind === 'slack' ? before : 1), 'redélivrance');
    await life.work();
    await until(() => platform.posts().length > 0, 'réponse reprise');
    await pause();
    await life.stop();
    await server.live();
    assert.deepEqual([platform.posts(), server.turns.count], [[homePost(kind)], 1]);
  });

  test(`${kind} : un autre compte ne reprend rien et le signale ; le compte d’origine reprend ensuite sa réponse`, async (t) => {
    const platform = await platformOf(t, kind);
    const server = serverOf(kind, platform);
    await server.admit();
    const other = await server.live({ token: 'other' }, (life) => signalled(life, /autre compte/));
    assert.deepEqual(platform.posts(), []);
    assert.ok(!other.lastError?.includes(ids.room) && !other.lastError?.includes(ids.account), 'le signal ne nomme aucun identifiant');
    await server.live({}, () => until(() => platform.posts().length === 1, 'réponse reprise'));
    assert.deepEqual([platform.posts(), server.turns.count], [[homePost(kind)], 1]);
  });

  for (const [right, narrowed] of [['de la personne', `user:${ids.otherUser}`], ['du salon', `user:${ids.user} chat:${ids.otherRoom}`], ['de tous', '']] as const) {
    test(`${kind} : le retrait du droit ${right} retient la réponse et le signale, et le rendre ne la relance pas`, async (t) => {
      const platform = await platformOf(t, kind);
      const server = serverOf(kind, platform);
      await server.admit();
      const life = server.boot({ allowlist: narrowed });
      await life.work();
      await life.runtime.start();
      await signalled(life, /Réponse retenue/);
      await life.stop();
      assert.ok(!bytesHold(server.path, ids.room), 'la destination retirée est effacée');
      await server.live();
      assert.deepEqual([platform.posts(), server.turns.count], [[], 1]);
    });
  }

  test(`${kind} : une redélivrance après rétablissement du droit ne rend pas la réponse retirée`, async (t) => {
    const platform = await platformOf(t, kind);
    const server = serverOf(kind, platform);
    await server.admit();
    const withheld = await server.live({ allowlist: `user:${ids.otherUser}` });
    assert.match(withheld.lastError ?? '', /Réponse retenue/);
    raw(server.path, (db) => db.exec('DELETE FROM channel_receipts'));
    if (kind === 'telegram') alter(server.path, 'UPDATE channel_cursors SET cursor = ?', '940');
    const served = platform.served();
    const connections = platform.connections();
    await server.live({}, async () => {
      await until(() => platform.connections() > connections, 'nouvelle connexion');
      if (kind === 'slack') platform.ask(ids.room);
      await until(() => platform.served() > served, 'redélivrance après retrait');
    });
    assert.deepEqual([platform.posts(), server.turns.count], [[], 1]);
  });

  test(`${kind} : la suppression du Bot efface aussi le retrait d’une ancienne réponse`, async (t) => {
    const platform = await platformOf(t, kind);
    const server = serverOf(kind, platform);
    await server.admit();
    await server.live({ allowlist: `user:${ids.otherUser}` });
    const withheld = () => raw(server.path, (db) => db.prepare('SELECT count(*) AS n FROM channel_withheld_replies').get()?.n);
    assert.equal(withheld(), 1);
    const pc = server.boot();
    const bot = pc.store.view().bots.find(({ id }) => id === BOT)!;
    command(pc.store, { type: 'bot.delete', requestId: randomUUID(), botId: BOT, confirmName: bot.name, expected: bot.deletion });
    await pc.stop();
    assert.equal(withheld(), 0);
    assert.deepEqual(platform.posts(), []);
  });

  test(`${kind} : la liste de démarrage retire le droit même si le PC avait arrêté le canal`, async (t) => {
    const platform = await platformOf(t, kind);
    const server = serverOf(kind, platform);
    await server.admit();
    const offline = server.boot();
    await offline.runtime.stopChannel(kind);
    await offline.stop();
    const life = server.boot({ allowlist: `user:${ids.otherUser}` });
    await life.runtime.start();
    assert.equal(life.status().state, 'stopped');
    const reason = life.status().lastError;
    await life.runtime.configure(kind, { allowlist: { chatIds: [], userIds: [ids.user] } });
    await life.work();
    await life.runtime.startChannel(kind);
    await server.identified(life);
    await pause();
    await life.stop();
    await server.live();
    assert.deepEqual(platform.posts(), []);
    assert.match(reason ?? '', /Réponse retenue/);
  });

  test(`${kind} : retirer uniquement le jeton conserve la liste et la destination jusqu’au retour du compte`, async (t) => {
    const platform = await platformOf(t, kind);
    const server = serverOf(kind, platform);
    await server.admit();
    const offline = server.boot();
    await offline.runtime.removeCredentials(kind);
    await offline.runtime.startChannel(kind);
    assert.equal(offline.store.channels.owed(kind).length, 1);
    await offline.stop();
    await server.live({ token: 'rotated' }, () => until(() => platform.posts().length === 1, 'livraison après le retour du compte'));
    await server.live({ token: 'rotated' });
    assert.deepEqual(platform.posts(), [homePost(kind)]);
    assert.equal(server.turns.count, 1);
  });

  const list = `EZRABOT_${kind.toUpperCase()}_ALLOWLIST`;
  const otherList = kind === 'telegram' ? 'EZRABOT_SLACK_ALLOWLIST' : 'EZRABOT_TELEGRAM_ALLOWLIST';
  for (const rule of [
    { name: 'liste vidée', env: { [list]: '' }, deliver: false },
    { name: 'liste retirée', env: {}, deliver: false },
    { name: 'liste vidée avec un autre canal', env: { [list]: '', [otherList]: 'user:123' }, deliver: false },
    { name: 'liste conservée', env: { [list]: `user:${ids.user}` }, deliver: true },
    { name: 'liste du PC conservée', env: { [list]: '' }, saved: true, deliver: true },
  ]) {
    test(`${kind} : reprise sans jeton, ${rule.name}`, async (t) => {
      const platform = await platformOf(t, kind);
      const server = serverOf(kind, platform);
      await server.admit();
      const offline = server.boot();
      const ledger = offline.store.channels;
      if (rule.saved) assert.ok(ledger.saveSettings(kind, { enabled: true, botId: BOT, allowlist: parseChannelAllowlist(`user:${ids.user}`) }));
      const runtime = createChannelRuntime({
        config: takeChannelConfig(rule.env), ledger, onMessage: () => assert.fail('aucun jeton'),
      });
      const cards = await runtime.start();
      const owed = ledger.owed(kind).length;
      await runtime.stop();
      await offline.stop();
      await server.live({}, async () => {
        if (rule.deliver) await until(() => platform.posts().length === 1, 'livraison du compte autorisé');
      });
      assert.deepEqual([platform.posts(), server.turns.count], [rule.deliver ? [homePost(kind)] : [], 1]);
      assert.equal(owed, rule.deliver ? 1 : 0);
      const reason = cards.find((card) => card.kind === kind)?.lastError;
      if (rule.deliver) assert.equal(reason, null);
      else assert.match(reason ?? '', /Réponse retenue/);
    });
  }

  test(`${kind} : une liste rétrécie sans jeton retient aussi les réponses de l’ancien compte`, async (t) => {
    const platform = await platformOf(t, kind);
    const server = serverOf(kind, platform);
    await server.admit();
    const offline = server.boot();
    const allowlist = parseChannelAllowlist(`user:${ids.otherUser}`);
    const runtime = createChannelRuntime({
      config: { telegram: null, slack: null, allowInsecureLoopbackForTest: true, defaults: { telegram: { allowlist }, slack: { allowlist } } },
      ledger: offline.store.channels, onMessage: () => assert.fail('aucun canal configuré'),
    });
    const status = await runtime.start();
    await runtime.stop();
    await offline.stop();
    await server.live();
    assert.deepEqual(platform.posts(), []);
    assert.match(status.find((card) => card.kind === kind)?.lastError ?? '', /Réponse retenue/);
  });

  test(`${kind} : la coupure du prénom ou du texte devant un emoji garde la même demande après réouverture`, async (t) => {
    const platform = await platformOf(t, kind);
    const server = serverOf(kind, platform);
    const first = server.boot();
    await first.runtime.start();
    await until(() => platform.listening('first'), 'connexion ouverte');
    platform.ask(ids.room, true);
    await until(() => workOf(first.store) !== undefined && platform.confirmed(), 'demande admise');
    const expected = kind === 'telegram' ? `[Telegram · ${'a'.repeat(59)}] ${ASKED}` : `[Slack] ${ASKED}`.padEnd(LIMITS.messageChars - 1, 'a');
    assert.equal(first.store.view().messages.find((message) => message.role === 'user')?.text, expected);
    await first.stop();
    const { lastError } = await server.live();
    assert.deepEqual([lastError, platform.posts(), server.turns.count], [null, [homePost(kind)], 1]);
  });

  test(`${kind} : un canal arrêté sur le PC ne reprend rien au lancement, et un droit retiré puis rendu pendant l’arrêt ne relance pas la réponse`, async (t) => {
    const platform = await platformOf(t, kind);
    const server = serverOf(kind, platform);
    await server.admit();
    const life = server.boot();
    await life.runtime.stopChannel(kind);
    await life.stop();
    const halted = server.boot();
    await halted.work();
    await halted.runtime.start();
    await pause();
    assert.deepEqual([halted.status().state, platform.posts()], ['stopped', []], 'l’arrêt du PC tient après un redémarrage');
    await halted.runtime.configure(kind, { allowlist: { chatIds: [], userIds: [ids.otherUser] } });
    assert.match(halted.status().lastError ?? '', /Réponse retenue/);
    await halted.runtime.configure(kind, { allowlist: { chatIds: [], userIds: [ids.user] } });
    await halted.runtime.startChannel(kind);
    await server.identified(halted);
    await pause();
    assert.deepEqual(platform.posts(), []);
  });

  test(`${kind} : arrêter puis redémarrer le canal pendant le tour livre la réponse une fois, après le démarrage`, async (t) => {
    const platform = await platformOf(t, kind);
    const server = serverOf(kind, platform);
    const life = server.boot();
    await life.runtime.start();
    await until(() => platform.listening('first'), 'connexion ouverte');
    platform.ask(ids.room);
    await until(() => workOf(life.store) !== undefined && platform.confirmed(), 'demande admise');
    await life.runtime.stopChannel(kind);
    await life.work();
    await pause();
    assert.deepEqual(platform.posts(), [], 'rien ne part d’un canal arrêté');
    await life.runtime.startChannel(kind);
    await until(() => platform.posts().length === 1, 'réponse reprise');
    await life.runtime.configure(kind, { allowlist: { chatIds: [], userIds: [ids.user] } });
    await pause();
    await life.stop();
    await server.live();
    assert.deepEqual([platform.posts(), server.turns.count], [[homePost(kind)], 1]);
  });

  test(`${kind} : une réponse sans issue dans le délai garde sa destination jusqu’au redémarrage`, async (t) => {
    const platform = await platformOf(t, kind);
    const server = serverOf(kind, platform);
    await server.admit();
    const life = server.boot({ replyTimeoutMs: 20 });
    await life.runtime.start();
    await server.identified(life);
    await pause();
    const [waiting] = life.store.channels.owed(kind);
    assert.ok(waiting);
    assert.equal(life.store.channels.seen(waiting), false);
    assert.match(life.status().lastError ?? '', /en attente/);
    await life.stop();
    await server.live({}, () => until(() => platform.posts().length === 1, 'réponse reprise'));
    assert.deepEqual([platform.posts(), server.turns.count], [[homePost(kind)], 1]);
  });

  test(`${kind} : un envoi incertain ne repart ni au démarrage ni après sa libération ; un envoi jamais parti repart une fois`, async (t) => {
    for (const [state, expected] of [['sending', 0], ['unknown', 0], ['sent', 0], ['failed', 1]] as const) {
      const platform = await platformOf(t, kind);
      const server = serverOf(kind, platform);
      await server.admit();
      const offline = server.boot();
      const key = JSON.stringify([kind, ids.account, `reply:${kind === 'telegram' ? '940' : 'Ev940'}`]);
      offline.store.channels.outbox(kind).set(key, state === 'sent' ? { state, remoteMessageIds: ['7'] } : { state, reason: 'synthétique' });
      await offline.stop();
      const first = await server.live({}, async (life) => {
        if (expected) await until(() => platform.posts().length === expected, 'réponse reprise');
        await pause();
        life.runtime.releaseUnknown(kind, life.status().accountRef ?? '');
      });
      assert.equal(first.unknown, 0, 'l’opérateur a libéré l’envoi');
      await server.live();
      assert.deepEqual([state, platform.posts().length, server.turns.count], [state, expected, 1]);
      assert.ok(!bytesHold(server.path, ids.room), `${state} : la destination est effacée`);
    }
  });

  test(`${kind} : libérer un envoi incertain avant la fin du travail ne déclenche aucun envoi`, async (t) => {
    const platform = await platformOf(t, kind);
    const server = serverOf(kind, platform);
    await server.admit();
    const offline = server.boot();
    const key = JSON.stringify([kind, ids.account, kind === 'telegram' ? 'reply:940' : 'reply:Ev940']);
    offline.store.channels.outbox(kind).set(key, { state: 'sending' });
    await offline.stop();
    const life = server.boot();
    await life.runtime.start();
    await server.identified(life);
    assert.equal(life.status().unknownOutboxCount, 1);
    assert.equal(life.runtime.releaseUnknown(kind, life.status().accountRef!)?.unknownOutboxCount, 0);
    await life.work();
    await until(() => life.store.channels.owed(kind).length === 0, 'destination consommée');
    await life.stop();
    await server.live();
    assert.deepEqual([platform.posts(), server.turns.count], [[], 1]);
  });

  test(`${kind} : une réponse longue avec un visuel est reprise en entier, chaque morceau une seule fois`, async (t) => {
    const platform = await platformOf(t, kind);
    const text = `${'a'.repeat(4_000)} ${'b'.repeat(4_000)}\n\n\`\`\`mermaid Schéma\ngraph TD; A-->B\n\`\`\`\n`;
    const server = serverOf(kind, platform, text);
    await server.admit();
    await server.live({}, () => until(() => platform.posts().some((post) => post.text.includes('[Visuel')), 'dernier morceau'));
    const posts = platform.posts();
    await server.live();
    assert.deepEqual(platform.posts(), posts, 'aucun morceau ne se répète');
    const sent = posts.map((post) => post.text).join('');
    assert.deepEqual([sent.match(/a/g)!.length >= 4_000, sent.split('b'.repeat(3_000)).length, sent.split('[Visuel').length], [true, 2, 2]);
    assert.ok(posts.length > 1 && posts.every((post) => post.room === ids.room && post.thread === ids.thread));
  });

  for (const [field, column, value] of [
    ['salon', 'chat_id', ids.otherRoom], ['fil', 'thread_key', ids.otherThread], ['message', 'message_id', ids.otherMessage],
    ['expéditeur', 'sender_id', ids.otherUser], ['nature privée', 'conversation', 'direct'], ['numéro', 'update_id', '941'],
  ] as const) {
    test(`${kind} : une destination gardée qui ne correspond plus à la demande n’envoie rien et le signale (${field})`, async (t) => {
      const platform = await platformOf(t, kind);
      const server = serverOf(kind, platform);
      await server.admit();
      alter(server.path, `UPDATE channel_deliveries SET ${column} = ?`, value);
      await server.live({ allowlist: `user:${ids.user} user:${ids.otherUser}` }, async (life) => {
        await signalled(life, /Réponse retenue/);
        assert.equal(life.store.view().messages.filter((message) => message.role === 'user').length, 1, 'aucune nouvelle demande');
      });
      await server.live();
      assert.deepEqual([platform.posts(), server.turns.count], [[], 1]);
    });
  }

  test(`${kind} : une réponse personnelle repart vers sa personne tant que sa désignation dure, jamais après un retrait même annulé`, async (t) => {
    for (const change of ['aucun', 'retrait', 'retrait puis retour'] as const) {
      const platform = await platformOf(t, kind);
      const server = serverOf(kind, platform);
      const designate = (store: Store, senders: string[]) => store.channels.replaceDesignations(kind, ids.account, senders);
      await server.admit(ids.direct, (life) => designate(life.store, [ids.user]));
      const offline = server.boot();
      await offline.work();
      if (change !== 'aucun') designate(offline.store, []);
      if (change === 'retrait puis retour') designate(offline.store, [ids.user]);
      await offline.stop();
      await server.live({}, (life) => (change === 'aucun' ? until(() => platform.posts().length === 1, 'réponse reprise') : signalled(life, /Réponse retenue/)));
      await server.live();
      assert.deepEqual(platform.posts().map((post) => [post.room, post.text]), change === 'aucun' ? [[ids.direct, MODEL_REPLY]] : [], change);
    }
  });

  test(`${kind} : supprimer le Bot sur le PC efface la destination, et une annulation du PC ne relance aucun tour`, async (t) => {
    const platform = await platformOf(t, kind);
    const erased = serverOf(kind, platform);
    await erased.admit();
    const offline = erased.boot();
    const bot = offline.store.view().bots.find(({ id }) => id === BOT)!;
    command(offline.store, { type: 'bot.delete', requestId: randomUUID(), botId: BOT, confirmName: bot.name, expected: bot.deletion });
    await offline.stop();
    assert.ok(!bytesHold(erased.path, ids.room), 'aucune destination sur le disque');
    await erased.live();
    assert.deepEqual([platform.posts(), erased.turns.count], [[], 0]);

    const second = await platformOf(t, kind);
    const cancelled = serverOf(kind, second);
    await cancelled.admit();
    const pc = cancelled.boot();
    command(pc.store, { type: 'work.cancel', requestId: randomUUID(), workId: workOf(pc.store)!.id });
    await pc.stop();
    await cancelled.live({}, () => until(() => second.posts().length === 1, 'annulation annoncée'));
    await cancelled.live();
    assert.deepEqual([second.posts(), cancelled.turns.count], [[homePost(kind, 'La réponse n’a pas pu être produite. Réessayez depuis le PC.')], 0]);
  });
}

test('telegram : l’arrêt après une erreur de réception ne laisse pas partir la réponse en préparation', async (t) => {
  const platform = await platformOf(t, 'telegram');
  const server = serverOf('telegram', platform);
  await server.admit();
  platform.refusePolling();
  const life = server.boot();
  await life.runtime.start();
  await until(() => life.status().state === 'error', 'réception refusée');
  await life.runtime.stopChannel('telegram');
  await life.work();
  await life.stop();
  assert.deepEqual([platform.posts(), server.turns.count], [[], 1]);
});

test('telegram : supprimer le Bot pendant la reprise empêche le second morceau', async (t) => {
  const platform = await platformOf(t, 'telegram');
  const server = serverOf('telegram', platform, `${'a'.repeat(4_000)} ${'b'.repeat(4_000)}`);
  await server.admit();
  platform.holdFrom(1);
  const life = server.boot();
  await life.work();
  await life.runtime.start();
  await until(() => platform.posts().length === 1, 'premier morceau');
  const bot = life.store.view().bots.find((b) => b.id === BOT)!;
  command(life.store, { type: 'bot.delete', botId: BOT, requestId: randomUUID(), confirmName: bot.name, expected: bot.deletion });
  platform.answerHeld(200);
  await pause();
  await life.stop();
  assert.equal(platform.posts().length, 1);
});

test('telegram : le refus d’une réponse reprise reste visible et ne déclenche aucun nouvel essai', async (t) => {
  const platform = await platformOf(t, 'telegram');
  const server = serverOf('telegram', platform);
  await server.admit();
  platform.holdFrom(1);
  const status = await server.live({}, async () => {
    await until(() => platform.posts().length === 1, 'envoi');
    platform.answerHeld(403);
  });
  await server.live();
  assert.equal(platform.posts().length, 1);
  assert.match(status.lastError ?? '', /n’a pas pu être envoyée/);
});

for (const heldPart of [1, 2] as const) {
  test(`telegram : une panne brutale pendant le morceau ${heldPart} laisse un envoi incertain que rien ne relance`, async (t) => {
    const platform = await platformOf(t, 'telegram');
    const server = serverOf('telegram', platform, `${'a'.repeat(4_000)} ${'b'.repeat(4_000)}`);
    await server.admit();
    platform.holdFrom(heldPart);
    const life = server.boot();
    await life.work();
    await life.runtime.start();
    await until(() => platform.posts().length === heldPart, 'morceau en vol');
    const crashed = join(mkdtempSync(join(tmpdir(), 'mino-reprise-panne-')), 'mino.sqlite');
    for (const suffix of ['', '-wal']) copyFileSync(server.path + suffix, crashed + suffix);
    platform.holdFrom(Infinity);
    const seen = await server.live({ path: crashed });
    assert.equal(seen.unknown, 1, 'la carte compte l’envoi incertain');
    await server.live({ path: crashed });
    assert.deepEqual([platform.posts().length, server.turns.count], [heldPart, 1]);
    await life.stop();
  });
}
