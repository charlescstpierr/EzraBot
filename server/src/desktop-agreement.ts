// docs/desktop.md#quels-gestes-demandent-laccord
import type { ActArgs, Shown } from './desktop-act.js';
import type { DesktopEffect, DesktopGesture } from './desktop-pilot.js';
import {
  focusAfter, isCalledField, judge, namesPlace, NOWHERE, pressesOf, sameName, sameWords,
  writesText, type Focus, type JudgedAct, type Judgement,
} from './desktop-sensitive.js';

/**
 * What one turn remembers of its sensitive gestures, and what the person must agree to before the next one. The Bot's own word, the
 * server's rule and this memory only add to each other. A refusal holds for the turn, whatever the Bot calls the gesture next.
 */
type Place = { x: number; y: number } | null;
/** A gesture that the person or the server's rule made sensitive for the rest of the turn. */
type Mark = { effect: DesktopEffect; gesture: DesktopGesture; target: string; names: readonly string[]; at: Place };
export type Agreement = {
  focus: Focus;
  /** Where the last click landed: a new name for the same field does not make it another one. */
  at: Place;
  marks: Mark[];
  /** The places where the Bot wrote: they are fields, and not buttons. */
  written: string[];
  /** What the person refused, or left without an answer. */
  refused: Set<DesktopEffect>;
};
export const newAgreement = (): Agreement => ({ focus: NOWHERE, at: null, marks: [], written: [], refused: new Set() });

const NEAR = { x: 60, y: 24 } as const;
/** Two places a person would call the same, in pixels of the shown image. */
function near(a: Place, b: Place, { shown, full }: Shown): boolean {
  const scale = full.width / shown.width;
  return a !== null && b !== null && Math.abs(a.x - b.x) <= NEAR.x * scale && Math.abs(a.y - b.y) <= NEAR.y * scale;
}
const pressed = (gesture: DesktopGesture): string[] => {
  const act = { ...(gesture.kind === 'keys' ? { keys: gesture.keys } : {}), ...(gesture.kind === 'type' ? { text: gesture.text } : {}) };
  return pressesOf(act).map(press => press.join('+'));
};
/** Whether the next keys press again what the first ones did: the Enter that ended them, or all of them in the same order. */
function again(before: readonly string[], next: readonly string[]): boolean {
  if (before.length === 0) return false;
  if (before.includes('enter')) return next.includes('enter');
  return next.some((_, start) => before.every((press, n) => next[start + n] === press));
}
/** « lien » alone names no place to compare, but said twice it is the same one. */
const samePlace = (mark: Mark, { focus, at }: Agreement, last: Shown): boolean => near(mark.at, at, last)
  || mark.names.some(name => focus.names.some(now => sameWords(name, now) || sameName(name, now)));
/** Nobody knows where the keys go, then or now: a sign such as « # » is not the same press inside a longer text, for a field. */
const samePressesNowhere = (before: readonly string[], next: readonly string[]): boolean => again(before, next)
  && (before.length === next.length || before.includes('enter') || before.includes('space'));
const writesLetters = (gesture: DesktopGesture): boolean => gesture.kind === 'type' && gesture.text.trim() !== '';
/** The click, Enter or Espace that presses a button. */
function pressesButton(gesture: DesktopGesture): boolean {
  if (gesture.kind === 'click') return gesture.button === 'left';
  const presses = pressed(gesture);
  // The spaces of a sentence press nothing.
  return presses.includes('enter') || (presses.length > 0 && presses.every(press => press === 'space'));
}
/** The same button by its name, the one said now or the one the keyboard is on, whatever presses it. A field is not a button. */
function sameButton(mark: Mark, args: ActArgs, gesture: DesktopGesture, { focus, written }: Agreement): boolean {
  const byKey = mark.gesture.kind !== 'click';
  if (!pressesButton(mark.gesture) || writesLetters(mark.gesture)) return false;
  // What was clicked is a button: any space there presses it.
  if (!pressesButton(gesture) && (byKey || !pressed(gesture).includes('space'))) return false;
  const said = mark.gesture.kind === 'keys' ? { target: mark.target, keys: mark.gesture.keys } : { target: mark.target };
  const isField = (name: string): boolean => isCalledField(name) || written.some(each => sameWords(each, name));
  const first = byKey ? [...(namesPlace(said) ? [mark.target] : []), ...mark.names].filter(name => !isField(name)) : [mark.target];
  const next = [args.target, ...(gesture.kind === 'click' ? [] : focus.names)];
  // Two clicks on « lien » may be two links. A click and a key on it are not told apart.
  const bare = byKey || gesture.kind !== 'click';
  return first.some(a => next.some(b => (bare && sameWords(a, b)) || sameName(a, b)));
}
/** The same gesture again: a click close to the first one, or the same keys going down in the same field, typed or pressed. */
function same(mark: Mark, gesture: DesktopGesture, agreement: Agreement, last: Shown): boolean {
  const before = mark.gesture;
  if (before.kind === 'click' && gesture.kind === 'click') return before.button === gesture.button && near(before, gesture, last);
  const [first, next] = [pressed(before), pressed(gesture)];
  if (mark.names.length === 0 && agreement.focus.names.length === 0) return samePressesNowhere(first, next);
  return again(first, next) && samePlace(mark, agreement, last);
}

const judged = (args: ActArgs, gesture: DesktopGesture): JudgedAct => ({
  action: args.action, target: args.target,
  ...(gesture.kind === 'keys' ? { keys: gesture.keys } : {}), ...(gesture.kind === 'type' ? { text: gesture.text } : {}),
});

/** Every effect the person must agree to, and whether the gesture is one the Bot never does. */
export function effectsOf(agreement: Agreement, args: ActArgs, gesture: DesktopGesture, last: Shown): Judgement {
  const act = judged(args, gesture);
  const ruled = judge(act, agreement.focus);
  const marked = agreement.marks
    .filter(mark => same(mark, gesture, agreement, last) || sameButton(mark, args, gesture, agreement)).map(mark => mark.effect);
  return {
    forbidden: ruled.forbidden || (args.effect === 'password' && writesText(act)),
    effects: [...new Set([...(args.effect === 'none' ? [] : [args.effect]), ...ruled.effects, ...marked])],
  };
}

/** The person was asked about this effect, or must be. From now on the same gesture has it, whatever the Bot declares. */
export function mark(agreement: Agreement, { target }: ActArgs, gesture: DesktopGesture, effect: DesktopEffect): void {
  agreement.marks.push({ effect, gesture, target, names: agreement.focus.names, at: agreement.at });
}

/**
 * The person said yes and the gesture left: the question it still owed is answered. The next one is judged afresh. What the person
 * refused stays in `refused`, and no gesture with such a mark gets here.
 */
export function agreed(agreement: Agreement, args: ActArgs, gesture: DesktopGesture, last: Shown): void {
  agreement.marks = agreement.marks
    .filter(each => !same(each, gesture, agreement, last) && !sameButton(each, args, gesture, agreement));
}

/** The gesture left: the keyboard may now go elsewhere. */
export function left(agreement: Agreement, args: ActArgs, gesture: DesktopGesture): void {
  const before = agreement.focus.names;
  agreement.focus = focusAfter(agreement.focus, judged(args, gesture));
  // One letter may be a shortcut on a button. A text is written in a field, the one the Bot names.
  if (gesture.kind === 'type' && gesture.text.trim().length > 1 && namesPlace(args)) agreement.written.push(args.target);
  // Tab went to another place than the one clicked.
  if (gesture.kind === 'keys' && before.length > 0 && !before.some(name => agreement.focus.names.includes(name))) agreement.at = null;
  if (gesture.kind === 'click') agreement.at = { x: gesture.x, y: gesture.y };
}
