// docs/desktop.md#arrêt-et-reprise-de-la-main
/**
 * The person's stop point, in the main process: the authority of the stop contract (driver-lease.ts). It closes the
 * local right at once, then tells each driver. The server's Chromium driver renews its lease on the private channel;
 * the GNOME desktop driver (#392) attaches in this process. Kept free of Electron so the tests call it directly.
 */
import type { ModeLink } from './desktop-mode';
import {
  createStopAuthority, type Answer, type Clock, type Grant, type Revocation, type StopAuthority, type StopCause, type StopKind, type StopRecord,
} from './driver-lease';

/** The server's driver: the Chromium sessions of « Navigateur des Bots ». */
export const BROWSER_DRIVER = 'browser';
const NONCE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** What the main process sends the server about the Chromium driver's lease. */
export type StopMessage =
  | ({ type: 'desktop:lease:answer'; driver: typeof BROWSER_DRIVER } & Answer)
  /** Who asked for the stop that comes right after, which `generation` and `epoch` name. */
  | { type: 'desktop:stop:cause'; generation: number; epoch: number; cause: StopCause }
  /** Never with one more field, such as the cause: the strict schema of an older server would drop the whole stop. */
  | ({ type: 'desktop:stop'; ref?: string } & Omit<Revocation, 'cause'>);

/** The private channel to the server, as the stops use it. */
export type StopLink = Pick<ModeLink, 'connected' | 'on' | 'off'> & { send(message: StopMessage): boolean };

export type DesktopStops = {
  readonly authority: StopAuthority;
  /** The channel to the server, or null when the server is gone. Its Chromium driver attaches with it. */
  attach(link: StopLink | null): void;
  /**
   * Revokes every driver now and resolves once each one confirmed or surely expired: at most LEASE_MS later.
   * `ref` names the desktop mode whose turn ends. `mute` resolves at once: it reaches no driver.
   */
  stop(kind: StopKind, options?: { ref?: string | null; requestedAt?: number | undefined; cause?: StopCause | undefined }): Promise<StopRecord | null>;
  /** The person gives the hand back: a new authorization. Null when the hand was not taken. */
  restore(): Grant | null;
};

/** The delays of one stop, from the person's request, in milliseconds: what the log keeps, never a text or a reference. */
export function stopTimeline(record: StopRecord): Record<string, unknown> {
  const since = (at: number | null) => (at === null ? null : Math.round((at - record.requestedAt) * 10) / 10);
  return {
    kind: record.kind,
    generation: record.generation,
    revokeMs: since(record.revokedAt),
    settleMs: since(record.settledAt),
    drivers: Object.fromEntries(Object.entries(record.drivers).map(([name, driver]) => [name, {
      confirmMs: since(driver.confirmedAt), expiredMs: since(driver.expiredAt), lastDepartureMs: since(driver.lastDepartureAt),
    }])),
  };
}

export function createDesktopStops(options: { log(event: Record<string, unknown>): void; clock?: Clock }): DesktopStops {
  const authority = createStopAuthority(options.clock ? { clock: options.clock } : {});
  let link: StopLink | null = null;
  let detach = () => {};
  /** The desktop mode the next revocation names, so the server ends that turn only. */
  let scope: string | null = null;
  const waiting = new Set<{ generation: number; resolve(record: StopRecord): void }>();

  authority.onSettled(record => {
    // A stop with nothing to wait for settles inside `stop`: its request is logged first.
    queueMicrotask(() => options.log({ event: 'stop-settled', ...stopTimeline(record) }));
    // A later stop covers the earlier ones: its expiry counts every renewal they granted.
    for (const wait of [...waiting]) {
      if (wait.generation > record.generation) continue;
      waiting.delete(wait);
      wait.resolve(record);
    }
  });

  const send = (target: StopLink, message: StopMessage) => {
    if (target.connected && !target.connected()) return;
    try {
      target.send(message);
    } catch {
      // A closed channel: the server's lease runs out on its own.
    }
  };
  const onMessage = (raw: unknown) => {
    if (!isRecord(raw) || raw.driver !== BROWSER_DRIVER || !link) return;
    if (raw.type === 'desktop:lease:challenge' && typeof raw.nonce === 'string' && NONCE.test(raw.nonce) && isCount(raw.generation)) {
      const answer = authority.answer(BROWSER_DRIVER, { nonce: raw.nonce, generation: raw.generation });
      send(link, { type: 'desktop:lease:answer', driver: BROWSER_DRIVER, ...answer });
      return;
    }
    if (raw.type === 'desktop:stop:done' && isCount(raw.generation) && isTime(raw.at) && (raw.lastDepartureAt === null || isTime(raw.lastDepartureAt))) {
      authority.confirm({ driver: BROWSER_DRIVER, generation: raw.generation, at: raw.at, lastDepartureAt: raw.lastDepartureAt });
    }
  };

  return {
    authority,
    attach(next) {
      detach();
      link?.off('message', onMessage);
      link = next;
      if (!next) {
        detach = () => {};
        return;
      }
      next.on('message', onMessage);
      detach = authority.attach(BROWSER_DRIVER, ({ cause, ...revocation }) => {
        const { generation, epoch } = revocation;
        if (cause) send(next, { type: 'desktop:stop:cause', generation, epoch, cause });
        send(next, { type: 'desktop:stop', ...revocation, ...(scope ? { ref: scope } : {}) });
      });
    },
    stop(kind, stopOptions = {}) {
      scope = stopOptions.ref ?? null;
      const record = authority.stop(kind, stopOptions.requestedAt, stopOptions.cause);
      scope = null;
      if (!record) return Promise.resolve(null);
      options.log({ event: 'stop-requested', kind, generation: record.generation, pending: authority.pending().length });
      if (record.settledAt !== null) return Promise.resolve(record);
      return new Promise(resolve => { waiting.add({ generation: record.generation, resolve }); });
    },
    restore() {
      const grant = authority.restore();
      if (grant) options.log({ event: 'stop-restored', generation: grant.generation });
      return grant;
    },
  };
}
