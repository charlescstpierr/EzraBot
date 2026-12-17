import type { ServerResponse } from 'node:http';
import { decodeReplyProgress } from './partial-json.js';
import { STREAM_RETRY_MS, type LiveEvent, type ReplyPartial } from './live-protocol.js';

export type ReplySource = Pick<ReplyPartial, 'attemptId' | 'workId' | 'n' | 'botId' | 'threadBotId'>;

/** Pushes the view revision and the chat replies being written to every open `GET /api/stream`. Memory only. */
export type LiveHub = {
  publishRev(rev: number): void;
  /** Signals that the PC browser session list may have changed. Coalesces simultaneous calls into an empty `browser` event. */
  publishBrowser(): void;
  /**
   * The raw agent text received so far for a chat call. Sent at most once per throttle window, always with the latest text.
   * An attempt older than the one the hub holds for the same work is ignored.
   */
  publishReply(source: ReplySource, received: string): void;
  /** The call ended, whatever its outcome. Ignored when a newer attempt of the work has taken its place. */
  endReply(source: ReplySource): void;
  /**
   * Attempts of the work up to `n` are cancelled or replaced. Their pending text is dropped unsent,
   * and every later event from them is ignored. The page drops their bubble when the view moves on.
   */
  retire(workId: string, n: number): void;
  /** Takes over a response whose `text/event-stream` head is already written. */
  attach(res: ServerResponse): void;
  readonly clients: number;
  /** No new stream is accepted: the page keeps polling `/api/view`. */
  readonly full: boolean;
  close(): void;
};

export const REPLY_THROTTLE_MS = 50;
export const HEARTBEAT_MS = 15_000;
export const MAX_STREAM_CLIENTS = 32;
/** A client whose unsent bytes pass this is dropped; its browser reconnects and starts again from `hello`. */
export const MAX_BUFFERED_BYTES = 1 << 20;

type Streaming = { current: ReplyPartial; sentAt: number; timer: NodeJS.Timeout | null };

const frame = ({ event, data }: LiveEvent): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export function createLiveHub(options: {
  rev: number;
  throttleMs?: number;
  heartbeatMs?: number;
  maxClients?: number;
  maxBufferedBytes?: number;
}): LiveHub {
  const throttle = options.throttleMs ?? REPLY_THROTTLE_MS;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const maxClients = options.maxClients ?? MAX_STREAM_CLIENTS;
  const maxBuffered = options.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
  let rev = options.rev;
  const clients = new Set<ServerResponse>();
  /** By work: one reply at a time per work, the newest attempt. */
  const partials = new Map<string, Streaming>();
  /** By work: the newest attempt that is cancelled or replaced. */
  const retired = new Map<string, number>();
  const stale = (source: ReplySource) => source.n <= (retired.get(source.workId) ?? 0);
  let heartbeat: NodeJS.Timeout | null = null;
  let browserPending = false;
  let browserSentAt = 0;
  let browserTimer: NodeJS.Timeout | null = null;

  const clearBrowserPending = () => {
    browserPending = false;
    if (browserTimer) {
      clearTimeout(browserTimer);
      browserTimer = null;
    }
  };

  const detach = (res: ServerResponse) => {
    clients.delete(res);
    if (!clients.size) {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      clearBrowserPending();
    }
  };

  const deliver = (res: ServerResponse, text: string) => {
    res.write(text);
    if (res.writableLength > maxBuffered) {
      detach(res);
      res.destroy();
    }
  };

  const broadcast = (event: LiveEvent) => {
    const text = frame(event);
    for (const res of clients) deliver(res, text);
  };

  const send = (partial: Streaming) => {
    if (partial.timer) clearTimeout(partial.timer);
    partial.timer = null;
    partial.sentAt = Date.now();
    broadcast({ event: 'reply', data: partial.current });
  };

  return {
    get clients() {
      return clients.size;
    },
    get full() {
      return clients.size >= maxClients;
    },
    publishRev(next) {
      rev = next;
      broadcast({ event: 'rev', data: { rev } });
    },
    publishBrowser() {
      if (!clients.size || browserPending || browserTimer) return;
      const sendBrowser = () => {
        browserPending = false;
        browserTimer = null;
        if (!clients.size) return;
        browserSentAt = Date.now();
        broadcast({ event: 'browser', data: {} });
      };
      const wait = browserSentAt + throttle - Date.now();
      if (wait <= 0) {
        browserPending = true;
        queueMicrotask(() => {
          if (browserPending) sendBrowser();
        });
      } else {
        browserTimer = setTimeout(sendBrowser, wait);
      }
    },
    publishReply(source, received) {
      const reply = decodeReplyProgress(received)?.reply?.text;
      if (reply === undefined || stale(source)) return;
      const partial = partials.get(source.workId);
      if (partial && partial.current.n > source.n) return;
      if (!partial || partial.current.n < source.n) {
        if (partial?.timer) clearTimeout(partial.timer);
        const created: Streaming = { current: { ...source, seq: 0, reply, final: false }, sentAt: 0, timer: null };
        partials.set(source.workId, created);
        send(created);
        return;
      }
      if (partial.current.reply === reply) return;
      partial.current = { ...partial.current, seq: partial.current.seq + 1, reply };
      const wait = partial.sentAt + throttle - Date.now();
      if (wait <= 0) send(partial);
      else partial.timer ??= setTimeout(() => send(partial), wait);
    },
    endReply(source) {
      const late = stale(source);
      if ((retired.get(source.workId) ?? Infinity) <= source.n) retired.delete(source.workId);
      if (late) return;
      const partial = partials.get(source.workId);
      if (!partial || partial.current.attemptId !== source.attemptId) return;
      partials.delete(source.workId);
      partial.current = { ...partial.current, seq: partial.current.seq + 1, final: true };
      send(partial);
    },
    retire(workId, n) {
      if (n <= (retired.get(workId) ?? 0)) return;
      retired.set(workId, n);
      const partial = partials.get(workId);
      if (!partial || partial.current.n > n) return;
      if (partial.timer) clearTimeout(partial.timer);
      partials.delete(workId);
    },
    attach(res) {
      clients.add(res);
      res.on('close', () => detach(res));
      deliver(res, `retry: ${STREAM_RETRY_MS}\n\n`);
      deliver(res, frame({ event: 'hello', data: { rev, partials: [...partials.values()].map(partial => partial.current) } }));
      if (clients.has(res)) heartbeat ??= setInterval(() => {
        for (const client of clients) deliver(client, ': ping\n\n');
      }, heartbeatMs).unref();
    },
    close() {
      clearBrowserPending();
      for (const partial of partials.values()) if (partial.timer) clearTimeout(partial.timer);
      partials.clear();
      retired.clear();
      for (const res of [...clients]) {
        detach(res);
        res.end();
      }
    },
  };
}
