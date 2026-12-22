import { createHash, randomUUID } from 'node:crypto';
import {
  CHANNEL_LIMITS, boundedReason, isAllowedChannelSender,
  type ChannelAllowlist, type ChannelInboundMessage, type ChannelKind, type ChannelOrigin, type ChannelOutboxEntry, type ChannelOutboxStore,
} from './channel-adapter.js';
import { int, oneOf, str, strOrNull } from './sql-rows.js';
import type { LedgerKit } from './tool-ledger.js';

const KINDS = `'telegram','slack'`;

/**
 * v24: what Telegram and Slack need to survive a restart. No table holds a token: tokens stay in the environment.
 * `channel_outbox` keys are the outbox guard keys. A `sending` row left by a stopped server becomes `unknown` at boot.
 * `channel_settings.allowlist_json` NULL follows the environment allowlist; `bot_id` NULL follows the active character.
 */
export const CHANNEL_MIGRATION = `
CREATE TABLE channel_cursors(
  adapter TEXT NOT NULL CHECK(adapter IN (${KINDS})),
  account_id TEXT NOT NULL,
  cursor TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(adapter, account_id)
) STRICT;
CREATE TABLE channel_receipts(
  adapter TEXT NOT NULL CHECK(adapter IN (${KINDS})),
  account_id TEXT NOT NULL,
  update_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY(adapter, account_id, update_id)
) STRICT;
CREATE TABLE channel_outbox(
  adapter TEXT NOT NULL CHECK(adapter IN (${KINDS})),
  account_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 1 AND ${CHANNEL_LIMITS.maxIdempotencyKeyChars}),
  state TEXT NOT NULL CHECK(state IN ('sending','sent','failed','unknown')),
  remote_message_ids TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(remote_message_ids)),
  reason TEXT NOT NULL DEFAULT '' CHECK(length(reason) <= ${CHANNEL_LIMITS.maxReasonChars}),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(adapter, account_id, idempotency_key)
) STRICT;
CREATE TABLE channel_settings(
  kind TEXT PRIMARY KEY CHECK(kind IN (${KINDS})),
  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
  bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
  allowlist_json TEXT CHECK(allowlist_json IS NULL OR json_valid(allowlist_json)),
  updated_at TEXT NOT NULL
) STRICT;
`;

export const CHANNEL_DESIGNATIONS_TABLE = `
CREATE TABLE channel_designations(
  adapter TEXT NOT NULL CHECK(adapter IN (${KINDS})),
  account_id TEXT NOT NULL CHECK(length(account_id) BETWEEN 1 AND 128),
  sender_id TEXT NOT NULL CHECK(length(sender_id) BETWEEN 1 AND 128),
  designation_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  PRIMARY KEY(adapter, account_id, sender_id)
) STRICT;
`;

export const CHANNEL_DELIVERIES_MIGRATION = `
CREATE TABLE channel_deliveries(
  request_message_id TEXT PRIMARY KEY REFERENCES origins(message_id),
  adapter TEXT NOT NULL CHECK(adapter IN (${KINDS})),
  account_id TEXT NOT NULL,
  update_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  thread_key TEXT,
  sender_id TEXT NOT NULL,
  conversation TEXT NOT NULL CHECK(conversation IN ('direct', 'room')),
  UNIQUE(adapter, account_id, update_id)
) STRICT;
CREATE TABLE channel_withheld_replies(
  request_message_id TEXT PRIMARY KEY REFERENCES origins(message_id) ON DELETE CASCADE
) STRICT;
`;

type ChannelUpdate = Pick<ChannelInboundMessage, 'adapter' | 'accountId' | 'updateId'>;
type ChannelPrincipal = Pick<ChannelInboundMessage, 'adapter' | 'accountId' | 'senderId'>;

export type ChannelSettings = {
  enabled: boolean;
  /** Null: the active character answers. */
  botId: string | null;
  /** Null: the environment allowlist applies. */
  allowlist: ChannelAllowlist | null;
};

export type ChannelLedger = {
  settings(kind: ChannelKind): ChannelSettings | null;
  /** False when `botId` names no live character. */
  saveSettings(kind: ChannelKind, settings: ChannelSettings): boolean;
  /** Null once the cursor is `CHANNEL_LIMITS.cursorMaxAgeMs` old: polling resumes without an offset. */
  cursor(kind: ChannelKind, accountId: string): string | null;
  saveCursor(kind: ChannelKind, accountId: string, cursor: string): void;
  seen(message: Pick<ChannelInboundMessage, 'adapter' | 'accountId' | 'updateId'>): boolean;
  /**
   * True when the message's receipt is `CHANNEL_LIMITS.cursorMaxAgeMs` old. No platform redelivers that late: the same
   * number now names another message.
   */
  staleReceipt(message: Pick<ChannelInboundMessage, 'adapter' | 'accountId' | 'updateId'>): boolean;
  /** Keeps the newest `CHANNEL_LIMITS.receiptMemory` receipts of each account. */
  remember(message: Pick<ChannelInboundMessage, 'adapter' | 'accountId' | 'updateId'>): void;
  /** Called inside the admission of the request, so a confirmed message never loses its destination. */
  owe(requestMessageId: string, origin: ChannelOrigin): void;
  /** The destinations of every account of this channel, oldest first. */
  owed(kind: ChannelKind): ChannelOrigin[];
  /** Null once the reply is settled. */
  owedRequest(update: ChannelUpdate): { messageId: string; botId: string; text: string } | null;
  /** Erases the destination: nothing resumes this reply any more. */
  settle(update: ChannelUpdate): void;
  mayReply(requestMessageId: string): boolean;
  /** Settles the owed replies `allowlist` refuses. Returns how many. */
  withholdRefused(kind: ChannelKind, allowlist: ChannelAllowlist): number;
  /** Every stored reason is redacted against `secrets` first. */
  outbox(kind: ChannelKind, secrets?: readonly string[]): ChannelOutboxStore;
  unknownCount(kind: ChannelKind, accountId: string): number;
  /**
   * The operator action: every `unknown` key of this account may be sent once more. The receipt of its message is
   * forgotten too, so a redelivery of that message reaches the reply handler again. Returns how many.
   */
  releaseUnknown(kind: ChannelKind, accountId: string): number;
  /** Called inside a bot deletion: a channel aimed at it falls back to the active character. */
  forgetBot(botId: string): void;
  designations(kind: ChannelKind, accountId: string): string[];
  replaceDesignations(kind: ChannelKind, accountId: string, senderIds: readonly string[]): void;
  currentDesignationId(principal: ChannelPrincipal): string | null;
  hasDesignation(id: string): boolean;
};

/** The outbox key of the reply to one inbound message, under `CHANNEL_LIMITS.maxIdempotencyKeyChars`. */
export const channelReplyKey = (updateId: string) =>
  `reply:${updateId.length <= 180 ? updateId : createHash('sha256').update(updateId).digest('hex')}`;

const parseKey = (key: string): [string, string, string] => {
  const parsed: unknown = JSON.parse(key);
  if (!Array.isArray(parsed) || parsed.length !== 3 || !parsed.every((part) => typeof part === 'string')) throw new Error('Clé de canal invalide');
  return parsed as [string, string, string];
};

export function createChannelLedger(kit: Pick<LedgerKit, 'get' | 'all' | 'run' | 'now' | 'transaction'>): ChannelLedger {
  const { get, all, run, now } = kit;
  const designations = (kind: ChannelKind, accountId: string) =>
    all('SELECT sender_id FROM channel_designations WHERE adapter = ? AND account_id = ? ORDER BY rowid', kind, accountId)
      .map((row) => str(row, 'sender_id'));
  const owed = (kind: ChannelKind): ChannelOrigin[] =>
    all('SELECT * FROM channel_deliveries WHERE adapter = ? ORDER BY rowid', kind).map((row) => ({
      adapter: kind, accountId: str(row, 'account_id'), updateId: str(row, 'update_id'), messageId: str(row, 'message_id'), chatId: str(row, 'chat_id'),
      threadKey: strOrNull(row, 'thread_key'), senderId: str(row, 'sender_id'), conversation: oneOf(row, 'conversation', ['direct', 'room']),
    }));
  const settle = ({ adapter, accountId, updateId }: ChannelUpdate) => {
    run('DELETE FROM channel_deliveries WHERE adapter = ? AND account_id = ? AND update_id = ?', adapter, accountId, updateId);
  };
  kit.transaction(() => {
    run(`UPDATE channel_outbox SET state = 'unknown', reason = 'serveur arrêté pendant l’envoi ; une action de l’opérateur est requise', updated_at = ?
      WHERE state = 'sending'`, now());
    for (const row of all('SELECT adapter, account_id, update_id FROM channel_deliveries')) {
      const adapter = oneOf(row, 'adapter', ['telegram', 'slack']);
      const accountId = str(row, 'account_id');
      const updateId = str(row, 'update_id');
      const started = get(`SELECT 1 FROM channel_outbox WHERE adapter = ? AND account_id = ? AND idempotency_key = ? AND state IN ('sent','unknown')`,
        adapter, accountId, channelReplyKey(updateId));
      if (started) settle({ adapter, accountId, updateId });
    }
  });

  return {
    settings(kind) {
      const row = get('SELECT enabled, bot_id, allowlist_json FROM channel_settings WHERE kind = ?', kind);
      if (!row) return null;
      const allowlist = strOrNull(row, 'allowlist_json');
      return { enabled: int(row, 'enabled') === 1, botId: strOrNull(row, 'bot_id'), allowlist: allowlist === null ? null : (JSON.parse(allowlist) as ChannelAllowlist) };
    },
    saveSettings(kind, settings) {
      if (settings.botId !== null && !get('SELECT 1 AS x FROM bots WHERE id = ? AND deleted_at IS NULL', settings.botId)) return false;
      const allowlist = settings.allowlist && JSON.stringify({ chatIds: settings.allowlist.chatIds, userIds: settings.allowlist.userIds });
      run(`INSERT INTO channel_settings(kind, enabled, bot_id, allowlist_json, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(kind) DO UPDATE SET enabled = excluded.enabled, bot_id = excluded.bot_id, allowlist_json = excluded.allowlist_json, updated_at = excluded.updated_at`,
        kind, settings.enabled ? 1 : 0, settings.botId, allowlist, now());
      return true;
    },
    cursor(kind, accountId) {
      const row = get('SELECT cursor, updated_at FROM channel_cursors WHERE adapter = ? AND account_id = ?', kind, accountId);
      if (!row) return null;
      return Date.parse(now()) - Date.parse(str(row, 'updated_at')) < CHANNEL_LIMITS.cursorMaxAgeMs ? str(row, 'cursor') : null;
    },
    saveCursor(kind, accountId, cursor) {
      run(`INSERT INTO channel_cursors(adapter, account_id, cursor, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(adapter, account_id) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`, kind, accountId, cursor, now());
    },
    seen(message) {
      return get('SELECT 1 AS x FROM channel_receipts WHERE adapter = ? AND account_id = ? AND update_id = ?', message.adapter, message.accountId, message.updateId) !== undefined;
    },
    staleReceipt(message) {
      const row = get('SELECT received_at FROM channel_receipts WHERE adapter = ? AND account_id = ? AND update_id = ?',
        message.adapter, message.accountId, message.updateId);
      return row !== undefined && Date.parse(now()) - Date.parse(str(row, 'received_at')) >= CHANNEL_LIMITS.cursorMaxAgeMs;
    },
    remember(message) {
      run('INSERT OR IGNORE INTO channel_receipts(adapter, account_id, update_id, received_at) VALUES (?, ?, ?, ?)', message.adapter, message.accountId, message.updateId, now());
      run(`DELETE FROM channel_receipts WHERE adapter = ?1 AND account_id = ?2 AND rowid <= (
        SELECT rowid FROM channel_receipts WHERE adapter = ?1 AND account_id = ?2 ORDER BY rowid DESC LIMIT 1 OFFSET ?3)`,
        message.adapter, message.accountId, CHANNEL_LIMITS.receiptMemory);
    },
    owe(requestMessageId, origin) {
      run(`INSERT INTO channel_deliveries(request_message_id, adapter, account_id, update_id, message_id, chat_id, thread_key, sender_id, conversation)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, requestMessageId, origin.adapter, origin.accountId, origin.updateId, origin.messageId, origin.chatId,
        origin.threadKey, origin.senderId, origin.conversation);
    },
    owed,
    owedRequest({ adapter, accountId, updateId }) {
      const row = get(`SELECT m.id, m.bot_id, m.text FROM channel_deliveries d JOIN messages m ON m.id = d.request_message_id
        WHERE d.adapter = ? AND d.account_id = ? AND d.update_id = ?`, adapter, accountId, updateId);
      return row ? { messageId: str(row, 'id'), botId: str(row, 'bot_id'), text: str(row, 'text') } : null;
    },
    settle,
    mayReply(requestMessageId) {
      return !!get(`SELECT 1 FROM origins WHERE message_id = ?
        AND NOT EXISTS (SELECT 1 FROM channel_withheld_replies WHERE request_message_id = origins.message_id)`, requestMessageId);
    },
    withholdRefused(kind, allowlist) {
      return kit.transaction(() => {
        const refused = owed(kind).filter((origin) => !isAllowedChannelSender(allowlist, origin));
        for (const origin of refused) {
          run(`INSERT OR IGNORE INTO channel_withheld_replies(request_message_id)
            SELECT request_message_id FROM channel_deliveries WHERE adapter = ? AND account_id = ? AND update_id = ?`,
            kind, origin.accountId, origin.updateId);
          settle(origin);
        }
        return refused.length;
      });
    },
    outbox(kind, secrets = []) {
      return {
        get(key) {
          const [adapter, accountId, idempotencyKey] = parseKey(key);
          if (adapter !== kind) return undefined;
          const row = get('SELECT state, remote_message_ids, reason FROM channel_outbox WHERE adapter = ? AND account_id = ? AND idempotency_key = ?', kind, accountId, idempotencyKey);
          if (!row) return undefined;
          const state = str(row, 'state');
          if (state === 'sending') return { state };
          if (state === 'sent') return { state, remoteMessageIds: JSON.parse(str(row, 'remote_message_ids')) as string[] };
          if (state === 'failed' || state === 'unknown') return { state, reason: str(row, 'reason') };
          throw new Error('État d’envoi inattendu');
        },
        set(key, entry: ChannelOutboxEntry) {
          const [, accountId, idempotencyKey] = parseKey(key);
          run(`INSERT INTO channel_outbox(adapter, account_id, idempotency_key, state, remote_message_ids, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(adapter, account_id, idempotency_key) DO UPDATE SET state = excluded.state, remote_message_ids = excluded.remote_message_ids,
              reason = excluded.reason, updated_at = excluded.updated_at`,
            kind, accountId, idempotencyKey, entry.state, JSON.stringify(entry.state === 'sent' ? entry.remoteMessageIds : []),
            'reason' in entry ? boundedReason(entry.reason, secrets) : '', now());
        },
        delete(key) {
          const [, accountId, idempotencyKey] = parseKey(key);
          run('DELETE FROM channel_outbox WHERE adapter = ? AND account_id = ? AND idempotency_key = ?', kind, accountId, idempotencyKey);
        },
      };
    },
    unknownCount(kind, accountId) {
      return int(get(`SELECT COUNT(*) AS n FROM channel_outbox WHERE adapter = ? AND account_id = ? AND state = 'unknown'`, kind, accountId) ?? {}, 'n');
    },
    releaseUnknown(kind, accountId) {
      const released = new Set(all(`SELECT idempotency_key FROM channel_outbox WHERE adapter = ? AND account_id = ? AND state = 'unknown'`, kind, accountId)
        .map((row) => str(row, 'idempotency_key')));
      for (const row of all('SELECT update_id FROM channel_receipts WHERE adapter = ? AND account_id = ?', kind, accountId)) {
        const updateId = str(row, 'update_id');
        if (!released.has(channelReplyKey(updateId))) continue;
        run('DELETE FROM channel_receipts WHERE adapter = ? AND account_id = ? AND update_id = ?', kind, accountId, updateId);
      }
      return run(`DELETE FROM channel_outbox WHERE adapter = ? AND account_id = ? AND state = 'unknown'`, kind, accountId);
    },
    forgetBot(botId) {
      run('UPDATE channel_settings SET bot_id = NULL WHERE bot_id = ?', botId);
    },
    designations,
    replaceDesignations(kind, accountId, senderIds) {
      const wanted = new Set(senderIds);
      kit.transaction(() => {
        const held = new Set(designations(kind, accountId));
        for (const senderId of held) {
          if (!wanted.has(senderId)) run('DELETE FROM channel_designations WHERE adapter = ? AND account_id = ? AND sender_id = ?', kind, accountId, senderId);
        }
        for (const senderId of wanted) {
          if (held.has(senderId)) continue;
          run('INSERT INTO channel_designations(adapter, account_id, sender_id, designation_id, created_at) VALUES (?, ?, ?, ?, ?)',
            kind, accountId, senderId, randomUUID(), now());
        }
      });
    },
    hasDesignation: id => get('SELECT 1 FROM channel_designations WHERE designation_id = ?', id) !== undefined,
    currentDesignationId({ adapter, accountId, senderId }) {
      const row = get('SELECT designation_id FROM channel_designations WHERE adapter = ? AND account_id = ? AND sender_id = ?', adapter, accountId, senderId);
      return row ? str(row, 'designation_id') : null;
    },
  };
}
