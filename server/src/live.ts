import type { ServerResponse } from 'node:http';
import { decodeReplyProgress } from './partial-json.js';
import { STREAM_RETRY_MS, type LiveEvent, type ReplyPartial } from './live-protocol.js';

export type ReplySource = Pick<ReplyPartial, 'attemptId' | 'workId' | 'n' | 'botId' | 'threadBotId'>;

/** Pushes the view revision and the chat replies being written to every open `GET /api/stream`. Memory only. */
export type LiveHub = {
  publishRev(rev: number): void;
  /**
   * The raw agent text received so far for a chat call. Sent at most once per throttle window, always with the latest text.
   * An attempt older than the one the hub holds for the same work is ignored.
   */
  publishReply(source: ReplySource, received: string): void;
  /** The call ended, whatever its outcome. Ignored when a newer attempt of the work has taken its place. */
  endReply(source: ReplySource): void;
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
  let heartbeat: NodeJS.Timeout | null = null;

  const detach = (res: ServerResponse) => {
    clients.delete(res);
    if (!clients.size && heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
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
    publishReply(source, received) {
      const reply = decodeReplyProgress(received)?.reply?.text;
      if (reply === undefined) return;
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
      const partial = partials.get(source.workId);
      if (!partial || partial.current.attemptId !== source.attemptId) return;
      partials.delete(source.workId);
      partial.current = { ...partial.current, seq: partial.current.seq + 1, final: true };
      send(partial);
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
      for (const partial of partials.values()) if (partial.timer) clearTimeout(partial.timer);
      partials.clear();
      for (const res of [...clients]) {
        detach(res);
        res.end();
      }
    },
  };
}
