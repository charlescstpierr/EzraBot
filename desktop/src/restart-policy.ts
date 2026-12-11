export const DEFAULT_DELAYS_MS: readonly number[] = [1_000, 3_000, 10_000];
/** A server that ran this long was healthy: its next crash starts the count again. */
export const HEALTHY_WINDOW_MS = 60_000;

export type RestartDecision = { action: 'restart'; attempt: number; delayMs: number } | { action: 'give_up'; attempts: number };

export type RestartPolicy = {
  /** The server announced `ready` at `now`. */
  recordReady(now: number): void;
  /** The server stopped without being asked, or failed to start during a recovery. */
  nextRestart(now: number): RestartDecision;
  /** The person asked for a new start: the count begins again. */
  reset(): void;
};

/** Bounded backoff for unexpected server exits: one attempt per delay, then the person decides. */
export function createRestartPolicy(delays: readonly number[] = DEFAULT_DELAYS_MS, healthyWindowMs = HEALTHY_WINDOW_MS): RestartPolicy {
  let failures = 0;
  let readyAt: number | null = null;
  return {
    recordReady(now) {
      readyAt = now;
    },
    nextRestart(now) {
      if (readyAt !== null && now - readyAt >= healthyWindowMs) failures = 0;
      readyAt = null;
      const delayMs = delays[failures];
      if (delayMs === undefined) return { action: 'give_up', attempts: failures };
      failures++;
      return { action: 'restart', attempt: failures, delayMs };
    },
    reset() {
      failures = 0;
      readyAt = null;
    },
  };
}
