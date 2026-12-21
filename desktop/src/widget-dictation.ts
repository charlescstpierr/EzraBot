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
    case 'mute': return view.canMute;
    case 'send-draft': return view.canSend;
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
  mute: boolean;
  send: boolean;
  clear: boolean;
};

export function draftDrawing(view: DictationView): DraftDrawing {
  return {
    text: view.draft, editable: view.editable, notice: view.notice,
    dictate: view.canDictate, mute: view.canMute, send: view.canSend, clear: view.canClear,
  };
}

/**
 * The panel's « Micro » line. The microphone is open only between « Dicter » and « Terminer », « Envoyer », a long silence or a
 * stop. It says « Coupé » only once the helper confirmed the close, or is gone.
 */
export function micDetail(view: DictationView): string {
  if (view.listening) return 'Ouvert : la dictée écoute';
  return view.closing ? 'Fermeture du micro…' : 'Coupé';
}

/** The draft the widget page sends on a key press: text only, cut to the draft's limit. */
export function draftInput(raw: unknown, max: number): string | null {
  return typeof raw === 'string' ? raw.slice(0, max) : null;
}
