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
});
export type ChannelStatus = z.infer<typeof ChannelStatusSchema>;
export type ChannelState = ChannelStatus['state'];

export const ChannelsReplySchema = z.strictObject({ ok: z.literal(true), channels: z.array(ChannelStatusSchema) });
