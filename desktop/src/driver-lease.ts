// docs/desktop.md#arrêt-et-reprise-de-la-main
// Copied as desktop/src/driver-lease.ts. desktop/test/driver-lease.test.ts checks that both files stay the same.
/**
 * The stop contract that every driver of the Bot follows (#285): the Chromium driver of the server, the GNOME desktop
 * driver (#392) and any later one. The person's stop point is the authority. Each driver keeps its own lease of at most
 * LEASE_MS, renewed by a challenge used once. The lease ends at LEASE_MS after the driver's own emission of the
 * challenge, never after the answer arrives. A driver checks its lease synchronously just before each input leaves.
 * A late answer, an answer of an older generation, a blocked loop or a lost channel therefore never lets an input leave.
 * No state survives a restart: a new lease starts with no right until the authority answers.
 */

export const LEASE_MS = 500;

/** The four stops a person can ask for. Each one names what it ends. No stop waits for a model. */
export const STOP_KINDS = ['mute', 'interrupt', 'takeover', 'quit'] as const;
export type StopKind = (typeof STOP_KINDS)[number];
/**
 * Who asked for a stop, when it is known: a button or a key of EzraBot, the person's voice, or the dictation that could not exclude an
 * order. It only informs: the stop does the same without it, and is then never said to be the person's.
 */
export const STOP_CAUSES = ['user', 'voice', 'caution'] as const;
export type StopCause = (typeof STOP_CAUSES)[number];

export type StopEffects = {
  /** The microphone closes. */
  microphone: boolean;
  /** The running turn of the conversation stops. */
  turn: boolean;
  /** Every driver lease is revoked: no input leaves under the stopped grant. */
  drivers: boolean;
  /** The task's authorization ends: only a new authorization of the person lets the Bot act again. */
  authorization: boolean;
  /** The desktop mode closes. */
  mode: boolean;
};

export const STOP_EFFECTS: Readonly<Record<StopKind, Readonly<StopEffects>>> = {
  mute: { microphone: true, turn: false, drivers: false, authorization: false, mode: false },
  interrupt: { microphone: false, turn: true, drivers: true, authorization: false, mode: false },
  takeover: { microphone: false, turn: true, drivers: true, authorization: true, mode: false },
  quit: { microphone: true, turn: true, drivers: true, authorization: true, mode: true },
};

/**
 * What the authority grants now. `generation` moves at each stop that reaches the drivers and at each restitution.
 * `epoch` moves at each stop that ends the task's authorization. `granted` is false while the person has the hand.
 */
export type Grant = { generation: number; epoch: number; granted: boolean };
/** A driver asks for a renewal with a nonce it never sent before. */
export type Challenge = { nonce: string; generation: number };
export type Answer = Grant & { nonce: string };
export type Revocation = Grant & { kind: StopKind; cause?: StopCause | undefined };
/** A driver says it applied a revocation. `lastDepartureAt` is its last input that left, in wall-clock milliseconds. */
export type Confirmation = { driver: string; generation: number; at: number; lastDepartureAt: number | null };

/** `now`: monotonic milliseconds, for every deadline. `wall`: epoch milliseconds, only for the timeline of a stop. */
export type Clock = { now(): number; wall(): number };
export const systemClock: Clock = { now: () => performance.now(), wall: () => performance.timeOrigin + performance.now() };

/** Why an input may not leave: the stop moved the generation, the person has the hand, or no valid renewal holds now. */
export type LeaseRefusal = 'stopped' | 'held' | 'expired';
export type AnswerOutcome = 'renewed' | 'held' | 'late' | 'unknown' | 'stale';

export type DriverLease = {
  readonly driver: string;
  /** The generation a new step binds to. The step may act only while `refusal` of it is null. */
  generation(): number;
  epoch(): number;
  /** A new challenge. The driver keeps its local emission time: the renewal counts from there. */
  challenge(): Challenge;
  /** Applies the authority's answer to one of this lease's challenges, once. */
  answer(answer: Answer): AnswerOutcome;
  /** Applies a revocation at once and says so. Every held input is released by the listeners. */
  revoke(revocation: Revocation): Confirmation;
  /** The one synchronous check before an input leaves. */
  refusal(bound: number): LeaseRefusal | null;
  /**
   * `refusal`, then, when it is null, `leave` sends the input in the same step. The departure is recorded only when `leave`
   * says the input left. Without `leave`, the input leaves right after.
   */
  depart(bound: number, leave?: () => boolean): boolean;
  /** Hears each new generation, before any input of it can leave, and each hold of the current one. */
  onRevoked(listener: (grant: Grant) => void): () => void;
};

/** A driver keeps this many challenges in flight at most. An older one can no longer renew the lease. */
const CHALLENGES_IN_FLIGHT = 8;

export function createDriverLease(driver: string, options: { clock?: Clock; nonce?: () => string } = {}): DriverLease {
  const clock = options.clock ?? systemClock;
  const nonce = options.nonce ?? (() => crypto.randomUUID());
  let generation = 0;
  let epoch = 0;
  let held = false;
  let deadline = Number.NEGATIVE_INFINITY;
  let lastDepartureAt: number | null = null;
  const inFlight = new Map<string, number>();
  const listeners = new Set<(grant: Grant) => void>();

  /** A newer grant ends every step of the older one first: no renewal, no challenge in flight, no held input. */
  const move = (grant: Grant) => {
    generation = grant.generation;
    epoch = Math.max(epoch, grant.epoch);
    held = !grant.granted;
    deadline = Number.NEGATIVE_INFINITY;
    inFlight.clear();
    for (const listener of [...listeners]) listener({ generation, epoch, granted: grant.granted });
  };
  /** The person has the hand in this generation: no renewal, and every held input is released now. */
  const hold = () => {
    held = true;
    deadline = Number.NEGATIVE_INFINITY;
    for (const listener of [...listeners]) listener({ generation, epoch, granted: false });
  };
  const refusal = (bound: number): LeaseRefusal | null => {
    if (bound !== generation) return 'stopped';
    if (held) return 'held';
    return clock.now() < deadline ? null : 'expired';
  };

  return {
    driver,
    generation: () => generation,
    epoch: () => epoch,
    challenge() {
      const challenge = { nonce: nonce(), generation };
      inFlight.set(challenge.nonce, clock.now());
      if (inFlight.size > CHALLENGES_IN_FLIGHT) inFlight.delete(inFlight.keys().next().value as string);
      return challenge;
    },
    answer(answer) {
      const emittedAt = inFlight.get(answer.nonce);
      if (emittedAt === undefined) return 'unknown';
      inFlight.delete(answer.nonce);
      if (answer.generation < generation) return 'stale';
      if (answer.generation > generation) move(answer);
      else if (!answer.granted) hold();
      if (!answer.granted) return 'held';
      if (clock.now() >= emittedAt + LEASE_MS) return 'late';
      held = false;
      deadline = Math.max(deadline, emittedAt + LEASE_MS);
      return 'renewed';
    },
    revoke(revocation) {
      if (revocation.generation > generation) move(revocation);
      else if (revocation.generation === generation && !revocation.granted) hold();
      return { driver, generation, at: clock.wall(), lastDepartureAt };
    },
    refusal,
    depart(bound, leave = () => true) {
      if (refusal(bound) !== null) return false;
      const at = clock.wall();
      if (!leave()) return false;
      lastDepartureAt = at;
      return true;
    },
    onRevoked(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** One stop, dated from the person's request to the moment every driver confirmed or surely expired. Wall-clock milliseconds. */
export type StopRecord = {
  kind: StopKind;
  generation: number;
  epoch: number;
  requestedAt: number;
  /** The local right closed: the authority answers no challenge of the stopped grant after this. */
  revokedAt: number;
  drivers: Record<string, { confirmedAt: number | null; expiredAt: number | null; lastDepartureAt: number | null }>;
  settledAt: number | null;
};

export type StopAuthority = {
  grant(): Grant;
  /** A driver the stops reach. `revoke` carries the revocation to it; it must not throw. */
  attach(driver: string, revoke: (revocation: Revocation) => void): () => void;
  /** The answer to a challenge. A driver that is not attached gets no right. */
  answer(driver: string, challenge: Challenge): Answer;
  /** Closes the local right first, then tells each driver. `mute` touches no lease and returns null. */
  stop(kind: StopKind, requestedAt?: number, cause?: StopCause): StopRecord | null;
  /** The person gives the hand back: a new generation, with the same epoch, so an old task authorization stays ended. */
  restore(): Grant | null;
  confirm(confirmation: Confirmation): void;
  /** The drivers that may still act under the stopped grant: neither confirmed nor surely expired. */
  pending(): string[];
  current(): StopRecord | null;
  onSettled(listener: (record: StopRecord) => void): () => void;
};

type Timer = (run: () => void, ms: number) => () => void;
const systemTimer: Timer = (run, ms) => {
  const handle = setTimeout(run, ms);
  return () => clearTimeout(handle);
};

/** The grant after a stop of this kind: takeover holds the PC for the person; quit gives it back, the mode being closed. */
function nextGrant(grant: Grant, kind: StopKind): Grant {
  let granted = grant.granted;
  if (kind === 'takeover') granted = false;
  if (kind === 'quit') granted = true;
  return { generation: grant.generation + 1, epoch: grant.epoch + (STOP_EFFECTS[kind].authorization ? 1 : 0), granted };
}

/** The drivers of a stop that have neither confirmed nor surely run out of lease. */
function unsettled(record: StopRecord): string[] {
  return Object.keys(record.drivers).filter(name => {
    const driver = record.drivers[name];
    return driver !== undefined && driver.confirmedAt === null && driver.expiredAt === null;
  });
}

/** A new stop's record, and when each attached driver's last renewal runs out. */
function openStop(kind: StopKind, grant: Grant, times: { requestedAt: number; revokedAt: number }, lastGranted: ReadonlyMap<string, number>,
  names: Iterable<string>): { record: StopRecord; expiresAt: Map<string, number> } {
  const record: StopRecord = { kind, generation: grant.generation, epoch: grant.epoch, ...times, drivers: {}, settledAt: null };
  const expiresAt = new Map<string, number>();
  for (const name of names) {
    record.drivers[name] = { confirmedAt: null, expiredAt: null, lastDepartureAt: null };
    expiresAt.set(name, (lastGranted.get(name) ?? Number.NEGATIVE_INFINITY) + LEASE_MS);
  }
  return { record, expiresAt };
}

export function createStopAuthority(options: { clock?: Clock; timer?: Timer } = {}): StopAuthority {
  const clock = options.clock ?? systemClock;
  const timer = options.timer ?? systemTimer;
  let grant: Grant = { generation: 1, epoch: 1, granted: true };
  const drivers = new Map<string, (revocation: Revocation) => void>();
  /** Monotonic time of the last answer that granted each driver a renewal. */
  const lastGranted = new Map<string, number>();
  const listeners = new Set<(record: StopRecord) => void>();
  let current: { record: StopRecord; expiresAt: Map<string, number>; cancel: () => void } | null = null;

  /** Marks the drivers whose last renewal surely ran out, then ends the stop once no driver may act. */
  const settle = () => {
    const open = current;
    if (!open || open.record.settledAt !== null) return;
    for (const name of unsettled(open.record)) {
      const expiresAt = open.expiresAt.get(name) ?? Number.NEGATIVE_INFINITY;
      const driver = open.record.drivers[name];
      if (driver && clock.now() >= expiresAt) driver.expiredAt = clock.wall();
    }
    const waiting = unsettled(open.record).map(name => open.expiresAt.get(name) ?? 0);
    if (waiting.length > 0) {
      open.cancel();
      open.cancel = timer(settle, Math.max(0, Math.max(...waiting) - clock.now()));
      return;
    }
    open.cancel();
    open.record.settledAt = clock.wall();
    for (const listener of [...listeners]) listener(open.record);
  };

  return {
    grant: () => ({ ...grant }),
    attach(driver, revoke) {
      drivers.set(driver, revoke);
      return () => {
        if (drivers.get(driver) === revoke) drivers.delete(driver);
      };
    },
    answer(driver, challenge) {
      if (!drivers.has(driver)) return { ...grant, granted: false, nonce: challenge.nonce };
      if (grant.granted) lastGranted.set(driver, clock.now());
      return { ...grant, nonce: challenge.nonce };
    },
    stop(kind, requestedAt, cause) {
      if (!STOP_EFFECTS[kind].drivers) return null;
      grant = nextGrant(grant, kind);
      const revokedAt = clock.wall();
      current?.cancel();
      const { record, expiresAt } = openStop(kind, grant, { requestedAt: requestedAt ?? revokedAt, revokedAt }, lastGranted, drivers.keys());
      current = { record, expiresAt, cancel: () => {} };
      const revocation: Revocation = { ...grant, kind, ...(cause ? { cause } : {}) };
      for (const revoke of [...drivers.values()]) revoke(revocation);
      settle();
      return record;
    },
    restore() {
      if (grant.granted) return null;
      grant = { generation: grant.generation + 1, epoch: grant.epoch, granted: true };
      return { ...grant };
    },
    confirm(confirmation) {
      const open = current;
      const driver = open?.record.drivers[confirmation.driver];
      if (!open || !driver || confirmation.generation < open.record.generation || driver.confirmedAt !== null || driver.expiredAt !== null) return;
      driver.confirmedAt = clock.wall();
      driver.lastDepartureAt = confirmation.lastDepartureAt;
      settle();
    },
    pending: () => (current && current.record.settledAt === null ? unsettled(current.record) : []),
    current: () => current?.record ?? null,
    onSettled(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** One input a driver sends. A control is a mouse button or a key, named by the driver. */
export type DriverInput = { kind: 'move'; x: number; y: number } | { kind: 'press' | 'release'; control: string };

export type InputPort = {
  /** True only when the driver can release a held control without activating anything. Otherwise it may only tap. */
  readonly neutralizes: boolean;
  send(input: DriverInput): void;
  /** Releases a held control without activating its target, and without leaving it down for the next context. */
  neutralize(control: string): void;
};

export type InputGate = {
  move(bound: number, x: number, y: number): boolean;
  /** Press and release in the same turn of the loop, after one check: no revocation can land between them. */
  tap(bound: number, control: string): boolean;
  /** Holds a control across waits. Refused before the press when the driver cannot neutralize it. */
  press(bound: number, control: string): boolean;
  /** Always allowed: a release ends an input, it never starts one. */
  release(control: string): void;
  /** Checks the lease after a wait. When it no longer holds, every held control is neutralized. */
  check(bound: number): boolean;
  held(): string[];
  close(): void;
};

/**
 * The driver side of the contract around its real inputs. A revocation, a lease that runs out while a control is held,
 * or the end of the gate neutralizes every held control: no key or button stays down, nothing carries to the next grant.
 */
export function createInputGate(lease: DriverLease, port: InputPort, options: { timer?: Timer } = {}): InputGate {
  const timer = options.timer ?? systemTimer;
  const held = new Set<string>();
  let cancelWatch = () => {};
  let watched: number | null = null;
  const neutralizeAll = () => {
    cancelWatch();
    watched = null;
    for (const control of [...held]) {
      held.delete(control);
      port.neutralize(control);
    }
  };
  /** While a control is held, a lease that runs out without any revocation still releases it. */
  const watch = (bound: number) => {
    watched = bound;
    cancelWatch();
    cancelWatch = timer(() => {
      if (watched === null) return;
      if (lease.refusal(watched) !== null) neutralizeAll();
      else watch(watched);
    }, LEASE_MS / 5);
  };
  const off = lease.onRevoked(neutralizeAll);
  const refused = (bound: number) => {
    if (lease.depart(bound)) return false;
    neutralizeAll();
    return true;
  };
  return {
    move(bound, x, y) {
      if (refused(bound)) return false;
      port.send({ kind: 'move', x, y });
      return true;
    },
    tap(bound, control) {
      if (held.has(control) || refused(bound)) return false;
      port.send({ kind: 'press', control });
      port.send({ kind: 'release', control });
      return true;
    },
    press(bound, control) {
      if (!port.neutralizes || held.has(control) || refused(bound)) return false;
      port.send({ kind: 'press', control });
      held.add(control);
      watch(bound);
      return true;
    },
    release(control) {
      if (!held.delete(control)) return;
      port.send({ kind: 'release', control });
      if (held.size === 0) {
        cancelWatch();
        watched = null;
      }
    },
    check(bound) {
      if (lease.refusal(bound) === null) return true;
      neutralizeAll();
      return false;
    },
    held: () => [...held],
    close() {
      off();
      neutralizeAll();
    },
  };
}
