// docs/desktop.md#mode-bureau
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { BrowserWindow, IpcMain, IpcMainEvent, IpcMainInvokeEvent, PowerMonitor } from 'electron';

export const MODE_ENDS = ['left', 'replaced', 'expired', 'conversation', 'engine', 'link'] as const;
export type ModeEnd = (typeof MODE_ENDS)[number];

export type ModeSession = {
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
  const { ref, generation, spaceId, botId, threadId, botName, botShape, botColor, threadTitle, expiresAt, rights } = value;
  if (typeof ref !== 'string' || !Number.isSafeInteger(generation) || typeof spaceId !== 'string' || typeof botId !== 'string'
    || typeof threadId !== 'string' || typeof botName !== 'string' || typeof expiresAt !== 'string') return null;
  if (typeof botShape !== 'string' || typeof botColor !== 'string' || typeof threadTitle !== 'string') return null;
  if (rights.observe !== 'off' || rights.guide !== 'off' || rights.act !== 'off') return null;
  return {
    ref, generation: generation as number, spaceId, botId, threadId, botName, botShape, botColor, threadTitle, expiresAt,
    rights: { observe: 'off', guide: 'off', act: 'off' },
  };
}

function validModeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200;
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
    if (!validModeId(value.botId) || !validModeId(value.threadId)) return null;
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

type ModeState = {
  link: ModeLink | null;
  active: ModeSession | null;
  pending: PendingOpen | null;
  settling: SettlingOpen | null;
  abandoned: Set<string>;
};

function rememberAbandoned(abandoned: Set<string>, request: string): void {
  abandoned.add(request);
  if (abandoned.size > MAX_ABANDONED) {
    const oldest = abandoned.values().next().value;
    if (oldest !== undefined) abandoned.delete(oldest);
  }
}

function sendOpenRequest(target: ModeLink, message: ModeRequest, onFail: () => void): boolean {
  let accepted: boolean;
  try {
    accepted = target.send(message, error => { if (error) onFail(); });
  } catch {
    return false;
  }
  // When `connected()` is known true, `send() === false` signals IPC backpressure, not a failed send.
  return target.connected ? true : accepted;
}

function resolveOpenReply(
  state: ModeState,
  raw: ModeReply,
  log?: (entry: Record<string, unknown>) => void,
  onEntered?: (session: ModeSession) => void,
): void {
  if (state.abandoned.delete(raw.request)) {
    const late = raw.ok ? parseSession(raw.session) : null;
    if (late && state.link) leaveOn(state.link, late.ref);
    return;
  }
  if (!state.pending || state.pending.request !== raw.request) return;
  const opening = state.pending;
  state.pending = null;
  clearTimeout(opening.timer);

  const session = raw.ok ? parseSession(raw.session) : null;
  if (!session) {
    log?.({ event: 'desktop-mode-entered', ok: false });
    opening.resolve({ ok: false, message: typeof raw.message === 'string' && raw.message ? raw.message : UNAVAILABLE });
    return;
  }
  if (session.botId !== opening.botId || session.threadId !== opening.threadId) {
    if (state.link) leaveOn(state.link, session.ref);
    log?.({ event: 'desktop-mode-entered', ok: false });
    opening.resolve({ ok: false, message: CANCELLED });
    return;
  }

  state.active = session;
  const slot: SettlingOpen = {
    generation: session.generation,
    settled: false,
    fail(reason) {
      if (slot.settled) return;
      slot.settled = true;
      if (state.settling === slot) state.settling = null;
      log?.({ event: 'desktop-mode-entered', ok: false });
      opening.resolve({ ok: false, message: ENDED_OPENING[reason] });
    },
  };
  state.settling = slot;
  queueMicrotask(() => {
    if (slot.settled) return;
    slot.settled = true;
    if (state.settling === slot) state.settling = null;
    log?.({ event: 'desktop-mode-entered', ok: true, generation: session.generation });
    onEntered?.(session);
    opening.resolve({ ok: true, session });
  });
}

function leaveForThread(
  state: ModeState,
  botId: string,
  threadId: string,
  failPending: (message: string, trackAbandoned: boolean) => void,
  leaveActive: () => void,
): void {
  if (state.pending && state.pending.botId === botId && state.pending.threadId === threadId) {
    failPending(CANCELLED, true);
  }
  if (state.active && state.active.botId === botId && state.active.threadId === threadId) {
    leaveActive();
  }
}

function applyLeaveTarget(
  state: ModeState,
  target: ModeLeaveTarget | undefined,
  failPending: (message: string, trackAbandoned: boolean) => void,
  leaveActive: () => void,
): void {
  if (!target) {
    failPending(CANCELLED, true);
    leaveActive();
    return;
  }
  if (target.ref !== undefined) {
    if (state.active?.ref === target.ref) leaveActive();
    else if (state.link && MODE_REF.test(target.ref)) leaveOn(state.link, target.ref);
    return;
  }
  if (target.generation !== undefined) {
    if (state.active?.generation === target.generation) leaveActive();
    return;
  }
  if (target.botId !== undefined && target.threadId !== undefined) {
    leaveForThread(state, target.botId, target.threadId, failPending, leaveActive);
  }
}

export function createDesktopMode(options: {
  onEnded(generation: number, reason: ModeEnd): void;
  /** The session the page gets back, once it is sure to stand. */
  onEntered?(session: ModeSession): void;
  log?: (entry: Record<string, unknown>) => void;
  timeoutMs?: number;
}): DesktopMode {
  const timeoutMs = options.timeoutMs ?? 5000;
  const state: ModeState = { link: null, active: null, pending: null, settling: null, abandoned: new Set() };

  const failPending = (message: string, trackAbandoned: boolean) => {
    const current = state.pending;
    if (!current) return;
    state.pending = null;
    clearTimeout(current.timer);
    if (trackAbandoned) rememberAbandoned(state.abandoned, current.request);
    options.log?.({ event: 'desktop-mode-entered', ok: false });
    current.resolve({ ok: false, message });
  };

  const ended = (generation: number, reason: ModeEnd) => {
    if (state.active?.generation !== generation) return;
    state.active = null;
    options.onEnded(generation, reason);
    if (state.settling?.generation === generation && !state.settling.settled) state.settling.fail(reason);
  };

  /** The end is heard first: the stop it brings reaches the server while its mode still lives, then the leave. */
  const leaveActive = () => {
    const session = state.active;
    if (!session) return;
    ended(session.generation, 'left');
    if (state.link) leaveOn(state.link, session.ref);
  };

  const onMessage = (raw: unknown) => {
    if (!isRecord(raw)) return;
    if (raw.type === 'desktop:mode:ended' && Number.isSafeInteger(raw.generation)) {
      const reason = MODE_ENDS.find(end => end === raw.reason);
      if (reason) ended(raw.generation as number, reason);
      return;
    }
    if (isReply(raw)) resolveOpenReply(state, raw, options.log, session => options.onEntered?.(session));
  };

  const leave = (target?: ModeLeaveTarget) => applyLeaveTarget(state, target, failPending, leaveActive);

  return {
    attach(next) {
      failPending(CANCELLED, false);
      state.abandoned.clear();
      state.link?.off('message', onMessage);
      if (state.active) ended(state.active.generation, 'link');
      state.link = next;
      state.link?.on('message', onMessage);
    },
    enter(botId, threadId) {
      leave();
      const target = state.link;
      if (!target || (target.connected && !target.connected())) {
        options.log?.({ event: 'desktop-mode-entered', ok: false });
        return Promise.resolve({ ok: false, message: UNAVAILABLE });
      }
      const request = randomUUID();
      return new Promise(resolve => {
        const timer = setTimeout(() => { if (state.pending?.request === request) failPending(UNAVAILABLE, true); }, timeoutMs);
        timer.unref?.();
        state.pending = { request, botId, threadId, timer, resolve };
        const ok = sendOpenRequest(target, { type: 'desktop:mode:open', request, botId, threadId }, () => {
          if (state.pending?.request === request) failPending(UNAVAILABLE, false);
        });
        if (!ok && state.pending?.request === request) failPending(UNAVAILABLE, false);
      });
    },
    leave,
  };
}

/** The server's private channel. The desktop mode and the stops (desktop-stop.ts) share it, so it sends any message. */
export type ChildLink = ModeLink & { send(message: object, onError?: (error: Error | null) => void): boolean };

export function childModeLink(child: ChildProcess): ChildLink {
  return {
    connected: () => child.connected,
    send(message: object, onError?: (error: Error | null) => void) {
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
export const MODE_CHANNELS = {
  enter: 'desktop:mode:enter', leave: 'desktop:mode:leave', ended: 'desktop:mode:ended', report: 'desktop:mode:report', summon: 'desktop:mode:summon',
} as const;
const REFUSED: ModeOutcome = { ok: false, message: 'Le mode bureau s’ouvre seulement depuis le chat de cette fenêtre.' };

export function serveModeWindow(mode: Pick<DesktopMode, 'enter' | 'leave'>, electron: {
  ipcMain: Pick<IpcMain, 'handle' | 'on'>;
  powerMonitor: Pick<PowerMonitor, 'on'>;
  window: BrowserWindow;
  trusted: (event: IpcMainInvokeEvent | IpcMainEvent) => boolean;
  /** What the page says its thread does, for the widget. */
  report?: (raw: unknown) => void;
}): void {
  const { ipcMain, powerMonitor, window, trusted, report } = electron;
  ipcMain.on(MODE_CHANNELS.report, (event, raw: unknown) => { if (trusted(event)) report?.(raw); });
  const closeAll = () => mode.leave();
  ipcMain.handle(MODE_CHANNELS.enter, (event, botId: unknown, threadId: unknown) =>
    trusted(event) && validModeId(botId) && validModeId(threadId)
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
