import { createHash } from 'node:crypto';
import { ChannelConfigError, type ChannelInboundMessage, type ChannelKind } from './channel-adapter.js';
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
  if (!entries.every((entry) => SENDER_ID[kind].test(entry))) throw new ChannelConfigError(SENDER_HINT[kind]);
  return [...new Set(entries)];
}

/** Keeps the prefix, the first two and the last two characters. Short identifiers keep only their prefix. */
export function maskChannelId(prefix: 'chat' | 'user', id: string): string {
  return id.length <= 4 ? `${prefix}:••••` : `${prefix}:${id.slice(0, 2)}••••${id.slice(-2)}`;
}

/** `direct`: the personal context. `private`: a private chat kept apart. `room`: a room. */
type Entered = 'direct' | 'private' | 'room';

/**
 * Where a channel message enters. A private chat whose sender the PC designated on this account reaches the personal
 * context. A room is one chat of one account. Any other private chat is one sender of its chat, with its own thread
 * and a key no room shares. The transport signs what the message entered, so a redelivery that changes it is refused.
 */
export function channelEntry(message: ChannelInboundMessage, designated: boolean): {
  conversation: NonNullable<DispatchContext['channelConversation']>;
  transport: string;
} {
  const label = message.adapter === 'telegram' ? 'Telegram' : 'Slack';
  let entered: Entered = 'room';
  if (message.conversation === 'direct') entered = designated ? 'direct' : 'private';
  const transport = JSON.stringify([message.adapter, message.accountId, message.chatId, message.threadKey, message.senderId, message.messageId, entered]);
  if (entered === 'direct') return { conversation: { kind: 'direct', accountId: message.accountId, senderId: message.senderId }, transport };
  const own = entered === 'private' ? [message.senderId] : [];
  const key = createHash('sha256').update(JSON.stringify([message.adapter, message.accountId, message.chatId, ...own])).digest('hex');
  const title = entered === 'private'
    ? `Privé ${label} ${maskChannelId('user', message.senderId).slice('user:'.length)}`
    : `Salon ${label} ${maskChannelId('chat', message.chatId).slice('chat:'.length)}`;
  return { conversation: { kind: 'room', key, title }, transport };
}
