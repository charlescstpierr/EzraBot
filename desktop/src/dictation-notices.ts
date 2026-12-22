// docs/desktop.md#dictée-locale-dans-le-widget
/** The fixed limits of the dictation, and what it says to the person. */
import type { EngineFailure } from './dictation-engine';
import { MIC_LIMITS, type MicFailure } from './dictation-mic';

export const DRAFT_MAX = 20_000;
/** Fixed limits of one dictation, chosen before any measure and never tuned on the evaluation clips. */
export const DICTATION_LIMITS = {
  ...MIC_LIMITS,
  /** The whole listening time. */
  listenMs: 60_000,
  /** The page's answer to « Envoyer ». */
  sendMs: 20_000,
  /** Silence this long, and no words yet: the microphone closes. A breath is voice, but no word. */
  noSpeechMs: 6_000,
  /**
   * Silence, once words were heard, that closes the microphone. Someone who dictates stops to think, says « euh », looks for
   * a word: such pauses inside one message often pass one second and seldom three. The cost is not even. A microphone
   * closed too early loses what the person says next, into a closed microphone; one closed late only listens on while
   * « Écoute… » shows, and the draft is final, ready for « Envoyer », without waiting for it. So the top of the range.
   */
  closeMs: 3_000,
} as const;

export const NOTICES = {
  consent: 'La dictée locale est coupée. Activez-la dans Préférences → Ordinateur → Application de bureau, ou écrivez ici au clavier.',
  absent: 'Le moteur de dictée de Baruch est introuvable sur ce PC. Écrivez ici au clavier.',
  'not-ready': 'Le moteur de dictée de Baruch ne démarre pas. Écrivez ici au clavier.',
  stopped: 'Le moteur de dictée ne répond plus. Le texte déjà transcrit reste ; continuez ici au clavier.',
  refused: 'Le micro n’a pas pu s’ouvrir. Écrivez ici au clavier.',
  silent: 'Aucun micro ne répond. Vérifiez le micro, ou écrivez ici au clavier.',
  lost: 'Le micro s’est coupé pendant la dictée. Le texte déjà transcrit reste ; continuez ici au clavier.',
  'missing-dependency': 'GStreamer ou PipeWire manque sur ce PC : la dictée est indisponible. Écrivez ici au clavier.',
  nothing: 'Aucune parole entendue. Le micro est coupé.',
  /** The same end of a dictation while the Bot acts. */
  nothingStillOpen: 'Aucune parole entendue. La dictée est finie, mais le micro écoute encore « arrête ».',
  late: 'Votre voix n’a pas été comprise à temps : le Bot s’est arrêté par prudence.',
  limit: 'Dictée arrêtée après une minute. Relisez le texte, ou dictez la suite.',
  changed: 'Du texte arrive encore dans le brouillon : rien n’est parti. Relisez-le, puis appuyez de nouveau sur Envoyer.',
  window: 'La fenêtre d’EzraBot est fermée : le message n’est pas parti.',
  unknown: 'Résultat inconnu. Regardez le fil avant d’envoyer de nouveau.',
} as const;

const OTHER_STOPS = 'Pour l’arrêter : bougez la souris, pressez Ctrl+Alt+B ou « Arrêter le Bot ».';
const ENGINE_LOST = `Le moteur de dictée est en panne : dire « arrête » n’arrête plus le Bot. ${OTHER_STOPS}`;
const MIC_LOST = `Le micro ne marche plus : dire « arrête » n’arrête plus le Bot. ${OTHER_STOPS}`;
/** The same failures while the Bot acts and the person counts on their voice to stop it. */
export const VOICE_STOP_LOST: Readonly<Record<EngineFailure | MicFailure, string>> = {
  absent: ENGINE_LOST, 'not-ready': ENGINE_LOST, stopped: ENGINE_LOST,
  refused: MIC_LOST, silent: MIC_LOST, lost: MIC_LOST, 'missing-dependency': MIC_LOST,
};
