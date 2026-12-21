import { z } from 'zod';
import {
  CHANNEL_LIMITS,
  ChannelConfigError,
  ChannelReceipts,
  ChannelRequestError,
  boundInboundText,
  boundedReason,
  channelBaseUrl,
  channelPost,
  checkAccountId,
  checkIdempotencyKey,
  isAllowedChannelSender,
  nextBackoff,
  redactError,
  requestTimeoutMs,
  splitOutboundText,
  waitOrAbort,
  type ChannelAdapter,
  type ChannelAllowlist,
  type ChannelHttpResult,
  type ChannelInboundMessage,
  type ChannelMessageHandler,
  type ChannelPollResult,
  type ChannelSendResult,
  type ChannelTarget,
} from './channel-adapter.js';

export interface TelegramAdapterOptions {
  accountId: string;
  botToken: string;
  allowedChatIds: readonly string[];
  allowedUserIds: readonly string[];
  apiBaseUrl?: string;
  allowInsecureLoopbackForTest?: boolean;
  pollTimeoutSeconds?: number;
  requestTimeoutMs?: number;
  now?: () => Date;
}

export interface TelegramAdapter extends ChannelAdapter {
  readonly kind: 'telegram';
  poll(cursor: string | null, signal: AbortSignal): Promise<ChannelPollResult>;
}

const TOKEN = /^\d{1,20}:[A-Za-z0-9_-]{1,200}$/;
const CHAT_TARGET = /^(-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/;
const MESSAGE_ID = /^\d{1,20}$/;

const UpdateId = z.object({ update_id: z.number().int().nonnegative() });
const TextMessage = z.object({
  message: z.object({
    message_id: z.number().int(),
    message_thread_id: z.number().int().optional(),
    from: z.object({ id: z.number().int(), is_bot: z.boolean(), first_name: z.string().optional(), username: z.string().optional() }),
    chat: z.object({ id: z.number().int() }),
    text: z.string(),
  }),
});
const Envelope = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  description: z.string().optional(),
  parameters: z.object({ retry_after: z.number().positive().optional() }).optional(),
});
const Sent = z.object({ ok: z.literal(true), result: z.object({ message_id: z.number().int() }) });
const Me = z.object({ ok: z.literal(true), result: z.object({ id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), is_bot: z.literal(true) }) });

/** What reaches one bot's API, whatever its account. */
export type TelegramConnection = Pick<TelegramAdapterOptions, 'botToken' | 'apiBaseUrl' | 'allowInsecureLoopbackForTest' | 'requestTimeoutMs'>;

/** Refuses a malformed token or URL at once, with a message that never quotes them. */
function telegramApi(options: TelegramConnection) {
  if (!TOKEN.test(options.botToken)) throw new ChannelConfigError('Le jeton du bot Telegram est mal formé.');
  const secrets = [options.botToken];
  const base = `${channelBaseUrl(options.apiBaseUrl ?? 'https://api.telegram.org', options.allowInsecureLoopbackForTest ?? false)}/bot${options.botToken}`;
  const timeoutMs = requestTimeoutMs(options.requestTimeoutMs);

  const post = (method: string, body: unknown, signal: AbortSignal, timeout = timeoutMs) =>
    channelPost({ url: `${base}/${method}`, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal, timeoutMs: timeout, secrets });

  const describe = (json: unknown) => {
    const parsed = Envelope.safeParse(json);
    return parsed.success && parsed.data.description ? `Telegram : ${parsed.data.description}` : 'réponse Telegram illisible';
  };

  /** A non-200 answer: 409, 429 and 5xx are retried, honoring `retry_after`. */
  const refused = (method: string, result: Extract<ChannelHttpResult, { kind: 'response' }>) => {
    const retryable = result.status === 409 || result.status === 429 || result.status >= 500;
    const bodyRetry = Envelope.safeParse(result.json).data?.parameters?.retry_after;
    const retryAfterMs = bodyRetry === undefined ? result.retryAfterMs : Math.min(bodyRetry * 1000, CHANNEL_LIMITS.maxRetryAfterMs);
    return new ChannelRequestError(boundedReason(`${method} HTTP ${result.status} : ${describe(result.json)}`, secrets), retryable, retryAfterMs);
  };

  return { secrets, timeoutMs, post, describe, refused };
}

/**
 * Asks `getMe` which bot the token opens. Its id keys the cursor, the receipts and the replies: a new token of the same bot
 * keeps them, another bot starts clean. The token's prefix proves nothing. A transient failure is retried with backoff; a
 * refusal or an identity it cannot read rejects. Resolves null when `signal` aborts first.
 */
export function createTelegramIdentity(options: TelegramConnection & {
  backoffMs?: { initial: number; max: number };
  onError?: (error: ChannelRequestError, retryInMs: number) => void;
}): (signal: AbortSignal) => Promise<string | null> {
  const api = telegramApi(options);
  const { initial, max } = options.backoffMs ?? CHANNEL_LIMITS.backoffMs;

  async function getMe(signal: AbortSignal): Promise<string> {
    const result = await api.post('getMe', {}, signal);
    if (result.kind !== 'response') throw new ChannelRequestError(`getMe : ${result.reason}`, true);
    if (result.status !== 200) throw api.refused('getMe', result);
    const me = Me.safeParse(result.json);
    if (!me.success) throw new ChannelRequestError('getMe : identité du bot illisible.', false);
    return String(me.data.result.id);
  }

  return async (signal) => {
    let delay = initial;
    while (!signal.aborted) {
      try {
        return await getMe(signal);
      } catch (raw) {
        if (signal.aborted) break;
        const error = redactError(raw, api.secrets);
        if (!(error instanceof ChannelRequestError) || !error.retryable) throw error;
        const wait = error.retryAfterMs ?? delay;
        options.onError?.(error, wait);
        await waitOrAbort(wait, signal);
        delay = nextBackoff(delay, max);
      }
    }
    return null;
  };
}

export function createTelegramAdapter(options: TelegramAdapterOptions): TelegramAdapter {
  const accountId = checkAccountId(options.accountId);
  const { secrets, timeoutMs, post, describe, refused } = telegramApi(options);
  const { min, max, default: fallback } = CHANNEL_LIMITS.pollTimeoutSeconds;
  const pollTimeout = options.pollTimeoutSeconds ?? fallback;
  if (!Number.isInteger(pollTimeout) || pollTimeout < min || pollTimeout > max) throw new ChannelConfigError(`pollTimeoutSeconds doit aller de ${min} à ${max}.`);
  const allowlist: ChannelAllowlist = { chatIds: [...options.allowedChatIds], userIds: [...options.allowedUserIds] };
  const now = options.now ?? (() => new Date());

  function toInbound(update: unknown, updateId: number): ChannelInboundMessage | null {
    const parsed = TextMessage.safeParse(update);
    if (!parsed.success || parsed.data.message.from.is_bot) return null;
    const { message } = parsed.data;
    const chatId = String(message.chat.id);
    const senderId = String(message.from.id);
    if (!isAllowedChannelSender(allowlist, { chatId, senderId })) return null;
    return {
      adapter: 'telegram',
      accountId,
      updateId: String(updateId),
      messageId: String(message.message_id),
      chatId,
      threadKey: message.message_thread_id === undefined ? null : String(message.message_thread_id),
      senderId,
      senderName: message.from.username ?? message.from.first_name ?? null,
      text: boundInboundText(message.text),
      receivedAt: now().toISOString(),
      untrusted: true,
    };
  }

  async function poll(cursor: string | null, signal: AbortSignal): Promise<ChannelPollResult> {
    try {
      return await pollOnce(cursor, signal);
    } catch (error) {
      throw redactError(error, secrets);
    }
  }

  async function pollOnce(cursor: string | null, signal: AbortSignal): Promise<ChannelPollResult> {
    if (cursor !== null && !/^\d{1,20}$/.test(cursor)) throw new ChannelRequestError('Curseur Telegram invalide.', false);
    const body = { ...(cursor === null ? {} : { offset: Number(cursor) }), timeout: pollTimeout, allowed_updates: ['message'] };
    const result = await post('getUpdates', body, signal, pollTimeout * 1000 + timeoutMs);
    if (result.kind !== 'response') throw new ChannelRequestError(`getUpdates : ${result.reason}`, true);
    if (result.status !== 200) throw refused('getUpdates', result);
    const envelope = Envelope.safeParse(result.json);
    if (!envelope.success || !envelope.data.ok || !Array.isArray(envelope.data.result)) throw new ChannelRequestError('getUpdates : réponse illisible.', true);
    let maxUpdateId = -1;
    const items: ChannelInboundMessage[] = [];
    for (const update of envelope.data.result) {
      const id = UpdateId.safeParse(update);
      if (!id.success) continue;
      maxUpdateId = Math.max(maxUpdateId, id.data.update_id);
      const item = toInbound(update, id.data.update_id);
      if (item) items.push(item);
    }
    return { items, nextCursor: maxUpdateId < 0 ? cursor : String(maxUpdateId + 1) };
  }

  async function send(target: ChannelTarget, text: string, idempotencyKey: string, signal: AbortSignal): Promise<ChannelSendResult> {
    try {
      return await sendChunks(target, text, idempotencyKey, signal);
    } catch (error) {
      throw redactError(error, secrets);
    }
  }

  async function sendChunks(target: ChannelTarget, text: string, idempotencyKey: string, signal: AbortSignal): Promise<ChannelSendResult> {
    const invalid = checkIdempotencyKey(idempotencyKey)
      ?? (CHAT_TARGET.test(target.chatId) ? null : 'salon Telegram invalide')
      ?? (target.threadKey === null || MESSAGE_ID.test(target.threadKey) ? null : 'fil Telegram invalide')
      ?? (target.replyToMessageId === null || MESSAGE_ID.test(target.replyToMessageId) ? null : 'message de réponse Telegram invalide');
    if (invalid) return { ok: false, outcome: 'failed', reason: invalid };
    const chunks = splitOutboundText(text, CHANNEL_LIMITS.telegramChunkChars).filter((chunk) => chunk.trim().length > 0);
    if (chunks.length === 0) return { ok: false, outcome: 'failed', reason: 'texte vide' };
    const remoteMessageIds: string[] = [];
    for (const [index, chunk] of chunks.entries()) {
      const body = {
        chat_id: target.chatId,
        text: chunk,
        ...(target.threadKey === null ? {} : { message_thread_id: Number(target.threadKey) }),
        ...(index === 0 && target.replyToMessageId !== null ? { reply_to_message_id: Number(target.replyToMessageId) } : {}),
      };
      const sent = sentMessageId(await post('sendMessage', body, signal, timeoutMs));
      if ('reason' in sent) {
        const partial = remoteMessageIds.length > 0;
        return {
          ok: false,
          outcome: partial ? 'unknown' : sent.outcome,
          reason: boundedReason(partial ? `${remoteMessageIds.length}/${chunks.length} morceaux envoyés, puis ${sent.reason}` : sent.reason, secrets),
        };
      }
      remoteMessageIds.push(sent.id);
    }
    return { ok: true, remoteMessageIds };
  }

  function sentMessageId(result: ChannelHttpResult): { id: string } | { outcome: 'failed' | 'unknown'; reason: string } {
    if (result.kind === 'not-sent') return { outcome: 'failed', reason: result.reason };
    if (result.kind === 'lost') return { outcome: 'unknown', reason: result.reason };
    if (result.status >= 400 && result.status < 500) return { outcome: 'failed', reason: `HTTP ${result.status} : ${describe(result.json)}` };
    const parsed = Sent.safeParse(result.json);
    if (result.status === 200 && parsed.success) return { id: String(parsed.data.result.message_id) };
    return { outcome: 'unknown', reason: `HTTP ${result.status} : ${describe(result.json)}` };
  }

  return { kind: 'telegram', accountId, poll, send };
}

export interface PollingLoopOptions {
  adapter: Pick<TelegramAdapter, 'poll'>;
  /** Read before each poll, so a cursor the ledger drops stops being sent without a restart. */
  cursor: () => string | null;
  onMessage: ChannelMessageHandler;
  saveCursor: (cursor: string) => void | Promise<void>;
  signal: AbortSignal;
  backoffMs?: { initial: number; max: number };
  onError?: (error: ChannelRequestError, retryInMs: number) => void;
}

/**
 * Long-polls until `signal` aborts. Each batch is handed over, then its cursor is saved, before the next poll.
 * A crash between the two replays the batch, so `onMessage` must be idempotent on the receipt key.
 * A non-retryable error (bad token, invalid cursor) rejects the loop.
 */
export async function runTelegramPollingLoop(options: PollingLoopOptions): Promise<void> {
  const { initial, max } = options.backoffMs ?? CHANNEL_LIMITS.backoffMs;
  const receipts = new ChannelReceipts();
  let delay = initial;
  while (!options.signal.aborted) {
    try {
      const cursor = options.cursor();
      const { items, nextCursor } = await options.adapter.poll(cursor, options.signal);
      for (const item of items) {
        if (receipts.has(item)) continue;
        await options.onMessage(item);
        receipts.remember(item);
      }
      if (nextCursor !== null && nextCursor !== cursor) await options.saveCursor(nextCursor);
      delay = initial;
    } catch (error) {
      if (options.signal.aborted) return;
      if (!(error instanceof ChannelRequestError) || !error.retryable) throw error;
      const wait = error.retryAfterMs ?? delay;
      options.onError?.(error, wait);
      await waitOrAbort(wait, options.signal);
      delay = nextBackoff(delay, max);
    }
  }
}
