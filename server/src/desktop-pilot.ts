// docs/desktop.md#agir-sur-mon-bureau
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DESKTOP_ACT } from './admission.js';
import { isReason, type DesktopReason } from './desktop-reasons.js';
import type { ReceiptEnd, ReceiptState } from './gesture-receipts.js';
import type { Claim, Store } from './store.js';

/**
 * The server's half of the GNOME desktop pilot (#392). A gesture leaves only from a turn of the desktop mode (desktop-tools.ts),
 * while the person has a GNOME session open, with its own right to act (`desktop.act`) and its receipt written `sent` in one
 * synchronous step right before the command goes to the desktop app. The app then compares the screen with the gesture's image,
 * which takes time, and asks this server for a last word: every condition is read again. The answer ends the receipt; no answer leaves it
 * `unknown`, which locks the work's gestures on the desktop until the person clears it. Nothing is ever sent again.
 *
 * A sensitive gesture goes through `confirm` first (docs/desktop.md#confirmer-un-geste-sensible): the person says yes or no in the
 * widget. The approval holds the gesture itself, so `approved` sends what the person saw and nothing else, once.
 */

/** Names the shared desktop in the receipts: stable across GNOME sessions, so a lock outlives a new consent. */
export const DESKTOP_SESSION_ID = 'gnome';
/** Repeated in desktop/src/pilot-link.ts: the two packages share no module. */
export const PILOT_MESSAGES = {
  gesture: 'desktop:pilot:gesture', result: 'desktop:pilot:result', frame: 'desktop:pilot:frame', image: 'desktop:pilot:image', state: 'desktop:pilot:state',
  confirm: 'desktop:pilot:confirm', withdraw: 'desktop:pilot:withdraw', answer: 'desktop:pilot:answer',
  ready: 'desktop:pilot:ready', leave: 'desktop:pilot:leave',
} as const;
/** The desktop app's pilot states, repeated from desktop/src/desktop-pilot.ts. Only `idle` means no helper can send input. */
export const PILOT_KINDS = ['idle', 'consenting', 'acting', 'stopping'] as const;
export type PilotKind = (typeof PILOT_KINDS)[number];
/** A gesture waits this long for the desktop app's answer, longer than the app's own limit on the helper. */
export const PILOT_ANSWER_MS = 20_000;
/** A question waits this long, longer than all the app's own delays together: the drawing, the person's minute, the mouse at rest. */
export const CONFIRM_ANSWER_MS = 90_000;
/** What a sensitive gesture would do. The desktop app has the label the person reads (desktop/src/pilot-confirm.ts). */
export const DESKTOP_EFFECTS = ['send', 'publish', 'pay', 'delete', 'install', 'password', 'setting', 'other'] as const;
export type DesktopEffect = (typeof DESKTOP_EFFECTS)[number];

const coordinate = z.number().int().min(0).max(16383);
const NAMED_KEYS = [
  'ctrl', 'alt', 'shift', 'super', 'enter', 'tab', 'escape', 'backspace', 'delete', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup',
  'pagedown', 'space', ...Array.from({ length: 12 }, (_, n) => `f${n + 1}`),
] as const;
const printable = (value: string) => /^[^\p{Cc}]$/u.test(value);
const step = z.number().int().min(-20).max(20);
const namedOrPrintable = (key: string) => (NAMED_KEYS as readonly string[]).includes(key) || printable(key);

/** The random name of one image of the screen, given by `frame`. It means nothing in another GNOME session. */
const imageName = z.string().regex(/^[A-Za-z0-9_-]{16}$/);
const length = z.number().int().min(1).max(16384);
/**
 * The image a gesture was decided from. The gesture then leaves only if its place still looks like this image: around its point,
 * with `zone` when given. A gesture of the keyboard has no point: its place is `zone`, or the whole screen. Otherwise it is refused
 * as `changed`, and the Bot must read a new image. A gesture without `seen` leaves without this check (docs/desktop.md).
 */
const seen = z.object({
  image: imageName, zone: z.object({ x: coordinate, y: coordinate, width: length, height: length }).strict().optional(),
}).strict().optional();

/** Coordinates are pixels of the last image of the screen. The same rules hold in the desktop app and in its helper. */
export const DesktopGestureSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('move'), x: coordinate, y: coordinate, seen }).strict(),
  z.object({ kind: z.literal('click'), x: coordinate, y: coordinate, button: z.enum(['left', 'right']), count: z.union([z.literal(1), z.literal(2)]), seen })
    .strict().refine(click => click.button === 'left' || click.count === 1, 'un double clic se fait avec le bouton gauche'),
  z.object({ kind: z.literal('scroll'), x: coordinate, y: coordinate, dx: step, dy: step, seen }).strict().refine(scroll => scroll.dx !== 0 || scroll.dy !== 0),
  z.object({ kind: z.literal('keys'), keys: z.array(z.string().refine(namedOrPrintable)).min(1).max(4), seen })
    .strict().refine(keys => new Set(keys.keys).size === keys.keys.length),
  z.object({ kind: z.literal('type'), text: z.string().refine(text => /^(?:[^\p{Cc}]|\n)+$/u.test(text) && [...text].length <= 200), seen }).strict(),
]);
export type DesktopGesture = z.infer<typeof DesktopGestureSchema>;

/**
 * One line the person can read, with at least one letter or digit. No control, invisible or direction-changing character could
 * disguise it: U+3164 is a letter that shows nothing, U+2800 a sign that shows nothing.
 * No run of spaces could push the words out of view. The same rules hold in desktop/src/pilot-link.ts.
 */
export const readable = (text: string) => /^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]+$/u.test(text)
  && /[\p{L}\p{N}]/u.test(text) && text === text.trim() && !/\s\s/u.test(text);
const ConfirmRequestSchema = z.object({
  gesture: DesktopGestureSchema, effect: z.enum(DESKTOP_EFFECTS), summary: z.string().refine(text => readable(text) && [...text].length <= 160),
}).strict();
export type DesktopConfirmRequest = z.infer<typeof ConfirmRequestSchema>;

/** The receipt's action: a bounded code, never the text, the keys or the place. */
export function gestureAction(gesture: DesktopGesture): string {
  if (gesture.kind !== 'click') return gesture.kind;
  if (gesture.button === 'right') return 'right_click';
  return gesture.count === 2 ? 'double_click' : 'click';
}

export type PilotChannel = {
  send(message: Record<string, unknown>): void;
  on(listener: (raw: unknown) => void): void;
  off(listener: (raw: unknown) => void): void;
};

/**
 * The newest image of the shared screen, in memory only: never written to a file, a log or the thread. Coordinates of a
 * gesture are pixels of this image, and `image` is the name such a gesture gives back in `seen`. `logicalWidth / width` is
 * GNOME's scale. `ageMs`: how old the image was when read.
 */
export type DesktopFrame =
  | {
    ok: true; image: string; jpeg: Buffer; width: number; height: number; logicalWidth: number; logicalHeight: number;
    pointer: { x: number; y: number } | null; ageMs: number;
  }
  | { ok: false; text: string };

/** `not_sent`: nothing reached the desktop app and no right to act was used. `reason`: the bounded code of the receipt, or null without one. */
export type DesktopGestureReply = { ok: boolean; receiptId: string | null; state: ReceiptState | 'not_sent'; reason: string | null; text: string };

/**
 * `approval` is worth one call to `approved`, within `expiresInMs`. A refusal always has a reason: a bounded code for the caller
 * and a French sentence for the Bot. In both cases no gesture left. `answered`: the person said yes, and the turn or the session
 * ended before the approval could serve.
 */
export type DesktopConfirmation =
  | { ok: true; approval: string; expiresInMs: number; text: string }
  | { ok: false; reason: string; text: string; answered?: true };

export type DesktopPilotGateway = {
  /** The GNOME session the person approved, or null. */
  instance(): string | null;
  /** Of the last GNOME session: its `cause` is filled when it stops, if the app says why. A turn keeps that of its own session. */
  sessionEnd(): { readonly cause: string | null };
  /**
   * The pilot may send real input to this desktop: GNOME's consent pending, gestures possible, or a stop not finished. A click
   * on the PC may then be the Bot's, so the person's decisions wait (pc-decisions.ts). True until the desktop app first says,
   * and for good once its link is lost while the pilot was not idle: this server never hears from that app again.
   */
  busy(): boolean;
  gesture(claim: Claim, gesture: unknown, signal?: AbortSignal): Promise<DesktopGestureReply>;
  /**
   * Asks the person, in the widget, whether this exact gesture may leave. It sends no gesture. Until it resolves, no gesture and
   * no image leaves for any caller. `signal` withdraws the question. `request` is a `DesktopConfirmRequest`.
   */
  confirm(claim: Claim, request: unknown, signal?: AbortSignal): Promise<DesktopConfirmation>;
  /**
   * Sends the gesture the person approved, once. The first call with the right approval, turn and session spends it, even when
   * the gesture is then refused. The caller may read a new `frame` in between, and sends no other gesture: any other gesture
   * ends the approval. Not calling it also lets the approval expire.
   */
  approved(claim: Claim, approval: string, signal?: AbortSignal): Promise<DesktopGestureReply>;
  /** The newest image of the screen of the open session. It moves nothing, so it needs no receipt. */
  frame(signal?: AbortSignal): Promise<DesktopFrame>;
  /** The channel is gone: the session is closed and each gesture still waiting ends `unknown`. */
  close(): void;
};

const ResultSchema = z.object({
  type: z.literal(PILOT_MESSAGES.result), id: z.string(), outcome: z.enum(['done', 'refused', 'cut', 'unknown']), reason: z.string().max(64),
});
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const AnswerSchema = z.discriminatedUnion('outcome', [
  z.object({ type: z.literal(PILOT_MESSAGES.answer), id, outcome: z.literal('approved'), expiresInMs: z.number().int().min(1).max(60_000) }).strict(),
  z.object({ type: z.literal(PILOT_MESSAGES.answer), id, outcome: z.literal('refused'), reason: z.string().max(64) }).strict(),
]);
const side = z.number().int().min(1).max(16384);
const ImageSchema = z.discriminatedUnion('ok', [
  z.object({
    type: z.literal(PILOT_MESSAGES.image), id: z.string(), ok: z.literal(true), image: imageName,
    jpeg: z.string().max(48 * 1024 * 1024).regex(/^[A-Za-z0-9+/]+=*$/),
    width: side, height: side, logicalWidth: side, logicalHeight: side,
    pointer: z.object({ x: z.number().int(), y: z.number().int() }).strict().nullable(), ageMs: z.number().int().min(0),
  }).strict(),
  z.object({ type: z.literal(PILOT_MESSAGES.image), id: z.string(), ok: z.literal(false), reason: z.string().max(64) }).strict(),
]);
const ReadySchema = z.object({ type: z.literal(PILOT_MESSAGES.ready), id }).strict();
const StateSchema = z.looseObject({
  type: z.literal(PILOT_MESSAGES.state), kind: z.enum(PILOT_KINDS), instance: id.nullable(),
  cause: z.string().max(16).refine(isReason).optional().catch(undefined), // 16: the size of `attempts.stop_cause`.
});

type Result = z.infer<typeof ResultSchema>;
type Image = z.infer<typeof ImageSchema>;
/** The desktop app's answer to a gesture, or why none came. */
type Answer = Result | 'timeout' | 'link';
/** The person's answer to a question, or why none came. */
type Said = z.infer<typeof AnswerSchema> | 'timeout' | 'link';
type End = { state: ReceiptEnd; reason: string; text: string };

const REASON = /^[a-z_]{1,32}$/;
const NOT_SENT = (text: string): DesktopGestureReply => ({
  ok: false, receiptId: null, state: 'not_sent', reason: null, text: `Geste refusé : ${text} Rien n’a été fait.`,
});
const CUT = 'Geste coupé par un arrêt : une partie a pu agir, ce qui était appuyé a été relâché. Ne le relance pas toi-même.';
const NO_ANSWER = 'Geste sans réponse fiable du bureau. Ne le relance pas toi-même : la personne doit vérifier l’écran.';
const LOCKED = 'un geste précédent de ce travail sur le bureau n’a pas de réponse fiable. '
  + 'La personne doit vérifier l’écran, puis débloquer les gestes sur le PC.';
const NO_RIGHT = 'ce serveur n’accorde pas le droit d’agir sur le bureau (desktop.act).';
const NO_SESSION = 'aucune session de contrôle n’est ouverte dans GNOME.';
const STOPPED_BY_PERSON = 'la personne a arrêté le Bot.';
const REFUSED_TEXT: Record<string, string> = {
  no_right: NO_RIGHT,
  turn_over: 'ce tour ne peut plus agir sur le bureau.',
  no_word: 'la dernière vérification avant le geste n’a pas eu de réponse à temps.',
  human: 'la personne a repris la souris. Le Bot s’arrête.',
  held: 'la personne a repris la main sur le PC.',
  expired: 'le droit d’agir sur le PC a expiré.',
  stopped: 'le contrôle du bureau s’est arrêté.',
  busy: 'un autre geste est en cours.', shortcut: STOPPED_BY_PERSON,
  no_session: NO_SESSION,
  no_frame: 'aucune image récente de l’écran.',
  changed: 'l’écran n’est plus celui de l’image qui a servi à choisir ce geste. Regarde une nouvelle image, puis choisis de nouveau.',
  outside: 'ce point est hors de l’écran partagé.',
  invalid: 'geste mal formé.',
  confirming: 'une question attend la réponse de la personne. Aucun geste ne part d’ici là.',
  approval: 'l’accord de la personne ne vaut pas, ou ne vaut plus, pour ce geste.',
  focus: 'une fenêtre d’EzraBot a le clavier. Le texte n’irait pas dans la fenêtre visée.',
  reserved: 'ces touches confirment un geste ou arrêtent le Bot. Seule la personne les presse.',
} satisfies Partial<Record<DesktopReason, string>>;
/** Why a question ended without a yes. The other codes are ends of the session (desktop/src/desktop-pilot.ts). */
const NOT_CONFIRMED_TEXT: Record<string, string> = {
  ...REFUSED_TEXT,
  invalid: 'demande de confirmation mal formée.',
  locked_work: LOCKED,
  refused: 'la personne a refusé ce geste. Ne le redemande pas.',
  silence: 'la personne n’a pas répondu à temps.',
  not_shown: 'le widget du mode bureau n’a pas pu montrer la question. La personne doit l’ouvrir.',
  no_shortcut: 'GNOME n’a pas accordé le raccourci de confirmation, et un geste au clavier ne se confirme pas à la souris.',
  withdrawn: 'la question a été retirée.',
  locked: 'l’écran est verrouillé.',
  timeout: 'l’application PC n’a pas répondu.',
  link: 'l’application PC ne répond plus.',
  user: STOPPED_BY_PERSON, voice: STOPPED_BY_PERSON, quit: 'le mode bureau s’est fermé.',
} satisfies Partial<Record<DesktopReason, string>>;
const notConfirmed = (code: string): Extract<DesktopConfirmation, { ok: false }> => {
  const reason = REASON.test(code) ? code : 'stopped';
  return { ok: false, reason, text: `Geste non confirmé : ${NOT_CONFIRMED_TEXT[reason] ?? 'le contrôle du bureau s’est arrêté.'} Rien n’a été fait.` };
};

function endOf(answer: Answer): End {
  if (answer === 'timeout' || answer === 'link') return { state: 'unknown', reason: answer, text: NO_ANSWER };
  switch (answer.outcome) {
    case 'done':
      return { state: 'unverified', reason: 'sent', text: 'Geste envoyé. Regarde la prochaine image de l’écran pour en voir l’effet.' };
    case 'refused': {
      const reason = REASON.test(answer.reason) ? answer.reason : 'refused';
      return { state: 'refused', reason, text: `Geste refusé : ${REFUSED_TEXT[reason] ?? 'le bureau ne l’a pas fait.'} Rien n’a été fait.` };
    }
    case 'cut':
      return { state: 'unknown', reason: answer.reason === 'human' || answer.reason === 'shortcut' ? answer.reason : 'cut', text: CUT };
    case 'unknown':
      return { state: 'unknown', reason: 'helper_exit', text: NO_ANSWER };
  }
}

type GatewayOptions = {
  store: Pick<Store, 'admission' | 'gestures'>;
  /** The turn runs now and answers a request of the desktop mode that is still open (`desktopTurns`). No other turn sends a gesture. */
  turnOpen: (claim: Claim) => boolean;
  channel: PilotChannel;
  /** Hears that a desktop receipt was written or ended. */
  onReceipt?: () => void;
  log?: (event: Record<string, unknown>) => void;
  answerMs?: number;
  confirmMs?: number;
};

/** What a sensitive gesture waits for. `approved` holds the one gesture the person saw, for the turn and the GNOME session that asked. */
type Confirmation =
  | { state: 'free' }
  | { state: 'asking' }
  | { state: 'approved'; approval: string; gesture: DesktopGesture; instance: string; attemptId: string; expiresAt: number };

/** What the gateway's calls share. `end`: that of the last GNOME session. The answers still awaited are by request id. */
type Link = {
  options: GatewayOptions;
  answerMs: number;
  /** Null until the desktop app's first state. */
  kind: PilotKind | null;
  instance: string | null;
  end: { cause: string | null };
  closed: boolean;
  answers: Map<string, (answer: Answer) => void>;
  /** For each gesture that waits for its last word: why it may no longer leave now, or null. */
  leaving: Map<string, () => string | null>;
  images: Map<string, (image: Image | null) => void>;
  confirmation: Confirmation;
  questions: Map<string, (said: Said) => void>;
};

/** Sends one request and waits for its answer, or `timeout` after `ms`. Closing the link settles every request still waiting. */
function ask<T>(waiting: Map<string, (value: T) => void>, ms: number, timeout: T, send: (id: string) => void): Promise<T> {
  const id = randomUUID();
  return new Promise<T>(resolve => {
    const timer = setTimeout(() => settle(timeout), ms);
    function settle(value: T) {
      clearTimeout(timer);
      waiting.delete(id);
      resolve(value);
    }
    waiting.set(id, settle);
    send(id);
  });
}

/** The app drops the question, or the approval it became: this server uses neither any more. */
const withdraw = (link: Link, id: string): void => link.options.channel.send({ type: PILOT_MESSAGES.withdraw, id });

/** An approval ends with the GNOME session it was given in: nothing of its gesture stays in memory. */
function forgetApproval(link: Link): void {
  if (link.confirmation.state === 'approved' && link.confirmation.instance !== link.instance) link.confirmation = { state: 'free' };
}

/** The turn that asks may still act now. */
const turnLive = ({ turnOpen }: GatewayOptions, claim: Claim, signal?: AbortSignal): boolean => !signal?.aborted && turnOpen(claim);

/** Why a gesture of this turn may not leave in this GNOME session now, or null. Read before the command, and again as the last word. */
function departureRefusal(link: Link, claim: Claim, session: string | null, signal?: AbortSignal): 'no_right' | 'no_session' | 'turn_over' | null {
  if (!link.options.store.admission.policy().capabilities[DESKTOP_ACT]) return 'no_right';
  if (link.closed || session === null || link.instance !== session) return 'no_session';
  return turnLive(link.options, claim, signal) ? null : 'turn_over';
}

/** The last word on gesture `id`, given once. A gesture this server no longer waits for never leaves. */
function lastWord(link: Link, id: string): void {
  const refusal = link.leaving.get(id);
  link.leaving.delete(id);
  link.options.channel.send({ type: PILOT_MESSAGES.leave, id, refusal: refusal ? refusal() : 'turn_over' });
}

/** `approval`: the question the person said yes to, null for an ordinary gesture. The first gesture that leaves ends the approval, whatever it is. */
async function sendGesture(link: Link, claim: Claim, raw: unknown, approval: string | null, signal?: AbortSignal): Promise<DesktopGestureReply> {
  const { store, channel } = link.options;
  if (link.confirmation.state === 'asking') return NOT_SENT(REFUSED_TEXT.confirming!);
  const parsed = DesktopGestureSchema.safeParse(raw);
  if (!parsed.success) return NOT_SENT('geste mal formé.');
  const gesture = parsed.data;
  const session = link.instance;
  const refusal = departureRefusal(link, claim, session, signal);
  if (refusal !== null || session === null) return NOT_SENT(REFUSED_TEXT[refusal ?? 'no_session']!);
  const lock = store.gestures.lock('desktop', DESKTOP_SESSION_ID, claim.workId);
  if (lock === 'sent') return NOT_SENT('un geste précédent de ce travail sur le bureau n’est pas encore terminé.');
  if (lock === 'unknown') return NOT_SENT(LOCKED);
  const target = { kind: 'service', id: `desktop_${randomUUID()}`, revision: 'desktop-pilot-1' } as const;
  const reserved = store.admission.reserve({ capability: DESKTOP_ACT, source: { kind: 'human', id: claim.workId }, target });
  if (!reserved.ok) return NOT_SENT(reserved.message);
  // Nothing waits between the checks above, the receipt and the command.
  const departure = store.gestures.depart({
    surface: 'desktop', readId: null, reservationId: reserved.reservationId, approvalId: approval ?? session, botId: claim.botId, threadId: claim.chatThreadId,
    workId: claim.workId, attemptId: claim.attemptId, sessionId: DESKTOP_SESSION_ID, instance: session, action: gestureAction(gesture),
  });
  if (!departure.ok) {
    store.admission.settle(DESKTOP_ACT, target, 'ended');
    return NOT_SENT(departure.reason);
  }
  link.confirmation = { state: 'free' };
  const command = { type: PILOT_MESSAGES.gesture, instance: session, gesture, ...(approval === null ? {} : { approval }) };
  let gestureId = '';
  const answered = ask<Answer>(link.answers, link.answerMs, 'timeout', id => {
    gestureId = id;
    link.leaving.set(id, () => departureRefusal(link, claim, session, signal));
    channel.send({ ...command, id });
  });
  link.options.onReceipt?.();
  const end = endOf(await answered);
  link.leaving.delete(gestureId);
  store.gestures.end(departure.receiptId, end.state, end.reason);
  link.options.log?.({ event: 'desktop-gesture', action: gestureAction(gesture), state: end.state, reason: end.reason });
  link.options.onReceipt?.();
  return { ok: end.state === 'unverified', receiptId: departure.receiptId, state: end.state, reason: end.reason, text: end.text };
}

/** Why the question may not be asked now, or null. */
function questionRefusal(link: Link, claim: Claim, signal?: AbortSignal): string | null {
  const { store } = link.options;
  const refusal = departureRefusal(link, claim, link.instance, signal);
  if (refusal === 'no_right' || refusal === 'no_session') return refusal;
  if (link.confirmation.state === 'asking') return 'confirming';
  if (link.answers.size > 0) return 'busy';
  if (store.gestures.lock('desktop', DESKTOP_SESSION_ID, claim.workId)) return 'locked_work';
  return refusal;
}

/** Sends the question and waits for the person. `signal` withdraws it, and the app's answer is still awaited: its pause ends first. */
async function putQuestion(link: Link, instance: string, request: DesktopConfirmRequest, signal?: AbortSignal): Promise<{ id: string; said: Said }> {
  const { channel } = link.options;
  let id = '';
  const aborted = () => withdraw(link, id);
  link.confirmation = { state: 'asking' };
  const answered = ask<Said>(link.questions, link.options.confirmMs ?? CONFIRM_ANSWER_MS, 'timeout', fresh => {
    id = fresh;
    channel.send({ type: PILOT_MESSAGES.confirm, id, instance, ...request });
  });
  signal?.addEventListener('abort', aborted, { once: true });
  const said = await answered;
  signal?.removeEventListener('abort', aborted);
  if (said === 'timeout') withdraw(link, id);
  link.confirmation = { state: 'free' };
  return { id, said };
}

async function askPerson(link: Link, claim: Claim, raw: unknown, signal?: AbortSignal): Promise<DesktopConfirmation> {
  const parsed = ConfirmRequestSchema.safeParse(raw);
  if (!parsed.success) return notConfirmed('invalid');
  const { gesture, effect } = parsed.data;
  const { instance } = link;
  const end = (answer: DesktopConfirmation) => {
    link.options.log?.({ event: 'desktop-confirm', effect, action: gestureAction(gesture), reason: answer.ok ? 'approved' : answer.reason });
    return answer;
  };
  const refusal = questionRefusal(link, claim, signal);
  if (refusal !== null || instance === null) return end(notConfirmed(refusal ?? 'no_session'));
  const { id, said } = await putQuestion(link, instance, parsed.data, signal);
  if (said === 'timeout' || said === 'link') return end(notConfirmed(said));
  if (said.outcome === 'refused') return end(notConfirmed(said.reason));
  if (link.instance !== instance || !turnLive(link.options, claim, signal)) {
    withdraw(link, id);
    return end({ ...notConfirmed(link.instance !== instance ? 'no_session' : 'turn_over'), answered: true });
  }
  const { expiresInMs } = said;
  link.confirmation = { state: 'approved', approval: id, gesture, instance, attemptId: claim.attemptId, expiresAt: performance.now() + expiresInMs };
  const text = `La personne a confirmé ce geste. Il part une seule fois, dans les ${Math.floor(expiresInMs / 1000)} secondes.`;
  return end({ ok: true, approval: id, expiresInMs, text });
}

/** The approval is spent before any check that can refuse: a caller that failed never tries again on the same yes. */
async function sendApproved(link: Link, claim: Claim, approval: string, signal?: AbortSignal): Promise<DesktopGestureReply> {
  const { confirmation } = link;
  const mine = confirmation.state === 'approved' && confirmation.approval === approval && confirmation.attemptId === claim.attemptId
    && confirmation.instance === link.instance;
  if (!mine) return NOT_SENT(REFUSED_TEXT.approval!);
  link.confirmation = { state: 'free' };
  const reply = performance.now() < confirmation.expiresAt
    ? await sendGesture(link, claim, confirmation.gesture, approval, signal) : NOT_SENT(REFUSED_TEXT.approval!);
  if (reply.state === 'not_sent') withdraw(link, approval);
  return reply;
}

async function readFrame(link: Link, signal?: AbortSignal): Promise<DesktopFrame> {
  const session = link.instance;
  const allowed = link.options.store.admission.policy().capabilities[DESKTOP_ACT] !== undefined;
  if (!allowed) return { ok: false, text: 'Ce serveur n’accorde pas le droit de voir le bureau (desktop.act).' };
  if (link.closed || session === null || signal?.aborted) return { ok: false, text: 'Aucune session de contrôle n’est ouverte dans GNOME.' };
  if (link.confirmation.state === 'asking') return { ok: false, text: 'Une question attend la réponse de la personne. L’image de l’écran revient ensuite.' };
  const request = (id: string) => link.options.channel.send({ type: PILOT_MESSAGES.frame, id, instance: session });
  const image = await ask<Image | null>(link.images, link.answerMs, null, request);
  if (!image?.ok) return { ok: false, text: 'Aucune image récente de l’écran. Le contrôle du bureau est peut-être arrêté.' };
  const jpeg = Buffer.from(image.jpeg, 'base64');
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return { ok: false, text: 'Image de l’écran illisible.' };
  const { width, height, logicalWidth, logicalHeight, pointer, ageMs } = image;
  return { ok: true, image: image.image, jpeg, width, height, logicalWidth, logicalHeight, pointer, ageMs };
}

export function createDesktopPilotGateway(options: GatewayOptions): DesktopPilotGateway {
  const link: Link = {
    options, answerMs: options.answerMs ?? PILOT_ANSWER_MS, kind: null, instance: null, end: { cause: null }, closed: false, answers: new Map(),
    leaving: new Map(), images: new Map(), confirmation: { state: 'free' }, questions: new Map(),
  };
  const listener = (raw: unknown) => {
    const state = StateSchema.safeParse(raw);
    if (state.success) {
      const { kind, instance, cause } = state.data;
      if (link.instance !== null && instance === null) link.end.cause = cause ?? null;
      if (instance !== null && instance !== link.instance) link.end = { cause: null };
      [link.kind, link.instance] = [kind, instance];
      forgetApproval(link);
      options.log?.({ event: 'desktop-pilot-session', kind: link.kind, open: link.instance !== null });
      return;
    }
    const result = ResultSchema.safeParse(raw);
    if (result.success) {
      link.answers.get(result.data.id)?.(result.data);
      return;
    }
    const ready = ReadySchema.safeParse(raw);
    if (ready.success) {
      lastWord(link, ready.data.id);
      return;
    }
    const said = AnswerSchema.safeParse(raw);
    if (said.success) {
      link.questions.get(said.data.id)?.(said.data);
      return;
    }
    const image = ImageSchema.safeParse(raw);
    if (image.success) link.images.get(image.data.id)?.(image.data);
  };
  options.channel.on(listener);
  return {
    instance: () => link.instance,
    sessionEnd: () => link.end,
    busy: () => link.kind !== 'idle',
    gesture: (claim, raw, signal) => sendGesture(link, claim, raw, null, signal),
    confirm: (claim, raw, signal) => askPerson(link, claim, raw, signal),
    approved: (claim, approval, signal) => sendApproved(link, claim, approval, signal),
    frame: signal => readFrame(link, signal),
    /** Keeps the last state: once the link is lost, nothing tells this server that a session ended. */
    close() {
      link.closed = true;
      link.instance = null;
      forgetApproval(link);
      options.channel.off(listener);
      for (const settle of [...link.answers.values()]) settle('link');
      for (const settle of [...link.images.values()]) settle(null);
      for (const settle of [...link.questions.values()]) settle('link');
    },
  };
}
