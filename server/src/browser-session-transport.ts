import type { BrowserSessionFrameEvent, BrowserSessionStreamState } from './browser-session-protocol.js';

/**
 * `GET /:id/stream` answers with one of these media types only when `Accept` names it; otherwise it answers `text/event-stream`.
 * The server prefers v2, then v1. Each event is a big-endian uint32 byte count, then that many bytes of UTF-8 JSON `BrowserStreamHeader`,
 * then `length` raw bytes: the PNG for a frame, or for a patch (v2 only) the bytes of each range in order.
 */
export const BROWSER_STREAM_BINARY = 'application/vnd.ezrabot.browser.v1';
export const BROWSER_STREAM_PATCH = 'application/vnd.ezrabot.browser.v2';
export const BROWSER_FRAME_MAX_BYTES = 4 * 1024 * 1024;
export const BROWSER_STREAM_HEADER_MAX_BYTES = 4 * 1024 * 1024;
export const BROWSER_PATCH_MAX_RANGES = 64;

type FrameMeta = Omit<BrowserSessionFrameEvent, 'png'>;

/**
 * `patch` rebuilds frame `data.frameSeq` from frame `base`, the last frame this stream delivered, with the same width and height:
 * `size` bytes, the base bytes at the same offsets, then each `[offset, size]` range in `ranges` replaced by the next bytes of the payload.
 * Ranges are sorted and disjoint, their sizes add up to `length`, and they cover every byte past the end of the base.
 */
export type BrowserStreamHeader =
  | { event: 'session'; data: BrowserSessionStreamState }
  | { event: 'frame'; data: FrameMeta; length: number }
  | { event: 'patch'; data: FrameMeta; base: number; size: number; ranges: [number, number][]; length: number };
