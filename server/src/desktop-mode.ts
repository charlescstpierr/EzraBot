// docs/desktop.md#mode-bureau
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DESKTOP_MODE_REF, type EngineKind } from './protocol.js';

/** A session left without a message for this long ends: a new one starts from the chat. */
export const DESKTOP_MODE_IDLE_MS = 30 * 60_000;

/**
 * Observer, Guider and Agir are three separate rights. None inherits another. This version grants none of them: the mode
 * is a conversation with the Bot of the thread, with no tool, screen or microphone.
 */
export type DesktopRights = { readonly observe: 'off'; readonly guide: 'off'; readonly act: 'off' };
const NO_RIGHTS: DesktopRights = Object.freeze({ observe: 'off', guide: 'off', act: 'off' });

/** Why a session ended. `link`: the desktop app or its window went away. */
export type DesktopModeEnd = 'left' | 'replaced' | 'expired' | 'conversation' | 'engine' | 'link';

/** What the store says now of a live conversation of a live Bot, or null. */
export type LiveConversation = { botName: string; engine: EngineKind };

export type DesktopModeView = {
  ref: string;
  generation: number;
  spaceId: string;
  botId: string;
  threadId: string;
  botName: string;
  expiresAt: string;
  rights: DesktopRights;
};

/** What a request may rely on. `id` is the durable mark of the session on the works it sends: never the reference. */
export type DesktopModeTicket =
  | { state: 'live'; id: string; botId: string; threadId: string }
  | { state: 'closed' };

export type DesktopModeRegistry = {
  open(botId: string, threadId: string): { ok: true; session: DesktopModeView } | { ok: false; message: string };
  /** Ends the session of `ref`. Nothing for another reference. */
  leave(ref: string): void;
  /** The live session of `ref`, after the store confirms its conversation and engine again. Each use renews its idle time. */
  ticket(ref: string): DesktopModeTicket;
  /** Ends the session when its conversation, its Bot or its engine changed. Called after each change of the store. */
  sweep(): void;
  end(reason: DesktopModeEnd): void;
};

type Session = DesktopModeView & { id: string; engine: EngineKind; timer?: NodeJS.Timeout };

/**
 * One mode at most for the desktop app, held in memory only: a restart, a lost channel or a closed window ends it, and
 * none comes back. The server resolves the Bot and the thread from its own store; the window never names a right.
 */
export function createDesktopModeRegistry(options: {
  spaceId: string;
  conversation(botId: string, threadId: string): LiveConversation | null;
  onEnd(generation: number, reason: DesktopModeEnd): void;
  idleMs?: number;
  now?: () => number;
}): DesktopModeRegistry {
  const idleMs = options.idleMs ?? DESKTOP_MODE_IDLE_MS;
  const now = options.now ?? Date.now;
  let current: Session | null = null;
  let generation = 0;

  const end = (reason: DesktopModeEnd) => {
    const ended = current;
    if (!ended) return;
    current = null;
    clearTimeout(ended.timer);
    options.onEnd(ended.generation, reason);
  };
  const arm = (session: Session) => {
    clearTimeout(session.timer);
    session.expiresAt = new Date(now() + idleMs).toISOString();
    session.timer = setTimeout(() => { if (current === session) end('expired'); }, idleMs);
    session.timer.unref();
  };
  /** Null while the session still matches the store; otherwise the reason it ends. */
  const drift = (session: Session): DesktopModeEnd | null => {
    const live = options.conversation(session.botId, session.threadId);
    if (!live) return 'conversation';
    return live.engine === session.engine ? null : 'engine';
  };

  return {
    open(botId, threadId) {
      const live = options.conversation(botId, threadId);
      if (!live) return { ok: false, message: 'Ce fil n’est plus ouvert pour ce Bot. Le mode bureau n’a pas démarré.' };
      end('replaced');
      const session: Session = {
        ref: randomBytes(32).toString('base64url'), id: `dm_${randomUUID()}`, generation: ++generation, spaceId: options.spaceId,
        botId, threadId, botName: live.botName, engine: live.engine, expiresAt: '', rights: NO_RIGHTS,
      };
      arm(session);
      current = session;
      const { id: _id, engine: _engine, timer: _timer, ...view } = session;
      return { ok: true, session: view };
    },
    leave(ref) {
      if (current?.ref === ref) end('left');
    },
    ticket(ref) {
      const session = current;
      if (!session || session.ref !== ref) return { state: 'closed' };
      const reason = drift(session);
      if (reason) {
        end(reason);
        return { state: 'closed' };
      }
      arm(session);
      return { state: 'live', id: session.id, botId: session.botId, threadId: session.threadId };
    },
    sweep() {
      const reason = current && drift(current);
      if (reason) end(reason);
    },
    end,
  };
}

/**
 * The desktop app asks on the private IPC channel, never over HTTP. Mode messages name their request `request`, never
 * `id`: the vault and settings handlers on both ends answer only an `id`.
 */
const ModeRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('desktop:mode:open'), request: z.uuid(), botId: z.string().min(1).max(200), threadId: z.string().min(1).max(200) }),
  z.strictObject({ type: z.literal('desktop:mode:leave'), request: z.uuid(), ref: z.string().regex(DESKTOP_MODE_REF) }),
]);

export type DesktopModeIpcReply =
  | { type: 'desktop:mode:reply'; request: string; ok: true; session?: DesktopModeView }
  | { type: 'desktop:mode:reply'; request: string; ok: false; message: string };
export type DesktopModeIpcEnded = { type: 'desktop:mode:ended'; generation: number; reason: DesktopModeEnd };

export type DesktopModeChannel = {
  send(message: DesktopModeIpcReply | DesktopModeIpcEnded): boolean;
  on(event: 'message', listener: (message: unknown) => void): void;
};

/** Answers the desktop app's mode requests on `channel`. Other messages of the shared channel are left to their owners. */
export function serveDesktopModeIpc(channel: DesktopModeChannel, registry: DesktopModeRegistry): void {
  channel.on('message', raw => {
    if (!raw || typeof raw !== 'object' || !String((raw as { type?: unknown }).type).startsWith('desktop:mode:')) return;
    const request = ModeRequestSchema.safeParse(raw);
    if (!request.success) return;
    const { data } = request;
    if (data.type === 'desktop:mode:leave') {
      registry.leave(data.ref);
      channel.send({ type: 'desktop:mode:reply', request: data.request, ok: true });
      return;
    }
    const opened = registry.open(data.botId, data.threadId);
    channel.send(opened.ok
      ? { type: 'desktop:mode:reply', request: data.request, ok: true, session: opened.session }
      : { type: 'desktop:mode:reply', request: data.request, ok: false, message: opened.message });
  });
}
