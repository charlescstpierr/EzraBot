/**
 * The pilot's half of the private IPC channel with the server. The server asks for a gesture once it holds the right to act
 * and wrote the receipt `sent`; this side runs it on the current GNOME session only and answers with what happened. Right before
 * the first input, it asks the server for a last word (`ready`, then `leave`).
 *
 * The server also asks for the newest image of the screen, which goes back once, in memory, never to a file or a log. This side
 * tells the server, unasked, the pilot's state and which session is open. The server refuses a gesture before reserving anything
 * when none is, and refuses the person's decisions on the PC while the state is not `idle`: a click may then be the Bot's.
 * The one decision taken during a session is the person's answer to `confirm` (pilot-confirm.ts): it goes back on this channel only.
 * docs/desktop.md#agir-sur-mon-bureau
 */
import type { DesktopPilot, LastWord, PilotKind, PilotSession } from './desktop-pilot';
import { EFFECTS, type ConfirmRequest, type Effect } from './pilot-confirm';
import { parseGesture } from './pilot-helper';

/** Repeated in server/src/desktop-pilot.ts: the two packages share no module. */
export const PILOT_MESSAGES = {
  gesture: 'desktop:pilot:gesture', result: 'desktop:pilot:result', frame: 'desktop:pilot:frame', image: 'desktop:pilot:image', state: 'desktop:pilot:state',
  confirm: 'desktop:pilot:confirm', withdraw: 'desktop:pilot:withdraw', answer: 'desktop:pilot:answer',
  ready: 'desktop:pilot:ready', leave: 'desktop:pilot:leave',
} as const;

export type PilotLink = {
  send(message: Record<string, unknown>): void;
  on(listener: (raw: unknown) => void): void;
  off(listener: (raw: unknown) => void): void;
};

const ID = /^[A-Za-z0-9_-]{1,64}$/;

const SUMMARY_MAX = 160;
/**
 * One line the person can read, with at least one letter or digit. No control, invisible or direction-changing character could
 * disguise it: U+3164 is a letter that shows nothing, U+2800 a sign that shows nothing.
 * No run of spaces could push the words out of view. The same rules hold in server/src/desktop-pilot.ts.
 */
const readable = (text: string) => /^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]+$/u.test(text)
  && /[\p{L}\p{N}]/u.test(text) && text === text.trim() && !/\s\s/u.test(text);

type Message = Record<string, unknown>;

/** A question from the server, or null. The same rules hold in the server. */
export function parseConfirm({ id, gesture, effect, summary }: Message): ConfirmRequest | null {
  const parsed = parseGesture(gesture);
  if (typeof id !== 'string' || !parsed || typeof effect !== 'string' || !Object.hasOwn(EFFECTS, effect)) return null;
  if (typeof summary !== 'string' || !readable(summary) || [...summary].length > SUMMARY_MAX) return null;
  return { id, gesture: parsed, effect: effect as Effect, summary };
}

/** `idle` only once the helper is gone: no input can leave any more. `cause`: what stops the session, a code. */
export function pilotState(kind: PilotKind, session: PilotSession | null, cause: string | null = null): Record<string, unknown> {
  return session
    ? { type: PILOT_MESSAGES.state, kind, instance: session.instance, width: session.width, height: session.height }
    : { type: PILOT_MESSAGES.state, kind, instance: null, ...(cause ? { cause } : {}) };
}

async function serveFrame(pilot: DesktopPilot, link: PilotLink, id: string, instance: unknown): Promise<void> {
  const frame = typeof instance === 'string' && ID.test(instance) ? await pilot.frame(instance) : { ok: false as const, reason: 'no_session' };
  const session = pilot.session();
  if (!frame.ok || !session || session.instance !== instance) {
    link.send({ type: PILOT_MESSAGES.image, id, ok: false, reason: frame.ok ? 'no_session' : frame.reason });
    return;
  }
  const { image, jpeg, width, height, pointer, ageMs } = frame;
  link.send({
    type: PILOT_MESSAGES.image, id, ok: true, image, jpeg: jpeg.toString('base64'), width, height,
    logicalWidth: session.logicalWidth, logicalHeight: session.logicalHeight, pointer, ageMs,
  });
}

type Served = { pilot: DesktopPilot; link: PilotLink; log: (event: Message) => void; words: Map<string, (word: string | null) => void> };

const REASON = /^[a-z_]{1,32}$/;
/** The server's last word on gesture `id`. Only null lets it leave; a word this side cannot read is none. */
function heardWord({ words }: Served, id: string, refusal: unknown): void {
  if (refusal === null || (typeof refusal === 'string' && REASON.test(refusal))) words.get(id)?.(refusal);
}

async function serveGesture({ pilot, link, log, words }: Served, id: string, message: Message): Promise<void> {
  const { instance, gesture, approval } = message;
  const parsed = parseGesture(gesture);
  const approved = approval === undefined || (typeof approval === 'string' && ID.test(approval));
  if (typeof instance !== 'string' || !ID.test(instance) || !parsed || !approved) {
    log({ event: 'pilot-gesture-refused', reason: 'invalid' });
    link.send({ type: PILOT_MESSAGES.result, id, outcome: 'refused', reason: 'invalid' });
    return;
  }
  const lastWord: LastWord = () => new Promise(resolve => {
    words.set(id, resolve);
    link.send({ type: PILOT_MESSAGES.ready, id });
  });
  const result = await pilot.gesture(instance, parsed, approval, lastWord);
  words.delete(id);
  log({ event: 'pilot-gesture', kind: parsed.kind, outcome: result.outcome, reason: result.reason });
  link.send({ type: PILOT_MESSAGES.result, id, ...result });
}

async function serveConfirm(pilot: DesktopPilot, link: PilotLink, id: string, message: Message): Promise<void> {
  const { instance } = message;
  const request = parseConfirm(message);
  const answer = typeof instance === 'string' && ID.test(instance) && request
    ? await pilot.confirm(instance, request) : { outcome: 'refused' as const, reason: 'invalid' };
  link.send({ type: PILOT_MESSAGES.answer, id, ...answer });
}

/** Serves the server's gestures, questions and image requests on `link` until the returned function detaches it. */
export function servePilotLink(pilot: DesktopPilot, link: PilotLink, log: (event: Message) => void): () => void {
  const served: Served = { pilot, link, log, words: new Map() };
  const listener = (raw: unknown) => {
    if (typeof raw !== 'object' || raw === null) return;
    const message = raw as Message;
    const { type, id } = message;
    if (typeof id !== 'string' || !ID.test(id)) return;
    if (type === PILOT_MESSAGES.frame) void serveFrame(pilot, link, id, message.instance);
    else if (type === PILOT_MESSAGES.gesture) void serveGesture(served, id, message);
    else if (type === PILOT_MESSAGES.leave) heardWord(served, id, message.refusal);
    else if (type === PILOT_MESSAGES.confirm) void serveConfirm(pilot, link, id, message);
    else if (type === PILOT_MESSAGES.withdraw) pilot.withdraw(id);
  };
  link.on(listener);
  link.send(pilotState(pilot.kind(), pilot.session()));
  return () => link.off(listener);
}

/**
 * The server's link as the app holds it. A new link hears the pilot's state at once, then each change, until the next `attach`:
 * the server refuses the person's decisions on the PC while the state is not `idle` (#443).
 */
export type ServerLink = {
  attach(next: PilotLink | null): void;
  /** The pilot's `onChange`. */
  changed(kind: PilotKind, session: PilotSession | null, cause: string | null): void;
};

export function holdServerLink(pilot: () => DesktopPilot, log: (event: Record<string, unknown>) => void): ServerLink {
  let link: PilotLink | null = null;
  let detach: (() => void) | null = null;
  return {
    attach(next) {
      detach?.();
      link = next;
      detach = next ? servePilotLink(pilot(), next, log) : null;
    },
    changed(kind, session, cause) {
      link?.send(pilotState(kind, session, cause));
    },
  };
}
