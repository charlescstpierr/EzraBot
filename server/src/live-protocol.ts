import { z } from 'zod';

/** What `GET /api/stream` sends. Nothing here is stored: a reload rebuilds the same state from `hello`. */
export const STREAM_PATH = '/api/stream';
export const STREAM_RETRY_MS = 1500;

/**
 * The reply text a chat call has produced so far. Each event carries the whole text, never a delta, so a lost or
 * repeated event changes nothing. `final` closes the call: its saved message arrives with the next `rev`.
 * `n` is the attempt number of the work: an event from an older attempt never replaces a newer one.
 */
export const ReplyPartialSchema = z.strictObject({
  attemptId: z.string(),
  workId: z.string(),
  n: z.number().int().positive(),
  botId: z.string(),
  threadBotId: z.string(),
  seq: z.number().int().nonnegative(),
  reply: z.string(),
  final: z.boolean(),
});
export type ReplyPartial = z.infer<typeof ReplyPartialSchema>;

export const HelloSchema = z.strictObject({ rev: z.number().int(), partials: z.array(ReplyPartialSchema) });
export const RevSchema = z.strictObject({ rev: z.number().int() });
/** Empty signal that the PC browser session list may have changed; carries no page, id, URL or approval data. */
export const BrowserSchema = z.strictObject({});

export type LiveEvent =
  | { event: 'hello'; data: z.infer<typeof HelloSchema> }
  | { event: 'rev'; data: z.infer<typeof RevSchema> }
  | { event: 'reply'; data: ReplyPartial }
  | { event: 'browser'; data: z.infer<typeof BrowserSchema> };
