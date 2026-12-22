// docs/desktop.md#mode-bureau
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DESKTOP_MODE_REF, type EngineKind } from './protocol.js';

export const DESKTOP_MODE_IDLE_MS = 30 * 60_000;

export type DesktopRights = { readonly observe: 'off'; readonly guide: 'off'; readonly act: 'off' };
const NO_RIGHTS: DesktopRights = Object.freeze({ observe: 'off', guide: 'off', act: 'off' });

export const DESKTOP_MODE_ENDS = ['left', 'replaced', 'expired', 'conversation', 'engine', 'link'] as const;
export type DesktopModeEnd = (typeof DESKTOP_MODE_ENDS)[number];

/** The thread title and the Bot's face come with it: the desktop widget shows them (docs/desktop.md#widget-du-mode-bureau). */
export type LiveConversation = { botName: string; botShape: string; botColor: string; threadTitle: string; engine: EngineKind };

export type DesktopModeView = {
  ref: string;
  generation: number;
  spaceId: string;
  botId: string;
  threadId: string;
  botName: string;
  botShape: string;
  botColor: string;
  threadTitle: string;
  expiresAt: string;
  rights: DesktopRights;
};

export type DesktopModeTicket =
  | { state: 'live'; id: string; botId: string; threadId: string }
  | { state: 'closed' };

export type DesktopModeRegistry = {
  open(botId: string, threadId: string): { ok: true; session: DesktopModeView } | { ok: false; message: string };
  leave(ref: string): void;
  ticket(ref: string, options?: { renew?: boolean }): DesktopModeTicket;
  /** The id of the mode open now, or null. Reading it does not renew its idle time. */
  live(): string | null;
  sweep(): void;
  end(reason: DesktopModeEnd): void;
};

type Session = DesktopModeView & { id: string; engine: EngineKind; expiresAtMs: number; timer?: NodeJS.Timeout };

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
    const deadline = now() + idleMs;
    session.expiresAtMs = deadline;
    session.expiresAt = new Date(deadline).toISOString();
    session.timer = setTimeout(() => { if (current === session) end('expired'); }, idleMs);
    session.timer.unref();
  };
  const drift = (session: Session): DesktopModeEnd | null => {
    if (now() >= session.expiresAtMs) return 'expired';
    const live = options.conversation(session.botId, session.threadId);
    if (!live) return 'conversation';
    return live.engine === session.engine ? null : 'engine';
  };

  const sweep = () => {
    const reason = current && drift(current);
    if (reason) end(reason);
  };

  return {
    open(botId, threadId) {
      const live = options.conversation(botId, threadId);
      if (!live) return { ok: false, message: 'Ce fil n’est plus ouvert pour ce Bot. Le mode bureau n’a pas démarré.' };
      end('replaced');
      const session: Session = {
        ref: randomBytes(32).toString('base64url'), id: `dm_${randomUUID()}`, generation: ++generation, spaceId: options.spaceId,
        botId, threadId, botName: live.botName, botShape: live.botShape, botColor: live.botColor, threadTitle: live.threadTitle,
        engine: live.engine, expiresAt: '', expiresAtMs: 0, rights: NO_RIGHTS,
      };
      arm(session);
      current = session;
      const { id: _id, engine: _engine, expiresAtMs: _expiresAtMs, timer: _timer, ...view } = session;
      return { ok: true, session: view };
    },
    leave(ref) {
      if (current?.ref === ref) end('left');
    },
    ticket(ref, ticketOptions) {
      const session = current;
      if (!session || session.ref !== ref) return { state: 'closed' };
      const reason = drift(session);
      if (reason) {
        end(reason);
        return { state: 'closed' };
      }
      if (ticketOptions?.renew !== false) arm(session);
      return { state: 'live', id: session.id, botId: session.botId, threadId: session.threadId };
    },
    live() {
      sweep();
      return current?.id ?? null;
    },
    sweep,
    end,
  };
}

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
