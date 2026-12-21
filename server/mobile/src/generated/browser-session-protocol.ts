export const BROWSER_SESSIONS_PATH = '/api/browser-sessions';
/** Every chat tool over a session is named with this prefix. Only a request typed in the PC chat is told of them. */
export const BROWSER_SESSION_TOOL_PREFIX = 'browser_session_';
export const MAX_STREAM_VIEWERS = 4;
/** The page size in CSS pixels. Human mouse coordinates are in this space. */
export const BROWSER_VIEWPORT = { width: 1280, height: 800 } as const;
/** The named keys a controller may press, with their Windows virtual key codes. A printable character goes as text instead. */
export const BROWSER_KEYS: Readonly<Record<string, number>> = {
  Enter: 13, Tab: 9, Backspace: 8, Delete: 46, Escape: 27, Home: 36, End: 35, PageUp: 33, PageDown: 34, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
};

export type BrowserSessionMode = 'observing' | 'pausing_agent' | 'control' | 'paused' | 'closed';
export type BrowserSessionErrorCode =
  | 'not_found' | 'exists' | 'closed' | 'observe_only' | 'busy' | 'limit' | 'bad_url' | 'other_host' | 'bad_input' | 'failed' | 'timeout'
  | 'takeover_pending' | 'human_control' | 'conflict' | 'pause_timeout' | 'pause_failed' | 'stale_lease' | 'stale_session' | 'clipboard_disabled'
  | 'forbidden' | 'unsupported' | 'method' | 'viewers' | 'denied' | 'bad_target' | 'stale_target' | 'pilot_busy';

/**
 * The one node an agent step acts on, bound before the PC is asked: its role and name from Chromium's accessibility tree,
 * the text of its row, and its zone in page pixels of `BROWSER_VIEWPORT`. A change to any of them before the gesture spends the approval.
 */
export type BrowserSessionTarget = { role: string; name: string; context: string; box: { x: number; y: number; width: number; height: number } };
/**
 * An agent step that changes the page and waits for the person on the PC: `POST /:id/approval` answers it. A `scroll` names the
 * direction in `detail` and has the page as its target: role `document`, the page title, its position, and the whole view as its zone.
 */
export type BrowserSessionApproval = { id: string; action: 'click' | 'type' | 'scroll'; detail: string; requestedAt: number; target: BrowserSessionTarget };
/** The chat work whose Bot opened the session. Null for a session opened from the PC panel. */
export type BrowserSessionOrigin = { workId: string };
/**
 * The PC conversation whose Bot alone reaches the session: the one whose Bot opened it, or the one the person attached it to
 * with `POST /:id/attach`. `threadId` is the conversation's id, the Bot's id for its first one. Null: no Bot reaches it.
 */
export type BrowserSessionThread = { botId: string; threadId: string };
/**
 * The last gesture a Bot sent in the session, as its SQLite receipt keeps it: no page text, address or selector.
 * `unverified` is « à vérifier » and `observed` proves nothing outside the page. `locked`: the gesture has no reliable end, so no new
 * gesture of its work leaves there until the person checks the page and answers `POST /:id/unlock`.
 */
export type BrowserSessionReceipt = {
  id: string; action: 'click' | 'type' | 'scroll'; state: 'sent' | 'refused' | 'unverified' | 'observed' | 'unknown'; sentAt: string; endedAt: string | null;
  locked: boolean;
};
/**
 * What the page sees of a session. No container name, DevTools pipe, host path or lease id. `instance` is opaque and new for
 * each opening: `POST /:id/attach` names it, so a page that saw an earlier session under the same id attaches nothing.
 */
export type BrowserSessionView = {
  id: string; mode: BrowserSessionMode; generation: number; url: string; viewerCount: number; lastActivityAt: number; hasFrame: boolean; frameSeq: number;
  approval: BrowserSessionApproval | null; origin: BrowserSessionOrigin | null; thread: BrowserSessionThread | null;
  instance: string; receipt: BrowserSessionReceipt | null;
};
/** The `session` SSE event: a full view, or the mode and the reason when the stream ends early. */
export type BrowserSessionStreamState = Pick<BrowserSessionView, 'id' | 'mode'> & Partial<BrowserSessionView> & { error?: string; code?: BrowserSessionErrorCode };
/** The `frame` SSE event: one screencast PNG in base64. */
export type BrowserSessionFrameEvent = { frameSeq: number; width: number; height: number; capturedAt: number; png: string };
/** Sent only to the controller that took the session. `/input` needs `leaseId` and `generation` back. */
export type BrowserSessionLease = { leaseId: string; generation: number; acquiredAt: string };
export type BrowserSessionSnapshot = { url: string; text: string; truncated: boolean };
export type BrowserSessionUncertainAction = { action: 'navigate' | 'click' | 'type' | 'scroll'; at: number; generation: number; status: 'unknown' };
export type BrowserSessionReply =
  | {
    ok: true; session?: BrowserSessionView; sessions?: BrowserSessionView[]; lease?: BrowserSessionLease; snapshot?: BrowserSessionSnapshot | null;
    uncertainActions?: BrowserSessionUncertainAction[];
  }
  | { ok: false; code: BrowserSessionErrorCode; error: string };
