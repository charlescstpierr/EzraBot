import type { BrowserSessionFrameEvent, BrowserSessionStreamState } from './browser-session-protocol.js';

/**
 * `GET /:id/stream` answers with this media type only when `Accept` names it; otherwise it answers `text/event-stream`.
 * Each event is a big-endian uint32 byte count, then that many bytes of UTF-8 JSON `BrowserStreamHeader`,
 * then, for a frame only, `length` raw PNG bytes.
 */
export const BROWSER_STREAM_BINARY = 'application/vnd.ezrabot.browser.v1';
export const BROWSER_FRAME_MAX_BYTES = 4 * 1024 * 1024;
export const BROWSER_STREAM_HEADER_MAX_BYTES = 4 * 1024 * 1024;

export type BrowserStreamHeader =
  | { event: 'session'; data: BrowserSessionStreamState }
  | { event: 'frame'; data: Omit<BrowserSessionFrameEvent, 'png'>; length: number };
