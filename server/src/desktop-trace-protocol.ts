// docs/desktop.md#trace-des-gestes
/**
 * What the Bot did on the desktop and how long it took, as the PC chat reads it (#535). Served by the PC server only: the
 * phone server and the Bot have no route to it. Codes and durations only: never a text, a key, a place, a target or an image.
 */
export const DESKTOP_TRACE_PATH = '/api/desktop/trace';

/**
 * `not_asked`: a sensitive gesture without its zone, or of a sort already refused. `not_confirmed`: the person said no, or nothing.
 * `stopped`: the person stopped the Bot during this gesture or its question. `unknown`: no reliable answer, it may have acted.
 */
export const DESKTOP_OUTCOMES = ['shown', 'done', 'refused', 'not_asked', 'not_confirmed', 'changed', 'stopped', 'unknown'] as const;
export type DesktopOutcome = (typeof DESKTOP_OUTCOMES)[number];

export type DesktopStepView = {
  /** `look`, or a gesture: `click`, `double_click`, `right_click`, `scroll`, `keys`, `type`. */
  action: string;
  /** What the person was asked about, for a sensitive gesture. */
  effect: string | null;
  outcome: DesktopOutcome;
  /** From the Bot's call to the image that answers it, without the person's time. Null: the server never saw its end. */
  ms: number | null;
  /** The time the person took to answer. Null without a question. */
  waitedMs: number | null;
};

export type DesktopMeasures = {
  /** The whole turn, the person's time included. Null: the server never saw its end. */
  totalMs: number | null;
  waitedMs: number;
  gestures: number;
  done: number;
  /** Images the model received. */
  images: number;
  questions: number;
  /** `closed`: the session with GNOME ended before the turn, and this server does not know why. */
  stop: 'person' | 'closed' | null;
  /** Nearest rank, on the gestures done whose duration is known. */
  p50Ms: number | null;
  p95Ms: number | null;
  /** As the engine reported them, or null. */
  tokens: number | null;
  costUsdMicros: number | null;
};

/** `messageId`: the reply of the turn, or its request when the turn gave no reply. */
export type DesktopTurnTrace = { attemptId: string; messageId: string; measures: DesktopMeasures; steps: DesktopStepView[] };
export type DesktopTraceReply = { ok: true; turns: DesktopTurnTrace[] };
