// docs/desktop.md#agir-sur-mon-bureau
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DESKTOP_ACT } from './admission.js';
import type { ReceiptEnd, ReceiptState } from './gesture-receipts.js';
import type { Claim, Store } from './store.js';

/**
 * The server's half of the GNOME desktop pilot (#392). A gesture leaves only from a turn of a request typed in the PC chat,
 * while the person has a GNOME session open, with its own right to act (`desktop.act`) and its receipt written `sent` in one
 * synchronous step right before the command goes to the desktop app. The answer ends the receipt; no answer leaves it
 * `unknown`, which locks the work's gestures on the desktop until the person clears it. Nothing is ever sent again.
 */

/** Names the shared desktop in the receipts: stable across GNOME sessions, so a lock outlives a new consent. */
export const DESKTOP_SESSION_ID = 'gnome';
/** Repeated in desktop/src/pilot-link.ts: the two packages share no module. */
export const PILOT_MESSAGES = {
  gesture: 'desktop:pilot:gesture', result: 'desktop:pilot:result', frame: 'desktop:pilot:frame', image: 'desktop:pilot:image', state: 'desktop:pilot:state',
} as const;
/** The desktop app's pilot states, repeated from desktop/src/desktop-pilot.ts. Only `idle` means no helper can send input. */
export const PILOT_KINDS = ['idle', 'consenting', 'acting', 'stopping'] as const;
export type PilotKind = (typeof PILOT_KINDS)[number];
/** A gesture waits this long for the desktop app's answer, longer than the app's own limit on the helper. */
export const PILOT_ANSWER_MS = 20_000;

const coordinate = z.number().int().min(0).max(16383);
const NAMED_KEYS = [
  'ctrl', 'alt', 'shift', 'super', 'enter', 'tab', 'escape', 'backspace', 'delete', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup',
  'pagedown', 'space', ...Array.from({ length: 12 }, (_, n) => `f${n + 1}`),
] as const;
const printable = (value: string) => /^[^\p{Cc}]$/u.test(value);
const step = z.number().int().min(-20).max(20);
const namedOrPrintable = (key: string) => (NAMED_KEYS as readonly string[]).includes(key) || printable(key);

/** Coordinates are pixels of the last image of the screen. The same rules hold in the desktop app and in its helper. */
export const DesktopGestureSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('move'), x: coordinate, y: coordinate }).strict(),
  z.object({ kind: z.literal('click'), x: coordinate, y: coordinate, button: z.enum(['left', 'right']), count: z.union([z.literal(1), z.literal(2)]) })
    .strict().refine(click => click.button === 'left' || click.count === 1, 'un double clic se fait avec le bouton gauche'),
  z.object({ kind: z.literal('scroll'), x: coordinate, y: coordinate, dx: step, dy: step }).strict().refine(scroll => scroll.dx !== 0 || scroll.dy !== 0),
  z.object({ kind: z.literal('keys'), keys: z.array(z.string().refine(namedOrPrintable)).min(1).max(4) })
    .strict().refine(keys => new Set(keys.keys).size === keys.keys.length),
  z.object({ kind: z.literal('type'), text: z.string().refine(text => /^(?:[^\p{Cc}]|\n)+$/u.test(text) && [...text].length <= 200) }).strict(),
]);
export type DesktopGesture = z.infer<typeof DesktopGestureSchema>;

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
 * gesture are pixels of this image; `logicalWidth / width` is GNOME's scale. `ageMs`: how old the image was when read.
 */
export type DesktopFrame =
  | {
    ok: true; jpeg: Buffer; width: number; height: number; logicalWidth: number; logicalHeight: number;
    pointer: { x: number; y: number } | null; ageMs: number;
  }
  | { ok: false; text: string };

/** `not_sent`: nothing reached the desktop app and no right to act was used. */
export type DesktopGestureReply = { ok: boolean; receiptId: string | null; state: ReceiptState | 'not_sent'; text: string };

export type DesktopPilotGateway = {
  /** The GNOME session the person approved, or null. */
  instance(): string | null;
  /**
   * The pilot may send real input to this desktop: GNOME's consent pending, gestures possible, or a stop not finished. A click
   * on the PC may then be the Bot's, so the person's decisions wait (pc-decisions.ts). True until the desktop app first says,
   * and for good once its link is lost while the pilot was not idle: this server never hears from that app again.
   */
  busy(): boolean;
  gesture(claim: Claim, gesture: unknown, signal?: AbortSignal): Promise<DesktopGestureReply>;
  /** The newest image of the screen of the open session. It moves nothing, so it needs no receipt. */
  frame(signal?: AbortSignal): Promise<DesktopFrame>;
  /** The channel is gone: the session is closed and each gesture still waiting ends `unknown`. */
  close(): void;
};

const ResultSchema = z.object({
  type: z.literal(PILOT_MESSAGES.result), id: z.string(), outcome: z.enum(['done', 'refused', 'cut', 'unknown']), reason: z.string().max(64),
});
const side = z.number().int().min(1).max(16384);
const ImageSchema = z.discriminatedUnion('ok', [
  z.object({
    type: z.literal(PILOT_MESSAGES.image), id: z.string(), ok: z.literal(true), jpeg: z.string().max(48 * 1024 * 1024).regex(/^[A-Za-z0-9+/]+=*$/),
    width: side, height: side, logicalWidth: side, logicalHeight: side,
    pointer: z.object({ x: z.number().int(), y: z.number().int() }).strict().nullable(), ageMs: z.number().int().min(0),
  }).strict(),
  z.object({ type: z.literal(PILOT_MESSAGES.image), id: z.string(), ok: z.literal(false), reason: z.string().max(64) }).strict(),
]);
const StateSchema = z.looseObject({
  type: z.literal(PILOT_MESSAGES.state), kind: z.enum(PILOT_KINDS), instance: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).nullable(),
});

type Result = z.infer<typeof ResultSchema>;
type Image = z.infer<typeof ImageSchema>;
/** The desktop app's answer to a gesture, or why none came. */
type Answer = Result | 'timeout' | 'link';
type End = { state: ReceiptEnd; reason: string; text: string };

const REASON = /^[a-z_]{1,32}$/;
const NOT_SENT = (text: string): DesktopGestureReply => ({ ok: false, receiptId: null, state: 'not_sent', text: `Geste refusé : ${text} Rien n’a été fait.` });
const CUT = 'Geste coupé par un arrêt : une partie a pu agir, ce qui était appuyé a été relâché. Ne le relance pas toi-même.';
const NO_ANSWER = 'Geste sans réponse fiable du bureau. Ne le relance pas toi-même : la personne doit vérifier l’écran.';
const LOCKED = 'un geste précédent de ce travail sur le bureau n’a pas de réponse fiable. '
  + 'La personne doit vérifier l’écran, puis débloquer les gestes sur le PC.';
const NO_RIGHT = 'ce serveur n’accorde pas le droit d’agir sur le bureau (desktop.act).';
const NO_SESSION = 'aucune session de contrôle n’est ouverte dans GNOME.';
const REFUSED_TEXT: Record<string, string> = {
  human: 'la personne a repris la souris. Le Bot s’arrête.',
  held: 'la personne a repris la main sur le PC.',
  expired: 'le droit d’agir sur le PC a expiré.',
  stopped: 'le contrôle du bureau s’est arrêté.',
  busy: 'un autre geste est en cours.',
  no_session: NO_SESSION,
  no_frame: 'aucune image récente de l’écran.',
  outside: 'ce point est hors de l’écran partagé.',
  invalid: 'geste mal formé.',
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
      return { state: 'unknown', reason: 'cut', text: CUT };
    case 'unknown':
      return { state: 'unknown', reason: 'helper_exit', text: NO_ANSWER };
  }
}

type GatewayOptions = {
  store: Pick<Store, 'admission' | 'gestures' | 'attemptRunning' | 'holds' | 'browserTurn'>;
  channel: PilotChannel;
  /** Hears that a desktop receipt was written or ended. */
  onReceipt?: () => void;
  log?: (event: Record<string, unknown>) => void;
  answerMs?: number;
};

/** What the gateway's two calls share: the pilot's state, the open GNOME session and the answers still awaited, by request id. */
type Link = {
  options: GatewayOptions;
  answerMs: number;
  /** Null until the desktop app's first state. */
  kind: PilotKind | null;
  instance: string | null;
  closed: boolean;
  answers: Map<string, (answer: Answer) => void>;
  images: Map<string, (image: Image | null) => void>;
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

async function sendGesture(link: Link, claim: Claim, raw: unknown, signal?: AbortSignal): Promise<DesktopGestureReply> {
  const { store, channel } = link.options;
  const parsed = DesktopGestureSchema.safeParse(raw);
  if (!parsed.success) return NOT_SENT('geste mal formé.');
  const gesture = parsed.data;
  if (!store.admission.policy().capabilities[DESKTOP_ACT]) return NOT_SENT(NO_RIGHT);
  const session = link.instance;
  if (link.closed || session === null) return NOT_SENT(NO_SESSION);
  const lock = store.gestures.lock('desktop', DESKTOP_SESSION_ID, claim.workId);
  if (lock === 'sent') return NOT_SENT('un geste précédent de ce travail sur le bureau n’est pas encore terminé.');
  if (lock === 'unknown') return NOT_SENT(LOCKED);
  const target = { kind: 'service', id: `desktop_${randomUUID()}`, revision: 'desktop-pilot-1' } as const;
  const reserved = store.admission.reserve({ capability: DESKTOP_ACT, source: { kind: 'human', id: claim.workId }, target });
  if (!reserved.ok) return NOT_SENT(reserved.message);
  // The final guard: nothing waits between the checks above, this one, the receipt and the command.
  const turnLive = !signal?.aborted && store.browserTurn(claim) && store.attemptRunning(claim.attemptId) && store.holds(claim.attemptId);
  const departure = turnLive ? store.gestures.depart({
    surface: 'desktop', readId: null, reservationId: reserved.reservationId, approvalId: session, botId: claim.botId, threadId: claim.chatThreadId,
    workId: claim.workId, attemptId: claim.attemptId, sessionId: DESKTOP_SESSION_ID, instance: session, action: gestureAction(gesture),
  }) : null;
  if (!departure?.ok) {
    store.admission.settle(DESKTOP_ACT, target, 'ended');
    return NOT_SENT(departure ? departure.reason : 'ce tour ne peut plus agir sur le bureau.');
  }
  const answered = ask<Answer>(link.answers, link.answerMs, 'timeout', id => channel.send({ type: PILOT_MESSAGES.gesture, id, instance: session, gesture }));
  link.options.onReceipt?.();
  const end = endOf(await answered);
  store.gestures.end(departure.receiptId, end.state, end.reason);
  link.options.log?.({ event: 'desktop-gesture', action: gestureAction(gesture), state: end.state, reason: end.reason });
  link.options.onReceipt?.();
  return { ok: end.state === 'unverified', receiptId: departure.receiptId, state: end.state, text: end.text };
}

async function readFrame(link: Link, signal?: AbortSignal): Promise<DesktopFrame> {
  const session = link.instance;
  const allowed = link.options.store.admission.policy().capabilities[DESKTOP_ACT] !== undefined;
  if (!allowed) return { ok: false, text: 'Ce serveur n’accorde pas le droit de voir le bureau (desktop.act).' };
  if (link.closed || session === null || signal?.aborted) return { ok: false, text: 'Aucune session de contrôle n’est ouverte dans GNOME.' };
  const request = (id: string) => link.options.channel.send({ type: PILOT_MESSAGES.frame, id, instance: session });
  const image = await ask<Image | null>(link.images, link.answerMs, null, request);
  if (!image?.ok) return { ok: false, text: 'Aucune image récente de l’écran. Le contrôle du bureau est peut-être arrêté.' };
  const jpeg = Buffer.from(image.jpeg, 'base64');
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return { ok: false, text: 'Image de l’écran illisible.' };
  const { width, height, logicalWidth, logicalHeight, pointer, ageMs } = image;
  return { ok: true, jpeg, width, height, logicalWidth, logicalHeight, pointer, ageMs };
}

export function createDesktopPilotGateway(options: GatewayOptions): DesktopPilotGateway {
  const link: Link = {
    options, answerMs: options.answerMs ?? PILOT_ANSWER_MS, kind: null, instance: null, closed: false, answers: new Map(), images: new Map(),
  };
  const listener = (raw: unknown) => {
    const state = StateSchema.safeParse(raw);
    if (state.success) {
      link.kind = state.data.kind;
      link.instance = state.data.instance;
      options.log?.({ event: 'desktop-pilot-session', kind: link.kind, open: link.instance !== null });
      return;
    }
    const result = ResultSchema.safeParse(raw);
    if (result.success) {
      link.answers.get(result.data.id)?.(result.data);
      return;
    }
    const image = ImageSchema.safeParse(raw);
    if (image.success) link.images.get(image.data.id)?.(image.data);
  };
  options.channel.on(listener);
  return {
    instance: () => link.instance,
    busy: () => link.kind !== 'idle',
    gesture: (claim, raw, signal) => sendGesture(link, claim, raw, signal),
    frame: signal => readFrame(link, signal),
    /** Keeps the last state: once the link is lost, nothing tells this server that a session ended. */
    close() {
      link.closed = true;
      link.instance = null;
      options.channel.off(listener);
      for (const settle of [...link.answers.values()]) settle('link');
      for (const settle of [...link.images.values()]) settle(null);
    },
  };
}
