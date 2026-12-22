import { randomUUID } from 'node:crypto';
import {
  ChannelConfigError,
  ChannelOutboxGuard,
  boundedReason,
  isAllowedChannelSender,
  receiptKey,
  type ChannelAdapter,
  type ChannelAllowlist,
  type ChannelInboundMessage,
  type ChannelKind,
  type ChannelOrigin,
  type ChannelReply,
} from './channel-adapter.js';
import { channelReplyKey, type ChannelLedger } from './channel-ledger.js';
import { maskChannelId } from './channel-personal.js';
import type { ChannelState, ChannelStatus } from './channel-protocol.js';
import { WITHHELD, type ChannelInboundHandler } from './channel-replies.js';
import { createSlackAdapter, createSlackIdentity } from './channel-slack.js';
import { createTelegramAdapter, createTelegramIdentity, runTelegramPollingLoop } from './channel-telegram.js';

export type { ChannelState, ChannelStatus };
export type { ChannelReply } from './channel-adapter.js';
export { channelRequestId, createThreadReplyHandler, type ChannelInboundHandler } from './channel-replies.js';

export const CHANNEL_KINDS = ['telegram', 'slack'] as const satisfies readonly ChannelKind[];

type TelegramConfig = { kind: 'telegram'; token: string; allowlist: ChannelAllowlist; apiBaseUrl?: string };
type SlackConfig = { kind: 'slack'; appToken: string; botToken: string; botUserId?: string; allowlist: ChannelAllowlist; apiBaseUrl?: string };
type ChannelConfig = TelegramConfig | SlackConfig;

/** What the environment gives a channel besides its tokens. Tokens saved from the PC reuse it. */
type ChannelDefaults = { allowlist: ChannelAllowlist; apiBaseUrl?: string };

export type ChannelEnvConfig = {
  telegram: TelegramConfig | null;
  slack: SlackConfig | null;
  allowInsecureLoopbackForTest: boolean;
  /** The allowlist and API base of each channel, read even without a token. */
  defaults?: Record<ChannelKind, ChannelDefaults>;
};

export type ChannelCredentials =
  | { kind: 'telegram'; token: string }
  | { kind: 'slack'; appToken: string; botToken: string; botUserId?: string };

/**
 * `chat:<id>` and `user:<id>` entries, comma or space separated. A bare entry is a user. Telegram chats are
 * numeric (`-100…`) or `@name`; Slack channels start with C, D or G. A value shaped like a Slack token is refused, so
 * a token pasted by mistake never reaches `channel_settings`.
 */
export function parseChannelAllowlist(raw: string | undefined): ChannelAllowlist {
  const chatIds: string[] = [];
  const userIds: string[] = [];
  for (const entry of (raw ?? '').split(/[\s,]+/).filter(Boolean)) {
    // Neither Telegram nor Slack identifiers contain `:`. An entry with one must be exactly `chat:<id>` or `user:<id>`.
    const match = /^(chat|user):([^:]+)$/.exec(entry);
    if (!match && entry.includes(':')) throw new ChannelConfigError('Une entrée de la liste autorisée doit être chat:<id>, user:<id> ou un identifiant seul.');
    const list = match?.[1] === 'chat' ? chatIds : userIds;
    const value = match ? match[2] ?? '' : entry;
    if (!/^[@A-Za-z0-9_.-]{1,128}$/.test(value)) throw new ChannelConfigError('Une entrée de la liste autorisée contient des caractères refusés.');
    if (/^(xox[abprs]|xapp)-/i.test(value)) {
      throw new ChannelConfigError('Une entrée de la liste autorisée ressemble à un jeton Slack. Elle est refusée : un jeton reste dans l’environnement du serveur.');
    }
    if (!list.includes(value)) list.push(value);
  }
  return { chatIds, userIds };
}

const blank = (value: string | undefined) => (value ?? '').trim();

/**
 * Reads the channels from the environment only, then removes the three tokens from it, so no engine and no child
 * process ever inherits them. A token without allowlist is kept: the channel stays off and says why.
 */
export function takeChannelConfig(env: NodeJS.ProcessEnv): ChannelEnvConfig {
  const telegramToken = blank(env.EZRABOT_TELEGRAM_TOKEN);
  const slackApp = blank(env.EZRABOT_SLACK_APP_TOKEN);
  const slackBot = blank(env.EZRABOT_SLACK_BOT_TOKEN);
  delete env.EZRABOT_TELEGRAM_TOKEN;
  delete env.EZRABOT_SLACK_APP_TOKEN;
  delete env.EZRABOT_SLACK_BOT_TOKEN;
  if ((slackApp === '') !== (slackBot === '')) throw new ChannelConfigError('Slack exige EZRABOT_SLACK_APP_TOKEN et EZRABOT_SLACK_BOT_TOKEN ensemble.');
  const telegramBase = blank(env.EZRABOT_TELEGRAM_API_BASE);
  const slackBase = blank(env.EZRABOT_SLACK_API_BASE);
  const slackBotUser = blank(env.EZRABOT_SLACK_BOT_USER_ID);
  const defaults: Record<ChannelKind, ChannelDefaults> = {
    telegram: { allowlist: parseChannelAllowlist(env.EZRABOT_TELEGRAM_ALLOWLIST), ...(telegramBase ? { apiBaseUrl: telegramBase } : {}) },
    slack: { allowlist: parseChannelAllowlist(env.EZRABOT_SLACK_ALLOWLIST), ...(slackBase ? { apiBaseUrl: slackBase } : {}) },
  };
  return {
    telegram: telegramToken ? { kind: 'telegram', token: telegramToken, ...defaults.telegram } : null,
    slack: slackApp ? { kind: 'slack', appToken: slackApp, botToken: slackBot, ...(slackBotUser ? { botUserId: slackBotUser } : {}), ...defaults.slack } : null,
    allowInsecureLoopbackForTest: env.EZRABOT_CHANNELS_INSECURE_LOOPBACK_FOR_TEST === '1',
    ...(Object.values(defaults).some(given => given.apiBaseUrl || given.allowlist.chatIds.length + given.allowlist.userIds.length) ? { defaults } : {}),
  };
}

const secretsOf = (config: ChannelConfig) => (config.kind === 'telegram' ? [config.token] : [config.appToken, config.botToken]);

const STALE_RECEIPT = 'Message refusé : ce numéro a déjà été reçu il y a plus de 24 h. Aucune réponse ni nouveau tour.';

const OTHER_ACCOUNT = 'Une réponse attend sur un autre compte de ce canal. Elle reste lisible sur le PC et ne part que de ce compte.';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Recorder = (error: unknown, fatal: boolean) => void;

type Running = { controller: AbortController; done: Promise<void> };

type Slot = {
  /** The tokens and the environment allowlist. A saved allowlist replaces the latter, see `configOf`. */
  config: ChannelConfig | null;
  running: Running | null;
  lastError: string | null;
  failed: boolean;
  /** Set when the adapter refused the configuration (malformed token or URL). */
  refused: string | null;
  /** Start and stop of one channel run one after the other, in call order. */
  chain: Promise<unknown>;
  account: { id: string; ref: string } | null;
  pendingCredentialChanges: number;
};

export type ChannelRuntimeOptions = {
  config: ChannelEnvConfig;
  /** Cursors, receipts, outbox and settings, kept across restarts. */
  ledger: ChannelLedger;
  onMessage: ChannelInboundHandler;
  log?: (entry: Record<string, unknown>) => void;
  /** Test hook: shorter backoff against the local fakes. */
  backoffMs?: { initial: number; max: number };
  /** Test hook: Telegram long-poll seconds. */
  pollTimeoutSeconds?: number;
};

export type ChannelRuntime = {
  start(): Promise<ChannelStatus[]>;
  stop(): Promise<void>;
  startChannel(kind: ChannelKind): Promise<ChannelStatus>;
  stopChannel(kind: ChannelKind): Promise<ChannelStatus>;
  status(): ChannelStatus[];
  /**
   * Saves the allowlist and the answering character. A new allowlist restarts a running channel, and starts an
   * enabled one that it no longer keeps closed. The character alone never interrupts the channel. Null when `botId`
   * is no live character.
   */
  configure(kind: ChannelKind, change: { allowlist?: ChannelAllowlist; botId?: string | null }): Promise<ChannelStatus | null>;
  /** The operator action: each `unknown` send of the shown account may be tried once more. Null, releasing nothing, for another `accountRef`. */
  releaseUnknown(kind: ChannelKind, accountRef: string): ChannelStatus | null;
  /** Replaces the senders whose private chats reach the personal context, on the card's account. Null, changing nothing, for another `accountRef`. */
  designate(kind: ChannelKind, accountRef: string, senderIds: readonly string[]): ChannelStatus | null;
  /**
   * Replaces the tokens saved from the PC: stops the running adapter, then starts it again with the new tokens when the
   * channel is enabled and its allowlist is not empty. The allowlist stays the saved one, else the environment's.
   */
  setCredentials(credentials: ChannelCredentials): Promise<ChannelStatus>;
  /** Stops the channel and forgets its tokens. */
  removeCredentials(kind: ChannelKind): Promise<ChannelStatus>;
};

/**
 * Owns the Telegram long-polling loop and the Slack Socket Mode connection. Both only open outbound connections.
 * Each inbound message is checked again against the allowlist, then handed to `onMessage` with a reply that goes
 * through one `ChannelOutboxGuard` per channel.
 */
export function createChannelRuntime(options: ChannelRuntimeOptions): ChannelRuntime {
  const fresh = (config: ChannelConfig | null): Slot => ({
    config, running: null, lastError: null, failed: false, refused: null, chain: Promise.resolve(), account: null, pendingCredentialChanges: 0,
  });
  const slots: Record<ChannelKind, Slot> = { telegram: fresh(options.config.telegram), slack: fresh(options.config.slack) };
  const { ledger } = options;
  const defaultsOf = (kind: ChannelKind): ChannelDefaults =>
    options.config.defaults?.[kind] ?? options.config[kind] ?? { allowlist: { chatIds: [], userIds: [] } };
  /** The environment seeds the allowlist; once saved from the PC, the saved list wins. Tokens come from the environment or from the PC's vault. */
  const configOf = (kind: ChannelKind): ChannelConfig | null => {
    const config = slots[kind].config;
    const saved = ledger.settings(kind)?.allowlist;
    return config && saved ? { ...config, allowlist: saved } : config;
  };
  const settingsOf = (kind: ChannelKind) => ledger.settings(kind) ?? { enabled: true, botId: null, allowlist: null };
  const inFlight = new Map<string, Promise<void>>();
  /** Set by `stop()`: from then on no channel starts again. */
  let closing = false;

  function serial<T>(kind: ChannelKind, step: () => Promise<T>): Promise<T> {
    const slot = slots[kind];
    const next = slot.chain.then(step);
    slot.chain = next.catch(() => undefined);
    return next;
  }

  const disabledReason = (kind: ChannelKind): string | null => {
    const config = configOf(kind);
    if (!config) return 'Aucun jeton configuré.';
    if (config.allowlist.chatIds.length + config.allowlist.userIds.length === 0) {
      return 'Liste autorisée vide : le canal refuse tout message et reste arrêté.';
    }
    return slots[kind].refused;
  };

  function queueCredentialChange(kind: ChannelKind, step: (slot: Slot) => ChannelStatus | Promise<ChannelStatus>): Promise<ChannelStatus> {
    const slot = slots[kind];
    slot.pendingCredentialChanges += 1;
    return serial(kind, async () => {
      await stopNow(kind);
      Object.assign(slot, { account: null, refused: null, failed: false, lastError: null });
      return step(slot);
    }).finally(() => { slot.pendingCredentialChanges -= 1; });
  }

  const shownAccount = (kind: ChannelKind) => (slots[kind].pendingCredentialChanges > 0 ? null : slots[kind].account);
  const identified = (slot: Slot, id: string) => { if (slot.account?.id !== id) slot.account = { id, ref: randomUUID() }; };

  function statusOf(kind: ChannelKind): ChannelStatus {
    const slot = slots[kind];
    const account = shownAccount(kind);
    const reason = disabledReason(kind);
    const settings = settingsOf(kind);
    const allowlist = configOf(kind)?.allowlist ?? settings.allowlist ?? { chatIds: [], userIds: [] };
    const state: ChannelState = !slot.config ? 'unconfigured' : slot.running ? 'running' : reason ? 'disabled' : slot.failed ? 'error' : 'stopped';
    const personal = account === null ? [] : ledger.designations(kind, account.id).map((id) => maskChannelId('user', id));
    return {
      kind,
      configured: slot.config !== null,
      running: slot.running !== null,
      state,
      allowlistCount: allowlist.chatIds.length + allowlist.userIds.length,
      maskedAllowlist: [...allowlist.chatIds.map((id) => maskChannelId('chat', id)), ...allowlist.userIds.map((id) => maskChannelId('user', id))],
      reason,
      lastError: slot.lastError,
      enabled: settings.enabled,
      botId: settings.botId,
      unknownOutboxCount: account === null ? 0 : ledger.unknownCount(kind, account.id),
      accountRef: account?.ref ?? null,
      personalCount: personal.length, maskedPersonal: personal,
    };
  }

  const recorder = (kind: ChannelKind, config: ChannelConfig, signal: AbortSignal): Recorder => (error, fatal) => {
    if (signal.aborted) return;
    const slot = slots[kind];
    slot.lastError = boundedReason(errorText(error), secretsOf(config));
    if (fatal) slot.failed = true;
    options.log?.({ event: 'channel', kind, state: fatal ? 'error' : 'retry', reason: slot.lastError });
  };

  function answer(origin: ChannelOrigin, guard: ChannelOutboxGuard, signal: AbortSignal, record: Recorder, act: (reply: ChannelReply) => void | Promise<void>) {
    const key = receiptKey(origin);
    const target = { chatId: origin.chatId, threadKey: origin.threadKey, replyToMessageId: origin.messageId };
    const reply: ChannelReply = async (text, canSendNextPart) => {
      const sent = await guard.send(target, text, channelReplyKey(origin.updateId), signal, canSendNextPart);
      if (!sent.ok && sent.outcome === 'failed') record(new Error('La réponse n’a pas pu être envoyée. Elle reste lisible sur le PC.'), false);
      return sent;
    };
    const work = (inFlight.get(key) ?? Promise.resolve())
      .then(() => act(reply))
      .then(() => {
        if (signal.aborted) return;
        if (ledger.owedRequest(origin)) record(new Error('Réponse en attente. Elle sera reprise au prochain démarrage du canal.'), false);
        else ledger.remember(origin);
      })
      .catch((error: unknown) => record(error, false))
      .finally(() => { if (inFlight.get(key) === work) inFlight.delete(key); });
    inFlight.set(key, work);
  }

  function serve(adapter: ChannelAdapter, guard: ChannelOutboxGuard, allowlist: ChannelAllowlist, signal: AbortSignal, record: Recorder) {
    const { onMessage } = options;
    const owed = ledger.owed(adapter.kind);
    const own = owed.filter((origin) => origin.accountId === adapter.accountId);
    if (own.length < owed.length) record(new Error(OTHER_ACCOUNT), false);
    const { resume } = onMessage;
    if (resume) for (const origin of own) answer(origin, guard, signal, record, (reply) => resume(origin, reply, signal));
    return (message: ChannelInboundMessage) => {
      // The adapter filters already; a second check keeps the runtime fail-closed whatever the adapter does.
      if (message.adapter !== adapter.kind || !isAllowedChannelSender(allowlist, message)) return;
      if (inFlight.has(receiptKey(message))) return;
      if (ledger.seen(message)) {
        if (ledger.staleReceipt(message)) record(new Error(STALE_RECEIPT), false);
        return;
      }
      // The loop never waits for a reply: a slow turn must not block polling or the Slack acknowledgements.
      answer(message, guard, signal, record, (reply) => onMessage(message, reply, signal));
    };
  }

  function launch(kind: ChannelKind, config: ChannelConfig): Running {
    const outbox = ledger.outbox(kind, secretsOf(config));
    const controller = new AbortController();
    const signal = controller.signal;
    const record = recorder(kind, config, signal);
    const onError = (error: Error) => record(error, false);
    const insecure = options.config.allowInsecureLoopbackForTest;
    let done: Promise<void>;
    if (config.kind === 'telegram') {
      const connection = { botToken: config.token, allowInsecureLoopbackForTest: insecure, ...(config.apiBaseUrl ? { apiBaseUrl: config.apiBaseUrl } : {}) };
      const backoff = options.backoffMs ? { backoffMs: options.backoffMs } : {};
      const identify = createTelegramIdentity({ ...connection, onError, ...backoff });
      done = identify(signal).then((accountId) => {
        if (accountId === null) return;
        identified(slots[kind], accountId);
        const adapter = createTelegramAdapter({
          ...connection, accountId,
          allowedChatIds: config.allowlist.chatIds, allowedUserIds: config.allowlist.userIds,
          ...(options.pollTimeoutSeconds === undefined ? {} : { pollTimeoutSeconds: options.pollTimeoutSeconds }),
        });
        return runTelegramPollingLoop({
          adapter, cursor: () => ledger.cursor(kind, accountId), receiptOwner: 'runtime',
          onMessage: serve(adapter, new ChannelOutboxGuard(adapter, outbox), config.allowlist, signal, record),
          saveCursor: (cursor) => ledger.saveCursor(kind, accountId, cursor), signal, onError, ...backoff,
        });
      });
    } else {
      const connection = {
        appToken: config.appToken, botToken: config.botToken, allowInsecureLoopbackForTest: insecure,
        ...(config.apiBaseUrl ? { apiBaseUrl: config.apiBaseUrl } : {}),
      };
      const backoff = options.backoffMs ? { backoffMs: options.backoffMs } : {};
      const identify = createSlackIdentity({ ...connection, onError, ...backoff });
      done = identify(signal).then((identity) => {
        if (identity === null) return;
        identified(slots[kind], identity.accountId);
        const adapter = createSlackAdapter({
          ...connection, ...backoff, onError, accountId: identity.accountId, installation: identity.installation, receiptOwner: 'runtime',
          allowedChannelIds: config.allowlist.chatIds, allowedUserIds: config.allowlist.userIds,
          ...(config.botUserId ? { botUserId: config.botUserId } : {}),
        });
        return adapter.connect(serve(adapter, new ChannelOutboxGuard(adapter, outbox), config.allowlist, signal, record), signal);
      });
    }
    const running: Running = {
      controller,
      done: done.then(() => undefined, (error: unknown) => record(error, true))
        .finally(() => {
          controller.abort();
          if (slots[kind].running === running) slots[kind].running = null;
        }),
    };
    return running;
  }

  function withholdRefused(kind: ChannelKind): void {
    const allowlist = configOf(kind)?.allowlist ?? settingsOf(kind).allowlist ?? defaultsOf(kind).allowlist;
    if (ledger.withholdRefused(kind, allowlist) === 0) return;
    slots[kind].lastError = WITHHELD;
    options.log?.({ event: 'channel', kind, state: 'withheld', reason: WITHHELD });
  }

  async function startNow(kind: ChannelKind): Promise<ChannelStatus> {
    const slot = slots[kind];
    if (closing || slot.running) return statusOf(kind);
    const config = settingsOf(kind).enabled && disabledReason(kind) === null ? configOf(kind) : null;
    if (config) Object.assign(slot, { failed: false, lastError: null });
    withholdRefused(kind);
    if (!config) return statusOf(kind);
    try {
      slot.running = launch(kind, config);
      options.log?.({ event: 'channel', kind, state: 'running', allowlistCount: statusOf(kind).allowlistCount });
    } catch (error) {
      // Adapter construction refuses malformed tokens and URLs with messages that never quote the value.
      slot.refused = `Configuration refusée : ${boundedReason(errorText(error), secretsOf(config))}`;
      options.log?.({ event: 'channel', kind, state: 'disabled', reason: slot.refused });
    }
    return statusOf(kind);
  }

  async function stopNow(kind: ChannelKind): Promise<ChannelStatus> {
    const running = slots[kind].running;
    if (running) {
      running.controller.abort();
      await running.done;
      options.log?.({ event: 'channel', kind, state: 'stopped' });
    }
    return statusOf(kind);
  }

  const onCard = (kind: ChannelKind, accountRef: string, act: (accountId: string) => void): ChannelStatus | null => {
    const account = shownAccount(kind);
    if (!account || account.ref !== accountRef) return null;
    act(account.id);
    return statusOf(kind);
  };

  /** The PC's start and stop are remembered: a channel stopped from the PC stays stopped after a restart. */
  const want = (kind: ChannelKind, enabled: boolean) => ledger.saveSettings(kind, { ...settingsOf(kind), enabled });

  return {
    async start() {
      await Promise.all(CHANNEL_KINDS.map((kind) => serial(kind, () => startNow(kind))));
      return CHANNEL_KINDS.map(statusOf);
    },
    async stop() {
      closing = true;
      await Promise.all(CHANNEL_KINDS.map((kind) => serial(kind, () => stopNow(kind))));
      await Promise.allSettled(inFlight.values());
    },
    startChannel: (kind) => serial(kind, () => { want(kind, true); return startNow(kind); }),
    stopChannel: (kind) => serial(kind, () => { want(kind, false); return stopNow(kind); }),
    status: () => CHANNEL_KINDS.map(statusOf),
    configure: (kind, change) => serial(kind, async () => {
      if (!ledger.saveSettings(kind, { ...settingsOf(kind), ...change })) return null;
      // The reply handler reads the character at each message: only a new allowlist needs a new adapter.
      if (!change.allowlist) return statusOf(kind);
      if (slots[kind].running) await stopNow(kind);
      return startNow(kind);
    }),
    releaseUnknown: (kind, accountRef) => onCard(kind, accountRef, (accountId) => ledger.releaseUnknown(kind, accountId)),
    designate: (kind, accountRef, senderIds) => onCard(kind, accountRef, (accountId) => ledger.replaceDesignations(kind, accountId, senderIds)),
    setCredentials: (credentials) => queueCredentialChange(credentials.kind, (slot) => {
      const { kind } = credentials;
      const base = slot.config ?? defaultsOf(kind);
      const shared = { allowlist: base.allowlist, ...(base.apiBaseUrl ? { apiBaseUrl: base.apiBaseUrl } : {}) };
      slot.config = credentials.kind === 'telegram'
        ? { kind: 'telegram', token: credentials.token, ...shared }
        : { kind: 'slack', appToken: credentials.appToken, botToken: credentials.botToken, ...(credentials.botUserId ? { botUserId: credentials.botUserId } : {}), ...shared };
      return startNow(kind);
    }),
    removeCredentials: (kind) => queueCredentialChange(kind, (slot) => { slot.config = null; return statusOf(kind); }),
  };
}
