// docs/desktop.md#mode-bureau
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent, PowerMonitor } from 'electron';

export const MODE_ENDS = ['left', 'replaced', 'expired', 'conversation', 'engine', 'link'] as const;
export type ModeEnd = (typeof MODE_ENDS)[number];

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

export type ModeLeaveTarget = {
  generation?: number;
  ref?: string;
  botId?: string;
  threadId?: string;
};

type ModeRequest =
  | { type: 'desktop:mode:open'; request: string; botId: string; threadId: string }
  | { type: 'desktop:mode:leave'; request: string; ref: string };

type ModeReply = { type: 'desktop:mode:reply'; request: string; ok: boolean; session?: unknown; message?: unknown };

export type ModeLink = {
  connected?: () => boolean;
  send(message: ModeRequest, onError?: (error: Error | null) => void): boolean;
  on(event: 'message', listener: (raw: unknown) => void): void;
  off(event: 'message', listener: (raw: unknown) => void): void;
};

export type DesktopMode = {
  attach: (link: ModeLink | null) => void;
  enter: (botId: string, threadId: string) => Promise<ModeOutcome>;
  leave: (target?: ModeLeaveTarget) => void;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isReply = (value: unknown): value is ModeReply =>
  isRecord(value) && value.type === 'desktop:mode:reply' && typeof value.request === 'string' && typeof value.ok === 'boolean';
const MODE_REF = /^[A-Za-z0-9_-]{43}$/;
const MAX_ABANDONED = 128;

function parseSession(value: unknown): ModeSession | null {
  if (!isRecord(value) || !isRecord(value.rights)) return null;
  const { ref, generation, spaceId, botId, threadId, botName, expiresAt, rights } = value;
  if (typeof ref !== 'string' || !Number.isSafeInteger(generation) || typeof spaceId !== 'string' || typeof botId !== 'string'
    || typeof threadId !== 'string' || typeof botName !== 'string' || typeof expiresAt !== 'string') return null;
  if (rights.observe !== 'off' || rights.guide !== 'off' || rights.act !== 'off') return null;
  return { ref, generation: generation as number, spaceId, botId, threadId, botName, expiresAt, rights: { observe: 'off', guide: 'off', act: 'off' } };
}

function parseLeaveTarget(value: unknown): ModeLeaveTarget | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) return null;
  const out: ModeLeaveTarget = {};
  if (value.generation !== undefined) {
    if (typeof value.generation !== 'number' || !Number.isSafeInteger(value.generation) || value.generation < 1) return null;
    out.generation = value.generation;
  }
  if (value.ref !== undefined) {
    if (typeof value.ref !== 'string' || !MODE_REF.test(value.ref)) return null;
    out.ref = value.ref;
  }
  if (value.botId !== undefined || value.threadId !== undefined) {
    if (typeof value.botId !== 'string' || !value.botId || typeof value.threadId !== 'string' || !value.threadId) return null;
    out.botId = value.botId;
    out.threadId = value.threadId;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const UNAVAILABLE = 'Le mode bureau n’est pas disponible : le serveur d’EzraBot ne répond pas. Le chat reste ouvert.';
const CANCELLED = 'Ouverture du mode bureau annulée.';
const ENDED_OPENING: Record<ModeEnd, string> = {
  left: CANCELLED,
  replaced: CANCELLED,
  expired: 'Mode bureau fermé après 30 minutes sans message.',
  conversation: 'Ce fil n’est plus ouvert pour ce Bot. Le mode bureau n’a pas démarré.',
  engine: 'Mode bureau fermé : le moteur du Bot a changé.',
  link: UNAVAILABLE,
};

function leaveOn(link: ModeLink, ref: string): void {
  if (link.connected && !link.connected()) return;
  try {
    link.send({ type: 'desktop:mode:leave', request: randomUUID(), ref });
  } catch {
    // Channel already closed: the server closes its mode on disconnect.
  }
}

type PendingOpen = {
  request: string;
  botId: string;
  threadId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (outcome: ModeOutcome) => void;
};

type SettlingOpen = {
  generation: number;
  settled: boolean;
  fail: (reason: ModeEnd) => void;
};

export function createDesktopMode(options: {
  onEnded(generation: number, reason: ModeEnd): void;
  log?: (entry: Record<string, unknown>) => void;
  timeoutMs?: number;
}): DesktopMode {
  const timeoutMs = options.timeoutMs ?? 5000;
  let link: ModeLink | null = null;
  let active: ModeSession | null = null;
  let pending: PendingOpen | null = null;
  let settling: SettlingOpen | null = null;
  const abandoned = new Set<string>();

  const rememberAbandoned = (request: string) => {
    abandoned.add(request);
    if (abandoned.size > MAX_ABANDONED) {
      const oldest = abandoned.values().next().value;
      if (oldest !== undefined) abandoned.delete(oldest);
    }
  };

  const failPending = (message: string, trackAbandoned: boolean) => {
    const current = pending;
    if (!current) return;
    pending = null;
    clearTimeout(current.timer);
    if (trackAbandoned) rememberAbandoned(current.request);
    options.log?.({ event: 'desktop-mode-entered', ok: false });
    current.resolve({ ok: false, message });
  };

  const ended = (generation: number, reason: ModeEnd) => {
    if (active?.generation !== generation) return;
    active = null;
    options.onEnded(generation, reason);
    if (settling?.generation === generation && !settling.settled) {
      settling.fail(reason);
    }
  };

  const leaveActive = () => {
    const session = active;
    if (!session) return;
    if (link) leaveOn(link, session.ref);
    ended(session.generation, 'left');
  };

  const onMessage = (raw: unknown) => {
    if (!isRecord(raw)) return;
    if (raw.type === 'desktop:mode:ended' && Number.isSafeInteger(raw.generation)) {
      const reason = MODE_ENDS.find(end => end === raw.reason);
      if (reason) ended(raw.generation as number, reason);
      return;
    }
    if (!isReply(raw)) return;
    if (abandoned.delete(raw.request)) {
      const late = raw.ok ? parseSession(raw.session) : null;
      if (late && link) leaveOn(link, late.ref);
      return;
    }
    if (!pending || pending.request !== raw.request) return;
    const opening = pending;
    pending = null;
    clearTimeout(opening.timer);

    const session = raw.ok ? parseSession(raw.session) : null;
    if (!session) {
      options.log?.({ event: 'desktop-mode-entered', ok: false });
      opening.resolve({ ok: false, message: typeof raw.message === 'string' && raw.message ? raw.message : UNAVAILABLE });
      return;
    }
    if (session.botId !== opening.botId || session.threadId !== opening.threadId) {
      if (link) leaveOn(link, session.ref);
      options.log?.({ event: 'desktop-mode-entered', ok: false });
      opening.resolve({ ok: false, message: CANCELLED });
      return;
    }

    active = session;
    const slot: SettlingOpen = {
      generation: session.generation,
      settled: false,
      fail(reason) {
        if (slot.settled) return;
        slot.settled = true;
        if (settling === slot) settling = null;
        options.log?.({ event: 'desktop-mode-entered', ok: false });
        opening.resolve({ ok: false, message: ENDED_OPENING[reason] });
      },
    };
    settling = slot;
    queueMicrotask(() => {
      if (slot.settled) return;
      slot.settled = true;
      if (settling === slot) settling = null;
      options.log?.({ event: 'desktop-mode-entered', ok: true, generation: session.generation });
      opening.resolve({ ok: true, session });
    });
  };

  const leave = (target?: ModeLeaveTarget) => {
    if (!target) {
      failPending(CANCELLED, true);
      leaveActive();
      return;
    }
    if (target.ref !== undefined) {
      if (active?.ref === target.ref) {
        leaveActive();
        return;
      }
      if (link && MODE_REF.test(target.ref)) leaveOn(link, target.ref);
      return;
    }
    if (target.generation !== undefined) {
      if (active?.generation === target.generation) leaveActive();
      return;
    }
    if (target.botId !== undefined && target.threadId !== undefined) {
      if (pending && pending.botId === target.botId && pending.threadId === target.threadId) {
        failPending(CANCELLED, true);
      }
      if (active && active.botId === target.botId && active.threadId === target.threadId) {
        leaveActive();
      }
    }
  };

  return {
    attach(next) {
      failPending(CANCELLED, false);
      abandoned.clear();
      link?.off('message', onMessage);
      if (active) ended(active.generation, 'link');
      link = next;
      link?.on('message', onMessage);
    },
    enter(botId, threadId) {
      leave();
      const target = link;
      if (!target || (target.connected && !target.connected())) {
        options.log?.({ event: 'desktop-mode-entered', ok: false });
        return Promise.resolve({ ok: false, message: UNAVAILABLE });
      }
      const request = randomUUID();
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          if (pending?.request === request) failPending(UNAVAILABLE, true);
        }, timeoutMs);
        timer.unref?.();
        pending = { request, botId, threadId, timer, resolve };
        let accepted: boolean;
        try {
          accepted = target.send({ type: 'desktop:mode:open', request, botId, threadId }, error => {
            if (error && pending?.request === request) failPending(UNAVAILABLE, false);
          });
        } catch {
          accepted = false;
        }
        // When `connected()` is known true, `send() === false` signals IPC backpressure, not a failed send.
        if (!target.connected && !accepted && pending?.request === request) {
          failPending(UNAVAILABLE, false);
        }
      });
    },
    leave,
  };
}

export function childModeLink(child: ChildProcess): ModeLink {
  return {
    connected: () => child.connected,
    send(message, onError) {
      if (!child.connected) return false;
      try {
        child.send(message, error => { if (error) onError?.(error); });
        return true;
      } catch {
        return false;
      }
    },
    on: (event, listener) => { child.on(event, listener); },
    off: (event, listener) => { child.off(event, listener); },
  };
}

/** Repeated in preload.ts, which cannot load another file under the sandbox. */
export const MODE_CHANNELS = { enter: 'desktop:mode:enter', leave: 'desktop:mode:leave', ended: 'desktop:mode:ended' } as const;
const REFUSED: ModeOutcome = { ok: false, message: 'Le mode bureau s’ouvre seulement depuis le chat de cette fenêtre.' };

export function serveModeWindow(mode: DesktopMode, electron: {
  ipcMain: Pick<IpcMain, 'handle'>;
  powerMonitor: Pick<PowerMonitor, 'on'>;
  window: BrowserWindow;
  trusted: (event: IpcMainInvokeEvent) => boolean;
}): void {
  const { ipcMain, powerMonitor, window, trusted } = electron;
  const closeAll = () => mode.leave();
  ipcMain.handle(MODE_CHANNELS.enter, (event, botId: unknown, threadId: unknown) =>
    trusted(event) && typeof botId === 'string' && botId.length > 0 && typeof threadId === 'string' && threadId.length > 0
      ? mode.enter(botId, threadId)
      : REFUSED);
  ipcMain.handle(MODE_CHANNELS.leave, (event, rawTarget: unknown) => {
    if (!trusted(event)) return;
    const target = parseLeaveTarget(rawTarget);
    if (target !== null) mode.leave(target);
  });
  powerMonitor.on('lock-screen', closeAll);
  powerMonitor.on('suspend', closeAll);
  window.webContents.on('did-start-navigation', details => { if (details.isMainFrame && !details.isSameDocument) closeAll(); });
  window.webContents.on('render-process-gone', closeAll);
  window.on('hide', closeAll);
  window.on('closed', closeAll);
}
