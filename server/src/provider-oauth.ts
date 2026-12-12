import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { XaiOAuthConfig } from './child-env.js';
import type { ProviderDeskReply, XaiOAuthDesk, XaiOAuthReply, XaiOAuthState } from './provider-config-protocol.js';
import { parseXaiOAuthSecret, type XaiOAuthSecret } from './provider-key.js';

/**
 * The xAI sign-in, as OpenBot runs it: OAuth device authorization (RFC 8628).
 * EzraBot asks xAI for a code, the person approves it on xAI's page, and EzraBot receives refreshable tokens.
 *
 * Nothing runs at rest. The token endpoint is polled only while one sign-in waits for its approval, and the access token
 * is renewed only when a request needs it and it has less than a minute left.
 */

export const XAI_SCOPE = 'openid profile email offline_access grok-cli:access api:access';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
/** An access token with less than this left is renewed before a request uses it. */
export const REFRESH_MARGIN_MS = 60_000;
const OAUTH_TIMEOUT_MS = 15_000;
const MAX_OAUTH_BODY_BYTES = 64 << 10;
/** Neither xAI answer always says how long its token lasts. An hour is what it issues. */
const DEFAULT_TOKEN_SECONDS = 3600;
const DEFAULT_INTERVAL_SECONDS = 5;
const DEFAULT_CODE_SECONDS = 600;
const MAX_CODE_SECONDS = 1800;

type OAuthAnswer = { status: number; body: Record<string, unknown> };

async function boundedJson(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      bytes += next.value.byteLength;
      if (bytes > MAX_OAUTH_BODY_BYTES) return {};
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** One form POST to xAI's OAuth server. Throws on a network failure or an abort. */
async function postForm(url: string, fields: Record<string, string>, signal?: AbortSignal): Promise<OAuthAnswer> {
  const timeout = AbortSignal.timeout(OAUTH_TIMEOUT_MS);
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(fields),
    redirect: 'error',
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  return { status: response.status, body: await boundedJson(response) };
}

const text = (value: unknown, max = 8192): string | null => (typeof value === 'string' && value.length > 0 && value.length <= max ? value : null);
const seconds = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null);

/** The sign-in a token answer gives, or null. A renewal that names no new refresh token keeps the previous one. */
export function secretFromTokens(body: Record<string, unknown>, clientId: string, now: number, previousRefresh?: string): XaiOAuthSecret | null {
  const accessToken = text(body.access_token);
  const refreshToken = text(body.refresh_token) ?? previousRefresh;
  if (!accessToken || !refreshToken) return null;
  const expiresAt = now + (seconds(body.expires_in) ?? DEFAULT_TOKEN_SECONDS) * 1000;
  return parseXaiOAuthSecret(JSON.stringify({ accessToken, refreshToken, expiresAt, clientId }));
}

const isLoopbackHost = (host: string) => host === '[::1]' || (isIP(host) === 4 && host.startsWith('127.'));

/**
 * The page where the person approves the code: `https://accounts.x.ai` on port 443, without an identifier.
 * A test server on a loopback IP may name a page on its own origin. Null for any other address.
 */
export function verificationUrl(body: Record<string, unknown>, oauthBase: string): string | null {
  const raw = text(body.verification_uri_complete, 2048) ?? text(body.verification_uri, 2048);
  if (!raw) return null;
  let url: URL;
  let base: URL;
  try {
    url = new URL(raw);
    base = new URL(oauthBase);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  const official = url.protocol === 'https:' && url.hostname === 'accounts.x.ai' && (url.port === '' || url.port === '443');
  const testOrigin = isLoopbackHost(base.hostname) && url.origin === base.origin;
  return official || testOrigin ? url.href : null;
}

/** Waits for `work`, or rejects as soon as `signal` aborts. `work` itself keeps running for its other callers. */
function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export type XaiTokenSource = {
  /** The access token, renewed first when it has less than a minute left. One renewal at a time, shared by every caller. */
  getAuthToken(signal?: AbortSignal): Promise<string>;
  /** The latest in-memory sign-in, for atomic rollback without reading the keyring. */
  currentSecret(): XaiOAuthSecret;
  /** Stops saving renewed tokens: the sign-in was replaced or removed. */
  retire(): void;
};

/** Keeps one xAI sign-in. No timer: a token is renewed only when a request asks for it. */
export function xaiTokenSource(options: {
  secret: XaiOAuthSecret;
  oauthBase: string;
  /** Saves a renewed sign-in. A failure leaves the renewed token usable for this session. */
  persist(secret: XaiOAuthSecret): Promise<void>;
  now?: () => number;
}): XaiTokenSource {
  const now = options.now ?? Date.now;
  let secret = options.secret;
  let retired = false;
  let renewing: Promise<string> | null = null;
  async function renew(): Promise<string> {
    const answer = await postForm(`${options.oauthBase}/oauth2/token`, {
      grant_type: 'refresh_token', refresh_token: secret.refreshToken, client_id: secret.clientId,
    });
    const next = answer.status >= 200 && answer.status < 300 ? secretFromTokens(answer.body, secret.clientId, now(), secret.refreshToken) : null;
    if (!next) throw new Error('xai:refresh_refused');
    secret = next;
    if (!retired) await options.persist(next).catch(() => {});
    return next.accessToken;
  }
  return {
    getAuthToken(signal) {
      if (secret.expiresAt - now() > REFRESH_MARGIN_MS) return Promise.resolve(secret.accessToken);
      renewing ??= renew().finally(() => {
        renewing = null;
      });
      return untilAborted(renewing, signal);
    },
    currentSecret: () => secret,
    retire() {
      retired = true;
    },
  };
}

/** What the sign-in needs from the provider desk. */
export type XaiOAuthHost = {
  /** True when `XAI_API_KEY` comes from the environment: the page changes nothing. */
  locked(): boolean;
  /** Saves the sign-in in the keyring and turns xAI on with it, at once. Aborts and rolls back if `shouldCommit` turns false. */
  connect(secret: XaiOAuthSecret, shouldCommit?: () => boolean): Promise<ProviderDeskReply>;
  /** Forgets the sign-in and turns xAI off when it used it. */
  disconnect(): Promise<ProviderDeskReply>;
  /** Registers the OAuth desk's reset hook so saving an API key or removing xAI cancels any pending sign-in. */
  bindReset?(reset: () => void): void;
};

type Attempt = { id: string; controller: AbortController; timer?: NodeJS.Timeout; committing?: Promise<ProviderDeskReply> };

const LOCKED = 'xAI est réglé par XAI_API_KEY dans l’environnement du serveur. Changez-la à cet endroit, puis redémarrez EzraBot. Rien n’a été modifié.';
const STOPPED = 'xAI a arrêté la connexion. Recommencez.';
const EXPIRED = 'Le code xAI a expiré. Recommencez la connexion.';

/** What each answer to an unapproved code means (RFC 8628 §3.5), in EzraBot’s words. */
function pollVerdict(error: unknown): { wait: true; slower: boolean } | { wait: false; message: string } {
  if (error === 'authorization_pending') return { wait: true, slower: false };
  if (error === 'slow_down') return { wait: true, slower: true };
  if (error === 'access_denied') return { wait: false, message: 'La connexion xAI n’a pas été approuvée.' };
  if (error === 'expired_token') return { wait: false, message: EXPIRED };
  return { wait: false, message: STOPPED };
}

/**
 * Serves `/api/providers/oauth/xai/*`. One sign-in at a time: a new start replaces the one that waits.
 * `pollUnitMs` is one second of xAI's polling interval; tests shorten it.
 */
export function createXaiOAuthDesk(options: {
  config: XaiOAuthConfig;
  host: XaiOAuthHost;
  now?: () => number;
  pollUnitMs?: number;
  log?(entry: Record<string, unknown>): void;
}): XaiOAuthDesk {
  const { config, host } = options;
  const now = options.now ?? Date.now;
  const unit = options.pollUnitMs ?? 1000;
  const log = options.log ?? (() => {});
  let state: XaiOAuthState = { state: 'idle' };
  let attempt: Attempt | null = null;
  let generation = 0;
  let cancelling: Promise<XaiOAuthReply> | null = null;

  const reply = (status = 200): XaiOAuthReply => ({ status, body: { ok: true, oauth: state } });
  const refuse = (status: number, message: string): XaiOAuthReply => ({ status, body: { ok: false, message } });

  /** Ends the waiting sign-in, if any: its timer stops and its request in flight aborts. */
  function stop(): void {
    if (!attempt) return;
    clearTimeout(attempt.timer);
    attempt.controller.abort();
    attempt = null;
  }

  function reset(): void {
    stop();
    generation += 1;
    cancelling = null;
    state = { state: 'idle' };
  }

  host.bindReset?.(reset);

  function settle(owner: Attempt, next: XaiOAuthState): void {
    if (attempt !== owner) return;
    attempt = null;
    clearTimeout(owner.timer);
    state = next;
    log({ event: 'providers', action: 'xai-oauth', state: next.state });
  }

  function wait(owner: Attempt, delayMs: number, run: () => void): void {
    if (attempt !== owner) return;
    owner.timer = setTimeout(run, delayMs);
    owner.timer.unref?.();
  }

  async function poll(owner: Attempt, deviceCode: string, intervalSeconds: number, expiresAt: number): Promise<void> {
    if (attempt !== owner) return;
    if (now() >= expiresAt) return settle(owner, { state: 'failed', message: EXPIRED });
    let answer: OAuthAnswer;
    try {
      answer = await postForm(`${config.oauthBase}/oauth2/token`, { grant_type: DEVICE_GRANT, client_id: config.clientId, device_code: deviceCode }, owner.controller.signal);
    } catch {
      // A lost answer is asked again at the next interval; a stopped sign-in ends here.
      if (!owner.controller.signal.aborted) wait(owner, Math.min(intervalSeconds * unit, Math.max(0, expiresAt - now())), () => void poll(owner, deviceCode, intervalSeconds, expiresAt));
      return;
    }
    if (attempt !== owner) return;
    if (answer.status >= 200 && answer.status < 300) {
      const secret = secretFromTokens(answer.body, config.clientId, now());
      if (!secret) return settle(owner, { state: 'failed', message: 'xAI a envoyé une connexion illisible. Recommencez.' });
      const stillActive = () => attempt === owner;
      const connecting = host.connect(secret, stillActive);
      owner.committing = connecting;
      const connected = await connecting;
      if (!stillActive()) return;
      return settle(owner, connected.body.ok ? { state: 'connected', connectedAt: now() } : { state: 'failed', message: connected.body.message });
    }
    const verdict = pollVerdict(answer.body.error);
    if (!verdict.wait) return settle(owner, { state: 'failed', message: verdict.message });
    const next = verdict.slower ? intervalSeconds + 5 : intervalSeconds;
    wait(owner, Math.min(next * unit, Math.max(0, expiresAt - now())), () => void poll(owner, deviceCode, next, expiresAt));
  }

  return {
    async start() {
      if (host.locked()) return refuse(409, LOCKED);
      stop();
      generation += 1;
      cancelling = null;
      const owner: Attempt = { id: randomUUID(), controller: new AbortController() };
      attempt = owner;
      let answer: OAuthAnswer;
      try {
        answer = await postForm(`${config.oauthBase}/oauth2/device/code`, { client_id: config.clientId, scope: XAI_SCOPE, referrer: 'ezrabot' }, owner.controller.signal);
      } catch {
        if (attempt !== owner) return reply();
        settle(owner, { state: 'failed', message: 'xAI ne répond pas. Vérifiez votre accès à Internet, puis recommencez.' });
        return refuse(502, 'xAI ne répond pas. Vérifiez votre accès à Internet, puis recommencez.');
      }
      if (attempt !== owner) return reply();
      const url = verificationUrl(answer.body, config.oauthBase);
      const userCode = text(answer.body.user_code, 64);
      const deviceCode = text(answer.body.device_code, 2048);
      if (answer.status < 200 || answer.status >= 300 || !url || !userCode || !deviceCode) {
        const message = url === null && answer.status < 300 ? 'xAI a donné une page de connexion non reconnue. Rien n’a été ouvert.' : STOPPED;
        settle(owner, { state: 'failed', message });
        return refuse(502, message);
      }
      const interval = Math.max(1, seconds(answer.body.interval) ?? DEFAULT_INTERVAL_SECONDS);
      const expiresAt = now() + Math.min(seconds(answer.body.expires_in) ?? DEFAULT_CODE_SECONDS, MAX_CODE_SECONDS) * 1000;
      state = { state: 'pending', attemptId: owner.id, verificationUrl: url, userCode, expiresAt };
      log({ event: 'providers', action: 'xai-oauth', state: 'pending' });
      wait(owner, interval * unit, () => void poll(owner, deviceCode, interval, expiresAt));
      return reply();
    },
    status: () => reply(),
    cancel() {
      if (cancelling) return cancelling;
      const activeAttempt = attempt;
      if (!activeAttempt) return Promise.resolve(reply());
      const myGen = generation;
      stop();
      const work = (async (): Promise<XaiOAuthReply> => {
        if (activeAttempt.committing) {
          const result = await activeAttempt.committing;
          if (!result.body.ok) {
            if (generation === myGen) {
              state = { state: 'failed', message: result.body.message };
              log({ event: 'providers', action: 'xai-oauth', state: 'failed' });
            }
            return refuse(result.status, result.body.message);
          }
        }
        if (generation === myGen) {
          state = { state: 'cancelled' };
          log({ event: 'providers', action: 'xai-oauth', state: 'cancelled' });
          return reply();
        }
        return { status: 200, body: { ok: true, oauth: { state: 'cancelled' } } };
      })().finally(() => {
        if (cancelling === work) cancelling = null;
      });
      cancelling = work;
      return work;
    },
    async disconnect() {
      if (host.locked()) return refuse(409, LOCKED);
      stop();
      generation += 1;
      const myGen = generation;
      cancelling = null;
      const result = await host.disconnect();
      if (!result.body.ok) return refuse(result.status, result.body.message);
      if (generation === myGen) {
        state = { state: 'idle' };
        return reply();
      }
      return { status: 200, body: { ok: true, oauth: { state: 'idle' } } };
    },
    reset,
    close: stop,
  };
}
