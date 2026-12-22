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
  identifyWithRetry,
  isAllowedChannelSender,
  nextBackoff,
  redactError,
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
  /** When given, an event that carries `authorizations` is handed over only if one of them names this installation. */
  installation?: SlackInstallation;
  receiptOwner?: 'adapter' | 'runtime';
}

/**
 * The installation the bot token belongs to, from `auth.test`: a workspace, possibly in an organization, or a whole
 * organization when `is_enterprise_install` is true. `userId` is the bot user.
 */
export type SlackInstallation =
  | { scope: 'workspace'; teamId: string; enterpriseId: string | null; userId: string }
  | { scope: 'enterprise'; enterpriseId: string; userId: string };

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
const SLACK_ID = /^[A-Z][A-Z0-9]{1,40}$/;

const ApiReply = z.object({ ok: z.boolean(), error: z.string().optional(), url: z.string().optional(), ts: z.string().optional() });
const SlackId = z.string().regex(SLACK_ID).nullish();
const AuthTest = z.object({
  ok: z.literal(true), team_id: SlackId, enterprise_id: SlackId, user_id: SlackId, is_enterprise_install: z.boolean().optional(),
});
const Authorization = z.object({
  enterprise_id: z.string().nullish(), team_id: z.string().nullish(), user_id: z.string().nullish(), is_enterprise_install: z.boolean().nullish(),
});
const SocketEnvelope = z.object({ type: z.string(), envelope_id: z.string().max(200).optional(), payload: z.unknown().optional() });
const SlackMessage = z.object({
  event_id: z.string().max(200).optional(),
  context_team_id: SlackId,
  context_enterprise_id: SlackId,
  authorizations: z.array(Authorization).max(20).optional(),
  event: z.object({
    type: z.literal('message'),
    subtype: z.string().optional(),
    bot_id: z.string().optional(),
    user: z.string().max(64),
    channel: z.string().max(64),
    channel_type: z.unknown().optional(),
    text: z.string(),
    ts: z.string().max(64),
    thread_ts: z.string().max(64).optional(),
  }),
});

type SocketEnd = { hello: boolean; reason: 'stopped' | 'disconnect' | 'closed' };

type TcpSocket = { destroy(): void };
type UpgradeHandler = {
  onUpgrade?: (status: number, headers: unknown, socket: TcpSocket) => void;
  onRequestUpgrade?: (controller: unknown, status: number, headers: unknown, socket: TcpSocket) => void;
};
type Dispatcher = { dispatch(options: unknown, handler: UpgradeHandler): boolean };

/**
 * Node's WebSocket waits forever for the peer's close frame and exposes no way to drop the connection.
 * Routing the upgrade through the global undici dispatcher hands us the TCP socket, so `terminate` can destroy it.
 */
function openWebSocket(url: string): { socket: WebSocket; terminate: () => void } {
  let tcp: TcpSocket | null = null;
  const global = (globalThis as Record<symbol, unknown>)[Symbol.for('undici.globalDispatcher.1')] as Dispatcher | undefined;
  const dispatcher: Dispatcher | undefined = global && {
    dispatch: (dispatchOptions, handler) => global.dispatch(dispatchOptions, new Proxy(handler, {
      get(target, key) {
        if (key === 'onUpgrade' && target.onUpgrade) {
          const onUpgrade = target.onUpgrade.bind(target);
          return (status: number, headers: unknown, socket: TcpSocket) => { tcp = socket; onUpgrade(status, headers, socket); };
        }
        if (key === 'onRequestUpgrade' && target.onRequestUpgrade) {
          const onRequestUpgrade = target.onRequestUpgrade.bind(target);
          return (controller: unknown, status: number, headers: unknown, socket: TcpSocket) => { tcp = socket; onRequestUpgrade(controller, status, headers, socket); };
        }
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    })),
  };
  const socket = new WebSocket(url, (dispatcher ? { dispatcher } : undefined) as unknown as string[] | undefined);
  return { socket, terminate: () => tcp?.destroy() };
}

export type SlackConnection = Pick<SlackAdapterOptions, 'appToken' | 'botToken' | 'apiBaseUrl' | 'allowInsecureLoopbackForTest' | 'requestTimeoutMs'>;

function slackApi(options: SlackConnection) {
  if (!APP_TOKEN.test(options.appToken)) throw new ChannelConfigError('Le jeton d’application Slack (xapp-) est mal formé.');
  if (!BOT_TOKEN.test(options.botToken)) throw new ChannelConfigError('Le jeton de bot Slack (xoxb-) est mal formé.');
  const secrets = [options.appToken, options.botToken];
  const insecureLoopback = options.allowInsecureLoopbackForTest ?? false;
  const base = channelBaseUrl(options.apiBaseUrl ?? 'https://slack.com/api', insecureLoopback);
  const timeoutMs = requestTimeoutMs(options.requestTimeoutMs);
  const post = (method: string, token: string, body: string, contentType: string, signal: AbortSignal, canSendNextPart?: () => boolean) => channelPost({
    url: `${base}/${method}`, headers: { authorization: `Bearer ${token}`, 'content-type': contentType }, body, signal, timeoutMs, secrets, canSendNextPart,
  });
  return { secrets, insecureLoopback, post };
}

/**
 * Asks `auth.test`, with the bot token, which installation and bot user the token posts as, as `identifyWithRetry`
 * does. The account is the workspace, or the organization of an org-wide install, and the bot user: a new token of the
 * same installation keeps it. Without `user_id`, or without the identifier of its scope, the channel opens no socket.
 */
export function createSlackIdentity(options: SlackConnection & {
  backoffMs?: { initial: number; max: number };
  onError?: (error: ChannelRequestError, retryInMs: number) => void;
}): (signal: AbortSignal) => Promise<{ accountId: string; installation: SlackInstallation } | null> {
  const api = slackApi(options);

  async function authTest(signal: AbortSignal) {
    const result = await api.post('auth.test', options.botToken, '', 'application/x-www-form-urlencoded', signal);
    if (result.kind !== 'response') throw new ChannelRequestError(`auth.test : ${result.reason}`, true);
    const error = ApiReply.safeParse(result.json).data?.error;
    const reason = (fallback: string) => boundedReason(`auth.test HTTP ${result.status} : ${error ?? fallback}`, api.secrets);
    if (result.status === 429 || result.status >= 500 || (error !== undefined && (AMBIGUOUS_ERRORS.has(error) || error === 'ratelimited'))) {
      throw new ChannelRequestError(reason('réponse illisible'), true, result.retryAfterMs);
    }
    const me = AuthTest.safeParse(result.json).data;
    if (result.status !== 200 || !me) throw new ChannelRequestError(reason('identité de l’installation illisible'), false);
    const installation = installationOf(me, (missing) => { throw new ChannelRequestError(reason(missing), false); });
    const scope = installation.scope === 'enterprise' ? installation.enterpriseId : installation.teamId;
    return { accountId: `${scope}:${installation.userId}`, installation };
  }

  return (signal) => identifyWithRetry(authTest, signal, { secrets: api.secrets, backoffMs: options.backoffMs, onError: options.onError });
}

export function createSlackAdapter(options: SlackAdapterOptions): SlackAdapter {
  const accountId = checkAccountId(options.accountId);
  const { secrets, insecureLoopback, post } = slackApi(options);
  const { initial, max } = options.backoffMs ?? CHANNEL_LIMITS.backoffMs;
  const allowlist: ChannelAllowlist = { chatIds: [...options.allowedChannelIds], userIds: [...options.allowedUserIds] };
  const now = options.now ?? (() => new Date());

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
    const own = options.installation;
    if (own && (event.user === own.userId || !matchesInstallation(parsed.data, own))) return null;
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
      conversation: event.channel_type === 'im' && event.channel.startsWith('D') ? 'direct' : 'room',
      untrusted: true,
    };
  }

  /** Resolves once the socket is closed, or `socketCloseTimeoutMs` after asking it to close. Never waits for `onMessage`. */
  function runSocket(url: string, enqueue: (item: ChannelInboundMessage) => void, stop: AbortSignal): Promise<SocketEnd> {
    return new Promise((resolve) => {
      const { socket, terminate } = openWebSocket(url);
      let hello = false;
      let ended: SocketEnd | null = null;
      let timer: NodeJS.Timeout | undefined;
      const settle = () => {
        clearTimeout(timer);
        stop.removeEventListener('abort', onStop);
        resolve(ended ?? { hello, reason: 'closed' });
      };
      const finish = (reason: SocketEnd['reason']) => {
        if (ended) return;
        ended = { hello, reason };
        if (socket.readyState === WebSocket.CLOSED) return settle();
        socket.close(1000);
        timer = setTimeout(() => {
          terminate();
          settle();
        }, CHANNEL_LIMITS.socketCloseTimeoutMs);
      };
      const onStop = () => finish('stopped');
      if (stop.aborted) onStop();
      else stop.addEventListener('abort', onStop, { once: true });
      socket.addEventListener('close', () => {
        finish('closed');
        settle();
      });
      socket.addEventListener('error', () => finish('closed'));
      socket.addEventListener('message', (event: MessageEvent) => {
        if (ended || typeof event.data !== 'string') return;
        let raw: unknown;
        try { raw = JSON.parse(event.data); } catch { return; }
        const envelope = SocketEnvelope.safeParse(raw);
        if (!envelope.success) return;
        const { type, envelope_id: envelopeId, payload } = envelope.data;
        if (type === 'events_api' && envelopeId !== undefined) {
          const item = toInbound(payload, envelopeId);
          if (item) enqueue(item);
        }
        if (envelopeId !== undefined) socket.send(JSON.stringify({ envelope_id: envelopeId }));
        if (type === 'hello') hello = true;
        if (type === 'disconnect') finish('disconnect');
      });
    });
  }

  /**
   * One serial queue outlives every socket, so an event acked on one connection is still handed over after a reconnect.
   * On abort the queue gets `socketCloseTimeoutMs` to drain. A handler failure stops the queue and rejects `connect`.
   */
  async function connect(onMessage: ChannelMessageHandler, signal: AbortSignal): Promise<void> {
    const receipts = options.receiptOwner === 'runtime' ? null : new ChannelReceipts();
    const failed = new AbortController();
    const stop = AbortSignal.any([signal, failed.signal]);
    let handlerError: unknown;
    let closed = false;
    let queue = Promise.resolve();
    const enqueue = (item: ChannelInboundMessage) => {
      if (receipts?.has(item)) return;
      queue = queue.then(async () => {
        if (closed || failed.signal.aborted || receipts?.has(item)) return;
        try {
          await onMessage(item);
          receipts?.remember(item);
        } catch (error) {
          handlerError = error;
          failed.abort();
        }
      });
    };
    try {
      await reconnectUntilStopped(enqueue, stop);
      if (!failed.signal.aborted) await settleWithin(queue, CHANNEL_LIMITS.socketCloseTimeoutMs);
    } catch (error) {
      throw redactError(error, secrets);
    } finally {
      closed = true;
    }
    if (failed.signal.aborted) throw redactError(handlerError, secrets);
  }

  async function reconnectUntilStopped(enqueue: (item: ChannelInboundMessage) => void, stop: AbortSignal): Promise<void> {
    let delay = initial;
    const backOff = async (error: ChannelRequestError) => {
      const wait = error.retryAfterMs ?? delay;
      options.onError?.(error, wait);
      await waitOrAbort(wait, stop);
      delay = nextBackoff(delay, max);
    };
    while (!stop.aborted) {
      let url: string;
      try {
        url = await openSocketUrl(stop);
      } catch (error) {
        if (stop.aborted) return;
        if (!(error instanceof ChannelRequestError) || !error.retryable) throw error;
        await backOff(error);
        continue;
      }
      const end = await runSocket(url, enqueue, stop);
      if (end.hello) delay = initial;
      if (end.reason === 'closed' && !stop.aborted) await backOff(new ChannelRequestError('Socket Mode : connexion fermée.', true));
    }
  }

  async function send(
    target: ChannelTarget, text: string, idempotencyKey: string, signal: AbortSignal, canSendNextPart?: () => boolean,
  ): Promise<ChannelSendResult> {
    try {
      return await sendChunks(target, text, idempotencyKey, signal, canSendNextPart);
    } catch (error) {
      throw redactError(error, secrets);
    }
  }

  async function sendChunks(
    target: ChannelTarget, text: string, idempotencyKey: string, signal: AbortSignal, canSendNextPart?: () => boolean,
  ): Promise<ChannelSendResult> {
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
      const sent = postedTs(await post('chat.postMessage', options.botToken, body, 'application/json; charset=utf-8', signal, canSendNextPart));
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

function installationOf(me: z.infer<typeof AuthTest>, refuse: (missing: string) => never): SlackInstallation {
  if (!me.user_id) return refuse('user_id absent, le bot n’est pas identifié');
  if (me.is_enterprise_install) {
    if (!me.enterprise_id) return refuse('enterprise_id absent pour une installation d’organisation');
    return { scope: 'enterprise', enterpriseId: me.enterprise_id, userId: me.user_id };
  }
  if (!me.team_id) return refuse('team_id absent pour une installation d’espace');
  return { scope: 'workspace', teamId: me.team_id, enterpriseId: me.enterprise_id ?? null, userId: me.user_id };
}

function matchesInstallation(message: z.infer<typeof SlackMessage>, own: SlackInstallation): boolean {
  const { authorizations, context_team_id, context_enterprise_id } = message;
  if (own.scope === 'enterprise' && context_enterprise_id === null && authorizations === undefined) return false;
  if (context_enterprise_id != null && context_enterprise_id !== own.enterpriseId) return false;
  if (own.scope === 'workspace' && context_team_id != null && context_team_id !== own.teamId) return false;
  return authorizations === undefined || authorizations.some(claim => namesInstallation(claim, own));
}

function namesInstallation(claim: z.infer<typeof Authorization>, own: SlackInstallation): boolean {
  if (claim.is_enterprise_install != null && claim.is_enterprise_install !== (own.scope === 'enterprise')) return false;
  if (claim.user_id != null && claim.user_id !== own.userId) return false;
  if (own.scope === 'enterprise') return claim.enterprise_id === own.enterpriseId;
  return claim.team_id === own.teamId && (claim.enterprise_id == null || claim.enterprise_id === own.enterpriseId);
}

function settleWithin(work: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]).finally(() => clearTimeout(timer));
}
