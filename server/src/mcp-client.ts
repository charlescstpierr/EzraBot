import { spawn, type ChildProcess } from 'node:child_process';
import { z } from 'zod';
import type { Departure } from './admission.js';
import { classifyToolAction, type ActionClass } from './approval-policy.js';
import { childEnv } from './child-env.js';
import type { ToolReply } from './engine.js';
import { canonicalJson, compileValidator, schemaSha256, type Validator } from './tool-ledger.js';
import { TOOL_LIMITS } from './tools-protocol.js';

export const MCP_LIMITS = {
  servers: 8,
  /** One inbound JSON-RPC line. A longer line ends the session: nothing of it is parsed. */
  lineBytes: 256 * 1024,
  /** The framed text one call gives back to the model. */
  resultBytes: 16 * 1024,
  toolsPerServer: 64,
  listPages: 8,
  callTimeoutMs: 30_000,
  startTimeoutMs: 15_000,
  killGraceMs: 2_000,
  /** Started sessions kept for later calls. A call never shares its session: with none idle, it starts one. */
  idleSessions: 2,
} as const;

const SERVER_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** The name Codex sees: `mcp__<server>__<tool>`, a function name it accepts. */
const FUNCTION_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const noNul = (text: string) => !text.includes('\0');

const McpServerSchema = z.strictObject({
  id: z.string().regex(SERVER_ID),
  command: z.string().min(1).max(4096).refine(noNul),
  args: z.array(z.string().max(8192).refine(noNul)).max(64).default([]),
  /** Added to the stripped environment of this server only. A provider variable is refused, never passed. */
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), z.string().max(8192).refine(noNul))
    .refine(env => Object.keys(childEnv(env)).length === Object.keys(env).length)
    .default({}),
});
export type McpServerConfig = z.infer<typeof McpServerSchema>;

export const McpServersSchema = z.array(McpServerSchema).min(1).max(MCP_LIMITS.servers)
  .refine(servers => new Set(servers.map(server => server.id)).size === servers.length);

export class McpConfigError extends Error {
  constructor() {
    super(`MINO_MCP_SERVERS est invalide. Donnez un tableau JSON de ${MCP_LIMITS.servers} serveurs au plus, chacun { id, command, args?, env? } : id unique en minuscules, chiffres, _ ou - (32 au plus), sans variable COMPOSIO_*, HONCHO_* ni clé de recherche web.`);
  }
}

/** Reads the MCP servers the operator declared, then removes the variable so no child inherits it. Null when none is declared. */
export function takeMcpConfig(env: NodeJS.ProcessEnv): McpServerConfig[] | null {
  const raw = env.MINO_MCP_SERVERS?.trim();
  delete env.MINO_MCP_SERVERS;
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new McpConfigError();
  }
  const parsed = McpServersSchema.safeParse(value);
  if (!parsed.success) throw new McpConfigError();
  return parsed.data;
}

/** Cuts at a character boundary, never inside a UTF-8 sequence. */
function utf8Prefix(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

export const TRUNCATED = '[truncated]';

/** What a tool gave back, marked as untrusted external data. The whole JSON text stays within `limit` bytes. */
export function externalData(source: string, content: string, limit: number = MCP_LIMITS.resultBytes): string {
  const frame = (text: string) => JSON.stringify({ externalData: true, source, content: text });
  if (Buffer.byteLength(frame(content), 'utf8') <= limit) return frame(content);
  let budget = limit - Buffer.byteLength(frame(TRUNCATED), 'utf8');
  for (;;) {
    const framed = frame(utf8Prefix(content, budget) + TRUNCATED);
    const over = Buffer.byteLength(framed, 'utf8') - limit;
    if (over <= 0 || budget <= 0) return framed;
    budget -= over;
  }
}

/** One discovered tool, as first seen. A later listing must match it exactly before any call. */
export type McpTool = {
  /** The function name Codex sees. */
  name: string;
  serverId: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  schemaSha256: string;
  actionClass: ActionClass;
};

type Pinned = McpTool & { validate: Validator | null };

const ListedToolSchema = z.looseObject({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: z.unknown(),
  annotations: z.looseObject({ title: z.string().optional(), readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional() }).optional(),
});
const ListResultSchema = z.looseObject({ tools: z.array(z.unknown()), nextCursor: z.string().optional() });
const CallResultSchema = z.looseObject({
  content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).optional(),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
});
const MessageSchema = z.looseObject({ jsonrpc: z.literal('2.0'), id: z.union([z.number(), z.string()]).optional(), method: z.string().optional(), result: z.unknown().optional(), error: z.unknown().optional() });

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Fail-closed. A tool is a read only when the classifier says so from its name, description and title,
 * and no MCP hint says it changes anything. A name the classifier cannot read is `unknown`.
 */
export function classifyMcpTool(tool: z.infer<typeof ListedToolSchema>): ActionClass {
  const slug = tool.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const actionClass = classifyToolAction(slug, [tool.description ?? '', tool.annotations?.title ?? ''].join('\n'));
  const changes = tool.annotations?.destructiveHint === true || tool.annotations?.readOnlyHint === false;
  return changes && actionClass === 'read' ? 'unknown' : actionClass;
}

function pinOf(serverId: string, raw: unknown): Pinned | null {
  const parsed = ListedToolSchema.safeParse(raw);
  if (!parsed.success) return null;
  const tool = parsed.data;
  const schema = tool.inputSchema;
  const usable = isRecord(schema) && schema.type === 'object' && Buffer.byteLength(canonicalJson(schema), 'utf8') <= TOOL_LIMITS.schemaBytes;
  const validate = usable ? compileValidator(schema) : null;
  return {
    name: `mcp__${serverId}__${tool.name}`,
    serverId,
    toolName: tool.name,
    description: Array.from(tool.description ?? '').slice(0, TOOL_LIMITS.descriptionChars).join(''),
    inputSchema: isRecord(schema) ? schema : {},
    schemaSha256: schemaSha256(schema ?? null),
    actionClass: validate && TOOL_NAME.test(tool.name) ? classifyMcpTool(tool) : 'unknown',
    validate,
  };
}

type FailureCode = 'timeout' | 'cancelled' | 'closed' | 'exited' | 'protocol' | 'remote';

class McpError extends Error {
  constructor(readonly code: FailureCode) {
    super(code);
  }
}

type Pending = { resolve(value: unknown): void; reject(error: McpError): void };

type Session = {
  child: ChildProcess;
  pending: Map<number, Pending>;
  nextId: number;
  /** The leader process ended, or never started. */
  exited: Promise<void>;
  ended: boolean;
  stopping: Promise<void> | null;
};

export type McpClientOptions = {
  clientVersion: string;
  callTimeoutMs?: number;
  startTimeoutMs?: number;
  killGraceMs?: number;
  lineBytes?: number;
  resultBytes?: number;
};

/**
 * How one call ended. `refused`: a check stopped it before anything was sent. `unsent`: nothing was sent, for another reason.
 * `answered`: the server received it and answered. `unknown`: it was sent and no trustworthy answer came back.
 */
export type McpOutcome =
  | { kind: 'refused'; reply: ToolReply; actionClass: ActionClass }
  | { kind: 'unsent' | 'answered' | 'unknown'; reply: ToolReply };

/** Asked right before `tools/call` is written: a refusal sends nothing. */
export type McpDepart = () => Departure;

export type McpClient = {
  readonly serverId: string;
  /** Starts the server once and pins every tool it lists. */
  start(signal?: AbortSignal): Promise<readonly McpTool[]>;
  /** Tools pinned as reads at the first discovery. */
  readTools(): readonly McpTool[];
  /** Runs on a session no other call uses: stopping this call never touches another one. */
  call(toolName: string, args: unknown, signal?: AbortSignal, depart?: McpDepart): Promise<McpOutcome>;
  close(): Promise<void>;
};

const signalGroup = (pid: number, signal: NodeJS.Signals) => {
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH: nothing of the group is left.
  }
};

export function createMcpClient(config: McpServerConfig, options: McpClientOptions): McpClient {
  const callTimeoutMs = options.callTimeoutMs ?? MCP_LIMITS.callTimeoutMs;
  const startTimeoutMs = options.startTimeoutMs ?? MCP_LIMITS.startTimeoutMs;
  const killGraceMs = options.killGraceMs ?? MCP_LIMITS.killGraceMs;
  const lineBytes = options.lineBytes ?? MCP_LIMITS.lineBytes;
  const resultBytes = options.resultBytes ?? MCP_LIMITS.resultBytes;
  const sessions = new Set<Session>();
  /** Started sessions no call holds. A call takes one, or starts its own. */
  const idle: Session[] = [];
  let closed = false;
  let pins: Map<string, Pinned> | null = null;

  function failPending(session: Session, code: FailureCode): void {
    for (const pending of session.pending.values()) pending.reject(new McpError(code));
    session.pending.clear();
  }

  /**
   * Ends the whole process group: SIGTERM, then SIGKILL after the leader left or the grace ran out.
   * SIGKILL always goes to the group, even when the leader is gone: a member may ignore SIGTERM.
   */
  function terminate(session: Session): Promise<void> {
    session.stopping ??= (async () => {
      session.ended = true;
      failPending(session, 'closed');
      const pid = session.child.pid;
      if (pid !== undefined) {
        signalGroup(pid, 'SIGTERM');
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([session.exited, new Promise<void>(resolve => { timer = setTimeout(resolve, killGraceMs); })]);
        clearTimeout(timer);
        signalGroup(pid, 'SIGKILL');
        await session.exited;
      }
      session.child.stdin?.destroy();
      session.child.stdout?.destroy();
      sessions.delete(session);
      const at = idle.indexOf(session);
      if (at !== -1) idle.splice(at, 1);
    })();
    return session.stopping;
  }

  function write(session: Session, message: Record<string, unknown>): void {
    if (session.ended) return;
    session.child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  function receive(session: Session, line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      void terminate(session);
      return;
    }
    const message = MessageSchema.safeParse(value);
    if (!message.success) {
      void terminate(session);
      return;
    }
    const { id, method } = message.data;
    if (method !== undefined) {
      // A server request: Mino offers no capability, so only a ping gets an answer.
      if (id !== undefined) write(session, method === 'ping' ? { id, result: {} } : { id, error: { code: -32601, message: 'Méthode non prise en charge.' } });
      return;
    }
    if (typeof id !== 'number') return;
    const pending = session.pending.get(id);
    if (!pending) return;
    session.pending.delete(id);
    if (message.data.error !== undefined) pending.reject(new McpError('remote'));
    else pending.resolve(message.data.result);
  }

  function spawnSession(): Session {
    const child = spawn(config.command, config.args, {
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...childEnv(process.env), ...config.env },
    });
    let leaderExited = () => {};
    const session: Session = {
      child, pending: new Map(), nextId: 1, ended: false, stopping: null,
      exited: new Promise<void>(resolve => { leaderExited = resolve; }),
    };
    sessions.add(session);
    child.once('exit', () => {
      leaderExited();
      // Whatever the leader left behind in its group is ended too.
      void terminate(session);
    });
    child.once('error', () => {
      if (child.pid === undefined) leaderExited();
      void terminate(session);
    });
    child.stdin?.on('error', () => {});
    let held: Buffer[] = [];
    let heldBytes = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      let from = 0;
      for (let end = chunk.indexOf(10); end !== -1 && !session.ended; end = chunk.indexOf(10, from)) {
        const part = chunk.subarray(from, end);
        from = end + 1;
        if (heldBytes + part.length > lineBytes) {
          void terminate(session);
          return;
        }
        const line = Buffer.concat([...held, part]).toString('utf8');
        held = [];
        heldBytes = 0;
        if (line.trim()) receive(session, line);
      }
      if (session.ended) return;
      const rest = chunk.subarray(from);
      heldBytes += rest.length;
      if (heldBytes > lineBytes) {
        void terminate(session);
        return;
      }
      held.push(rest);
    });
    return session;
  }

  function request(session: Session, method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (session.ended) return reject(new McpError('exited'));
      if (signal?.aborted) return reject(new McpError('cancelled'));
      const id = session.nextId++;
      const timer = setTimeout(() => settle(new McpError('timeout')), timeoutMs);
      const onAbort = () => settle(new McpError('cancelled'));
      function settle(error: McpError | null, value?: unknown): void {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        session.pending.delete(id);
        if (error) reject(error);
        else resolve(value);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      session.pending.set(id, { resolve: value => settle(null, value), reject: error => settle(error) });
      write(session, { id, method, params });
    });
  }

  async function list(session: Session, signal?: AbortSignal): Promise<Map<string, Pinned>> {
    const tools = new Map<string, Pinned>();
    let cursor: string | undefined;
    for (let page = 0; page < MCP_LIMITS.listPages; page += 1) {
      const result = ListResultSchema.safeParse(await request(session, 'tools/list', cursor === undefined ? {} : { cursor }, startTimeoutMs, signal));
      if (!result.success) throw new McpError('protocol');
      for (const raw of result.data.tools) {
        const pin = pinOf(config.id, raw);
        if (!pin || tools.has(pin.toolName)) continue;
        if (tools.size >= MCP_LIMITS.toolsPerServer) break;
        tools.set(pin.toolName, pin);
      }
      cursor = result.data.nextCursor;
      if (cursor === undefined) break;
    }
    return tools;
  }

  /** A started session that only this caller holds until `release`. Null once the client is closed. */
  async function acquire(signal?: AbortSignal): Promise<Session | null> {
    if (closed) return null;
    const kept = idle.pop();
    if (kept) return kept;
    const fresh = spawnSession();
    try {
      await request(fresh, 'initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ezrabot', version: options.clientVersion },
      }, startTimeoutMs, signal);
      if (closed) throw new McpError('closed');
      write(fresh, { method: 'notifications/initialized' });
      return fresh;
    } catch (error) {
      await terminate(fresh);
      throw error;
    }
  }

  function release(session: Session): void {
    if (session.ended) return;
    if (closed || idle.length >= MCP_LIMITS.idleSessions) void terminate(session);
    else idle.push(session);
  }

  const refused = (text: string): ToolReply => ({ success: false, text });
  const blocked = (actionClass: ActionClass, text: string): McpOutcome => ({ kind: 'refused', reply: refused(text), actionClass });
  const closing: McpOutcome = { kind: 'unsent', reply: refused('Lecture refusée : Mino s’arrête.') };
  const failure = (error: unknown): ToolReply => {
    const code = error instanceof McpError ? error.code : 'exited';
    return refused(code === 'timeout' ? 'Lecture interrompue : le serveur MCP n’a pas répondu à temps. Il a été arrêté.'
      : code === 'cancelled' ? 'Lecture annulée avec le tour. Le serveur MCP a été arrêté.'
        : code === 'closed' ? 'Lecture refusée : Mino s’arrête.'
          : code === 'remote' ? 'Lecture refusée par le serveur MCP.'
            : 'Lecture impossible : le serveur MCP est indisponible.');
  };

  async function call(toolName: string, args: unknown, signal?: AbortSignal, depart?: McpDepart): Promise<McpOutcome> {
    if (closed) return closing;
    const pin = pins?.get(toolName);
    if (!pin || pin.actionClass !== 'read' || !pin.validate) return blocked(pin?.actionClass ?? 'unknown', 'Lecture refusée : cet outil MCP n’est pas une lecture vérifiée.');
    const invalid = pin.validate(args);
    if (invalid !== null) return blocked(pin.actionClass, `Lecture refusée : arguments invalides (${invalid}). Rien n’a été envoyé.`);
    let session: Session | null = null;
    let sent = false;
    try {
      session = await acquire(signal);
      if (!session) return closing;
      const now = (await list(session, signal)).get(toolName);
      if (closed) return closing;
      if (!now || now.actionClass !== 'read' || now.schemaSha256 !== pin.schemaSha256) {
        return blocked(now?.actionClass ?? 'unknown', 'Lecture refusée : le serveur MCP décrit maintenant cet outil autrement. Rien n’a été envoyé.');
      }
      const departure = depart?.() ?? { ok: true };
      if (!departure.ok) return blocked('read', `Lecture refusée : ${departure.reason}`);
      sent = true;
      const raw = await request(session, 'tools/call', { name: toolName, arguments: args }, callTimeoutMs, signal);
      if (closed) return { kind: 'answered', reply: closing.reply };
      const result = CallResultSchema.safeParse(raw);
      if (!result.success) return { kind: 'answered', reply: refused('Lecture impossible : le serveur MCP a donné une réponse illisible.') };
      const parts = (result.data.content ?? []).map(item => (item.type === 'text' && item.text !== undefined ? item.text : `[contenu ${item.type} omis]`));
      const text = parts.length ? parts.join('\n') : result.data.structuredContent === undefined ? '' : canonicalJson(result.data.structuredContent);
      return { kind: 'answered', reply: { success: result.data.isError !== true, text: externalData(`mcp:${config.id}/${toolName}`, text, resultBytes) } };
    } catch (error) {
      const remote = error instanceof McpError && error.code === 'remote';
      // A session that may still run something is never reused: it goes with its whole group, and only it.
      if (session && !remote) await terminate(session);
      return { kind: !sent ? 'unsent' : remote ? 'answered' : 'unknown', reply: failure(error) };
    } finally {
      if (session) release(session);
    }
  }

  return {
    serverId: config.id,
    async start(signal) {
      if (pins) return [...pins.values()];
      const session = await acquire(signal);
      if (!session) throw new McpError('closed');
      try {
        const tools = await list(session, signal);
        if (closed) throw new McpError('closed');
        pins ??= tools;
        return [...pins.values()];
      } catch (error) {
        await terminate(session);
        throw error;
      } finally {
        release(session);
      }
    },
    readTools() {
      return pins ? [...pins.values()].filter(pin => pin.actionClass === 'read' && pin.validate !== null) : [];
    },
    call,
    async close() {
      closed = true;
      await Promise.all([...sessions].map(terminate));
    },
  };
}

export type McpHub = {
  /** Starts every server. A server that fails gives no tool; the others still do. */
  start(): Promise<{ serverId: string; tools: number; reads: number; ok: boolean }[]>;
  /** Read tools a chat turn may call, each under a unique function name. */
  tools(): readonly McpTool[];
  call(name: string, args: unknown, signal?: AbortSignal, depart?: McpDepart): Promise<McpOutcome>;
  close(): Promise<void>;
};

export function createMcpHub(configs: readonly McpServerConfig[], options: McpClientOptions): McpHub {
  const clients = configs.map(config => createMcpClient(config, options));
  /** Function names given to more than one tool are dropped, all of them. */
  const exposed = (): Map<string, { tool: McpTool; client: McpClient }> => {
    const named = new Map<string, { tool: McpTool; client: McpClient }[]>();
    for (const client of clients) {
      for (const tool of client.readTools()) {
        if (!FUNCTION_NAME.test(tool.name)) continue;
        named.set(tool.name, [...(named.get(tool.name) ?? []), { tool, client }]);
      }
    }
    return new Map([...named].flatMap(([name, found]) => (found.length === 1 && found[0] ? [[name, found[0]] as const] : [])));
  };
  return {
    async start() {
      return Promise.all(clients.map(async client => {
        try {
          const tools = await client.start();
          return { serverId: client.serverId, tools: tools.length, reads: client.readTools().length, ok: true };
        } catch {
          return { serverId: client.serverId, tools: 0, reads: 0, ok: false };
        }
      }));
    },
    tools() {
      return [...exposed().values()].map(({ tool }) => tool);
    },
    async call(name, args, signal, depart) {
      const found = exposed().get(name);
      if (!found) return { kind: 'refused', reply: { success: false, text: 'Lecture refusée : cet outil MCP n’est pas proposé.' }, actionClass: 'unknown' };
      return found.client.call(found.tool.toolName, args, signal, depart);
    },
    async close() {
      await Promise.all(clients.map(client => client.close()));
    },
  };
}
