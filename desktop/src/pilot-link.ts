/**
 * The pilot's half of the private IPC channel with the server. The server asks for a gesture once it holds the right to act
 * and wrote the receipt `sent`; this side runs it on the current GNOME session only and answers with what happened. The
 * server also asks for the newest image of the screen, which goes back once, in memory, never to a file or a log. This side
 * tells the server, unasked, the pilot's state and which session is open. The server refuses a gesture before reserving anything
 * when none is, and refuses the person's decisions on the PC while the state is not `idle`: a click may then be the Bot's.
 * docs/desktop.md#agir-sur-mon-bureau
 */
import { parseGesture, type DesktopPilot, type PilotKind, type PilotSession } from './desktop-pilot';

/** Repeated in server/src/desktop-pilot.ts: the two packages share no module. */
export const PILOT_MESSAGES = {
  gesture: 'desktop:pilot:gesture', result: 'desktop:pilot:result', frame: 'desktop:pilot:frame', image: 'desktop:pilot:image', state: 'desktop:pilot:state',
} as const;

export type PilotLink = {
  send(message: Record<string, unknown>): void;
  on(listener: (raw: unknown) => void): void;
  off(listener: (raw: unknown) => void): void;
};

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** `idle` only once the helper is gone: no input can leave any more. */
export function pilotState(kind: PilotKind, session: PilotSession | null): Record<string, unknown> {
  return session
    ? { type: PILOT_MESSAGES.state, kind, instance: session.instance, width: session.width, height: session.height }
    : { type: PILOT_MESSAGES.state, kind, instance: null };
}

async function serveFrame(pilot: DesktopPilot, link: PilotLink, id: string, instance: unknown): Promise<void> {
  const frame = typeof instance === 'string' && ID.test(instance) ? await pilot.frame(instance) : { ok: false as const, reason: 'no_session' };
  const session = pilot.session();
  if (!frame.ok || !session || session.instance !== instance) {
    link.send({ type: PILOT_MESSAGES.image, id, ok: false, reason: frame.ok ? 'no_session' : frame.reason });
    return;
  }
  const { jpeg, width, height, pointer, ageMs } = frame;
  link.send({
    type: PILOT_MESSAGES.image, id, ok: true, jpeg: jpeg.toString('base64'), width, height,
    logicalWidth: session.logicalWidth, logicalHeight: session.logicalHeight, pointer, ageMs,
  });
}

/** Serves the server's gestures and image requests on `link` until the returned function detaches it. */
export function servePilotLink(pilot: DesktopPilot, link: PilotLink, log: (event: Record<string, unknown>) => void): () => void {
  const listener = (raw: unknown) => {
    if (typeof raw !== 'object' || raw === null) return;
    const { type, id, instance, gesture } = raw as Record<string, unknown>;
    if ((type !== PILOT_MESSAGES.gesture && type !== PILOT_MESSAGES.frame) || typeof id !== 'string' || !ID.test(id)) return;
    if (type === PILOT_MESSAGES.frame) {
      void serveFrame(pilot, link, id, instance);
      return;
    }
    const parsed = parseGesture(gesture);
    if (typeof instance !== 'string' || !ID.test(instance) || !parsed) {
      log({ event: 'pilot-gesture-refused', reason: 'invalid' });
      link.send({ type: PILOT_MESSAGES.result, id, outcome: 'refused', reason: 'invalid' });
      return;
    }
    void pilot.gesture(instance, parsed).then(result => {
      log({ event: 'pilot-gesture', kind: parsed.kind, outcome: result.outcome, reason: result.reason });
      link.send({ type: PILOT_MESSAGES.result, id, ...result });
    });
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
  changed(kind: PilotKind, session: PilotSession | null): void;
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
    changed(kind, session) {
      link?.send(pilotState(kind, session));
    },
  };
}
