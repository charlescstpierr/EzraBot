// docs/desktop.md#widget-du-mode-bureau
/**
 * The widget's side of « Agir sur mon bureau »: what its « Agir » line says of the desktop pilot, and when « Arrêter le Bot »
 * shows. The pilot lives in desktop-pilot.ts; the widget only shows its session and ends it. No widget button starts one.
 */
import type { PilotKind } from './desktop-pilot';

const PILOT_DETAILS: Readonly<Record<PilotKind, string>> = {
  idle: 'Fermé',
  consenting: 'Accord GNOME demandé…',
  acting: 'Le Bot agit sur le bureau',
  stopping: 'Arrêt…',
};

/** The panel's « Agir » line. With no session, it also says when the person holds the hand. */
export function actDetail(pilot: PilotKind, held: boolean): string {
  return pilot === 'idle' && held ? 'Fermé : vous avez la main' : PILOT_DETAILS[pilot];
}

/** Whether the pilot's session can still be stopped. The widget also hides « Arrêter le Bot » during « Arrêt demandé » (mode-widget.ts). */
export const pilotStoppable = (pilot: PilotKind): boolean => pilot === 'consenting' || pilot === 'acting';
