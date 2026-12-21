import { createHash } from 'node:crypto';
import { ChannelConfigError, type ChannelInboundMessage, type ChannelKind, type ChannelReply } from './channel-adapter.js';
import type { ChannelLedger } from './channel-ledger.js';
import type { DispatchContext } from './store.js';

const SENDER_ID: Record<ChannelKind, RegExp> = { telegram: /^[1-9]\d{0,19}$/, slack: /^[UW][A-Z0-9]{2,40}$/ };
const SENDER_HINT: Record<ChannelKind, string> = {
  telegram: 'Une personne désignée s’indique par son numéro Telegram, sans @ ni préfixe.',
  slack: 'Une personne désignée s’indique par son identifiant Slack, qui commence par U ou W.',
};

/**
 * The stable sender ids the PC designates: a Telegram user number or a Slack user id. A name, a `@handle` or a chat is
 * refused, since none of them proves who writes.
 */
export function parseChannelSenders(kind: ChannelKind, entries: readonly string[]): string[] {
  for (const entry of entries) {
    if (!SENDER_ID[kind].test(entry) || (kind === 'telegram' && !Number.isSafeInteger(Number(entry)))) {
      throw new ChannelConfigError(SENDER_HINT[kind]);
    }
  }
  return [...new Set(entries)];
}

/** Keeps the prefix, the first two and the last two characters. Short identifiers keep only their prefix. */
export function maskChannelId(prefix: 'chat' | 'user', id: string): string {
  return id.length <= 4 ? `${prefix}:••••` : `${prefix}:${id.slice(0, 2)}••••${id.slice(-2)}`;
}

type Entered = 'personal' | 'private' | 'room';

const WITHHELD_REPLY = 'Réponse retenue : cette personne n’est plus désignée pour le contexte personnel. Rien n’a été envoyé.';
const CUT_REPLY = 'Réponse interrompue : cette personne n’est plus désignée pour le contexte personnel. La livraison reste incertaine. '
  + 'Ce qui est déjà parti ne peut pas être repris.';

export function channelEntry(message: ChannelInboundMessage, ledger: Pick<ChannelLedger, 'currentDesignationId'>): {
  conversation: NonNullable<DispatchContext['channelConversation']>;
  transport: string;
  canSendNextPart: () => boolean;
} {
  const designation = message.conversation === 'direct' ? ledger.currentDesignationId(message) : null;
  const canSendNextPart = () => designation === null || ledger.currentDesignationId(message) === designation;
  const label = message.adapter === 'telegram' ? 'Telegram' : 'Slack';
  let entered: Entered = 'room';
  if (message.conversation === 'direct') entered = designation === null ? 'private' : 'personal';
  const signed = [message.adapter, message.accountId, message.chatId, message.threadKey, message.senderId, message.messageId, entered];
  const transport = JSON.stringify(entered === 'personal' ? [...signed, designation] : signed);
  if (entered === 'personal') return { conversation: { kind: 'direct', accountId: message.accountId, senderId: message.senderId }, transport, canSendNextPart };
  const own = entered === 'private' ? [message.senderId] : [];
  const key = createHash('sha256').update(JSON.stringify([message.adapter, message.accountId, message.chatId, ...own])).digest('hex');
  const title = entered === 'private'
    ? `Privé ${label} ${maskChannelId('user', message.senderId).slice('user:'.length)}`
    : `Salon ${label} ${maskChannelId('chat', message.chatId).slice('chat:'.length)}`;
  return { conversation: { kind: entered, key, title }, transport, canSendNextPart };
}

export async function sendWhileAuthorized(reply: ChannelReply, text: string, canSendNextPart: () => boolean) {
  if (!canSendNextPart()) throw new Error(WITHHELD_REPLY);
  const sent = await reply(text, canSendNextPart);
  if (!sent.ok && !canSendNextPart()) throw new Error(sent.outcome === 'failed' ? WITHHELD_REPLY : CUT_REPLY);
  return sent;
}
