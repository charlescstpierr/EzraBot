import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Store } from '../../src/store.js';

export function askFromRoom(store: Store, botId: string): string {
  const outcome = store.dispatch({ type: 'message.send', requestId: randomUUID(), botId, text: 'Programme du salon', attachments: [] },
    { activeWorkIds: [], entry: 'channel', channelKind: 'telegram', transport: randomUUID(),
      channelConversation: { kind: 'room', key: 'd'.repeat(64), title: 'Concert du quartier' } });
  if (!outcome.ok) throw new Error(outcome.message);
  const thread = store.view().bots.find(bot => bot.id === botId)?.threads.find(thread => thread.room);
  if (!thread) throw new Error('Salon introuvable.');
  return thread.id;
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export async function until(condition: () => boolean, label: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

export async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((r) => server.close(() => r()));
}

export const tgUpdate = (updateId: number, user: string, text: string, chat = user) => ({
  update_id: updateId,
  message: { message_id: updateId * 10, from: { id: Number(user), is_bot: false, username: 'ada' }, chat: { id: Number(chat), type: chat === user ? 'private' : 'group' }, text },
});

export type TgCall = { token: string; method: string; body: Record<string, unknown> };

/** A local Bot API: hands out `updates` once per poll cursor, then empty batches, and answers `sendMessage` with `send`. */
export async function fakeTelegram(options: {
  updates?: unknown[];
  send?: (call: TgCall, res: ServerResponse) => void;
  getUpdates?: (res: ServerResponse, call: TgCall) => boolean;
  getMe?: (call: TgCall, res: ServerResponse) => boolean;
} = {}) {
  const calls: TgCall[] = [];
  let next = 1;
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const match = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '');
    const call = { token: decodeURIComponent(match?.[1] ?? ''), method: match?.[2] ?? '', body: JSON.parse(Buffer.concat(parts).toString() || '{}') as Record<string, unknown> };
    calls.push(call);
    if (call.method === 'getMe') {
      if (options.getMe?.(call, res)) return;
      return reply(res, 200, { ok: true, result: { id: Number(call.token.split(':')[0]), is_bot: true, first_name: 'Synthétique' } });
    }
    if (call.method === 'getUpdates') {
      if (options.getUpdates?.(res, call)) return;
      const offset = typeof call.body.offset === 'number' ? call.body.offset : 0;
      const batch = (options.updates ?? []).filter((u) => (u as { update_id: number }).update_id >= offset);
      if (batch.length === 0) return void setTimeout(() => reply(res, 200, { ok: true, result: [] }), 20);
      return reply(res, 200, { ok: true, result: batch });
    }
    if (call.method === 'sendMessage') {
      if (options.send) return options.send(call, res);
      return reply(res, 200, { ok: true, result: { message_id: 9000 + next++ } });
    }
    reply(res, 404, { ok: false, description: 'Not Found' });
  });
  const url = await listen(server);
  return { url, calls, sends: () => calls.filter((c) => c.method === 'sendMessage'), close: () => closeServer(server) };
}

function frame(opcode: number, payload: Buffer): Buffer {
  const header = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length]) : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

export const SLACK_IDENTITY = { ok: true, url: 'https://synth.slack.com/', team: 'Synth', user: 'ezrabot', team_id: 'T0RUN', user_id: 'U0RUNBOT', bot_id: 'B0RUNBOT' };

export async function fakeSlack(
  onSocket: (send: (value: unknown) => void, appAuthorization: string) => void,
  postStatus: (attempt: number) => number = () => 200,
  authTest: (authorization: string, res: ServerResponse) => void = (_authorization, res) => reply(res, 200, SLACK_IDENTITY),
) {
  const posts: Array<Record<string, unknown>> = [];
  const postedWith: string[] = [];
  const acks: string[] = [];
  const authorizations: string[] = [];
  const methods: string[] = [];
  let appAuthorization = '';
  let live: (value: unknown) => void = () => {};
  let opened = 0;
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    authorizations.push(req.headers.authorization ?? '');
    const method = (req.url ?? '').replace(/^\/api\//, '');
    methods.push(method);
    if (method === 'auth.test') return authTest(req.headers.authorization ?? '', res);
    if (method === 'apps.connections.open') {
      appAuthorization = req.headers.authorization ?? '';
      return reply(res, 200, { ok: true, url: `${url.replace('http', 'ws')}/socket?ticket=secret-ticket` });
    }
    if (method === 'chat.postMessage') {
      postedWith.push(req.headers.authorization ?? '');
      posts.push(JSON.parse(Buffer.concat(parts).toString()) as Record<string, unknown>);
      const status = postStatus(posts.length);
      if (status !== 200) return reply(res, status, { ok: false, error: 'internal_error' });
      return reply(res, 200, { ok: true, ts: `1700000001.00010${posts.length}` });
    }
    reply(res, 404, { ok: false, error: 'unknown_method' });
  });
  server.on('upgrade', (req: IncomingMessage, socket: Socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${WS_GUID}`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    socket.on('data', (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 6) {
        const opcode = buffer[0]! & 0x0f;
        const length = buffer[1]! & 0x7f;
        if (buffer.length < 6 + length) return;
        const mask = buffer.subarray(2, 6);
        const payload = Buffer.from(buffer.subarray(6, 6 + length).map((byte, i) => byte ^ mask[i % 4]!));
        buffer = buffer.subarray(6 + length);
        if (opcode === 0x1) acks.push((JSON.parse(payload.toString()) as { envelope_id: string }).envelope_id);
        if (opcode === 0x8) socket.end(frame(0x8, payload.subarray(0, 2)));
      }
    });
    const send = (value: unknown) => socket.write(frame(0x1, Buffer.from(JSON.stringify(value))));
    live = send;
    opened += 1;
    send({ type: 'hello' });
    onSocket(send, appAuthorization);
  });
  const url = await listen(server);
  return { api: `${url}/api`, posts, postedWith, acks, authorizations, methods, opened: () => opened, push: (value: unknown) => live(value), close: () => closeServer(server) };
}
