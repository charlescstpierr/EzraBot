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
  requestTimeoutMs,
  socketUrlAllowed,
  splitOutboundText,
  waitOrAbort,
  type ChannelAdapter,
  type ChannelAllowlist,
  type ChannelHttpResult,
  type ChannelInboundMessage,
  type ChannelMessageHandler,
  type ChannelSendResult,
  type ChannelTarget,
} from './channel-adapter.js';

export interface SlackAdapterOptions {
  accountId: string;
  appToken: string;
  botToken: string;
  allowedChannelIds: readonly string[];
  allowedUserIds: readonly string[];
  botUserId?: string;
  apiBaseUrl?: string;
  allowInsecureLoopbackForTest?: boolean;
  requestTimeoutMs?: number;
  backoffMs?: { initial: number; max: number };
  onError?: (error: ChannelRequestError, retryInMs: number) => void;
  now?: () => Date;
}

export interface SlackAdapter extends ChannelAdapter {
  readonly kind: 'slack';
  connect(onMessage: ChannelMessageHandler, signal: AbortSignal): Promise<void>;
}

const APP_TOKEN = /^xapp-[A-Za-z0-9-]{1,250}$/;
const BOT_TOKEN = /^xoxb-[A-Za-z0-9-]{1,250}$/;
const CHANNEL_ID = /^[CDG][A-Z0-9]{2,30}$/;
const TS = /^\d{1,12}\.\d{1,8}$/;
const FATAL_ERRORS = new Set(['invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired', 'missing_scope', 'not_allowed_token_type']);
const AMBIGUOUS_ERRORS = new Set(['internal_error', 'fatal_error', 'request_timeout', 'service_unavailable']);

const ApiReply = z.object({ ok: z.boolean(), error: z.string().optional(), url: z.string().optional(), ts: z.string().optional() });
const SocketEnvelope = z.object({ type: z.string(), envelope_id: z.string().max(200).optional(), payload: z.unknown().optional() });
const SlackMessage = z.object({
  event_id: z.string().max(200).optional(),
  event: z.object({
    type: z.literal('message'),
    subtype: z.string().optional(),
    bot_id: z.string().optional(),
    user: z.string().max(64),
    channel: z.string().max(64),
    text: z.string(),
    ts: z.string().max(64),
    thread_ts: z.string().max(64).optional(),
  }),
});

type SocketEnd = { hello: boolean; reason: 'aborted' | 'disconnect' | 'closed' } | { hello: boolean; reason: 'handler'; error: unknown };

export function createSlackAdapter(options: SlackAdapterOptions): SlackAdapter {
  const accountId = checkAccountId(options.accountId);
  if (!APP_TOKEN.test(options.appToken)) throw new ChannelConfigError('Le jeton d’application Slack (xapp-) est mal formé.');
  if (!BOT_TOKEN.test(options.botToken)) throw new ChannelConfigError('Le jeton de bot Slack (xoxb-) est mal formé.');
  const secrets = [options.appToken, options.botToken];
  const insecureLoopback = options.allowInsecureLoopbackForTest ?? false;
  const base = channelBaseUrl(options.apiBaseUrl ?? 'https://slack.com/api', insecureLoopback);
  const timeoutMs = requestTimeoutMs(options.requestTimeoutMs);
  const { initial, max } = options.backoffMs ?? CHANNEL_LIMITS.backoffMs;
  const allowlist: ChannelAllowlist = { chatIds: [...options.allowedChannelIds], userIds: [...options.allowedUserIds] };
  const now = options.now ?? (() => new Date());

  const post = (method: string, token: string, body: string, contentType: string, signal: AbortSignal) =>
    channelPost({ url: `${base}/${method}`, headers: { authorization: `Bearer ${token}`, 'content-type': contentType }, body, signal, timeoutMs, secrets });

  async function openSocketUrl(signal: AbortSignal): Promise<string> {
    const result = await post('apps.connections.open', options.appToken, '', 'application/x-www-form-urlencoded', signal);
    if (result.kind !== 'response') throw new ChannelRequestError(`apps.connections.open : ${result.reason}`, true);
    const reply = ApiReply.safeParse(result.json);
    if (result.status !== 200 || !reply.success || !reply.data.ok) {
      const error = reply.data?.error ?? 'réponse illisible';
      const retryable = result.status === 429 || result.status >= 500 || (result.status === 200 && !FATAL_ERRORS.has(error));
      throw new ChannelRequestError(boundedReason(`apps.connections.open HTTP ${result.status} : ${error}`, secrets), retryable, result.retryAfterMs);
    }
    if (!reply.data.url || !socketUrlAllowed(reply.data.url, insecureLoopback)) throw new ChannelRequestError('apps.connections.open : URL de socket refusée.', false);
    return reply.data.url;
  }

  function toInbound(payload: unknown, envelopeId: string): ChannelInboundMessage | null {
    const parsed = SlackMessage.safeParse(payload);
    if (!parsed.success) return null;
    const { event } = parsed.data;
    if (event.subtype !== undefined || event.bot_id !== undefined || event.user === options.botUserId) return null;
    if (!isAllowedChannelSender(allowlist, { chatId: event.channel, senderId: event.user })) return null;
    return {
      adapter: 'slack',
      accountId,
      updateId: parsed.data.event_id ?? envelopeId,
      messageId: event.ts,
      chatId: event.channel,
      threadKey: event.thread_ts ?? null,
      senderId: event.user,
      senderName: null,
      text: boundInboundText(event.text),
      receivedAt: now().toISOString(),
      untrusted: true,
    };
  }

  function runSocket(url: string, onMessage: ChannelMessageHandler, receipts: ChannelReceipts, signal: AbortSignal): Promise<SocketEnd> {
    return new Promise((resolve) => {
      const socket = new WebSocket(url);
      let hello = false;
      let ended: SocketEnd | null = null;
      let queue = Promise.resolve();
      const finish = (end: SocketEnd) => {
        if (ended) return;
        ended = end;
        signal.removeEventListener('abort', onAbort);
        socket.close(1000);
        void queue.then(() => resolve(end));
      };
      const onAbort = () => finish({ hello, reason: 'aborted' });
      signal.addEventListener('abort', onAbort, { once: true });
      socket.addEventListener('close', () => finish({ hello, reason: 'closed' }));
      socket.addEventListener('error', () => finish({ hello, reason: 'closed' }));
      socket.addEventListener('message', (event: MessageEvent) => {
        if (ended || typeof event.data !== 'string') return;
        let raw: unknown;
        try { raw = JSON.parse(event.data); } catch { return; }
        const envelope = SocketEnvelope.safeParse(raw);
        if (!envelope.success) return;
        const { type, envelope_id: envelopeId, payload } = envelope.data;
        if (envelopeId !== undefined) socket.send(JSON.stringify({ envelope_id: envelopeId }));
        if (type === 'hello') hello = true;
        if (type === 'disconnect') return finish({ hello, reason: 'disconnect' });
        if (type !== 'events_api' || envelopeId === undefined) return;
        const item = toInbound(payload, envelopeId);
        if (!item || receipts.has(item)) return;
        queue = queue.then(async () => {
          if (ended || receipts.has(item)) return;
          try {
            await onMessage(item);
            receipts.remember(item);
          } catch (error) {
            finish({ hello, reason: 'handler', error });
          }
        });
      });
    });
  }

  async function connect(onMessage: ChannelMessageHandler, signal: AbortSignal): Promise<void> {
    const receipts = new ChannelReceipts();
    let delay = initial;
    const backOff = async (error: ChannelRequestError) => {
      const wait = error.retryAfterMs ?? delay;
      options.onError?.(error, wait);
      await waitOrAbort(wait, signal);
      delay = nextBackoff(delay, max);
    };
    while (!signal.aborted) {
      let url: string;
      try {
        url = await openSocketUrl(signal);
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof ChannelRequestError) || !error.retryable) throw error;
        await backOff(error);
        continue;
      }
      const end = await runSocket(url, onMessage, receipts, signal);
      if (end.reason === 'handler') throw end.error;
      if (end.hello) delay = initial;
      if (end.reason === 'closed' && !signal.aborted) await backOff(new ChannelRequestError('Socket Mode : connexion fermée.', true));
    }
  }

  async function send(target: ChannelTarget, text: string, idempotencyKey: string, signal: AbortSignal): Promise<ChannelSendResult> {
    const threadTs = target.threadKey ?? target.replyToMessageId;
    const invalid = checkIdempotencyKey(idempotencyKey)
      ?? (CHANNEL_ID.test(target.chatId) ? null : 'salon Slack invalide')
      ?? (threadTs === null || TS.test(threadTs) ? null : 'fil Slack invalide');
    if (invalid) return { ok: false, outcome: 'failed', reason: invalid };
    const chunks = splitOutboundText(text, CHANNEL_LIMITS.slackChunkChars).filter((chunk) => chunk.trim().length > 0);
    if (chunks.length === 0) return { ok: false, outcome: 'failed', reason: 'texte vide' };
    const remoteMessageIds: string[] = [];
    for (const chunk of chunks) {
      const body = JSON.stringify({ channel: target.chatId, text: chunk, ...(threadTs === null ? {} : { thread_ts: threadTs }) });
      const sent = postedTs(await post('chat.postMessage', options.botToken, body, 'application/json; charset=utf-8', signal));
      if ('reason' in sent) {
        const partial = remoteMessageIds.length > 0;
        return {
          ok: false,
          outcome: partial ? 'unknown' : sent.outcome,
          reason: boundedReason(partial ? `${remoteMessageIds.length}/${chunks.length} morceaux envoyés, puis ${sent.reason}` : sent.reason, secrets),
        };
      }
      remoteMessageIds.push(sent.ts);
    }
    return { ok: true, remoteMessageIds };
  }

  function postedTs(result: ChannelHttpResult): { ts: string } | { outcome: 'failed' | 'unknown'; reason: string } {
    if (result.kind === 'not-sent') return { outcome: 'failed', reason: result.reason };
    if (result.kind === 'lost') return { outcome: 'unknown', reason: result.reason };
    const reply = ApiReply.safeParse(result.json);
    const error = reply.data?.error ?? 'réponse illisible';
    if (result.status >= 400 && result.status < 500) return { outcome: 'failed', reason: `HTTP ${result.status} : ${error}` };
    if (result.status === 200 && reply.success && !reply.data.ok && !AMBIGUOUS_ERRORS.has(error)) return { outcome: 'failed', reason: `Slack : ${error}` };
    if (result.status === 200 && reply.data?.ok && reply.data.ts) return { ts: reply.data.ts };
    return { outcome: 'unknown', reason: `HTTP ${result.status} : ${error}` };
  }

  return { kind: 'slack', accountId, connect, send };
}
