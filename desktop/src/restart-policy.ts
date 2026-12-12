export const DEFAULT_DELAYS_MS: readonly number[] = [1_000, 3_000, 10_000];
/** Only the restarts of the last minute count: an older crash has aged out. */
export const RESTART_WINDOW_MS = 60_000;

export type RestartDecision = { action: 'restart'; attempt: number; delayMs: number } | { action: 'give_up'; attempts: number };

export type RestartPolicy = {
  /** The server stopped without being asked, or failed to start during a recovery. */
  nextRestart(now: number): RestartDecision;
  /** The person asked for a new start: the count begins again. */
  reset(): void;
};

/** Bounded backoff for unexpected server exits: at most one restart per delay within any sliding window, then the person decides. */
export function createRestartPolicy(delays: readonly number[] = DEFAULT_DELAYS_MS, windowMs = RESTART_WINDOW_MS): RestartPolicy {
  let attempts: number[] = [];
  return {
    nextRestart(now) {
      attempts = attempts.filter(at => now - at < windowMs);
      if (attempts.length >= delays.length) return { action: 'give_up', attempts: attempts.length };
      attempts.push(now);
      return { action: 'restart', attempt: attempts.length, delayMs: delays[attempts.length - 1]! };
    },
    reset() {
      attempts = [];
    },
  };
}
