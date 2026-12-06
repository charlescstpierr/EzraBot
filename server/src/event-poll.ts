import { z } from 'zod';
import { createPolledDelivery, type VerifiedDelivery } from './event-ingress.js';
import type { PollCommit, PolledPage } from './events.js';

/** No pull connector asks its provider more often than this. */
export const POLL_FLOOR_MS = 60_000;
/** The longest wait after failures in a row. */
export const POLL_BACKOFF_MAX_MS = 30 * 60_000;
export const POLL_PAGE_ITEMS = 100;

const PageSchema = z.strictObject({
  items: z.array(z.unknown()).max(POLL_PAGE_ITEMS),
  cursor: z.string().min(1).max(1024),
});

/**
 * A provider this server asks for new events, from the cursor it committed last. A null cursor asks from the start the
 * provider chooses. The connector owns its connection and its credentials; it never sees the store.
 */
export type PollSource = {
  transport: string;
  fetch(cursor: string | null, signal: AbortSignal): Promise<unknown>;
};

export type PollStore = {
  eventCursor(transport: string): string | null;
  commitPolledEvents(page: PolledPage): PollCommit;
};

export type PollEvent = { event: 'events.poll'; transport: string; ok: boolean; items?: number; malformed?: number; admitted?: number; advanced?: boolean; waitMs: number };

export type PollerOptions = {
  source: PollSource;
  store: PollStore;
  /** Called after a commit that admitted a work, so the worker claims it. */
  wake(): void;
  signal: AbortSignal;
  /** Raised to the floor when lower. */
  intervalMs?: number;
  /** For tests only: production keeps `POLL_FLOOR_MS`. */
  floorMs?: number;
  maxBackoffMs?: number;
  log?: (entry: PollEvent) => void;
};

/** Waits `ms`, or less when the signal aborts first. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Settles with `work`, or rejects as soon as `signal` aborts: a source that ignores its signal never holds the poller. */
function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // A late answer or failure after the abort is dropped: nothing is decided from it. Observed first, so an abort raised
  // inside `fetch` cannot leave a later rejection unhandled.
  work.catch(() => {});
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  let stop = () => {};
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(new Error('aborted'));
    signal.addEventListener('abort', stop, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener('abort', stop));
}

/**
 * Polls one source until the signal aborts. Each page is decided and its cursor committed in one store transaction, so
 * a crash before the commit polls the same page again and every item already kept answers as a duplicate.
 * A failed fetch, a malformed page or a page the store could not keep whole doubles the wait, up to `maxBackoffMs`.
 */
export async function runEventPoller(options: PollerOptions): Promise<void> {
  const { source, store, signal } = options;
  const interval = Math.max(options.intervalMs ?? 0, options.floorMs ?? POLL_FLOOR_MS);
  const ceiling = Math.max(options.maxBackoffMs ?? POLL_BACKOFF_MAX_MS, interval);
  const log = options.log ?? (() => {});
  let failures = 0;
  while (!signal.aborted) {
    let entry: Omit<PollEvent, 'waitMs'>;
    try {
      const page = PageSchema.safeParse(await untilAbort(source.fetch(store.eventCursor(source.transport), signal), signal));
      if (signal.aborted) break;
      if (!page.success) throw new Error('Page de lecture périodique invalide');
      const deliveries = page.data.items.map(item => createPolledDelivery(source.transport, item)).filter((delivery): delivery is VerifiedDelivery => delivery !== null);
      const commit = store.commitPolledEvents({ transport: source.transport, cursor: page.data.cursor, deliveries });
      const admitted = commit.outcomes.filter(outcome => outcome.status === 'new' && outcome.outcome === 'admitted').length;
      if (admitted) options.wake();
      failures = commit.advanced ? 0 : failures + 1;
      entry = { event: 'events.poll', transport: source.transport, ok: commit.advanced, items: page.data.items.length, malformed: page.data.items.length - deliveries.length, admitted, advanced: commit.advanced };
    } catch {
      if (signal.aborted) break;
      failures += 1;
      entry = { event: 'events.poll', transport: source.transport, ok: false };
    }
    const waitMs = Math.min(interval * 2 ** Math.min(failures, 16), ceiling);
    log({ ...entry, waitMs });
    await pause(waitMs, signal);
  }
}
