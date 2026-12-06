export const BROWSER_SESSIONS_PATH = '/api/browser-sessions';
export const MAX_STREAM_VIEWERS = 4;

export type BrowserSessionMode = 'observing' | 'paused' | 'closed';
export type BrowserSessionErrorCode =
  | 'not_found' | 'exists' | 'closed' | 'observe_only' | 'busy' | 'limit' | 'bad_url' | 'other_host' | 'bad_input' | 'failed' | 'timeout'
  | 'forbidden' | 'unsupported' | 'method' | 'viewers';

/** What the page sees of a session. No container name, DevTools pipe or host path. */
export type BrowserSessionView = {
  id: string; mode: BrowserSessionMode; generation: number; url: string; viewerCount: number; lastActivityAt: number; hasFrame: boolean; frameSeq: number;
};
/** The `session` SSE event: a full view, or the mode and the reason when the stream ends early. */
export type BrowserSessionStreamState = Pick<BrowserSessionView, 'id' | 'mode'> & Partial<BrowserSessionView> & { error?: string; code?: BrowserSessionErrorCode };
/** The `frame` SSE event: one screencast PNG in base64. */
export type BrowserSessionFrameEvent = { frameSeq: number; width: number; height: number; capturedAt: number; png: string };
export type BrowserSessionReply =
  | { ok: true; session?: BrowserSessionView; sessions?: BrowserSessionView[] }
  | { ok: false; code: BrowserSessionErrorCode; error: string };
