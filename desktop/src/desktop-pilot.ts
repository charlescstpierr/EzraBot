/**
 * The one owner of « Agir sur mon bureau »: idle → consenting → acting → stopping → idle. Kept free of Electron so the
 * tests drive it with doubles. One command at a time reaches the helper. Once a stop is asked, no new command leaves,
 * and a gesture in flight ends as the helper says (`cut` or `refused`), or `unknown` when the helper dies before saying.
 * A command the helper could not receive is `refused`: nothing left.
 * The pilot is the `desktop` driver of the stop contract (driver-lease.ts): a revocation stops its session, and no command
 * leaves without its lease. Nothing is replayed. While a question waits for the person (pilot-confirm.ts), nothing leaves.
 * docs/desktop.md#agir-sur-mon-bureau
 */
import { randomBytes } from 'node:crypto';
import { createDriverLease, type Clock, type DriverLease, type LeaseRefusal, type StopAuthority, type StopKind } from './driver-lease';
import { createPilotQuestion, isPersonChord, usesKeyboard, type ConfirmAnswer, type ConfirmRequest, type PilotQuestion } from './pilot-confirm';
import {
  type DesktopGesture, type GestureOutcome, type PilotEndReason, type PilotHelper, type PilotHelperCallbacks, type PilotHelperMessage, type PilotStarted,
  type Point,
} from './pilot-helper';

export type PilotKind = 'idle' | 'consenting' | 'acting' | 'stopping';

export type IndicatorStop = 'user' | 'indicator-closed' | 'indicator-failed';

/** With the person's stops of driver-lease.ts, and `held`: the person has the hand on the PC, so no session starts. */
export type PilotStop =
  | PilotEndReason | IndicatorStop | StopKind
  | 'helper-exit' | 'timeout' | 'no-indicator' | 'server-lost' | 'suspend' | 'held';

/** One approved GNOME session. `instance` is new at each consent: a gesture names it, so it never reaches a later session. */
export type PilotSession = PilotStarted & { instance: string };

export type IndicatorEvents = {
  /** The window is shown and its Arrêter button listens. Only then does the helper start. */
  ready(): void;
  stop(reason: IndicatorStop): void;
};

export type PilotIndicator = {
  acting(session: PilotSession): void;
  /** A question waits for the person: their mouse does not stop the Bot, and the Bot does nothing. */
  asking(on: boolean): void;
  close(): void;
};

/** `unknown`: the helper died with the gesture in flight, so no one knows how much of it left. */
export type GestureResult = { outcome: GestureOutcome | 'unknown'; reason: string };
/** `image`: the name a gesture decided from this image gives back in `seen`. */
export type FrameResult =
  | { ok: true; image: string; jpeg: Buffer; width: number; height: number; pointer: Point | null; ageMs: number }
  | { ok: false; reason: string };

export type DesktopPilotDeps = {
  /** The person's stop point. The pilot attaches to it as the `desktop` driver. */
  authority: Pick<StopAuthority, 'attach' | 'answer' | 'confirm'>;
  clock?: Clock;
  /** Why the pilot cannot start on this desktop, checked before any window or process opens. */
  unsupported(): PilotStop | null;
  openIndicator(events: IndicatorEvents): PilotIndicator;
  spawnHelper(callbacks: PilotHelperCallbacks): PilotHelper;
  onChange(kind: PilotKind, session: PilotSession | null): void;
  onEnded(reason: PilotStop): void;
  /** The question to the person appeared, changed or went away. */
  onQuestion(): void;
  /** Whether a window of EzraBot has the keyboard now. */
  keyboardHere(): boolean;
  log(event: Record<string, unknown>): void;
};

export type DesktopPilot = {
  kind(): PilotKind;
  session(): PilotSession | null;
  start(): void;
  stop(reason: PilotStop): void;
  /** `approval`: the id of the question the person said yes to. It is worth one gesture, the one they saw. */
  gesture(instance: string, gesture: DesktopGesture, approval?: string): Promise<GestureResult>;
  /** Pauses the pilot and asks the person whether this exact gesture may leave. Always answers, at the latest when the session stops. */
  confirm(instance: string, request: ConfirmRequest): Promise<ConfirmAnswer>;
  /** What the widget shows of the question, and what it says back. */
  question: Pick<PilotQuestion, 'view' | 'shown' | 'hidden' | 'decide'>;
  withdraw(id: string): void;
  frame(instance: string): Promise<FrameResult>;
  /** Stops any session and resolves once the helper is gone. */
  dispose(): Promise<void>;
};

export const INDICATOR_READY_MS = 5_000;
/** The helper must reach GNOME's dialog within this delay. The person's own choice has no limit. */
export const HELPER_START_MS = 10_000;
/** A gesture or an image that takes longer stops the session: the helper is stuck. */
export const COMMAND_MS = 15_000;
/** After a stop request, the helper has this long to release its keys and close the portal session before SIGKILL. */
export const STOP_GRACE_MS = 1_000;

/** The pilot's name in the stop contract. */
const DESKTOP_DRIVER = 'desktop';

/** Only GNOME on Wayland gives the RemoteDesktop portal with its own indicator and stop in the top bar. */
export function pilotUnsupported(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): PilotStop | null {
  const gnome = (env.XDG_CURRENT_DESKTOP ?? '').split(':').includes('GNOME');
  return platform === 'linux' && env.XDG_SESSION_TYPE === 'wayland' && gnome ? null : 'not-gnome-wayland';
}

const ENDED_MESSAGES: Partial<Record<PilotStop, string>> = {
  'human': 'Vous avez bougé la souris : le Bot s’est arrêté. Rien n’a été rejoué.',
  'refused': 'GNOME a refusé le contrôle. Aucun geste n’a été fait.',
  'cancelled': 'Contrôle annulé dans GNOME. Aucun geste n’a été fait.',
  'no-control': 'GNOME n’a pas autorisé le clavier et la souris. Aucun geste n’a été fait.',
  'invalid-source': 'GNOME n’a pas renvoyé un seul écran. Le contrôle est refusé : aucun geste n’a été fait.',
  'locked': 'Le Bot s’est arrêté au verrouillage de l’écran.',
  'suspend': 'Le Bot s’est arrêté à la mise en veille.',
  'stream-ended': 'L’image de l’écran n’arrive plus : le Bot s’est arrêté.',
  'no-frame': 'L’écran choisi n’a envoyé aucune image : le Bot s’est arrêté.',
  'gnome-lost': 'GNOME Shell ne répond plus : le Bot s’est arrêté.',
  'server-lost': 'Le serveur d’EzraBot s’est arrêté : le Bot a cessé d’agir.',
  'missing-dependency': 'Réinstallez le paquet EzraBot : il demande python3-gi, python3-pil et libpipewire-0.3-0.',
  'not-gnome-wayland': 'Agir sur le bureau demande une session GNOME sous Wayland.',
  'missing-portal': 'Les portails de contrôle à distance de GNOME sont absents ou trop anciens.',
  'no-monitor-source': 'Le portail de GNOME ne propose pas le partage d’un écran.',
  'no-pointer-metadata': 'Le portail de GNOME ne donne pas la position du pointeur : le Bot ne pourrait pas voir votre main. Le contrôle est refusé.',
  'no-independent-stop': 'GNOME ne peut pas arrêter ce contrôle de son côté. Le contrôle est refusé.',
  'no-indicator': 'La fenêtre « Le Bot agit » ne peut pas s’ouvrir. Le contrôle est refusé.',
  'indicator-failed': 'La fenêtre « Le Bot agit » ne répond plus : le Bot s’est arrêté.',
  'portal-error': 'Le contrôle s’est arrêté à la suite d’une erreur. Aucun geste ne sera rejoué.',
  'helper-exit': 'Le contrôle s’est arrêté à la suite d’une erreur. Aucun geste ne sera rejoué.',
  'protocol': 'Le contrôle s’est arrêté à la suite d’une erreur. Aucun geste ne sera rejoué.',
  'timeout': 'Le pilote du bureau ne répond plus : le Bot s’est arrêté.',
  'held': 'Vous avez repris la main sur le PC. Choisissez « Rendre la main au Bot » dans le widget pour qu’il agisse de nouveau.',
};

/** What the person reads when the Bot stops without their asking. Their own stop says nothing more. */
export function pilotEndedMessage(reason: PilotStop): string | null {
  return ENDED_MESSAGES[reason] ?? null;
}

type Step = 'indicator' | 'helper' | 'dialog' | 'acting';

/** The helper's answer, null when it died before answering, or the reason the command never left. */
type Answer = PilotHelperMessage | null | string;

type Pending = {
  id: number;
  settle(answer: Answer): void;
  /** Why this gesture may no longer leave, or null. Asked again once the helper compared its place with its image. */
  refusal?: (() => string | null) | undefined;
  /** The helper asked for the last word. It asks once. */
  asked?: true;
  /** « go » left for the helper: from here on, only its answer says what left. */
  gone?: boolean;
  /** The refusal, once told to the helper: its answer then only says that nothing left. */
  denied?: string;
};

type Active = {
  step: Step;
  helper: PilotHelper | null;
  indicator: PilotIndicator | null;
  session: PilotSession | null;
  stopReason: PilotStop | null;
  timer?: NodeJS.Timeout;
  commandTimer?: NodeJS.Timeout;
  pending: Pending | null;
  nextId: number;
  /** The lease generation this session was granted under. A revocation moves the lease past it. */
  bound: number;
  question: PilotQuestion;
};

type Owner = { deps: DesktopPilotDeps; lease: DriverLease; kind: PilotKind; active: Active | null; idleWaiters: (() => void)[] };

/** A fresh answer of the authority, in this same turn: the lease of the current generation, or why it does not hold. */
function renew(owner: Owner): LeaseRefusal | null {
  const { lease, deps } = owner;
  lease.answer(deps.authority.answer(DESKTOP_DRIVER, lease.challenge()));
  return lease.refusal(lease.generation());
}

function set(owner: Owner, next: PilotKind): void {
  owner.kind = next;
  owner.deps.log({ event: 'pilot-state', kind: next });
  owner.deps.onChange(next, next === 'acting' ? owner.active?.session ?? null : null);
}

function report(owner: Owner, reason: PilotStop): void {
  owner.deps.log({ event: 'pilot-ended', reason });
  owner.deps.onEnded(reason);
}

function live(owner: Owner, current: Active): boolean {
  return owner.active === current && current.stopReason === null;
}

function arm(owner: Owner, current: Active, ms: number, reason: PilotStop): void {
  clearTimeout(current.timer);
  current.timer = setTimeout(() => stopActive(owner, current, reason), ms);
}

function settlePending(current: Active, answer: Answer): void {
  const pending = current.pending;
  if (!pending) return;
  current.pending = null;
  clearTimeout(current.commandTimer);
  // A helper that died before « go » sent nothing: it waits for this word.
  const unsent = answer === null && pending.refusal && !pending.gone ? 'helper_exit' : answer;
  pending.settle(pending.denied ?? unsent);
}

function finish(owner: Owner, current: Active): void {
  if (owner.active !== current) return;
  clearTimeout(current.timer);
  settlePending(current, null);
  owner.active = null;
  set(owner, 'idle');
  report(owner, current.stopReason ?? 'helper-exit');
  for (const done of owner.idleWaiters.splice(0)) done();
}

function stopActive(owner: Owner, current: Active, reason: PilotStop): void {
  if (!live(owner, current)) return;
  current.stopReason = reason;
  clearTimeout(current.timer);
  current.question.end(reason.replaceAll('-', '_'));
  current.indicator?.close();
  set(owner, 'stopping');
  if (!current.helper) {
    finish(owner, current);
    return;
  }
  current.helper.stop();
  current.timer = setTimeout(() => current.helper?.kill(), STOP_GRACE_MS);
}

/**
 * The helper compared the place of the gesture with its image, which takes time: everything that let the gesture leave is checked
 * again, right before its first input. After a stop, the helper hears nothing more: it already ends the session.
 */
function release(owner: Owner, current: Active, pending: Pending): void {
  if (!live(owner, current)) return;
  if (!pending.refusal || pending.asked) {
    stopActive(owner, current, 'protocol');
    return;
  }
  pending.asked = true;
  const { id } = pending;
  const refusal = renew(owner) ?? pending.refusal();
  if (refusal === null) {
    owner.lease.depart(current.bound, () => {
      pending.gone = current.helper?.send({ op: 'go', id }) === true;
      return pending.gone;
    });
  }
  if (pending.gone) return;
  pending.denied = refusal ?? owner.lease.refusal(current.bound) ?? 'helper_exit';
  current.helper?.send({ op: 'drop', id });
}

/** What the helper says of the command in flight. After a stop, its answer still counts. */
function answered(owner: Owner, current: Active, message: Extract<PilotHelperMessage, { id: number }>): void {
  const { pending } = current;
  if (pending?.id !== message.id) stopActive(owner, current, 'protocol');
  else if (message.event === 'ready') release(owner, current, pending);
  else settlePending(current, message);
}

function onMessage(owner: Owner, current: Active, message: PilotHelperMessage): void {
  if (owner.active !== current) return;
  if (message.event === 'ended') {
    stopActive(owner, current, message.reason);
    return;
  }
  if ('id' in message) {
    answered(owner, current, message);
    return;
  }
  if (!live(owner, current)) return;
  if (message.event === 'confirm') {
    current.question.shortcut(message.at);
  } else if (message.event === 'keys') {
    current.question.keys(message.up);
  } else if (message.event === 'pointer') {
    current.question.pointer(message.shared);
  } else if (message.event === 'consenting' && current.step === 'helper') {
    current.step = 'dialog';
    owner.deps.log({ event: 'pilot-step', step: 'dialog' });
    clearTimeout(current.timer);
  } else if (message.event === 'started' && current.step === 'dialog') {
    const { event: _event, ...started } = message;
    current.session = { ...started, instance: randomBytes(12).toString('base64url') };
    current.step = 'acting';
    const { width, height, logicalWidth, shortcut } = started;
    owner.deps.log({ event: 'pilot-step', step: 'acting', width, height, logicalWidth, shortcut });
    current.indicator?.acting(current.session);
    set(owner, 'acting');
  } else {
    stopActive(owner, current, 'protocol');
  }
}

function spawnHelper(owner: Owner, current: Active): void {
  if (!live(owner, current) || current.step !== 'indicator') return;
  current.step = 'helper';
  owner.deps.log({ event: 'pilot-step', step: 'helper' });
  arm(owner, current, HELPER_START_MS, 'timeout');
  try {
    current.helper = owner.deps.spawnHelper({
      onMessage: message => onMessage(owner, current, message),
      onExit: ({ protocol }) => {
        stopActive(owner, current, protocol ? 'protocol' : 'helper-exit');
        finish(owner, current);
      },
    });
  } catch {
    stopActive(owner, current, 'helper-exit');
  }
}

/** Sends one command, the only one in flight, and only while the lease holds: checked just before it leaves. */
function command(
  owner: Owner, instance: string, build: (id: number) => Parameters<PilotHelper['send']>[0], refusal?: Pending['refusal'],
): Promise<Answer> {
  if (renew(owner) === 'held') return Promise.resolve('held');
  const current = owner.active;
  if (!current || !live(owner, current) || current.step !== 'acting' || current.session?.instance !== instance) return Promise.resolve('no_session');
  if (current.pending) return Promise.resolve('busy');
  return new Promise(resolve => {
    const id = current.nextId + 1;
    current.pending = { id, settle: resolve, refusal };
    const send = { tried: false };
    // The one check of the lease, then the send in the same step: nothing waits between them. The lease records the
    // departure only when the helper took the command.
    let left = false;
    try {
      left = owner.lease.depart(current.bound, () => {
        send.tried = true;
        current.nextId = id;
        return current.helper?.send(build(id)) === true;
      });
    } catch {
      // A send that throws is a helper that cannot take commands, as one that refused.
      send.tried = true;
    }
    if (left) {
      current.commandTimer = setTimeout(() => stopActive(owner, current, 'timeout'), COMMAND_MS);
      return;
    }
    // A refused lease stays refused for this generation: its reason is read again, and nothing left.
    settlePending(current, send.tried ? 'stopped' : owner.lease.refusal(current.bound) ?? 'stopped');
    if (send.tried) stopActive(owner, current, 'helper-exit');
  });
}

/** The clock of GNOME's input events: CLOCK_MONOTONIC, counted from the start of the PC, unlike `performance.now()`. */
const inputClock: Pick<Clock, 'now'> = { now: () => Number(process.hrtime.bigint()) / 1e6 };

/** The question of one session. Its pause and its end are commands to the helper, like a gesture. */
function questionOf(owner: Owner, current: () => Active): PilotQuestion {
  const { deps } = owner;
  const send = (op: 'hold' | 'resume') => command(owner, current().session?.instance ?? '', id => ({ op, id }));
  const question = createPilotQuestion({
    async hold() {
      const answer = await send('hold');
      if (typeof answer === 'string') return answer;
      return answer?.event === 'held' ? { shortcut: answer.shortcut } : 'stopped';
    },
    async resume() {
      const answer = await send('resume');
      if (typeof answer !== 'string') return answer?.event === 'armed' ? null : 'stopped';
      // The helper would stay paused for good: no gesture could leave any more.
      stopActive(owner, current(), 'protocol');
      return answer;
    },
    onChange() {
      current().indicator?.asking(question.pending());
      deps.onQuestion();
    },
    clock: deps.clock ?? inputClock,
    log: event => deps.log(event),
  });
  return question;
}

/** Why this session never sends this gesture, asked for or not, or null. */
function neverSent(session: PilotSession, gesture: DesktopGesture): string | null {
  const zone = gesture.seen?.zone;
  if ('x' in gesture && (gesture.x >= session.width || gesture.y >= session.height)) return 'outside';
  if (zone && (zone.x + zone.width > session.width || zone.y + zone.height > session.height)) return 'outside';
  return isPersonChord(gesture) ? 'reserved' : null;
}

/** Why this gesture may not leave now, or null. It spends the approval, even when the gesture is then refused. */
function gestureRefusal(owner: Owner, instance: string, gesture: DesktopGesture, approval: string | null): string | null {
  const current = owner.active;
  // Without this session, `command` refuses and says why.
  if (!current?.session || !live(owner, current) || current.session.instance !== instance) return null;
  const untaken = current.question.take(gesture, approval);
  const refusal = neverSent(current.session, gesture) ?? untaken;
  if (refusal) return refusal;
  return focusRefusal(owner, gesture);
}

/** The keys would go to EzraBot, such as to the widget the person just clicked, not to the window the Bot saw. */
const focusRefusal = ({ deps }: Owner, gesture: DesktopGesture): string | null => (usesKeyboard(gesture) && deps.keyboardHere() ? 'focus' : null);

/** The same question for a gesture that waited for the comparison with its image. */
function lateRefusal(owner: Owner, gesture: DesktopGesture, approval: string | null): string | null {
  return approval !== null && owner.active?.question.late() ? 'approval' : focusRefusal(owner, gesture);
}

function start(owner: Owner): void {
  const { deps } = owner;
  if (owner.active) return;
  const refusal = deps.unsupported() ?? (renew(owner) === 'held' ? 'held' : null);
  if (refusal) {
    report(owner, refusal);
    return;
  }
  const bound = owner.lease.generation();
  const current: Active = {
    step: 'indicator', helper: null, indicator: null, session: null, stopReason: null, pending: null, nextId: 0, bound,
    question: questionOf(owner, () => current),
  };
  owner.active = current;
  set(owner, 'consenting');
  arm(owner, current, INDICATOR_READY_MS, 'no-indicator');
  try {
    current.indicator = deps.openIndicator({
      ready: () => spawnHelper(owner, current),
      stop: reason => stopActive(owner, current, reason),
    });
  } catch {
    stopActive(owner, current, 'no-indicator');
  }
  if (current.stopReason !== null) current.indicator?.close();
}

export function createDesktopPilot(deps: DesktopPilotDeps): DesktopPilot {
  const lease = createDriverLease(DESKTOP_DRIVER, deps.clock ? { clock: deps.clock } : {});
  const owner: Owner = { deps, lease, kind: 'idle', active: null, idleWaiters: [] };
  // A revocation closes the lease first, so no command leaves from here on, then stops the session: the helper cuts the
  // gesture in flight. The confirmation goes back once the authority finished telling every driver.
  deps.authority.attach(DESKTOP_DRIVER, revocation => {
    const done = lease.revoke(revocation);
    if (owner.active) stopActive(owner, owner.active, revocation.kind);
    queueMicrotask(() => deps.authority.confirm(done));
  });
  return {
    kind: () => owner.kind,
    session: () => (owner.kind === 'acting' ? owner.active?.session ?? null : null),
    start: () => start(owner),
    stop: reason => { if (owner.active) stopActive(owner, owner.active, reason); },
    async confirm(instance, request) {
      const current = owner.active;
      if (!current?.session || current.session.instance !== instance) return { outcome: 'refused', reason: 'no_session' };
      const refusal = neverSent(current.session, request.gesture);
      if (refusal) return { outcome: 'refused', reason: refusal };
      return current.question.ask(request);
    },
    question: {
      view: () => owner.active?.question.view() ?? null,
      shown: id => owner.active?.question.shown(id),
      hidden: id => owner.active?.question.hidden(id),
      decide: (id, confirm) => owner.active?.question.decide(id, confirm),
    },
    withdraw: id => owner.active?.question.withdraw(id),
    async gesture(instance, gesture, approval) {
      const refusal = gestureRefusal(owner, instance, gesture, approval ?? null);
      if (refusal) return { outcome: 'refused', reason: refusal };
      const last = gesture.seen && (() => lateRefusal(owner, gesture, approval ?? null));
      const answer = await command(owner, instance, id => ({ op: 'gesture', id, gesture }), last);
      if (typeof answer === 'string') return { outcome: 'refused', reason: answer };
      if (answer?.event === 'done') return { outcome: answer.outcome, reason: answer.reason };
      return { outcome: 'unknown', reason: 'helper_exit' };
    },
    async frame(instance) {
      if (owner.active?.question.pending()) return { ok: false, reason: 'confirming' };
      const answer = await command(owner, instance, id => ({ op: 'frame', id }));
      if (typeof answer === 'string') return { ok: false, reason: answer };
      if (answer?.event === 'frame') {
        const { image, jpeg, width, height, pointer, ageMs } = answer;
        return { ok: true, image, jpeg, width, height, pointer, ageMs };
      }
      return { ok: false, reason: answer?.event === 'done' ? answer.reason : 'helper_exit' };
    },
    dispose() {
      if (!owner.active) return Promise.resolve();
      const done = new Promise<void>(resolve => owner.idleWaiters.push(resolve));
      stopActive(owner, owner.active, 'quit');
      return done;
    },
  };
}
