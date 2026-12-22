// docs/desktop.md#confirmer-un-geste-sensible
/**
 * One question to the person during « Agir sur mon bureau »: may this exact gesture leave? One `PilotQuestion` lives as long
 * as one GNOME session, so an approval never reaches another. Kept free of Electron so the tests drive it with doubles.
 *
 * none → holding → showing → settling → open → resuming → approved → none
 *
 * Only `none` and `approved` let a gesture leave, and `approved` lets one leave. The helper's watch for a hand is off from
 * `holding` to the end of `resuming`, when the helper arms it again. Every other end of the question is a refusal with its reason.
 *
 * The Bot's keys and clicks are real input: once they left, nothing tells them from the person's but their time. So the Bot
 * never presses the keys of the shortcut, and an activation counts only when GNOME dates it after the question opened.
 */
import { isDeepStrictEqual } from 'node:util';
import type { Clock } from './driver-lease';
import type { DesktopGesture } from './pilot-helper';

/** What the gesture would do, as the server names it (server/src/desktop-pilot.ts). The person reads the label. */
export const EFFECTS = {
  send: 'Envoyer', publish: 'Publier', pay: 'Payer ou acheter', delete: 'Supprimer', install: 'Installer', password: 'Toucher à un mot de passe',
  setting: 'Changer un réglage', other: 'Action sensible',
} as const;
export type Effect = keyof typeof EFFECTS;

/** The widget must have drawn the question within this delay. Otherwise the person cannot see it: refused. */
export const SHOWN_MS = 3_000;
/**
 * The buttons and the shortcut accept nothing before this delay after the question is drawn. No gesture leaves during the
 * question, but one that left just before may still wait in GNOME's queue, and a click of the person may be on its way to
 * what the widget now covers. One second is long for both, and short for a person who has a sentence to read first.
 */
export const SETTLE_MS = 1_000;
/** The person's silence is a refusal. */
export const ANSWER_MS = 60_000;
/** Time for a fresh image of the screen and a look at it between the approval and the gesture. */
export const APPROVAL_MS = 15_000;

/** `id`: the server's request, and the one-use approval once the person said yes. */
export type ConfirmRequest = { id: string; gesture: DesktopGesture; effect: Effect; summary: string };
export type ConfirmAnswer = { outcome: 'approved'; expiresInMs: number } | { outcome: 'refused'; reason: string };
/**
 * `decide` ends the wait, once. A verdict is `approved`, or why not: `refused` by the person, `silence`, `not_shown`,
 * `no_shortcut`, `withdrawn`, or why the session stopped.
 */
type Asked = { request: ConfirmRequest; decide: (verdict: string) => void };
type State =
  | { phase: 'none' }
  | ({ phase: 'holding' } & Asked)
  /** `until`: the end of the person's minute, set when the question first opened. A question that opens again gets no new minute. */
  | ({ phase: 'showing' | 'settling'; shortcut: boolean; until: number | null } & Asked)
  | ({ phase: 'open'; shortcut: boolean; openedAt: number; until: number } & Asked)
  | { phase: 'resuming'; request: ConfirmRequest; verdict: string; away: boolean }
  | { phase: 'approved'; request: ConfirmRequest; until: number }
  /** The session is over, for good. */
  | { phase: 'ended' };

/**
 * What the widget shows. `closed` has no button any more: the helper waits for the person to let go of the mouse. `away`: the
 * mouse is not on the shared screen, where the helper must see it rest. `waits`: GNOME did not say that the keys of the shortcut
 * went up since the last press, so the next press does not count.
 */
export type QuestionView = {
  id: string; effect: Effect; summary: string; gesture: DesktopGesture; shortcut: boolean; waits: boolean;
  stage: { kind: 'settling' | 'open' } | { kind: 'closed'; verdict: string; away: boolean };
};

export type QuestionDeps = {
  /** Pauses the helper: whether GNOME accepted the confirm shortcut, or why the pause did not start. */
  hold(): Promise<{ shortcut: boolean } | string>;
  /** Resolves once the helper watches the person's hand again: null, or why it does not. */
  resume(): Promise<string | null>;
  onChange(): void;
  /** `now` is CLOCK_MONOTONIC in milliseconds, the clock of GNOME's input events. */
  clock: Pick<Clock, 'now'>;
  log(event: Record<string, unknown>): void;
};

export type PilotQuestion = {
  ask(request: ConfirmRequest): Promise<ConfirmAnswer>;
  /** Null when a gesture may leave now, or its refusal. An approval is spent here, by the first gesture that comes, whatever it is. */
  take(gesture: DesktopGesture, approval: string | null): string | null;
  /** Whether the time of the last approval taken is over: its gesture may have waited since. */
  late(): boolean;
  /** Nothing but the end of the question may reach the helper. */
  pending(): boolean;
  view(): QuestionView | null;
  /** The widget drew the question: the person can see it. */
  shown(id: string): void;
  /** The person no longer sees the whole question. Nothing answers it until it shows again, and it is refused if that takes too long. */
  hidden(id: string): void;
  decide(id: string, confirm: boolean): void;
  /** The person pressed the confirm shortcut `at` this time, as GNOME's signal says it. */
  shortcut(at: number): void;
  /** Whether GNOME said that the keys of the shortcut are up. */
  keys(up: boolean): void;
  /** The mouse left the shared screen or came back to it, after the answer. */
  pointer(shared: boolean): void;
  /** The server no longer needs the answer, or the approval. */
  withdraw(id: string): void;
  /** The session stops: no approval outlives it. */
  end(reason: string): void;
};

/** The keyboard goes to the window that has the focus, and a click on the widget takes the focus. */
export const usesKeyboard = (gesture: DesktopGesture): boolean => gesture.kind === 'keys' || gesture.kind === 'type';

/** Ctrl+Alt+O confirms and Ctrl+Alt+B stops the Bot (helper/desktop-pilot.py). */
const PERSON_KEYS = ['o', 'b'];
/** GNOME acts as soon as these keys are down together, whatever their order and the other keys of the gesture. */
export const isPersonChord = (gesture: DesktopGesture): boolean =>
  gesture.kind === 'keys' && gesture.keys.includes('ctrl') && gesture.keys.includes('alt') && gesture.keys.some(key => PERSON_KEYS.includes(key.toLowerCase()));

/** GNOME Shell sends the time of the key press as 32 bits of milliseconds: it starts again at 0 every 49.7 days. */
const WRAP = 2 ** 32;
/**
 * Whether a press that GNOME dates `at` happened between `from` and `now`. The portal leaves the clock of `at` undefined. In GNOME 50
 * it is CLOCK_MONOTONIC, or 0 when GNOME Shell gives no time. A time of any other clock falls outside: no press counts then.
 */
function pressedBetween(at: number, from: number, now: number): boolean {
  if (at === 0) return false;
  if (at >= WRAP) return at >= from && at <= now;
  const first = Math.ceil(from);
  return (((at - first) % WRAP) + WRAP) % WRAP <= now - first;
}

const refused = (reason: string): ConfirmAnswer => ({ outcome: 'refused', reason });

type Limit = { at: number; run: () => void };
type Box = {
  deps: QuestionDeps; state: State; limit: Limit | null; timer?: NodeJS.Timeout;
  /** Whether the shortcut can speak. Each pause starts at true, and the helper corrects it at once. */
  keysUp: boolean;
  /** The end of the last approval taken. */
  spentUntil: number;
  /** Resolves with the reason once the session stops. */
  stopped: Promise<string>;
};

/** Node drops the fraction of a delay, and its timer can fire before `at`: the clock decides, never the timer. */
function arm(box: Box, limit: Limit): void {
  const left = limit.at - box.deps.clock.now();
  box.timer = setTimeout(() => { if (box.deps.clock.now() < limit.at) arm(box, limit); else limit.run(); }, Math.max(0, Math.ceil(left)));
}

/** `limit`: what happens once the clock reaches `at`. The time is absolute: a pause of the process between two lines moves nothing. Nothing follows `ended`. */
function go(box: Box, next: State, limit: Limit | null = null): void {
  if (box.state.phase === 'ended') return;
  clearTimeout(box.timer);
  box.limit = limit;
  if (limit) arm(box, limit);
  box.state = next;
  if ('request' in next) box.deps.log({ event: 'pilot-confirm', step: next.phase, effect: next.request.effect, kind: next.request.gesture.kind });
  if (next.phase !== 'ended') box.deps.onChange();
}

/** A process that was stuck hears an answer before its own timer: the phase is over all the same, and what came is too late. */
function overdue({ deps, limit }: Box): boolean {
  if (!limit || deps.clock.now() < limit.at) return false;
  limit.run();
  return true;
}

const isPending = ({ state }: Box): boolean => state.phase !== 'none' && state.phase !== 'approved' && state.phase !== 'ended';

/** The question the widget draws now, when it is this one. */
function drawn({ state }: Box, id: string) {
  return (state.phase === 'showing' || state.phase === 'settling' || state.phase === 'open') && state.request.id === id ? state : null;
}

async function ask(box: Box, request: ConfirmRequest): Promise<ConfirmAnswer> {
  const { deps, stopped } = box;
  if (box.state.phase === 'ended') return refused('no_session');
  if (isPending(box)) return refused('confirming');
  let decide: (verdict: string) => void = () => {};
  const verdict = new Promise<string>(resolve => { decide = resolve; });
  box.keysUp = true;
  go(box, { phase: 'holding', request, decide });
  const held = await Promise.race([deps.hold(), stopped]);
  if (typeof held === 'string') {
    go(box, { phase: 'none' });
    return refused(held);
  }
  const { shortcut } = held;
  // Only the shortcut confirms without taking the keyboard from the window the gesture is for.
  if (usesKeyboard(request.gesture) && !shortcut) decide('no_shortcut');
  else show(box, { request, decide, shortcut, until: null });
  const said = await Promise.race([verdict, stopped]);
  go(box, { phase: 'resuming', request, verdict: said, away: false });
  const failure = await Promise.race([deps.resume(), stopped]);
  const reason = said === 'approved' ? failure : said;
  deps.log({ event: 'pilot-confirm', step: 'answered', reason: reason ?? 'approved' });
  if (reason !== null) {
    go(box, { phase: 'none' });
    return refused(reason);
  }
  go(box, { phase: 'approved', request, until: deps.clock.now() + APPROVAL_MS });
  return { outcome: 'approved', expiresInMs: APPROVAL_MS };
}

function take(box: Box, gesture: DesktopGesture, approval: string | null): string | null {
  const { state } = box;
  if (state.phase === 'ended') return 'no_session';
  if (isPending(box)) return 'confirming';
  if (state.phase === 'approved') {
    box.spentUntil = state.until;
    go(box, { phase: 'none' });
  }
  if (approval === null) return null;
  const valid = state.phase === 'approved' && state.request.id === approval && box.deps.clock.now() < state.until;
  return valid && isDeepStrictEqual(gesture, state.request.gesture) ? null : 'approval';
}

function viewOf({ state, keysUp }: Box): QuestionView | null {
  if (!('request' in state) || state.phase === 'holding' || state.phase === 'approved') return null;
  const { id, effect, summary, gesture } = state.request;
  const about = { id, effect, summary, gesture };
  if (state.phase === 'resuming') return { ...about, shortcut: false, waits: false, stage: { kind: 'closed', verdict: state.verdict, away: state.away } };
  return { ...about, shortcut: state.shortcut, waits: state.shortcut && !keysUp, stage: { kind: state.phase === 'open' ? 'open' : 'settling' } };
}

/** The question waits to be drawn whole, at most until the end of the person's minute once it started. */
function show(box: Box, asked: Asked & { shortcut: boolean; until: number | null }): void {
  const { request, decide, shortcut, until } = asked;
  const drawBy = box.deps.clock.now() + SHOWN_MS;
  const limit = until !== null && until <= drawBy ? { at: until, run: () => decide('silence') } : { at: drawBy, run: () => decide('not_shown') };
  go(box, { phase: 'showing', request, decide, shortcut, until }, limit);
}

function shown(box: Box, id: string): void {
  const asked = drawn(box, id);
  if (asked?.phase !== 'showing' || overdue(box)) return;
  const silence = () => asked.decide('silence');
  const open = () => {
    const openedAt = box.deps.clock.now();
    const until = asked.until ?? openedAt + ANSWER_MS;
    go(box, { ...asked, phase: 'open', openedAt, until }, { at: until, run: silence });
  };
  const settled = box.deps.clock.now() + SETTLE_MS;
  const limit = asked.until !== null && asked.until <= settled ? { at: asked.until, run: silence } : { at: settled, run: open };
  go(box, { ...asked, phase: 'settling' }, limit);
}

/**
 * The person zoomed, or the window went away: the question starts again from its drawing. While it settles, no late timer may open
 * it first: the page says this once.
 */
function hidden(box: Box, id: string): void {
  const asked = drawn(box, id);
  if (!asked || asked.phase === 'showing' || (asked.phase === 'open' && overdue(box))) return;
  show(box, asked);
}

/** An answer counts only while the question is open, and before its minute is over. */
function answer(box: Box, verdict: 'approved' | 'refused', valid: (open: State & { phase: 'open' }) => boolean): void {
  const { state } = box;
  if (state.phase === 'open' && valid(state) && !overdue(box)) state.decide(verdict);
}

function withdraw(box: Box, id: string): void {
  const { state } = box;
  if ('decide' in state && state.request.id === id) state.decide('withdrawn');
  if (state.phase === 'approved' && state.request.id === id) go(box, { phase: 'none' });
}

export function createPilotQuestion(deps: QuestionDeps): PilotQuestion {
  let stop: (reason: string) => void = () => {};
  const box: Box = { deps, state: { phase: 'none' }, limit: null, keysUp: true, spentUntil: 0, stopped: new Promise(resolve => { stop = resolve; }) };
  return {
    ask: request => ask(box, request),
    take: (gesture, approval) => take(box, gesture, approval),
    late: () => box.deps.clock.now() >= box.spentUntil,
    pending: () => isPending(box),
    view: () => viewOf(box),
    shown: id => shown(box, id),
    hidden: id => hidden(box, id),
    decide: (id, confirm) => answer(box, confirm ? 'approved' : 'refused',
      ({ request }) => request.id === id && !(confirm && usesKeyboard(request.gesture))),
    shortcut: at => answer(box, 'approved', ({ shortcut, openedAt }) => shortcut && pressedBetween(at, openedAt, deps.clock.now())),
    keys(up) {
      box.keysUp = up;
      // The press that says « up: false » may just have answered: the widget then shows the answer, not the way to press again.
      setImmediate(() => { if (viewOf(box)) deps.onChange(); });
    },
    pointer(shared) {
      if (box.state.phase !== 'resuming') return;
      box.state = { ...box.state, away: !shared };
      deps.onChange();
    },
    withdraw: id => withdraw(box, id),
    end(reason) {
      go(box, { phase: 'ended' });
      stop(reason);
    },
  };
}
