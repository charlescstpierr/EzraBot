// docs/desktop.md#widget-du-mode-bureau
/**
 * The widget's side of « Agir sur mon bureau »: what its « Agir » line says of the desktop pilot, and when « Arrêter le Bot »
 * shows. The pilot lives in desktop-pilot.ts; the widget only shows its session and ends it. No widget button starts one.
 * It also draws the pilot's question to the person (pilot-confirm.ts): what the Bot wants to do, « Refuser » and « Confirmer ».
 */
import type { PilotKind } from './desktop-pilot';
import { EFFECTS, usesKeyboard, type QuestionView } from './pilot-confirm';
import type { DesktopGesture } from './pilot-helper';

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

/** The question as the page draws it: plain text and flags. */
export type QuestionDrawing = {
  id: string;
  title: string;
  summary: string;
  /** What the gesture is, read from the gesture itself: the summary comes from the Bot, this line does not. */
  gesture: string;
  hint: string;
  refuse: boolean;
  confirm: boolean;
  /** False during the first second: the buttons show and accept nothing yet. */
  ready: boolean;
  /** What a screen reader hears. */
  announce: string;
};

const KEY_LABELS: Readonly<Record<string, string>> = {
  shift: 'Maj', enter: 'Entrée', escape: 'Échap', backspace: 'Retour arrière', delete: 'Suppr', space: 'Espace', home: 'Début', end: 'Fin',
  pageup: 'Page préc.', pagedown: 'Page suiv.', up: '↑', down: '↓', left: '←', right: '→',
};
const keyLabel = (key: string) => KEY_LABELS[key] ?? key.charAt(0).toUpperCase() + key.slice(1);

/** Enter is counted apart: it is what sends or runs the text. Nothing else of the text is said. */
function typedLabel(text: string): string {
  const enters = text.split('\n').length - 1;
  const typed = [...text].length - enters;
  if (typed === 0) return enters === 1 ? 'Touche Entrée' : `Touche Entrée, ${enters} fois`;
  const said = `Saisie au clavier, ${typed} caractère${typed > 1 ? 's' : ''}`;
  if (enters === 0) return said;
  return enters === 1 && text.endsWith('\n') ? `${said}, puis Entrée` : `${said}, avec Entrée ${enters} fois`;
}

/** Never the typed text: it may be a password, and the widget is on the shared screen. */
function gestureLabel(gesture: DesktopGesture): string {
  switch (gesture.kind) {
    case 'move': return 'Déplacement du pointeur';
    case 'click':
      if (gesture.button === 'right') return 'Clic droit';
      return gesture.count === 2 ? 'Double-clic' : 'Clic gauche';
    case 'scroll': return 'Défilement';
    case 'keys': return `Touches ${gesture.keys.map(keyLabel).join(' + ')}`;
    case 'type': return typedLabel(gesture.text);
  }
}

const CONFIRM_KEYS = 'Ctrl+Alt+O';
const SAID: Readonly<Record<string, string>> = { approved: 'Confirmé.', silence: 'Pas de réponse : le geste est refusé.' };

function hintOf(view: QuestionView): string {
  if (view.stage.kind === 'closed') {
    const { verdict, away } = view.stage;
    const said = SAID[verdict] ?? 'Le geste est refusé.';
    if (away) return `${said} Ramenez la souris sur l’écran partagé et lâchez-la, sinon le Bot s’arrête.`;
    return `${said} Lâchez la souris : le Bot continue quand elle est immobile.`;
  }
  if (view.waits) {
    const again = `Pour confirmer avec ${CONFIRM_KEYS}, pressez-le une fois en relâchant O en premier, puis pressez-le encore.`;
    return usesKeyboard(view.gesture) ? `${again} Restez dans la fenêtre visée.` : again;
  }
  if (usesKeyboard(view.gesture)) return `Confirmez avec ${CONFIRM_KEYS}, depuis la fenêtre visée. Un clic ici lui prendrait le clavier.`;
  return view.shortcut ? `${CONFIRM_KEYS} confirme aussi. Sans réponse, le geste est refusé.` : 'Sans réponse, le geste est refusé.';
}

/** `voice`: why the person's voice no longer stops the Bot, or an empty text. */
export function questionDrawing(view: QuestionView | null, voice: string): QuestionDrawing | null {
  if (!view) return null;
  const title = `Le Bot demande votre accord : ${EFFECTS[view.effect]}`;
  const gesture = gestureLabel(view.gesture);
  const hint = [voice, hintOf(view)].filter(Boolean).join(' ');
  const answerable = view.stage.kind !== 'closed';
  return {
    id: view.id, title, summary: view.summary, gesture, hint,
    refuse: answerable, confirm: answerable && !usesKeyboard(view.gesture), ready: view.stage.kind === 'open',
    announce: answerable ? `${title}. ${view.summary}. ${gesture}. ${hint}` : hint,
  };
}
