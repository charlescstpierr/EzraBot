import { isIP } from 'node:net';

export type ChannelKind = 'telegram' | 'slack';

export const CHANNEL_LIMITS = {
  maxInboundChars: 8_000,
  maxResponseBytes: 1024 * 1024,
  maxReasonChars: 300,
  maxIdempotencyKeyChars: 200,
  telegramChunkChars: 4096,
  slackChunkChars: 3900,
  pollTimeoutSeconds: { min: 0, max: 50, default: 25 },
  requestTimeoutMs: { min: 100, max: 120_000, default: 15_000 },
  backoffMs: { initial: 1_000, max: 60_000 },
  /** Ceiling on a server-given `retry_after` / `Retry-After`. Below it the server's value is honored exactly. */
  maxRetryAfterMs: 3_600_000,
  socketCloseTimeoutMs: 1_000,
  receiptMemory: 10_000,
  /**
   * Telegram keeps an update 24 h, and after a week without updates numbers the next one at random. A cursor unchanged
   * that long confirms nothing still pending and could confirm a renumbered update, so it is no longer sent.
   */
  cursorMaxAgeMs: 24 * 3_600_000,
} as const;

export const TRUNCATION_MARKER = '\n[… message tronqué]';

export interface ChannelInboundMessage {
  adapter: ChannelKind;
  accountId: string;
  updateId: string;
  messageId: string;
  chatId: string;
  threadKey: string | null;
  senderId: string;
  senderName: string | null;
  text: string;
  receivedAt: string;
  /** `direct` only for a chat the platform marks private with its own sender. Any other, odd or absent kind is a `room`. */
  conversation: 'direct' | 'room';
  untrusted: true;
}

export type ChannelOrigin = Omit<ChannelInboundMessage, 'senderName' | 'text' | 'receivedAt' | 'untrusted'>;

export interface ChannelPollResult {
  items: ChannelInboundMessage[];
  nextCursor: string | null;
}

/** `failed`: nothing reached the platform, a retry is safe. `unknown`: something may have been posted, only an operator may retry. */
export type ChannelSendResult =
  | { ok: true; remoteMessageIds: string[] }
  | { ok: false; outcome: 'failed' | 'unknown'; reason: string };

export type ChannelReply = (text: string, canSendNextPart?: () => boolean) => Promise<ChannelSendResult>;

export interface ChannelTarget {
  chatId: string;
  threadKey: string | null;
  replyToMessageId: string | null;
}

export type ChannelMessageHandler = (message: ChannelInboundMessage) => void | Promise<void>;

export interface ChannelAdapter {
  readonly kind: ChannelKind;
  readonly accountId: string;
  poll?(cursor: string | null, signal: AbortSignal): Promise<ChannelPollResult>;
  connect?(onMessage: ChannelMessageHandler, signal: AbortSignal): Promise<void>;
  send(target: ChannelTarget, text: string, idempotencyKey: string, signal: AbortSignal, canSendNextPart?: () => boolean): Promise<ChannelSendResult>;
}

export interface ChannelAllowlist {
  chatIds: readonly string[];
  userIds: readonly string[];
}

export class ChannelConfigError extends Error {
  override readonly name = 'ChannelConfigError';
}

export class ChannelRequestError extends Error {
  override readonly name = 'ChannelRequestError';
  constructor(message: string, readonly retryable: boolean, readonly retryAfterMs: number | null = null) {
    super(message);
  }
}

/** Each non-empty list is a constraint the message must meet. Two empty lists refuse everything. */
export function isAllowedChannelSender(allowlist: ChannelAllowlist, sender: { chatId: string; senderId: string }): boolean {
  if (allowlist.chatIds.length === 0 && allowlist.userIds.length === 0) return false;
  if (allowlist.chatIds.length > 0 && !allowlist.chatIds.includes(sender.chatId)) return false;
  if (allowlist.userIds.length > 0 && !allowlist.userIds.includes(sender.senderId)) return false;
  return true;
}

function cutIndex(text: string, end: number): number {
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

export function inboundPrefix(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, cutIndex(text, maxChars));
}

export function boundInboundText(text: string, maxChars: number = CHANNEL_LIMITS.maxInboundChars): string {
  if (text.length <= maxChars) return text;
  return inboundPrefix(text, maxChars - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
}

/** Chunks of at most `maxChars` whose concatenation is exactly `text`, cut after a newline, else a space, else anywhere. */
export function splitOutboundText(text: string, maxChars: number): string[] {
  if (!Number.isInteger(maxChars) || maxChars < 2) throw new RangeError('maxChars doit être un entier supérieur à 1.');
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    const newline = window.lastIndexOf('\n');
    const space = window.lastIndexOf(' ');
    const end = newline > 0 ? newline + 1 : space > 0 ? space + 1 : cutIndex(rest, maxChars);
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The secret, raw or percent-encoded with hex digits in either case. */
function secretPattern(secret: string): string {
  const encoded = encodeURIComponent(secret).split(/(%[0-9A-F]{2})/).map((part) =>
    /^%[0-9A-F]{2}$/.test(part) ? `%${[...part.slice(1)].map((c) => (/[A-F]/.test(c) ? `[${c}${c.toLowerCase()}]` : c)).join('')}` : escapeRegExp(part));
  return `${escapeRegExp(secret)}|${encoded.join('')}`;
}

export function redactSecret(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) out = out.replace(new RegExp(secretPattern(secret), 'g'), '[secret]');
  }
  return out;
}

/** A copy of `error` whose name, message, stack and `cause` chain are redacted. Causes deeper than 4 levels are dropped. */
export function redactError(error: unknown, secrets: readonly string[], depth = 0): Error {
  const source = error instanceof Error ? error : new Error(String(error));
  const message = redactSecret(source.message, secrets);
  const copy = source instanceof ChannelRequestError ? new ChannelRequestError(message, source.retryable, source.retryAfterMs) : new Error(message);
  if (!(copy instanceof ChannelRequestError)) copy.name = redactSecret(source.name, secrets);
  copy.stack = redactSecret(source.stack ?? `${copy.name}: ${message}`, secrets);
  if (source.cause !== undefined && depth < 4) copy.cause = redactError(source.cause, secrets, depth + 1);
  return copy;
}

const isLoopbackLiteral = (host: string) => host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));

/** An API base without a trailing slash. HTTPS only, unless the test flag allows plain HTTP on a loopback literal. */
export function channelBaseUrl(raw: string, allowInsecureLoopbackForTest: boolean): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ChannelConfigError('apiBaseUrl n’est pas une URL valide.'); }
  if (url.username || url.password || url.search || url.hash) throw new ChannelConfigError('apiBaseUrl ne doit contenir ni identifiants, ni requête, ni fragment.');
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  const insecureAllowed = allowInsecureLoopbackForTest && isLoopbackLiteral(host) && url.protocol === 'http:';
  if (url.protocol !== 'https:' && !insecureAllowed) throw new ChannelConfigError('apiBaseUrl doit utiliser HTTPS.');
  return url.href.replace(/\/+$/, '');
}

export function socketUrlAllowed(raw: string, allowInsecureLoopbackForTest: boolean): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.username || url.password) return false;
  if (url.protocol === 'wss:') return true;
  return allowInsecureLoopbackForTest && url.protocol === 'ws:' && isLoopbackLiteral(url.hostname.replace(/^\[(.*)\]$/, '$1'));
}

export function requestTimeoutMs(value: number | undefined): number {
  const { min, max, default: fallback } = CHANNEL_LIMITS.requestTimeoutMs;
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new ChannelConfigError(`requestTimeoutMs doit aller de ${min} à ${max}.`);
  return value;
}

export function checkAccountId(accountId: string): string {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(accountId)) throw new ChannelConfigError('accountId doit compter de 1 à 128 caractères parmi [A-Za-z0-9_.:-].');
  return accountId;
}

export function checkIdempotencyKey(key: string): string | null {
  return key.length > 0 && key.length <= CHANNEL_LIMITS.maxIdempotencyKeyChars ? null : 'clé d’idempotence vide ou trop longue';
}

export function boundedReason(text: string, secrets: readonly string[]): string {
  return redactSecret(text, secrets).slice(0, CHANNEL_LIMITS.maxReasonChars);
}

export type ChannelHttpResult =
  | { kind: 'response'; status: number; json: unknown; retryAfterMs: number | null }
  | { kind: 'not-sent'; reason: string }
  | { kind: 'lost'; reason: string };

async function readBounded(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString('utf8');
}

function retryAfter(response: Response): number | null {
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, CHANNEL_LIMITS.maxRetryAfterMs) : null;
}

const REFUSED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/** One POST, never redirected, with a timeout and a bounded body. Reasons are redacted. */
export async function channelPost(request: {
  url: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  timeoutMs: number;
  secrets: readonly string[];
  canSendNextPart?: (() => boolean) | undefined;
}): Promise<ChannelHttpResult> {
  if (request.signal.aborted) return { kind: 'not-sent', reason: 'annulé avant l’envoi' };
  if (request.canSendNextPart && !request.canSendNextPart()) return { kind: 'not-sent', reason: 'envoi arrêté avant ce morceau' };
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs)]);
  let response: Response;
  try {
    response = await fetch(request.url, { method: 'POST', headers: request.headers, body: request.body, redirect: 'manual', signal });
  } catch (error) {
    if (request.signal.aborted) return { kind: 'lost', reason: 'annulé après l’envoi' };
    const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
    if (typeof code === 'string' && REFUSED.has(code)) return { kind: 'not-sent', reason: `connexion impossible (${code})` };
    return { kind: 'lost', reason: transportReason(error, request) };
  }
  let text: string | null;
  try {
    text = await readBounded(response, CHANNEL_LIMITS.maxResponseBytes);
  } catch (error) {
    return { kind: 'lost', reason: transportReason(error, request) };
  }
  let json: unknown;
  try { json = text === null ? undefined : JSON.parse(text); } catch { json = undefined; }
  return { kind: 'response', status: response.status, json, retryAfterMs: retryAfter(response) };
}

/** Any abort reason, `null` included, counts as an abort. */
function transportReason(error: unknown, request: { signal: AbortSignal; secrets: readonly string[] }): string {
  if (request.signal.aborted) return 'annulé après l’envoi';
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'TimeoutError') return 'délai dépassé après l’envoi';
  if (name === 'AbortError') return 'annulé après l’envoi';
  return boundedReason(`erreur réseau après l’envoi : ${error instanceof Error ? error.message : String(error)}`, request.secrets);
}

export function nextBackoff(currentMs: number, maxMs: number): number {
  return Math.min(currentMs * 2, maxMs);
}

/**
 * Asks who a token opens until an answer comes. A transient failure is retried with backoff; a refusal or an identity it
 * cannot read rejects. Resolves null when `signal` aborts first.
 */
export async function identifyWithRetry<T>(identify: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, options: {
  secrets: readonly string[];
  backoffMs?: { initial: number; max: number } | undefined;
  onError?: ((error: ChannelRequestError, retryInMs: number) => void) | undefined;
}): Promise<T | null> {
  const { initial, max } = options.backoffMs ?? CHANNEL_LIMITS.backoffMs;
  let delay = initial;
  while (!signal.aborted) {
    try {
      return await identify(signal);
    } catch (raw) {
      if (signal.aborted) break;
      const error = redactError(raw, options.secrets);
      if (!(error instanceof ChannelRequestError) || !error.retryable) throw error;
      const wait = error.retryAfterMs ?? delay;
      options.onError?.(error, wait);
      await waitOrAbort(wait, signal);
      delay = nextBackoff(delay, max);
    }
  }
  return null;
}

export function waitOrAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

export const receiptKey = (message: Pick<ChannelInboundMessage, 'adapter' | 'accountId' | 'updateId'>) =>
  JSON.stringify([message.adapter, message.accountId, message.updateId]);

/** In-memory receipts keyed by `(adapter, account, updateId)`, oldest forgotten first. The durable copy belongs to the store. */
export class ChannelReceipts {
  readonly #seen = new Set<string>();
  constructor(private readonly capacity: number = CHANNEL_LIMITS.receiptMemory) {}

  has(message: Pick<ChannelInboundMessage, 'adapter' | 'accountId' | 'updateId'>): boolean {
    return this.#seen.has(receiptKey(message));
  }

  remember(message: Pick<ChannelInboundMessage, 'adapter' | 'accountId' | 'updateId'>): void {
    this.#seen.add(receiptKey(message));
    if (this.#seen.size > this.capacity) this.#seen.delete(this.#seen.values().next().value as string);
  }
}

export type ChannelOutboxEntry =
  | { state: 'sending' }
  | { state: 'sent'; remoteMessageIds: string[] }
  | { state: 'failed'; reason: string }
  | { state: 'unknown'; reason: string };

export interface ChannelOutboxStore {
  get(key: string): ChannelOutboxEntry | undefined;
  set(key: string, entry: ChannelOutboxEntry): void;
  delete(key: string): void;
}

/**
 * Sends each idempotency key at most once. A sent key returns its first result. A key whose send is
 * in flight or ended `unknown` is never sent again until an operator calls `releaseUnknown`.
 */
export class ChannelOutboxGuard {
  constructor(private readonly adapter: ChannelAdapter, private readonly store: ChannelOutboxStore = new Map()) {}

  #key(idempotencyKey: string): string {
    return JSON.stringify([this.adapter.kind, this.adapter.accountId, idempotencyKey]);
  }

  async send(target: ChannelTarget, text: string, idempotencyKey: string, signal: AbortSignal, canSendNextPart?: () => boolean): Promise<ChannelSendResult> {
    const key = this.#key(idempotencyKey);
    const previous = this.store.get(key);
    if (previous?.state === 'sent') return { ok: true, remoteMessageIds: previous.remoteMessageIds };
    if (previous?.state === 'sending' || previous?.state === 'unknown') {
      return { ok: false, outcome: 'unknown', reason: 'envoi déjà tenté avec une issue incertaine ; une action de l’opérateur est requise' };
    }
    this.store.set(key, { state: 'sending' });
    let result: ChannelSendResult;
    try {
      result = await this.adapter.send(target, text, idempotencyKey, signal, canSendNextPart);
    } catch {
      result = { ok: false, outcome: 'unknown', reason: 'l’adaptateur a échoué pendant l’envoi ; une action de l’opérateur est requise' };
    }
    this.store.set(key, result.ok ? { state: 'sent', remoteMessageIds: result.remoteMessageIds } : { state: result.outcome, reason: result.reason });
    return result;
  }

  /** The explicit operator action that allows one more attempt for an `unknown` key. */
  releaseUnknown(idempotencyKey: string): boolean {
    const key = this.#key(idempotencyKey);
    if (this.store.get(key)?.state !== 'unknown') return false;
    this.store.delete(key);
    return true;
  }
}
