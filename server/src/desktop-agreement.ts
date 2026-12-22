// docs/desktop.md#quels-gestes-demandent-laccord
import type { ActArgs, Shown } from './desktop-act.js';
import type { DesktopEffect, DesktopGesture } from './desktop-pilot.js';
import { focusAfter, judge, NOWHERE, pressesOf, writesText, type Focus, type JudgedAct, type Judgement } from './desktop-sensitive.js';

/**
 * What one turn remembers of its sensitive gestures, and what the person must agree to before the next one. The Bot's own word, the
 * server's rule and this memory only add to each other. A refusal holds for the turn, whatever the Bot calls the gesture next.
 */
type Place = { x: number; y: number } | null;
/** A gesture that the person or the server's rule made sensitive for the rest of the turn. */
type Mark = { effect: DesktopEffect; gesture: DesktopGesture; field: string; at: Place };
export type Agreement = {
  focus: Focus;
  /** Where the last click landed: a new name for the same field does not make it another one. */
  at: Place;
  marks: Mark[];
  /** What the person refused, or left without an answer. */
  refused: Set<DesktopEffect>;
};
export const newAgreement = (): Agreement => ({ focus: NOWHERE, at: null, marks: [], refused: new Set() });

const NEAR = { x: 60, y: 24 } as const;
/** Two places a person would call the same, in pixels of the shown image. */
function near(a: Place, b: Place, { shown, full }: Shown): boolean {
  const scale = full.width / shown.width;
  return a !== null && b !== null && Math.abs(a.x - b.x) <= NEAR.x * scale && Math.abs(a.y - b.y) <= NEAR.y * scale;
}
const pressed = (gesture: DesktopGesture): string => {
  if (gesture.kind === 'keys') return JSON.stringify(pressesOf({ keys: gesture.keys }));
  return gesture.kind === 'type' ? JSON.stringify(pressesOf({ text: gesture.text })) : '';
};
/** The same gesture again: a click close to the first one, or the same keys going down in the same field, typed or pressed. */
function same(mark: Mark, gesture: DesktopGesture, { focus, at }: Agreement, last: Shown): boolean {
  const before = mark.gesture;
  if (before.kind === 'click' && gesture.kind === 'click') return before.button === gesture.button && near(before, gesture, last);
  const keys = pressed(gesture);
  return keys !== '' && keys === pressed(before) && (mark.field === focus.field || near(mark.at, at, last));
}

const judged = (args: ActArgs, gesture: DesktopGesture): JudgedAct => ({
  action: args.action, target: args.target,
  ...(gesture.kind === 'keys' ? { keys: gesture.keys } : {}), ...(gesture.kind === 'type' ? { text: gesture.text } : {}),
});

/** Every effect the person must agree to, and whether the gesture is one the Bot never does. */
export function effectsOf(agreement: Agreement, args: ActArgs, gesture: DesktopGesture, last: Shown): Judgement {
  const act = judged(args, gesture);
  const ruled = judge(act, agreement.focus);
  const marked = agreement.marks.filter(mark => same(mark, gesture, agreement, last)).map(mark => mark.effect);
  return {
    forbidden: ruled.forbidden || (args.effect === 'password' && writesText(act)),
    effects: [...new Set([...(args.effect === 'none' ? [] : [args.effect]), ...ruled.effects, ...marked])],
  };
}

/** The person was asked about this effect, or must be. From now on the same gesture has it, whatever the Bot declares. */
export function mark(agreement: Agreement, gesture: DesktopGesture, effect: DesktopEffect): void {
  agreement.marks.push({ effect, gesture, field: agreement.focus.field, at: agreement.at });
}

/**
 * The person said yes and the gesture left: the question it still owed is answered. The next one is judged afresh. What the person
 * refused stays in `refused`, and no gesture with such a mark gets here.
 */
export function agreed(agreement: Agreement, gesture: DesktopGesture, last: Shown): void {
  agreement.marks = agreement.marks.filter(each => !same(each, gesture, agreement, last));
}

/** The gesture left: the keyboard may now go elsewhere. */
export function left(agreement: Agreement, args: ActArgs, gesture: DesktopGesture): void {
  agreement.focus = focusAfter(agreement.focus, judged(args, gesture));
  if (gesture.kind === 'click') agreement.at = { x: gesture.x, y: gesture.y };
}
