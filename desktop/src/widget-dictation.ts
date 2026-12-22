// docs/desktop.md#dictée-locale-dans-le-widget
/**
 * The widget's side of the dictation: its four commands, the buttons each view of the dictation allows, and what the
 * page draws of the draft. The draft itself lives in dictation.ts; the widget only shows it and sends the person's edits.
 */
import type { DictationView } from './dictation';

export const DICTATION_COMMANDS = ['dictate', 'mute', 'send-draft', 'clear-draft'] as const;
export type DictationCommand = (typeof DICTATION_COMMANDS)[number];

export const isDictationCommand = (value: unknown): value is DictationCommand => DICTATION_COMMANDS.some(command => command === value);

/** A button the dictation does not show cannot act, even if a message names it. */
export function dictationAllowed(view: DictationView, command: DictationCommand): boolean {
  switch (command) {
    case 'dictate': return view.canDictate;
    // A press on « Terminer » that races the microphone's own close still ends the listening for a stop.
    case 'mute': return true;
    // A press that races new speech still reaches main, which refuses it and says why: never a silent drop.
    case 'send-draft': return view.canSend || (view.pending && !view.sending && view.draft.trim() !== '');
    case 'clear-draft': return view.canClear;
  }
}

/** What the page draws of the dictation: plain text and flags. */
export type DraftDrawing = {
  text: string;
  /** False while the microphone is open or a segment waits for its text, and while « Envoyer » waits for the page. */
  editable: boolean;
  notice: string;
  dictate: boolean;
  idlePeriod: number | null;
  mute: boolean;
  /** What the button that closes the microphone ends: a dictation, or the listening for a stop. */
  muteEnds: 'dictation' | 'listening';
  muteLabel: string;
  stopWords: DictationView['stopWords'];
  send: boolean;
  clear: boolean;
};

/** `voice`: why the person's voice no longer stops the Bot, or an empty text. */
export function draftDrawing(view: DictationView, voice: string): DraftDrawing {
  const ending = view.stopWords !== 'off' || !view.busy;
  return {
    muteEnds: ending ? 'listening' : 'dictation', muteLabel: ending ? 'Couper le micro' : 'Terminer la dictée',
    stopWords: view.stopWords, text: view.draft, editable: view.editable,
    notice: [voice, view.notice].filter(Boolean).join(' '),
    dictate: view.canDictate, idlePeriod: view.idlePeriod, mute: view.canMute, send: view.canSend, clear: view.canClear,
  };
}

/**
 * The panel's « Micro » line. The microphone is open only between « Dicter » and « Terminer », « Envoyer », a long silence or a
 * stop, and while the Bot acts to hear a stop. It says « Coupé » only once the helper confirmed the close, or is gone.
 */
export function micDetail(view: DictationView): string {
  if (view.listening) return 'Ouvert : la dictée écoute';
  if (view.stopWords === 'listening') return 'Ouvert : écoute seulement « arrête » et « stop »';
  if (view.closing) return 'Fermeture du micro…';
  if (view.stopWords === 'next') return 'Coupé : s’ouvrira quand le Bot agira';
  // « Terminer » shows while the helper opens the microphone: it may already hold it.
  return view.canMute ? 'Ouverture du micro…' : 'Coupé';
}

/** The draft the widget page sends on a key press: text only, cut to the draft's limit. */
export function draftInput(raw: unknown, max: number): string | null {
  return typeof raw === 'string' ? raw.slice(0, max) : null;
}
