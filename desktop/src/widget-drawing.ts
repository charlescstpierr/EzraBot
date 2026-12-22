// docs/desktop.md#widget-du-mode-bureau
/**
 * What the desktop-mode widget shows: its state, the commands its buttons send, and the drawing of both as plain text and
 * flags. The session behind the state and the window's place live in mode-widget.ts.
 */
import type { PilotKind } from './desktop-pilot';
import type { DictationView } from './dictation';
import { otherStops } from './dictation-notices';
import type { QuestionView } from './pilot-confirm';
import { DICTATION_COMMANDS, dictationAllowed, draftDrawing, isDictationCommand, micDetail, type DraftDrawing } from './widget-dictation';
import { actDetail, pilotStoppable, questionDrawing, type QuestionDrawing } from './widget-pilot';
import type { ShareKind } from './window-share';

export const WIDGET_VIEWS = ['icon', 'bar', 'panel'] as const;
export type WidgetView = (typeof WIDGET_VIEWS)[number];

/**
 * Every activity the widget can name. Listening and acting come from main only: listening while the dictation's microphone
 * is really open, acting while the desktop pilot really acts. A report of the page that claims either one is refused.
 */
export const ACTIVITY_LABELS = {
  idle: 'Prêt',
  listening: 'Écoute…',
  thinking: 'Réfléchit…',
  replying: 'Répond…',
  acting: 'Agit…',
} as const;
export type Activity = keyof typeof ACTIVITY_LABELS;

/** The Bot and the thread of the session, as the server read them from the store when the mode opened. */
export type WidgetFace = { botName: string; botShape: string; botColor: string; threadTitle: string };

export type WidgetState = WidgetFace & {
  generation: number;
  activity: Activity;
  /** The Bot's latest reply in the thread, cut to REPLY_MAX characters. Empty before the first one. */
  reply: string;
  share: ShareKind;
  /** False when window sharing cannot start on this desktop: its button stays hidden. */
  shareAvailable: boolean;
  view: WidgetView;
  /** A stop the drivers have not all confirmed yet, or that has not surely expired: « Arrêt demandé ». */
  stopping: boolean;
  /** The person took the hand back: the Bot acts again only after « Rendre la main au Bot ». */
  held: boolean;
  dictation: DictationView;
  /** The desktop pilot's session (desktop-pilot.ts), as main holds it. */
  pilot: PilotKind;
  /** GNOME gave the session its stop shortcut, Ctrl+Alt+B. */
  stopShortcut: boolean;
  /** The pilot's question to the person, while it waits for the answer or for the mouse to rest after it. */
  question: QuestionView | null;
};

export const WIDGET_COMMANDS = [
  'stop', 'interrupt', 'takeover', 'restore', 'open-thread', 'view:icon', 'view:bar', 'view:panel', 'share-start', 'share-stop', 'stop-pilot',
  ...DICTATION_COMMANDS,
] as const;
export type WidgetCommand = (typeof WIDGET_COMMANDS)[number];

/** A command the widget shows now. A hidden button cannot act, even if a message names it. */
export function commandAllowed(state: WidgetState, command: WidgetCommand): boolean {
  if (isDictationCommand(command)) return dictationAllowed(state.dictation, command);
  switch (command) {
    case 'share-start': return state.shareAvailable && state.share === 'idle';
    case 'share-stop': return state.share === 'selecting' || state.share === 'previewing';
    case 'interrupt': return !state.stopping && (state.activity === 'thinking' || state.activity === 'replying');
    case 'takeover': return !state.stopping && !state.held;
    case 'restore': return !state.stopping && state.held;
    case 'stop-pilot': return !state.stopping && pilotStoppable(state.pilot);
    default: return true;
  }
}

/** The panel's lines: what each right, the screen, the microphone and the data do now. */
export function widgetDetails(state: Pick<WidgetState, 'botName' | 'share' | 'held' | 'dictation' | 'pilot'>): { label: string; value: string }[] {
  return [
    { label: 'Observer', value: 'Fermé' },
    { label: 'Guider', value: 'Fermé' },
    { label: 'Agir', value: actDetail(state.pilot, state.held) },
    { label: 'Fenêtre', value: SHARE_LABELS[state.share] },
    { label: 'Micro', value: micDetail(state.dictation) },
    { label: 'Envois', value: `Vos messages vont à ${state.botName} quand vous les envoyez. ${screenSent(state)}` },
  ];
}

/** The screen may go to the Bot's model (desktop_look, desktop_act) only once the person said yes in GNOME, and until the pilot stops. */
function screenSent({ botName, pilot }: Pick<WidgetState, 'botName' | 'pilot'>): string {
  switch (pilot) {
    case 'consenting': return `Si vous acceptez dans GNOME, ${botName} enverra des images de votre écran à son modèle pour vous répondre. Aucun son ne part.`;
    case 'acting': return `Pour vous répondre, ${botName} envoie des images de votre écran à son modèle. Aucun son ne part.`;
    default: return 'Aucune image ni aucun son ne part.';
  }
}

const SHARE_LABELS: Record<ShareKind, string> = {
  idle: 'Aucune fenêtre partagée',
  selecting: 'Choix dans GNOME…',
  previewing: 'Aperçu local, rien n’est envoyé',
  stopping: 'Arrêt du partage…',
};

/** What the widget page draws: plain text and flags, so its preload holds no wording of its own. */
export type WidgetDrawing = {
  view: WidgetView;
  botName: string;
  threadTitle: string;
  activity: Activity;
  status: string;
  reply: string;
  details: { label: string; value: string }[];
  shareStart: boolean;
  shareStop: boolean;
  interrupt: boolean;
  takeover: boolean;
  restore: boolean;
  stopPilot: boolean;
  stopping: boolean;
  /** Shown by the page itself on a stop, before main answers: the person sees the stop at once. */
  stoppingLabel: string;
  draft: DraftDrawing;
  question: QuestionDrawing | null;
};

/** What the widget says before the activity: a stop in progress, the hand the person holds, a question, then the pause until their mouse rests. */
export const STOP_LABELS = { stopping: 'Arrêt demandé', held: 'Vous avez la main', asking: 'Attend votre accord', paused: 'En pause' } as const;

/** Said after the activity: the microphone is open though no dictation runs, or the person's voice no longer stops the Bot. */
const STOP_WORDS_LABELS: Readonly<Record<DictationView['stopWords'], string>> = {
  off: '', next: '', listening: ' · Micro ouvert', failed: ' · Voix en panne',
};

function statusOf(state: WidgetState): string {
  if (state.stopping) return STOP_LABELS.stopping;
  return activityLabel(state) + STOP_WORDS_LABELS[state.dictation.stopWords];
}

function activityLabel(state: WidgetState): string {
  if (state.held) return STOP_LABELS.held;
  if (state.question) return state.question.stage.kind === 'closed' ? STOP_LABELS.paused : STOP_LABELS.asking;
  return ACTIVITY_LABELS[activityOf(state)];
}

/** « Écoute… » only while the microphone is open, then « Agit… » only while the pilot acts, whatever the thread does. */
function activityOf(state: WidgetState): Activity {
  if (state.dictation.listening) return 'listening';
  return state.pilot === 'acting' ? 'acting' : state.activity;
}

/** Why the voice no longer stops the Bot, and what still does. A question hides the draft and its notice: it says it then. */
function voiceFailure({ dictation, question, stopShortcut }: WidgetState): string {
  return dictation.voiceLost && `${dictation.voiceLost} ${otherStops({ asking: question !== null, shortcut: stopShortcut })}`;
}

export function widgetDrawing(state: WidgetState): WidgetDrawing {
  const voice = voiceFailure(state);
  return {
    view: state.view,
    botName: state.botName,
    threadTitle: state.threadTitle,
    activity: activityOf(state),
    status: statusOf(state),
    reply: state.reply,
    details: widgetDetails(state),
    shareStart: commandAllowed(state, 'share-start'),
    shareStop: commandAllowed(state, 'share-stop'),
    interrupt: commandAllowed(state, 'interrupt'),
    takeover: commandAllowed(state, 'takeover'),
    restore: commandAllowed(state, 'restore'),
    stopPilot: commandAllowed(state, 'stop-pilot'),
    stopping: state.stopping,
    stoppingLabel: STOP_LABELS.stopping,
    draft: draftDrawing(state.dictation, voice),
    question: questionDrawing(state.question, voice),
  };
}
