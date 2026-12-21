import { z } from 'zod';

/** The status of one external channel, as `GET /api/channels` returns it. Shared with the browser: no Node import here. */
export const ChannelStatusSchema = z.strictObject({
  kind: z.enum(['telegram', 'slack']),
  configured: z.boolean(),
  running: z.boolean(),
  /** `unconfigured`: no token. `disabled`: kept off by a refusal (empty allowlist, malformed token). */
  state: z.enum(['unconfigured', 'disabled', 'stopped', 'running', 'error']),
  allowlistCount: z.number().int().nonnegative(),
  /** `chat:` or `user:`, then the first two and last two characters only. */
  maskedAllowlist: z.array(z.string().max(80)),
  reason: z.string().max(400).nullable(),
  lastError: z.string().max(400).nullable(),
  /** The PC's last start or stop. A channel stopped from the PC stays stopped after a restart. */
  enabled: z.boolean(),
  /** The character that answers. Null: the active character. */
  botId: z.string().max(200).nullable(),
  /** Sends whose outcome is uncertain. Each blocks its reply until the operator releases it. */
  unknownOutboxCount: z.number().int().nonnegative(),
  /**
   * An opaque random reference to the identified account, drawn again at each new identification and kept in memory
   * only. Null before identification and from the moment the tokens change. A release must send it back.
   */
  accountRef: z.string().max(100).nullable(),
  /**
   * The senders of the verified account whose private chats reach the personal context. Any other private chat keeps its own
   * thread, without profile, memory, document or tool. Empty while the account is not identified.
   */
  personalCount: z.number().int().nonnegative(),
  /** `user:`, then the first two and last two characters only. */
  maskedPersonal: z.array(z.string().max(80)),
});
export type ChannelStatus = z.infer<typeof ChannelStatusSchema>;
export type ChannelState = ChannelStatus['state'];

export const ChannelsReplySchema = z.strictObject({ ok: z.literal(true), channels: z.array(ChannelStatusSchema) });

/**
 * `POST /api/channels/:channel/config`. Each allowlist entry is `chat:<id>`, `user:<id>` or a bare user id; the server
 * checks them again. The page never holds the full list, so it sends a whole new list or none. An absent field keeps its value.
 */
export const ChannelConfigBodySchema = z.strictObject({
  allowlist: z.array(z.string().min(1).max(140)).max(100).optional(),
  botId: z.string().min(1).max(200).nullable().optional(),
}).refine((body) => body.allowlist !== undefined || body.botId !== undefined);
export type ChannelConfigBody = z.infer<typeof ChannelConfigBodySchema>;

/** `POST /api/channels/:channel/release-unknown`: the account reference of the card the operator acts on. */
export const ChannelReleaseBodySchema = z.strictObject({ accountRef: z.string().min(1).max(100) });

/**
 * `POST /api/channels/:channel/personal`: the whole new list of designated senders, for the account the card shows. The
 * page never holds the full list, so it sends a whole new list; an empty one removes every designation of that account.
 */
export const ChannelPersonalBodySchema = z.strictObject({
  accountRef: z.string().min(1).max(100),
  senderIds: z.array(z.string().min(1).max(64)).max(100),
});
