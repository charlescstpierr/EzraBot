// docs/desktop.md#confirmer-un-geste-sensible
/**
 * One question to the person during « Agir sur mon bureau »: may this exact gesture leave? One `PilotQuestion` lives as long
 * as one GNOME session, so an approval never reaches another. Kept free of Electron so the tests drive it with doubles.
 *
 * none → holding → showing → settling → open → resuming → approved → none
 *
 * Only `none` and `approved` let a gesture leave, and `approved` lets one leave. The helper's watch for a hand is off from
 * `holding` to the end of `resuming`, when the helper arms it again. Every other end of the question is a refusal with its reason.
 */
import { isDeepStrictEqual } from 'node:util';
import type { Clock } from './driver-lease';
import type { DesktopGesture } from './pilot-helper';

/** What the gesture would do, as the server names it (server/src/desktop-pilot.ts). The person reads the label. */
export const EFFECTS = {
  send: 'Envoyer', publish: 'Publier', pay: 'Payer ou acheter', delete: 'Supprimer', install: 'Installer', password: 'Saisir un mot de passe',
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
  | ({ phase: 'showing' | 'settling' | 'open'; shortcut: boolean } & Asked)
  | { phase: 'resuming'; request: ConfirmRequest; verdict: string }
  | { phase: 'approved'; request: ConfirmRequest; until: number }
  /** The session is over, for good. */
  | { phase: 'ended' };

/** What the widget shows. `closed` has no button any more: the helper waits for the person to let go of the mouse. */
export type QuestionView = {
  id: string; effect: Effect; summary: string; gesture: DesktopGesture; shortcut: boolean;
  stage: { kind: 'settling' | 'open' } | { kind: 'closed'; verdict: string };
};

export type QuestionDeps = {
  /** Pauses the helper: whether GNOME accepted the confirm shortcut, or why the pause did not start. */
  hold(): Promise<{ shortcut: boolean } | string>;
  /** Resolves once the helper watches the person's hand again: null, or why it does not. */
  resume(): Promise<string | null>;
  onChange(): void;
  clock: Clock;
  log(event: Record<string, unknown>): void;
};

export type PilotQuestion = {
  ask(request: ConfirmRequest): Promise<ConfirmAnswer>;
  /** Null when a gesture may leave now, or its refusal. An approval is spent here, by the first gesture that comes, whatever it is. */
  take(gesture: DesktopGesture, approval: string | null): string | null;
  /** Nothing but the end of the question may reach the helper. */
  pending(): boolean;
  view(): QuestionView | null;
  /** The widget drew the question: the person can see it. */
  shown(id: string): void;
  decide(id: string, confirm: boolean): void;
  shortcut(): void;
  /** The server no longer needs the answer. */
  withdraw(id: string): void;
  /** The session stops: no approval outlives it. */
  end(reason: string): void;
};

/** The keyboard goes to the window that has the focus, and a click on the widget takes the focus. */
export const usesKeyboard = (gesture: DesktopGesture): boolean => gesture.kind === 'keys' || gesture.kind === 'type';

const refused = (reason: string): ConfirmAnswer => ({ outcome: 'refused', reason });

type Box = { deps: QuestionDeps; state: State; timer?: NodeJS.Timeout; /** Resolves with the reason once the session stops. */ stopped: Promise<string> };

/** `limit`: what happens when the phase lasts too long. Nothing follows `ended`. */
function go(box: Box, next: State, limit?: { ms: number; run: () => void }): void {
  if (box.state.phase === 'ended') return;
  clearTimeout(box.timer);
  if (limit) box.timer = setTimeout(limit.run, limit.ms);
  box.state = next;
  if ('request' in next) box.deps.log({ event: 'pilot-confirm', step: next.phase, effect: next.request.effect, kind: next.request.gesture.kind });
  if (next.phase !== 'ended') box.deps.onChange();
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
  go(box, { phase: 'holding', request, decide });
  const held = await Promise.race([deps.hold(), stopped]);
  if (typeof held === 'string') {
    go(box, { phase: 'none' });
    return refused(held);
  }
  const { shortcut } = held;
  // Only the shortcut confirms without taking the keyboard from the window the gesture is for.
  if (usesKeyboard(request.gesture) && !shortcut) decide('no_shortcut');
  else go(box, { phase: 'showing', request, decide, shortcut }, { ms: SHOWN_MS, run: () => decide('not_shown') });
  const said = await Promise.race([verdict, stopped]);
  go(box, { phase: 'resuming', request, verdict: said });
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
  if (state.phase === 'approved') go(box, { phase: 'none' });
  if (approval === null) return null;
  const valid = state.phase === 'approved' && state.request.id === approval && box.deps.clock.now() < state.until;
  return valid && isDeepStrictEqual(gesture, state.request.gesture) ? null : 'approval';
}

function viewOf({ state }: Box): QuestionView | null {
  if (!('request' in state) || state.phase === 'holding' || state.phase === 'approved') return null;
  const { id, effect, summary, gesture } = state.request;
  const about = { id, effect, summary, gesture };
  if (state.phase === 'resuming') return { ...about, shortcut: false, stage: { kind: 'closed', verdict: state.verdict } };
  return { ...about, shortcut: state.shortcut, stage: { kind: state.phase === 'open' ? 'open' : 'settling' } };
}

function shown(box: Box, id: string): void {
  const asked = drawn(box, id);
  if (asked?.phase !== 'showing') return;
  const open = () => go(box, { ...asked, phase: 'open' }, { ms: ANSWER_MS, run: () => asked.decide('silence') });
  go(box, { ...asked, phase: 'settling' }, { ms: SETTLE_MS, run: open });
}

export function createPilotQuestion(deps: QuestionDeps): PilotQuestion {
  let stop: (reason: string) => void = () => {};
  const box: Box = { deps, state: { phase: 'none' }, stopped: new Promise(resolve => { stop = resolve; }) };
  return {
    ask: request => ask(box, request),
    take: (gesture, approval) => take(box, gesture, approval),
    pending: () => isPending(box),
    view: () => viewOf(box),
    shown: id => shown(box, id),
    decide(id, confirm) {
      const asked = drawn(box, id);
      if (asked?.phase !== 'open' || (confirm && usesKeyboard(asked.request.gesture))) return;
      asked.decide(confirm ? 'approved' : 'refused');
    },
    shortcut() {
      if (box.state.phase === 'open') box.state.decide('approved');
    },
    withdraw(id) {
      if ('decide' in box.state && box.state.request.id === id) box.state.decide('withdrawn');
    },
    end(reason) {
      go(box, { phase: 'ended' });
      stop(reason);
    },
  };
}
