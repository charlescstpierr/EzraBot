import { performance } from 'node:perf_hooks';

/**
 * What one turn may use when its tools need more than the shared limits (5 rounds of calls, 5 minutes). Only `TurnTools` carries it:
 * a turn without it keeps the shared limits of its engine.
 */
export type TurnLimits = {
  /** Rounds of tool calls, for an engine that counts them. */
  rounds: number;
  /** How long the turn may last, without the time spent waiting for the person. */
  ms: number;
  /** The time spent waiting for the person so far, a wait that still runs included. The one who waits bounds each wait. */
  waitedMs(): number;
};

/** How often the clock looks again while a wait for the person holds the last instants of a turn. */
const LOOK_AGAIN_MS = 100;

/** Calls `onEnd` once the turn used its time: `ms`, or the turn's own limit. Returns what stops this clock. */
export function turnClock(ms: number, limits: TurnLimits | undefined, onEnd: () => void): () => void {
  if (!limits) {
    const timer = setTimeout(onEnd, ms);
    return () => clearTimeout(timer);
  }
  const startedAt = performance.now();
  let timer: NodeJS.Timeout;
  const look = () => {
    const left = limits.ms + limits.waitedMs() - (performance.now() - startedAt);
    if (left > 0) timer = setTimeout(look, Math.max(left, LOOK_AGAIN_MS));
    else onEnd();
  };
  timer = setTimeout(look, limits.ms);
  return () => clearTimeout(timer);
}
