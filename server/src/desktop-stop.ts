// docs/desktop.md#arrêt-et-reprise-de-la-main
import { z } from 'zod';
import { createDriverLease, STOP_CAUSES, STOP_KINDS, type Clock, type DriverLease, type StopCause, type StopKind } from './driver-lease.js';
import { DESKTOP_MODE_REF } from './protocol.js';

/** The server's own driver: the Chromium sessions of « Navigateur des Bots ». */
export const BROWSER_DRIVER = 'browser';
/** Three renewals fit in one lease: one late answer never stops a gesture. */
export const LEASE_RENEW_MS = 150;
/** How long a gesture waits for the first renewal before it gives up without reading the page. */
export const LEASE_BIND_MS = 1_000;

const Generation = z.number().int().nonnegative();
const StopMessage = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('desktop:lease:answer'), driver: z.literal(BROWSER_DRIVER), nonce: z.uuid(),
    generation: Generation, epoch: Generation, granted: z.boolean(),
  }),
  z.strictObject({ type: z.literal('desktop:stop:cause'), generation: Generation, epoch: Generation, cause: z.enum(STOP_CAUSES) }),
  // Not strict: a field this server does not know never holds back a stop.
  z.object({
    type: z.literal('desktop:stop'), kind: z.enum(STOP_KINDS), generation: Generation, epoch: Generation, granted: z.boolean(),
    ref: z.string().regex(DESKTOP_MODE_REF).optional(),
  }),
]);
const STOP_MESSAGES: readonly unknown[] = StopMessage.options.map(({ shape }) => shape.type.value);

export type DesktopStopOut =
  | { type: 'desktop:lease:challenge'; driver: typeof BROWSER_DRIVER; nonce: string; generation: number }
  | { type: 'desktop:stop:done'; driver: typeof BROWSER_DRIVER; generation: number; at: number; lastDepartureAt: number | null };

export type DesktopStopChannel = {
  send(message: DesktopStopOut): boolean;
  on(event: 'message', listener: (message: unknown) => void): void;
};

/** A gesture bound to the lease: it may leave only under `generation`, and renewals run until `release`. */
export type BoundLease =
  | { ok: true; generation: number; release(): void }
  | { ok: false; reason: 'held' | 'silent'; release(): void };

export type DesktopStops = {
  /** Holds the renewals and waits for a valid lease, so the step binds to the current generation. */
  bind(signal?: AbortSignal): Promise<BoundLease>;
  /** The final synchronous check of a gesture: `leave` runs only while the lease holds, and says whether the command left. */
  depart(generation: number, leave?: () => boolean): boolean;
  readonly lease: DriverLease;
};

/** Sends a fresh challenge every few ms while at least one gesture holds the lease, and nothing otherwise. */
function renewer(lease: DriverLease, channel: DesktopStopChannel, renewMs: number): { hold: () => void; release: () => void } {
  let holders = 0;
  let renewing: NodeJS.Timeout | null = null;
  const challenge = () => {
    const { nonce, generation } = lease.challenge();
    channel.send({ type: 'desktop:lease:challenge', driver: BROWSER_DRIVER, nonce, generation });
  };
  return {
    hold() {
      holders++;
      if (renewing) return;
      challenge();
      renewing = setInterval(challenge, renewMs);
      renewing.unref();
    },
    release() {
      holders--;
      if (holders > 0 || !renewing) return;
      clearInterval(renewing);
      renewing = null;
    },
  };
}

/**
 * The server end of the stop contract, on the private channel of the desktop app. The Chromium driver renews its lease
 * only while a gesture holds it, so an idle server sends nothing. A stop revokes the lease before anything else, confirms
 * it, then asks the server to end the turn of the desktop mode.
 */
export function serveDesktopStops(channel: DesktopStopChannel, options: {
  onStop(kind: StopKind, ref: string | null, cause?: StopCause): void;
  clock?: Clock;
  renewMs?: number;
  bindMs?: number;
}): DesktopStops {
  const lease = createDriverLease(BROWSER_DRIVER, options.clock ? { clock: options.clock } : {});
  const renewMs = options.renewMs ?? LEASE_RENEW_MS;
  const bindMs = options.bindMs ?? LEASE_BIND_MS;
  const { hold, release } = renewer(lease, channel, renewMs);
  const waiters = new Set<() => void>();
  /** Counts the answers and stops heard. A lease idle since a takeover may be given back meanwhile: only a fresh word counts. */
  let heard = 0;
  const wake = () => {
    heard++;
    for (const waiter of [...waiters]) waiter();
  };

  /** The cause said last, for the stop that comes right after it. */
  let told: { generation: number; epoch: number; cause: StopCause } | null = null;
  const causeOf = (stop: { generation: number; epoch: number }) => (told?.generation === stop.generation && told.epoch === stop.epoch ? told.cause : undefined);

  channel.on('message', raw => {
    const type = typeof raw === 'object' && raw !== null ? (raw as { type?: unknown }).type : undefined;
    if (!STOP_MESSAGES.includes(type)) return;
    const parsed = StopMessage.safeParse(raw);
    if (!parsed.success) return;
    const message = parsed.data;
    if (message.type === 'desktop:lease:answer') {
      lease.answer(message);
      wake();
      return;
    }
    if (message.type === 'desktop:stop:cause') {
      told = message;
      return;
    }
    const done = lease.revoke(message);
    channel.send({ type: 'desktop:stop:done', ...done, driver: BROWSER_DRIVER });
    wake();
    const cause = causeOf(message);
    told = null;
    options.onStop(message.kind, message.ref ?? null, cause);
  });

  return {
    lease,
    depart: (generation, leave) => lease.depart(generation, leave),
    bind(signal) {
      hold();
      const since = heard;
      let released = false;
      const once = () => {
        if (released) return;
        released = true;
        release();
      };
      return new Promise<BoundLease>(resolve => {
        const finish = (bound: BoundLease) => {
          waiters.delete(check);
          clearTimeout(timeout);
          signal?.removeEventListener('abort', silent);
          if (!bound.ok) once();
          resolve(bound);
        };
        const check = () => {
          const generation = lease.generation();
          const refusal = lease.refusal(generation);
          if (refusal === null) finish({ ok: true, generation, release: once });
          else if (refusal === 'held' && heard > since) finish({ ok: false, reason: 'held', release: once });
        };
        const silent = () => finish({ ok: false, reason: 'silent', release: once });
        const timeout = setTimeout(silent, bindMs);
        signal?.addEventListener('abort', silent, { once: true });
        waiters.add(check);
        check();
      });
    },
  };
}
