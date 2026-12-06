import type { PodmanChannel } from './sandbox.js';

/** The DevTools protocol over Chromium's `--remote-debugging-pipe`: one JSON message per NUL-terminated frame. */
export type CdpPipe = {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  /** The next event of this name in this session. Rejects once the pipe closes. */
  next(method: string, sessionId: string): Promise<unknown>;
  /** Every later event of this name in this session, until the returned function runs or the pipe closes. */
  on(method: string, sessionId: string, listener: (params: unknown) => void): () => void;
  /** Settles once the pipe has closed, with the reason. */
  readonly closed: Promise<Error>;
};

type Waiter = { resolve(value: unknown): void; reject(error: Error): void };

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A frame past `maxFrameBytes` closes the pipe: Chromium never gets to fill Mino's memory. */
export function cdpPipe(io: PodmanChannel, maxFrameBytes: number): CdpPipe {
  const pending = new Map<number, Waiter>();
  const events = new Map<string, Waiter[]>();
  const listeners = new Map<string, Set<(params: unknown) => void>>();
  let ended: (error: Error) => void = () => {};
  const closedPromise = new Promise<Error>(resolve => { ended = resolve; });
  let seq = 0;
  let closed: Error | null = null;
  let buffered: Buffer[] = [];
  let size = 0;

  const close = (reason: string) => {
    if (closed) return;
    closed = new Error(reason);
    for (const waiter of pending.values()) waiter.reject(closed);
    for (const waiters of events.values()) for (const waiter of waiters) waiter.reject(closed);
    pending.clear();
    events.clear();
    listeners.clear();
    ended(closed);
    io.receive.destroy();
  };

  const dispatch = (frame: string) => {
    let message: unknown;
    try { message = JSON.parse(frame); } catch { return; }
    if (!isRecord(message)) return;
    if (typeof message.id === 'number') {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (isRecord(message.error)) waiter?.reject(new Error(typeof message.error.message === 'string' ? message.error.message : 'erreur DevTools'));
      else waiter?.resolve(message.result);
      return;
    }
    if (typeof message.method !== 'string') return;
    const key = `${typeof message.sessionId === 'string' ? message.sessionId : ''}:${message.method}`;
    const waiter = events.get(key)?.shift();
    waiter?.resolve(message.params);
    for (const listener of listeners.get(key) ?? []) listener(message.params);
  };

  io.receive.on('data', (chunk: Buffer) => {
    let rest = chunk;
    for (let end = rest.indexOf(0); end >= 0; end = rest.indexOf(0)) {
      const frame = Buffer.concat([...buffered, rest.subarray(0, end)]);
      buffered = [];
      size = 0;
      rest = rest.subarray(end + 1);
      if (frame.length > maxFrameBytes) return close(`Un message DevTools dépasse ${maxFrameBytes} octets.`);
      dispatch(frame.toString('utf8'));
    }
    size += rest.length;
    if (size > maxFrameBytes) return close(`Un message DevTools dépasse ${maxFrameBytes} octets.`);
    if (rest.length) buffered.push(rest);
  });
  io.receive.on('end', () => close('Chromium a fermé son canal DevTools.'));
  io.receive.on('close', () => close('Chromium a fermé son canal DevTools.'));
  io.receive.on('error', () => close('Le canal DevTools a échoué.'));

  return {
    send(method, params = {}, sessionId) {
      if (closed) return Promise.reject(closed);
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        io.send.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
      });
    },
    next(method, sessionId) {
      if (closed) return Promise.reject(closed);
      return new Promise((resolve, reject) => {
        const key = `${sessionId}:${method}`;
        events.set(key, [...(events.get(key) ?? []), { resolve, reject }]);
      });
    },
    on(method, sessionId, listener) {
      const key = `${sessionId}:${method}`;
      if (closed) return () => {};
      const set = listeners.get(key) ?? new Set();
      set.add(listener);
      listeners.set(key, set);
      return () => { set.delete(listener); };
    },
    closed: closedPromise,
  };
}
