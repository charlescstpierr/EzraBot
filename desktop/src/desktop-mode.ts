// docs/desktop.md#mode-bureau
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent, PowerMonitor } from 'electron';

/** The shapes `server/src/desktop-mode.ts` sends. The sandboxed preload cannot load them, so they are repeated here. */
export type ModeEnd = 'left' | 'replaced' | 'expired' | 'conversation' | 'engine' | 'link';
export type ModeSession = {
  ref: string;
  generation: number;
  spaceId: string;
  botId: string;
  threadId: string;
  botName: string;
  expiresAt: string;
  rights: { observe: 'off'; guide: 'off'; act: 'off' };
};
export type ModeOutcome = { ok: true; session: ModeSession } | { ok: false; message: string };

/** Mode messages name their request `request`, never `id`: the vault and settings handlers of backend.ts answer only an `id`. */
type ModeRequest =
  | { type: 'desktop:mode:open'; request: string; botId: string; threadId: string }
  | { type: 'desktop:mode:leave'; request: string; ref: string };
type ModeReply = { type: 'desktop:mode:reply'; request: string; ok: boolean; session?: unknown; message?: unknown };

/** The server's end of the private channel: the child process `backend.ts` started. */
export type ModeLink = {
  send(message: ModeRequest): boolean;
  on(event: 'message', listener: (raw: unknown) => void): void;
  off(event: 'message', listener: (raw: unknown) => void): void;
};

export type DesktopMode = {
  /** Binds the mode to a newly started server, or to none. A session of the previous server ends as `link`. */
  attach: (link: ModeLink | null) => void;
  /** Leaves any session, then opens the mode on the conversation the server finds for this Bot and thread. */
  enter: (botId: string, threadId: string) => Promise<ModeOutcome>;
  /** Cancels an opening and ends the session now, here, without waiting for the server. */
  leave: () => void;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isReply = (value: unknown): value is ModeReply =>
  isRecord(value) && value.type === 'desktop:mode:reply' && typeof value.request === 'string' && typeof value.ok === 'boolean';
const MODE_ENDS: readonly ModeEnd[] = ['left', 'replaced', 'expired', 'conversation', 'engine', 'link'];

function parseSession(value: unknown): ModeSession | null {
  if (!isRecord(value) || !isRecord(value.rights)) return null;
  const { ref, generation, spaceId, botId, threadId, botName, expiresAt, rights } = value;
  if (typeof ref !== 'string' || !Number.isSafeInteger(generation) || typeof spaceId !== 'string' || typeof botId !== 'string'
    || typeof threadId !== 'string' || typeof botName !== 'string' || typeof expiresAt !== 'string') return null;
  if (rights.observe !== 'off' || rights.guide !== 'off' || rights.act !== 'off') return null;
  return { ref, generation: generation as number, spaceId, botId, threadId, botName, expiresAt, rights: { observe: 'off', guide: 'off', act: 'off' } };
}

const UNAVAILABLE = 'Le mode bureau n’est pas disponible : le serveur d’EzraBot ne répond pas. Le chat reste ouvert.';
const CANCELLED = 'Ouverture du mode bureau annulée.';

const leaveOn = (link: ModeLink, ref: string) => link.send({ type: 'desktop:mode:leave', request: randomUUID(), ref });

/**
 * One open request and its reply, or `cancelled` or `unavailable`. A session that arrives after a cancel or a timeout
 * is ended on the server at once.
 */
type OpenReply = ModeReply | 'cancelled' | 'unavailable';
function requestOpen(link: ModeLink, botId: string, threadId: string, signal: AbortSignal, timeoutMs: number): Promise<OpenReply> {
  const request = randomUUID();
  return new Promise(resolve => {
    let settled = false;
    const settle = (outcome: OpenReply) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', cancel);
      resolve(outcome);
    };
    const cancel = () => settle('cancelled');
    const onReply = (raw: unknown) => {
      if (!isReply(raw) || raw.request !== request) return;
      clearTimeout(timer);
      link.off('message', onReply);
      const late = settled && raw.ok ? parseSession(raw.session) : null;
      if (late) leaveOn(link, late.ref);
      settle(raw);
    };
    // The listener stays after a timeout: a late session is still ended on the server.
    const timer = setTimeout(() => settle('unavailable'), timeoutMs);
    signal.addEventListener('abort', cancel, { once: true });
    link.on('message', onReply);
    if (!link.send({ type: 'desktop:mode:open', request, botId, threadId })) {
      clearTimeout(timer);
      link.off('message', onReply);
      settle('unavailable');
    }
  });
}

/**
 * The one desktop mode session of this app, held in the main process. The window gets the session to quote in its
 * messages; the server checks it again on each one. A leave, a new opening or a new server cancels an opening.
 */
export function createDesktopMode(options: {
  onEnded(generation: number, reason: ModeEnd): void;
  log?: (entry: Record<string, unknown>) => void;
  timeoutMs?: number;
}): DesktopMode {
  const timeoutMs = options.timeoutMs ?? 5000;
  let link: ModeLink | null = null;
  let active: ModeSession | null = null;
  let opening: AbortController | null = null;

  const ended = (generation: number, reason: ModeEnd) => {
    if (active?.generation !== generation) return;
    active = null;
    options.onEnded(generation, reason);
  };
  const onServer = (raw: unknown) => {
    if (!isRecord(raw) || raw.type !== 'desktop:mode:ended' || !Number.isSafeInteger(raw.generation)) return;
    const reason = MODE_ENDS.find(end => end === raw.reason);
    if (reason) ended(raw.generation as number, reason);
  };
  const leave = () => {
    opening?.abort();
    opening = null;
    const session = active;
    if (!session) return;
    if (link) leaveOn(link, session.ref);
    ended(session.generation, 'left');
  };
  /** The outcome of a reply, once the opening it answers is still the current one. */
  const accept = (target: ModeLink, reply: ModeReply, signal: AbortSignal, botId: string, threadId: string): ModeOutcome => {
    const session = reply.ok ? parseSession(reply.session) : null;
    if (!session) return { ok: false, message: typeof reply.message === 'string' && reply.message ? reply.message : UNAVAILABLE };
    if (signal.aborted || link !== target || session.botId !== botId || session.threadId !== threadId) {
      leaveOn(target, session.ref);
      return { ok: false, message: CANCELLED };
    }
    active = session;
    return { ok: true, session };
  };

  return {
    attach(next) {
      opening?.abort();
      link?.off('message', onServer);
      if (active) ended(active.generation, 'link');
      link = next;
      link?.on('message', onServer);
    },
    async enter(botId, threadId) {
      leave();
      const target = link;
      if (!target) return { ok: false, message: UNAVAILABLE };
      const controller = new AbortController();
      opening = controller;
      const reply = await requestOpen(target, botId, threadId, controller.signal, timeoutMs);
      if (opening === controller) opening = null;
      const outcome = typeof reply === 'string'
        ? { ok: false as const, message: reply === 'cancelled' ? CANCELLED : UNAVAILABLE }
        : accept(target, reply, controller.signal, botId, threadId);
      options.log?.({ event: 'desktop-mode-entered', ok: outcome.ok, ...(outcome.ok ? { generation: outcome.session.generation } : {}) });
      return outcome;
    },
    leave,
  };
}

/** The mode's end of the server's private channel. */
export function childModeLink(child: ChildProcess): ModeLink {
  return {
    send: message => child.connected && child.send(message),
    on: (event, listener) => { child.on(event, listener); },
    off: (event, listener) => { child.off(event, listener); },
  };
}

/** Repeated in preload.ts, which cannot load another file under the sandbox. */
export const MODE_CHANNELS = { enter: 'desktop:mode:enter', leave: 'desktop:mode:leave', ended: 'desktop:mode:ended' } as const;
const REFUSED: ModeOutcome = { ok: false, message: 'Le mode bureau s’ouvre seulement depuis le chat de cette fenêtre.' };

/**
 * Only the trusted main frame of the window opens or leaves the mode. A locked or sleeping computer, a new or crashed
 * page and a hidden or closed window end it: nothing resumes it.
 */
export function serveModeWindow(mode: DesktopMode, electron: {
  ipcMain: Pick<IpcMain, 'handle'>;
  powerMonitor: Pick<PowerMonitor, 'on'>;
  window: BrowserWindow;
  trusted: (event: IpcMainInvokeEvent) => boolean;
}): void {
  const { ipcMain, powerMonitor, window, trusted } = electron;
  ipcMain.handle(MODE_CHANNELS.enter, (event, botId: unknown, threadId: unknown) =>
    trusted(event) && typeof botId === 'string' && typeof threadId === 'string' ? mode.enter(botId, threadId) : REFUSED);
  ipcMain.handle(MODE_CHANNELS.leave, event => { if (trusted(event)) mode.leave(); });
  powerMonitor.on('lock-screen', mode.leave);
  powerMonitor.on('suspend', mode.leave);
  window.webContents.on('did-start-navigation', details => { if (details.isMainFrame && !details.isSameDocument) mode.leave(); });
  window.webContents.on('render-process-gone', mode.leave);
  window.on('hide', mode.leave);
  window.on('closed', mode.leave);
}
