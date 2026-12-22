import { createHash } from 'node:crypto';
import { inboundPrefix, type ChannelInboundMessage, type ChannelKind, type ChannelOrigin, type ChannelReply } from './channel-adapter.js';
import type { ChannelLedger } from './channel-ledger.js';
import { channelEntry, sendWhileAuthorized } from './channel-personal.js';
import { inlineVisuals } from './lazy-visuals.js';
import { LIMITS, THREAD_LIMITS, type CommandResult, type DispatchOutcome, type StoreView } from './protocol.js';
import type { DispatchContext } from './store.js';

export type ChannelInboundHandler = {
  (message: ChannelInboundMessage, reply: ChannelReply, signal: AbortSignal): void | Promise<void>;
  /** Sends a reply still owed when the channel last stopped. Never starts a turn. */
  resume?: (owed: ChannelOrigin, reply: ChannelReply, signal: AbortSignal) => Promise<void>;
};

type ReplyStore = {
  view(): StoreView;
  channels: Pick<ChannelLedger, 'currentDesignationId' | 'owedRequest' | 'settle' | 'mayReply'>;
  /** `channelKind` marks the request's origin, so its reply never renders visuals. */
  dispatch(input: unknown, context?: DispatchContext): DispatchOutcome;
  commandResult(requestId: string): CommandResult | null;
  onChange(listener: () => void): () => void;
};

export const WITHHELD = 'Réponse retenue : son expéditeur, son salon ou ses droits ont changé depuis la demande. Rien n’a été envoyé. '
  + 'Elle reste lisible sur le PC.';

const FINISHED = new Set(['done', 'failed', 'cancelled', 'review']);

/** The command id is derived from the receipt, so a replayed update lands on the same message in the thread. */
export const channelRequestId = (message: Pick<ChannelInboundMessage, 'adapter' | 'accountId' | 'updateId'>) =>
  `ch-${createHash('sha256').update(JSON.stringify([message.adapter, message.accountId, message.updateId])).digest('hex').slice(0, 40)}`;

const LEGACY_ACCOUNT = 'default';

const REFUSALS: Partial<Record<string, string>> = {
  request_conflict: 'Rejeu refusé : cette demande a déjà été reçue avec une autre origine ou un autre contenu, ou avant la séparation des salons.',
  limit_reached: `Message refusé : ce Bot a déjà ${THREAD_LIMITS.activePerBot} fils ouverts. Archivez-en un sur le PC pour recevoir une réponse ici.`,
};
const refusalOf = (code: string) => `${REFUSALS[code] ?? 'Message refusé : le Bot ne peut pas prendre cette demande.'} Aucune réponse ni nouveau tour.`;

function firstChannelResult(store: ReplyStore, message: ChannelInboundMessage, requestId: string) {
  const prior = store.commandResult(requestId);
  const unidentified = channelRequestId({ ...message, accountId: LEGACY_ACCOUNT });
  if (!prior && message.accountId !== LEGACY_ACCOUNT && store.commandResult(unidentified)) {
    throw new Error('Rejeu refusé : ce numéro a déjà été reçu avant l’identification du compte. Aucune réponse ni nouveau tour.');
  }
  return prior;
}

export function createThreadReplyHandler(options: {
  store: ReplyStore;
  /** The character this channel is aimed at. Null, or absent: the active character. */
  botFor?: (kind: ChannelKind) => string | null;
  worker: { sync(): void };
  log?: (entry: Record<string, unknown>) => void;
  replyTimeoutMs?: number;
}): ChannelInboundHandler {
  const { store } = options;
  const timeoutMs = options.replyTimeoutMs ?? 10 * 60_000;

  function admit(origin: ChannelOrigin, botId: string, text: string) {
    const { conversation, transport, canSendNextPart } = channelEntry(origin, store.channels);
    const outcome = store.dispatch(
      { type: 'message.send', requestId: channelRequestId(origin), botId, text, attachments: [] },
      { activeWorkIds: [], channelKind: origin.adapter, channelConversation: conversation, channelOrigin: origin, entry: 'channel', transport },
    );
    return { outcome, canSendNextPart };
  }

  async function answer(origin: ChannelOrigin, request: Extract<CommandResult, { kind: 'message' }>, reply: ChannelReply,
    signal: AbortSignal, canSendNextPart: () => boolean) {
    const { workId, messageId } = request;
    if (!store.channels.mayReply(messageId)) throw new Error(WITHHELD);
    const text = await waitForReply(store, workId, signal, timeoutMs);
    if (text === null) {
      if (!signal.aborted && replyText(store, workId) === null) store.channels.settle(origin);
      return;
    }
    let unsent = true;
    try {
      const whilePresent: ChannelReply = (value, allows) => reply(value, () => store.channels.mayReply(messageId) && allows?.() !== false);
      const sent = await sendWhileAuthorized(whilePresent, text, canSendNextPart);
      unsent = !sent.ok && sent.outcome === 'failed';
      options.log?.({ event: 'channel-reply', kind: origin.adapter, ok: sent.ok, ...(sent.ok ? {} : { outcome: sent.outcome }) });
    } finally {
      if (!unsent || !signal.aborted) store.channels.settle(origin);
    }
  }

  const receive: ChannelInboundHandler = async (message, reply, signal) => {
    const prior = firstChannelResult(store, message, channelRequestId(message));
    // A message already admitted keeps its first work, even if the channel now aims at another character.
    const botId = prior?.kind === 'message'
      ? store.view().works.find((work) => work.id === prior.workId)?.botId
      : options.botFor?.(message.adapter) ?? store.view().activeBotId;
    if (!botId) return;
    const label = message.adapter === 'telegram' ? 'Telegram' : 'Slack';
    const sender = message.senderName ? ` · ${inboundPrefix(message.senderName, 60)}` : '';
    const text = inboundPrefix(`[${label}${sender}] ${message.text}`, LIMITS.messageChars);
    const { outcome, canSendNextPart } = admit(message, botId, text);
    if (!outcome.ok) throw new Error(refusalOf(outcome.code));
    if (outcome.result.kind !== 'message') return;
    if (outcome.replayed) options.log?.({ event: 'channel-message', kind: message.adapter, ok: true, replayed: true });
    else options.worker.sync();
    await answer(message, outcome.result, reply, signal, canSendNextPart);
  };

  async function resume(owed: ChannelOrigin, reply: ChannelReply, signal: AbortSignal): Promise<void> {
    const request = signal.aborted ? null : store.channels.owedRequest(owed);
    if (!request) return;
    const prior = store.commandResult(channelRequestId(owed));
    const proof = prior?.kind === 'message' && prior.messageId === request.messageId ? admit(owed, request.botId, request.text) : null;
    if (!proof?.outcome.ok || proof.outcome.result.kind !== 'message') {
      store.channels.settle(owed);
      throw new Error(WITHHELD);
    }
    options.log?.({ event: 'channel-message', kind: owed.adapter, ok: true, resumed: true });
    await answer(owed, proof.outcome.result, reply, signal, proof.canSendNextPart);
  }

  return Object.assign(receive, { resume });
}

/** Undefined while the work runs, null when it leaves nothing to send. */
function replyText(store: ReplyStore, workId: string): string | null | undefined {
  const view = store.view();
  const work = view.works.find((w) => w.id === workId);
  if (!work) return null;
  if (!FINISHED.has(work.state)) return undefined;
  if (work.state !== 'done' && work.state !== 'review') return 'La réponse n’a pas pu être produite. Réessayez depuis le PC.';
  const answer = view.messages.filter((m) => m.workId === workId && m.role === 'assistant').at(-1);
  // The turn was told to answer in plain text; a visual block it wrote anyway becomes a line naming it.
  return answer?.text.trim() ? inlineVisuals().replaceInlineVisualsForChannel(answer.text) : null;
}

function waitForReply(store: ReplyStore, workId: string, signal: AbortSignal, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let unsubscribe = () => {};
    const finish = (value: string | null) => {
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener('abort', aborted);
      resolve(value);
    };
    const aborted = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    signal.addEventListener('abort', aborted, { once: true });
    const check = () => {
      const value = replyText(store, workId);
      if (value !== undefined) finish(value);
    };
    unsubscribe = store.onChange(check);
    if (signal.aborted) aborted();
    else check();
  });
}
