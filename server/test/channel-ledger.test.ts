import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { CHANNEL_LIMITS, ChannelOutboxGuard, type ChannelAdapter } from '../src/channel-adapter.js';
import { loadMascots } from '../src/domain.js';
import type { CommandResult, DispatchOutcome } from '../src/protocol.js';
import { openStore, type Store } from '../src/store.js';
import { UNDO_V24 } from './fixtures/undo-v24.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const fresh = () => join(mkdtempSync(join(tmpdir(), 'mino-channel-ledger-')), 'mino.sqlite');
const open = (path: string) => openStore({ path, mascots });
const TARGET = { chatId: '42', threadKey: null, replyToMessageId: null };

function ok(outcome: DispatchOutcome): CommandResult {
  assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.code}: ${outcome.message}`);
  if (!outcome.ok) throw new Error('refused');
  return outcome.result;
}

function createBot(store: Store, name: string): string {
  const created = ok(store.dispatch({ type: 'bot.create', requestId: randomUUID(), name, title: '', shape: 'sprout', color: '#000000' }));
  assert(created.kind === 'bot');
  return created.botId;
}

function deleteBot(store: Store, botId: string): void {
  const bot = store.view().bots.find((b) => b.id === botId);
  assert(bot);
  ok(store.dispatch({ type: 'bot.delete', requestId: randomUUID(), botId, confirmName: bot.name, expected: bot.deletion }, { activeWorkIds: [] }));
}

function countingAdapter(): ChannelAdapter & { sends: number } {
  return {
    kind: 'telegram', accountId: 'default', sends: 0,
    async send() { this.sends += 1; return { ok: true, remoteMessageIds: ['7'] }; },
  };
}

test('un envoi interrompu par l’arrêt du serveur devient unknown au démarrage et ne repart qu’après libération', async () => {
  const path = fresh();
  let store = open(path);
  const key = JSON.stringify(['telegram', 'default', 'reply:1']);
  store.channels.outbox('telegram').set(key, { state: 'sending' });
  store.close();

  store = open(path);
  try {
    assert.equal(store.channels.outbox('telegram').get(key)?.state, 'unknown');
    assert.equal(store.channels.unknownCount('telegram', 'default'), 1);
    const adapter = countingAdapter();
    const guard = new ChannelOutboxGuard(adapter, store.channels.outbox('telegram'));
    const blocked = await guard.send(TARGET, 'réponse', 'reply:1', AbortSignal.timeout(1000));
    assert.deepEqual(blocked.ok ? 'ok' : blocked.outcome, 'unknown');
    assert.equal(adapter.sends, 0, 'un envoi incertain ne repart jamais seul');

    assert.equal(store.channels.releaseUnknown('telegram', 'default'), 1);
    assert.equal(store.channels.unknownCount('telegram', 'default'), 0);
    assert.deepEqual(await guard.send(TARGET, 'réponse', 'reply:1', AbortSignal.timeout(1000)), { ok: true, remoteMessageIds: ['7'] });
    assert.deepEqual(await guard.send(TARGET, 'réponse', 'reply:1', AbortSignal.timeout(1000)), { ok: true, remoteMessageIds: ['7'] });
    assert.equal(adapter.sends, 1, 'une clé envoyée garde son premier résultat');
  } finally {
    store.close();
  }
});

test('le curseur, les reçus et les réglages survivent au redémarrage ; les reçus restent bornés', () => {
  const path = fresh();
  let store = open(path);
  const botId = createBot(store, 'Ada');
  store.channels.saveCursor('telegram', 'default', '101');
  store.channels.remember({ adapter: 'telegram', accountId: 'default', updateId: 'u-first' });
  assert.equal(store.channels.saveSettings('telegram', { enabled: false, botId, allowlist: { chatIds: ['-100'], userIds: ['42'] } }), true);
  assert.equal(store.channels.saveSettings('slack', { enabled: true, botId: 'inconnu', allowlist: null }), false, 'un Bot inconnu est refusé');
  store.close();

  const raw = new DatabaseSync(path);
  const insert = raw.prepare(`INSERT INTO channel_receipts(adapter, account_id, update_id, received_at) VALUES ('telegram', 'default', ?, '2026-01-01T00:00:00.000Z')`);
  raw.exec('BEGIN');
  for (let i = 0; i < CHANNEL_LIMITS.receiptMemory; i += 1) insert.run(`bulk-${i}`);
  raw.exec('COMMIT');
  const columns = raw.prepare(`SELECT name FROM pragma_table_info('channel_settings') UNION ALL SELECT name FROM pragma_table_info('channel_cursors')`).all().map((r) => r.name);
  assert.ok(!columns.some((name) => /token|secret/i.test(String(name))), 'aucune colonne ne garde de jeton');
  raw.close();

  store = open(path);
  try {
    assert.equal(store.channels.cursor('telegram', 'default'), '101');
    assert.equal(store.channels.cursor('slack', 'default'), null);
    assert.deepEqual(store.channels.settings('telegram'), { enabled: false, botId, allowlist: { chatIds: ['-100'], userIds: ['42'] } });
    assert.equal(store.channels.settings('slack'), null);
    assert.equal(store.channels.seen({ adapter: 'telegram', accountId: 'default', updateId: 'u-first' }), true);
    store.channels.remember({ adapter: 'telegram', accountId: 'default', updateId: 'u-last' });
    assert.equal(store.channels.seen({ adapter: 'telegram', accountId: 'default', updateId: 'u-first' }), false, 'le plus ancien reçu est oublié');
    assert.equal(store.channels.seen({ adapter: 'telegram', accountId: 'default', updateId: 'u-last' }), true);
    assert.equal(store.channels.seen({ adapter: 'slack', accountId: 'default', updateId: 'u-last' }), false);
  } finally {
    store.close();
  }
  const after = new DatabaseSync(path);
  assert.equal(after.prepare('SELECT COUNT(*) AS n FROM channel_receipts').get()?.n, CHANNEL_LIMITS.receiptMemory);
  after.close();
});

test('v23 vers v24 : les tables de canaux arrivent vides, et supprimer un Bot visé laisse des liens valides', () => {
  const path = fresh();
  let store = open(path);
  const host = createBot(store, 'Hôte');
  store.close();
  const raw = new DatabaseSync(path);
  raw.exec(`${UNDO_V24} PRAGMA user_version = 23;`);
  assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM sqlite_schema WHERE name LIKE 'channel_%'`).get()?.n, 0);
  raw.close();

  store = open(path);
  try {
    // A bot mentioned in another thread stays as a witness row; a bot without trace is erased. Both must release the channel.
    const witnessed = createBot(store, 'Gardé');
    const text = 'bonjour @Gardé';
    ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: host, text, attachments: [],
      mentions: [{ botId: witnessed, start: text.indexOf('@'), end: text.length }] }));
    const erased = createBot(store, 'Effacé');
    assert.equal(store.channels.saveSettings('telegram', { enabled: true, botId: witnessed, allowlist: null }), true);
    assert.equal(store.channels.saveSettings('slack', { enabled: true, botId: erased, allowlist: { chatIds: [], userIds: ['U1'] } }), true);
    deleteBot(store, witnessed);
    deleteBot(store, erased);
    assert.equal(store.channels.settings('telegram')?.botId, null);
    assert.deepEqual(store.channels.settings('slack'), { enabled: true, botId: null, allowlist: { chatIds: [], userIds: ['U1'] } });
    assert.equal(store.channels.saveSettings('telegram', { enabled: true, botId: witnessed, allowlist: null }), false, 'un Bot supprimé ne se vise plus');
  } finally {
    store.close();
  }
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 37);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bots WHERE deleted_at IS NOT NULL').get()?.n, 1, 'le Bot mentionné reste comme témoin');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'channel_%' ORDER BY name`).all().map((r) => r.name),
      ['channel_cursors', 'channel_deliveries', 'channel_designations', 'channel_outbox', 'channel_receipts', 'channel_settings', 'channel_withheld_replies']);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM channel_designations').get()?.n, 0, 'no migration designates anyone');
    assert.throws(() => db.prepare(`INSERT INTO channel_outbox(adapter, account_id, idempotency_key, state, updated_at) VALUES ('telegram', 'default', 'k', 'lost', 'x')`).run(), /CHECK/);
  } finally {
    db.close();
  }
});

test('une raison d’envoi ne garde jamais un secret configuré en SQLite', () => {
  const path = fresh();
  const store = open(path);
  const secret = 'xoxb-1-ledger-secret-token';
  const key = JSON.stringify(['slack', 'default', 'reply:1']);
  try {
    store.channels.outbox('slack', [secret]).set(key, { state: 'failed', reason: `HTTP 400 : ${secret} refusé` });
    assert.equal(store.channels.outbox('slack').get(key)?.state, 'failed');
  } finally {
    store.close();
  }
  const raw = new DatabaseSync(path);
  const rows = JSON.stringify(raw.prepare('SELECT reason FROM channel_outbox').all());
  raw.close();
  assert.ok(!rows.includes(secret), rows);
  assert.match(rows, /\[secret\]/);
});

test('un curseur Telegram inchangé depuis 24 h n’est plus rendu : Telegram a oublié tout ce qui le précède', () => {
  const path = fresh();
  let clock = Date.parse('2026-12-21T10:00:00.000Z');
  const now = () => new Date(clock).toISOString();
  let store = openStore({ path, mascots, now });
  try {
    store.channels.saveCursor('telegram', '987654321', '941');
    clock += 24 * 3_600_000 - 1;
    assert.equal(store.channels.cursor('telegram', '987654321'), '941');
  } finally {
    store.close();
  }
  store = openStore({ path, mascots, now });
  try {
    assert.equal(store.channels.cursor('telegram', '987654321'), '941', 'la réouverture garde un curseur récent');
    clock += 1;
    assert.equal(store.channels.cursor('telegram', '987654321'), null, 'à 24 h, le curseur ne confirme plus rien');
    store.channels.saveCursor('telegram', '987654321', '38');
    assert.equal(store.channels.cursor('telegram', '987654321'), '38');
  } finally {
    store.close();
  }
});
