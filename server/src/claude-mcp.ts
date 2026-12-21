import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { shownReply, type ToolCall, type ToolReply, type TurnTools } from './engine.js';

/**
 * The MCP endpoint of one Claude Code turn: HTTP on the loopback, JSON-RPC over POST, one random token per turn.
 * It lists only the tools offered to this turn and hands each call to the same desk as Codex.
 */
export const TURN_SERVER = 'ezrabot';
/** The CLI reads the token from its environment and expands it in the `headers` of `--mcp-config`: it never appears in argv. */
export const TOKEN_VARIABLE = 'EZRABOT_MCP_TOKEN';

export type TurnServer = {
  /** The `--mcp-config` JSON. Its header holds the `${EZRABOT_MCP_TOKEN}` placeholder, never the token. */
  config: string;
  token: string;
  /** The name Claude Code gives each offered tool: `mcp__ezrabot__<name>`. */
  names: ReadonlySet<string>;
  /** Aborts the running calls, stops listening and drops the open sockets. */
  close(): Promise<void>;
};

const MAX_BODY = 1 << 20;
const UNAVAILABLE: ToolReply = { success: false, text: 'Action refusée : le service est indisponible. Rien n’a été enregistré.' };

const RequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.unknown().optional(),
});
const InitializeSchema = z.object({ protocolVersion: z.string() });
const CallSchema = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() });

type Answer = { result: unknown } | { error: { code: number; message: string } };

const invalidParams = (message: string): Answer => ({ error: { code: -32602, message } });

function sameToken(header: string | undefined, expected: Buffer): boolean {
  if (!header) return false;
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The body, or null when it is larger than `MAX_BODY`. */
async function readBody(req: IncomingMessage): Promise<string | null> {
  if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function end(res: ServerResponse, status: number, body?: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  if (body === undefined) {
    res.writeHead(status, status === 405 ? { allow: 'POST' } : {}).end();
  } else {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }
}

/** What the engine tells the turn server about its turn. */
export type TurnGate = {
  /** True once `system:init` confirmed the CLI's tools and servers. A call before that reaches no tool. */
  verified: () => boolean;
  /** The model that answers now sees an image returned by a tool. */
  seesImages: () => boolean;
  /** Runs when the CLI calls a tool this turn did not offer. That call reaches no tool. */
  onUnoffered: () => void;
};

/** The answer to `tools/call`: the text, then the image as MCP image content. */
const toolResult = ({ text, image, success }: ToolReply) => ({
  content: [{ type: 'text', text }, ...(image ? [{ type: 'image', data: image.data, mimeType: image.mediaType }] : [])],
  isError: !success,
});

export async function openTurnServer(tools: TurnTools, gate: TurnGate): Promise<TurnServer> {
  const token = randomBytes(32).toString('base64url');
  const expected = Buffer.from(`Bearer ${token}`);
  const offered = new Set(tools.specs.map(spec => spec.name));
  const stopped = new AbortController();

  const answer = async (method: string, params: unknown): Promise<Answer> => {
    if (method === 'initialize') {
      const init = InitializeSchema.safeParse(params);
      if (!init.success) return invalidParams('protocolVersion manquant');
      return { result: { protocolVersion: init.data.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: TURN_SERVER, version: '1' } } };
    }
    if (method === 'ping') return { result: {} };
    if (method === 'tools/list') {
      return { result: { tools: tools.specs.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } };
    }
    if (method === 'tools/call') {
      const call = CallSchema.safeParse(params);
      if (!call.success) return invalidParams('appel d’outil invalide');
      if (!offered.has(call.data.name)) {
        gate.onUnoffered();
        return invalidParams(`outil non offert : ${call.data.name}`);
      }
      const seesImages = gate.seesImages();
      const asked: ToolCall = { callId: randomUUID(), tool: call.data.name, arguments: call.data.arguments ?? {}, ...(seesImages ? { seesImages } : {}) };
      const reply = stopped.signal.aborted || !gate.verified() ? UNAVAILABLE : await tools.call(asked, stopped.signal).catch(() => UNAVAILABLE);
      return { result: toolResult(shownReply(reply, seesImages)) };
    }
    return { error: { code: -32601, message: 'Method not found' } };
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (!sameToken(req.headers.authorization, expected)) return end(res, 401);
    if (req.method !== 'POST') return end(res, 405);
    const body = await readBody(req);
    if (body === null) return end(res, 413);
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      return end(res, 400);
    }
    const message = RequestSchema.safeParse(raw);
    if (!message.success) return end(res, 400);
    if (message.data.id === undefined) return end(res, 202);
    end(res, 200, { jsonrpc: '2.0', id: message.data.id, ...await answer(message.data.method, message.data.params) });
  };

  const server = createServer((req, res) => { void handle(req, res).catch(() => res.destroy()); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const { port } = server.address() as AddressInfo;

  let closing: Promise<void> | null = null;
  return {
    config: JSON.stringify({
      mcpServers: { [TURN_SERVER]: { type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer \${${TOKEN_VARIABLE}}` } } },
    }),
    token,
    names: new Set(tools.specs.map(spec => `mcp__${TURN_SERVER}__${spec.name}`)),
    close() {
      closing ??= new Promise(resolve => {
        stopped.abort();
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
