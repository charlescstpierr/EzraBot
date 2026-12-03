import type { ServerResponse } from 'node:http';
import { decodeReplyProgress } from './partial-json.js';
import { STREAM_RETRY_MS, type LiveEvent, type ReplyPartial } from './live-protocol.js';

export type ReplySource = Pick<ReplyPartial, 'attemptId' | 'workId' | 'botId' | 'threadBotId'>;

/** Pushes the view revision and the chat replies being written to every open `GET /api/stream`. Memory only. */
export type LiveHub = {
  publishRev(rev: number): void;
  /** The raw agent text received so far for a chat call. Sent at most once per throttle window, always with the latest text. */
  publishReply(source: ReplySource, received: string): void;
  /** The call ended, whatever its outcome. */
  endReply(attemptId: string): void;
  /** Takes over a response whose `text/event-stream` head is already written. */
  attach(res: ServerResponse): void;
  readonly clients: number;
  close(): void;
};

export const REPLY_THROTTLE_MS = 50;
export const HEARTBEAT_MS = 15_000;

type Streaming = { current: ReplyPartial; sentAt: number; timer: NodeJS.Timeout | null };

const frame = ({ event, data }: LiveEvent): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export function createLiveHub(options: { rev: number; throttleMs?: number; heartbeatMs?: number }): LiveHub {
  const throttle = options.throttleMs ?? REPLY_THROTTLE_MS;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  let rev = options.rev;
  const clients = new Set<ServerResponse>();
  const partials = new Map<string, Streaming>();
  let heartbeat: NodeJS.Timeout | null = null;

  const broadcast = (event: LiveEvent) => {
    const text = frame(event);
    for (const res of clients) res.write(text);
  };

  const send = (partial: Streaming) => {
    if (partial.timer) clearTimeout(partial.timer);
    partial.timer = null;
    partial.sentAt = Date.now();
    broadcast({ event: 'reply', data: partial.current });
  };

  const detach = (res: ServerResponse) => {
    clients.delete(res);
    if (!clients.size && heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };

  return {
    get clients() {
      return clients.size;
    },
    publishRev(next) {
      rev = next;
      broadcast({ event: 'rev', data: { rev } });
    },
    publishReply(source, received) {
      const reply = decodeReplyProgress(received)?.reply?.text;
      if (reply === undefined) return;
      const partial = partials.get(source.attemptId);
      if (!partial) {
        const created: Streaming = { current: { ...source, seq: 0, reply, final: false }, sentAt: 0, timer: null };
        partials.set(source.attemptId, created);
        send(created);
        return;
      }
      if (partial.current.reply === reply) return;
      partial.current = { ...partial.current, seq: partial.current.seq + 1, reply };
      const wait = partial.sentAt + throttle - Date.now();
      if (wait <= 0) send(partial);
      else partial.timer ??= setTimeout(() => send(partial), wait);
    },
    endReply(attemptId) {
      const partial = partials.get(attemptId);
      if (!partial) return;
      partials.delete(attemptId);
      partial.current = { ...partial.current, seq: partial.current.seq + 1, final: true };
      send(partial);
    },
    attach(res) {
      clients.add(res);
      res.on('close', () => detach(res));
      res.write(`retry: ${STREAM_RETRY_MS}\n\n`);
      res.write(frame({ event: 'hello', data: { rev, partials: [...partials.values()].map(partial => partial.current) } }));
      heartbeat ??= setInterval(() => {
        for (const client of clients) client.write(': ping\n\n');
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
