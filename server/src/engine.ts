import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type { BotChoice, CatalogModel, EngineKind, EngineStatus, RunStage } from './protocol.js';
import type { BilledRequest } from './usage-ledger.js';
import { STANDARD_SPEED } from './protocol.js';
import type { ComposedTurn } from './context.js';
import type { Departure } from './admission.js';
import { childEnv } from './child-env.js';
import { turnClock, type TurnLimits } from './turn-limits.js';
import { McpServersEnabled, mcpMaskArgs, requireMasked } from './codex-mcp.js';
import { census, reap, type Census, type Liveness } from './process-tree.js';
import type { ToolImage } from './tool-image.js';
import {
  ENGINE_ERRORS,
  engineFailure,
  parseEngineReply,
  resolveChoice,
  type EngineErrorCode,
  type EngineOutcome,
  type UsageObservation,
} from './domain.js';

export const DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'browser_use_external', 'in_app_browser',
  'computer_use', 'view_image', 'multi_agent', 'code_mode_host', 'skill_search', 'memories', 'hooks',
  'image_generation', 'goals', 'tool_suggest',
] as const;

export const CODEX_CONFIG_ARGS = [
  '-c', 'mcp_servers={}',
  '-c', 'web_search="disabled"',
  '-c', 'skills.include_instructions=false',
  '-c', 'skills.bundled.enabled=false',
  '-c', 'project_doc_max_bytes=0',
  '-c', 'skills.max_context_tokens=1',
] as const;

const ALLOWED_ITEMS = new Set(['userMessage', 'agentMessage', 'reasoning', 'contextCompaction']);

export type EngineOptions = {
  command: string;
  args?: readonly string[];
  workDir: string;
  clientVersion: string;
  turnTimeoutMs?: number;
  requestTimeoutMs?: number;
  interruptGraceMs?: number;
  /** Lets this instance register server-owned tools on a thread. Codex needs its experimental API for that, so only this instance turns it on. */
  dynamicTools?: true;
  procRoot?: string;
};

export type ToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };
/**
 * `seesImages`: the model of this turn sees an image returned by a tool. Its engine sets it for the resolved model, and leaves it
 * out for a model it does not know and in a mission. A tool that returns an image asks it before it does anything, and answers `BLIND_MODEL` without it.
 */
export type ToolCall = { callId: string; tool: string; arguments: unknown; seesImages?: true };
/**
 * What a tool answers to the model. An image goes with a success only: Claude Code documents that it keeps just the text of an error.
 * The image goes to the model of the turn and nowhere else.
 */
export type ToolReply = ({ success: true; text: string; image?: ToolImage } | { success: false; text: string; image?: never })
  & { laterRoundsWithheld?: true; replyUnderCurrentRights?: () => ToolReply };

const BLIND = 'dans ce tour, le Bot ne voit pas les images rendues par un outil';
/** The refusal of a tool that shows an image, before it does anything. */
export const BLIND_MODEL: ToolReply = { success: false, text: `Refus : ${BLIND}. Rien n’a été fait. Il faut un tour de chat avec un modèle qui les voit.` };

/** The reply the model gets. An image its model does not see is refused in words, never dropped in silence. */
export function shownReply(reply: ToolReply, seesImages: boolean): ToolReply {
  if (!reply.image || seesImages) return reply;
  return { success: false, text: `${reply.text}\n\nImage non transmise : ${BLIND}. Ne décris pas son contenu.` };
}

/**
 * The only tools a turn may call. A call comes back to the server, which answers; nothing runs inside Codex.
 * `signal` aborts when the turn stops, so a read still running is cut short with it.
 */
export type TurnTools = {
  specs: readonly ToolSpec[];
  call(call: ToolCall, signal: AbortSignal): Promise<ToolReply>;
  /** What these tools are, for an engine that groups them under a description. Absent, they are the service tools. */
  about?: string;
  /** The turn's own limits. Absent, the engine keeps its shared ones. */
  limits?: TurnLimits;
  /** Told once that the engine has returned. A server that stops tells nothing. */
  ended?(): void;
};

const SERVICE_TOOLS_ABOUT = 'Outils de service d’EzraBot : les lectures autorisées répondent dans ce tour, toute autre action attend une confirmation sur le PC.';

export type RunInput = {
  turn: ComposedTurn;
  /** Absent or empty: the turn has no tool and every request from Codex is refused, as before. */
  tools?: TurnTools;
  choice: BotChoice;
  signal: AbortSignal;
  onStage: (stage: RunStage) => void;
  /** Called once the thread exists and before the turn starts, so usage can always find its attempt. */
  onThread: (threadId: string) => void;
  onTurn: (turnId: string) => void;
  /**
   * The one-use permit of this call. The engine takes it in the same tick as the request that starts the turn:
   * a refusal is the call's outcome and nothing is sent.
   */
  depart: () => Departure;
  /**
   * The permit of each further request of a turn on a provider's API, after a tool round: `round` counts from 1.
   * Each request reserves its own slot on the provider's budget. A refusal ends the turn and the request is not sent.
   * Absent, an API turn sends its first request only.
   */
  continueTurn?: (round: number) => Departure;
  /** Agent text received so far for one item of this thread and turn. The completed item replaces what the fragments built. */
  onText?: (text: AgentText) => void;
  /** The engine frozen for this call. A router runs it there or refuses it; it never picks another. */
  engine?: EngineKind;
  /** Each request a provider accepted and may bill, with the token counts it reported. */
  onBilled?: (request: BilledRequest) => void;
};

export type AgentText = { threadId: string; turnId: string; itemId: string; text: string; final: boolean };

export type Engine = {
  status(): EngineStatus;
  catalog(): Promise<EngineStatus>;
  /** Asks the provider again for its models, past any cache. Only the engines that read a model list have it. */
  refreshCatalog?(): Promise<EngineStatus>;
  /** Adopts a fresh catalog already read by another router for the same provider, without a second network call. */
  syncCatalog?(status: EngineStatus): void;
  run(input: RunInput): Promise<EngineOutcome>;
  /**
   * Usage notifications for any thread on the connection, including ones that arrive after a turn ended.
   * For an accepted start, buffered usage is reported after `onTurn`.
   * If the start fails before acceptance, buffered usage is still reported without an accepted turn identity.
   */
  onUsage(listener: (observation: UsageObservation) => void): () => void;
  close(): Promise<void>;
};

const EnvelopeSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

const ConfigReadSchema = z.object({
  config: z.object({
    features: z.record(z.string(), z.unknown()).nullish(),
    mcp_servers: z.record(z.string(), z.unknown()).nullish(),
    web_search: z.unknown().optional(),
    skills: z.object({ include_instructions: z.literal(false), max_context_tokens: z.literal(1), bundled: z.object({ enabled: z.literal(false) }) }),
    project_doc_max_bytes: z.literal(0),
  }),
});

const AccountSchema = z.object({ account: z.object({ type: z.string() }).nullable() });

const ModelListSchema = z.object({
  data: z.array(z.object({
    id: z.string(),
    displayName: z.string(),
    hidden: z.boolean(),
    isDefault: z.boolean(),
    supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
    defaultReasoningEffort: z.string(),
    serviceTiers: z.array(z.object({ id: z.string(), name: z.string(), description: z.string() })).default([]),
    /** Absent from an older Codex: the model then counts as blind. */
    inputModalities: z.array(z.string()).default([]),
  })),
  nextCursor: z.string().nullable().optional(),
});

const tokenCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const TokenBreakdownSchema = z.object({
  inputTokens: tokenCount,
  cachedInputTokens: tokenCount,
  cacheWriteInputTokens: tokenCount.default(0),
  outputTokens: tokenCount,
  reasoningOutputTokens: tokenCount,
  totalTokens: tokenCount,
}).transform(b => ({
  input: b.inputTokens, cachedInput: b.cachedInputTokens, cacheWriteInput: b.cacheWriteInputTokens,
  output: b.outputTokens, reasoningOutput: b.reasoningOutputTokens, total: b.totalTokens,
}));
const TokenUsageUpdatedSchema = z.object({
  threadId: z.string(),
  turnId: z.string(),
  tokenUsage: z.object({ last: TokenBreakdownSchema, total: TokenBreakdownSchema, modelContextWindow: tokenCount.nullable().optional() }),
}).transform((n): UsageObservation => ({
  threadId: n.threadId,
  turnId: n.turnId,
  usage: { last: n.tokenUsage.last, total: n.tokenUsage.total, modelContextWindow: n.tokenUsage.modelContextWindow ?? null },
}));

export const NonBlankCodexIdSchema = z.string().regex(/\S/);
const ThreadStartSchema = z.object({ thread: z.object({ id: NonBlankCodexIdSchema }), model: z.unknown().optional() });
export const TurnStartReplySchema = z.object({ turn: z.object({ id: NonBlankCodexIdSchema }) });
const ThreadScopedSchema = z.object({ threadId: z.string() });
const TurnScopedSchema = z.object({ turnId: NonBlankCodexIdSchema });
const namedTurn = (params: unknown): string | null => {
  const scoped = TurnScopedSchema.safeParse(params);
  return scoped.success ? scoped.data.turnId : null;
};
export const namesOtherTurn = (params: unknown, turnId: string | null): boolean => {
  const named = namedTurn(params);
  return named !== null && named !== turnId;
};
const ItemEventSchema = z.object({ threadId: z.string(), turnId: z.string(), item: z.object({
  type: z.string(), id: z.string().optional(), text: z.string().optional(), tool: z.string().optional(), namespace: z.string().nullish(),
}) });
export const TOOL_CALL = 'item/tool/call';
export const DYNAMIC_TOOL_ITEM = 'dynamicToolCall';
export const SERVICE_TOOL_NAMESPACE = 'ezrabot_services';
export const ToolCallSchema = z.object({
  threadId: z.string(), turnId: z.string(), callId: z.string().min(1).max(200), namespace: z.string().nullish(), tool: z.string(), arguments: z.unknown(),
});
/** Keeps Codex from wrapping the service tools in code mode: the model calls them directly. */
export const SERVICE_TOOL_CONFIG_ARGS = ['-c', `features.code_mode={enabled=false,direct_only_tool_namespaces=["${SERVICE_TOOL_NAMESPACE}"]}`] as const;
/** The `dynamicTools` of `thread/start`: one namespace that holds the turn's tools. */
export function serviceNamespace(description: string, specs: readonly ToolSpec[]): unknown[] {
  return [{ type: 'namespace', name: SERVICE_TOOL_NAMESPACE, description, tools: specs.map(spec => ({ type: 'function', name: spec.name, description: spec.description, inputSchema: spec.inputSchema })) }];
}
const AgentDeltaSchema = z.object({ threadId: z.string(), turnId: z.string(), itemId: z.string(), delta: z.string() });
const AGENT_DELTA = 'item/agentMessage/delta';
const ErrorEventSchema = z.object({ threadId: z.string(), willRetry: z.boolean(), error: z.object({ codexErrorInfo: z.unknown().optional() }) });
export const EndedTurnStatusSchema = z.enum(['completed', 'interrupted', 'failed']);
const TurnCompletedSchema = z.object({
  threadId: z.string(),
  turn: z.object({
    id: NonBlankCodexIdSchema,
    status: EndedTurnStatusSchema,
    error: z.object({ codexErrorInfo: z.unknown().optional() }).nullable().optional(),
  }),
});
const EndedTurnSchema = z.object({ turn: z.object({ id: NonBlankCodexIdSchema }) });
export const endedTurn = (params: unknown): string | null => {
  const ended = EndedTurnSchema.safeParse(params);
  return ended.success ? ended.data.turn.id : null;
};

/** The answer to `item/tool/call`. Codex puts both items in the output of that call, the image as a data URL. */
export const toolAnswer = ({ text, image, success }: ToolReply) => ({
  contentItems: [{ type: 'inputText', text }, ...(image ? [{ type: 'inputImage', imageUrl: `data:${image.mediaType};base64,${image.data}` }] : [])],
  success,
});

class RpcError extends Error {}
class StartFailure extends Error {
  constructor(readonly code: EngineErrorCode) {
    super(ENGINE_ERRORS[code]);
  }
}

/** A request Codex sent to Mino. It gets exactly one answer, whoever asks to send it and however often. */
type ServerRequest = { method: string; params: unknown; refuse(): void; respond(result: unknown): void };

type Listener = {
  notification: (method: string, params: unknown) => void;
  serverRequest: (request: ServerRequest) => void;
  exit: () => void;
};

class Connection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private seq = 0;
  alive = true;
  listener: Listener | null = null;
  readonly spawned: Promise<void>;
  readonly exited: Promise<void>;
  /** Codex itself ended. Its stdio can stay open longer: a process it started may still hold them. */
  private readonly stopped: Promise<void>;
  private readonly procRoot: string;
  private ending: Promise<Liveness> | null = null;

  constructor(options: EngineOptions, private readonly observe: (method: string, params: unknown) => void, masked: readonly string[]) {
    this.procRoot = options.procRoot ?? '/proc';
    const args = [
      ...(options.args ?? []),
      'app-server', '--listen', 'stdio://',
      ...DISABLED_FEATURES.flatMap(feature => ['--disable', feature]),
      ...CODEX_CONFIG_ARGS,
      ...mcpMaskArgs(masked),
      ...(options.dynamicTools ? SERVICE_TOOL_CONFIG_ARGS : []),
    ];
    this.child = spawn(options.command, args, { cwd: options.workDir, stdio: ['pipe', 'pipe', 'pipe'], env: childEnv(process.env) });
    this.child.stderr.resume();
    this.child.stdin.on('error', () => {});
    this.spawned = new Promise((resolve, reject) => {
      this.child.once('spawn', () => resolve());
      this.child.once('error', error => {
        const code = 'code' in error ? error.code : undefined;
        reject(new StartFailure(code === 'ENOENT' || code === 'EACCES' ? 'codex_missing' : 'codex_start_failed'));
      });
    });
    this.spawned.catch(() => {});
    this.stopped = new Promise(resolve => {
      this.child.once('exit', () => resolve());
      this.child.once('close', () => resolve());
    });
    this.exited = new Promise(resolve => {
      this.child.once('close', () => {
        this.alive = false;
        for (const waiter of this.pending.values()) {
          clearTimeout(waiter.timer);
          waiter.reject(new RpcError('closed'));
        }
        this.pending.clear();
        this.listener?.exit();
        resolve();
      });
    });
    createInterface({ input: this.child.stdout }).on('line', line => this.receive(line));
  }

  private send(value: unknown): void {
    if (this.alive) this.child.stdin.write(JSON.stringify(value) + '\n');
  }

  private receive(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = EnvelopeSchema.safeParse(raw);
    if (!parsed.success) return;
    const message = parsed.data;
    if (message.id !== undefined && message.method !== undefined) {
      const id = message.id;
      let answered = false;
      const answerOnce = (body: { result: unknown } | { error: { code: number; message: string } }) => {
        if (answered) return;
        answered = true;
        this.send({ id, ...body });
      };
      const request: ServerRequest = {
        method: message.method,
        params: message.params,
        refuse: () => answerOnce({ error: { code: -32000, message: 'Mino refuse toute action, tout outil et toute autorisation.' } }),
        respond: result => answerOnce({ result }),
      };
      if (this.listener) this.listener.serverRequest(request);
      else request.refuse();
      return;
    }
    if (message.id !== undefined) {
      const waiter = typeof message.id === 'number' ? this.pending.get(message.id) : undefined;
      if (!waiter || typeof message.id !== 'number') return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error !== undefined) waiter.reject(new RpcError('refused'));
      else waiter.resolve(message.result);
      return;
    }
    if (message.method !== undefined) {
      this.observe(message.method, message.params);
      this.listener?.notification(message.method, message.params);
    }
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (!this.alive) return Promise.reject(new RpcError('closed'));
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError('timeout'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params });
  }

  /** Set once `kill` started: settles when Codex and every process seen under it ended. */
  get closing(): Promise<Liveness> | null {
    return this.ending;
  }

  /** Ends Codex and every process it started. `gone` only when each process seen under it is confirmed ended. */
  kill(): Promise<Liveness> {
    this.ending ??= this.end();
    return this.ending;
  }

  private async end(): Promise<Liveness> {
    if (!this.alive) return 'unknown';
    const seen: Census = this.child.pid === undefined ? { kind: 'seen', procs: [] } : census(this.child.pid, this.procRoot);
    this.child.stdin.end();
    this.child.kill('SIGTERM');
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 2000);
    const { verdict } = await reap([seen], this.procRoot);
    await this.stopped;
    // A process Codex started can hold its stdio open; closing our ends lets `close` fire now.
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    await this.exited;
    clearTimeout(timer);
    return verdict;
  }
}

function turnErrorCode(info: unknown): EngineErrorCode {
  if (typeof info === 'string') {
    switch (info) {
      case 'usageLimitExceeded':
      case 'sessionBudgetExceeded':
        return 'usage_limit';
      case 'unauthorized':
        return 'unauthorized';
      case 'modelNotFound':
        return 'model_not_found';
      case 'rateLimitExceeded':
      case 'serverOverloaded':
      case 'policyCapacityUnavailable':
      case 'internalServerError':
        return 'overloaded';
      case 'contextWindowExceeded':
        return 'too_long';
      default:
        return 'turn_failed';
    }
  }
  if (info !== null && typeof info === 'object') {
    if ('httpConnectionFailed' in info || 'responseStreamConnectionFailed' in info || 'responseStreamDisconnected' in info) {
      return 'connection_failed';
    }
  }
  return 'turn_failed';
}

function checkConfig(value: unknown): boolean {
  const parsed = ConfigReadSchema.safeParse(value);
  if (!parsed.success) return false;
  const { features, mcp_servers: servers, web_search: webSearch } = parsed.data.config;
  const featuresOff = DISABLED_FEATURES.every(feature => features?.[feature] === false);
  const mcpOff = Object.values(servers ?? {}).every(server =>
    server !== null && typeof server === 'object' && 'enabled' in server && server.enabled === false);
  return featuresOff && mcpOff && webSearch === 'disabled';
}

/** `sighted`: the models Codex lists with images among their inputs. */
type Ready = { connection: Connection; models: CatalogModel[]; sighted: ReadonlySet<string> };

export function createCodexEngine(options: EngineOptions): Engine {
  const requestTimeout = options.requestTimeoutMs ?? 30_000;
  const turnTimeout = options.turnTimeoutMs ?? 5 * 60_000;
  const interruptGrace = options.interruptGraceMs ?? 5_000;
  let status: EngineStatus = { state: 'starting' };
  let connection: Connection | null = null;
  let opening: Connection | null = null;
  let lifetime = new AbortController();
  let closing: Promise<void> | null = null;
  let starting: Promise<Ready> | null = null;
  let models: CatalogModel[] = [];
  let sighted: ReadonlySet<string> = new Set();
  let active = false;
  let masked: readonly string[] = [];
  const usageListeners = new Set<(observation: UsageObservation) => void>();
  /**
   * Usage received while a `turn/start` waits for its answer. One read can carry that answer and the usage after it,
   * and that usage gets here before the continuation that reports the turn. A store that saw another turn's usage first
   * refuses the real counters. The continuation releases the usage itself: a later microtask would race the caller of `run`.
   */
  let heldUsage: UsageObservation[] | null = null;
  const reportUsage = (observation: UsageObservation) => {
    for (const listener of usageListeners) listener(observation);
  };
  /** Holds usage back until the returned function runs. It reports what this hold kept, in arrival order, and leaves a later call's hold in place. */
  const holdUsage = (): (() => void) => {
    const held: UsageObservation[] = [];
    heldUsage = held;
    return () => {
      if (heldUsage === held) heldUsage = null;
      held.forEach(reportUsage);
    };
  };
  const observe = (method: string, params: unknown) => {
    if (method !== 'thread/tokenUsage/updated') return;
    const parsed = TokenUsageUpdatedSchema.safeParse(params);
    if (!parsed.success) return;
    if (heldUsage) heldUsage.push(parsed.data);
    else reportUsage(parsed.data);
  };

  async function start(signal: AbortSignal): Promise<Ready> {
    try {
      return await open();
    } catch (error) {
      if (!(error instanceof McpServersEnabled)) throw error;
      masked = error.names;
    }
    if (signal.aborted) throw new StartFailure('codex_start_failed');
    try {
      return await open();
    } catch (error) {
      throw error instanceof McpServersEnabled ? new StartFailure('unsafe_config') : error;
    }
  }

  async function open(): Promise<Ready> {
    const conn = new Connection(options, observe, masked);
    opening = conn;
    try {
      await conn.spawned;
      await conn.request('initialize', {
        clientInfo: { name: 'mino', title: 'Mino', version: options.clientVersion },
        capabilities: { experimentalApi: options.dynamicTools === true },
      }, requestTimeout);
      conn.notify('initialized', {});
      const config = await conn.request('config/read', { includeLayers: false }, requestTimeout);
      requireMasked(config, masked);
      if (!checkConfig(config)) throw new StartFailure('unsafe_config');
      const account = AccountSchema.safeParse(await conn.request('account/read', { refreshToken: false }, requestTimeout));
      if (!account.success || account.data.account?.type !== 'chatgpt') throw new StartFailure('not_chatgpt');
      const listed: CatalogModel[] = [];
      const seeing = new Set<string>();
      let cursor: string | null = null;
      for (let page = 0; page < 10; page += 1) {
        const parsed = ModelListSchema.safeParse(await conn.request('model/list', { limit: 100, cursor }, requestTimeout));
        if (!parsed.success) throw new StartFailure('codex_start_failed');
        for (const model of parsed.data.data) {
          if (model.hidden) continue;
          if (model.inputModalities.includes('image')) seeing.add(model.id);
          listed.push({
            id: model.id,
            displayName: model.displayName,
            isDefault: model.isDefault,
            efforts: model.supportedReasoningEfforts.map(effort => effort.reasoningEffort),
            defaultEffort: model.defaultReasoningEffort,
            speeds: model.serviceTiers.filter(tier => tier.id !== STANDARD_SPEED),
          });
        }
        cursor = parsed.data.nextCursor ?? null;
        if (!cursor) break;
      }
      return { connection: conn, models: listed, sighted: seeing };
    } catch (error) {
      const left = await conn.kill();
      if (error instanceof McpServersEnabled && left !== 'gone') throw new StartFailure('unsafe_config');
      if (error instanceof StartFailure || error instanceof McpServersEnabled) throw error;
      throw new StartFailure('codex_start_failed');
    }
  }

  async function ensure(): Promise<{ ok: true; connection: Connection } | { ok: false; code: EngineErrorCode }> {
    const { signal } = lifetime;
    if (connection?.closing) await connection.closing;
    if (signal.aborted) return { ok: false, code: 'codex_start_failed' };
    if (connection?.alive) return { ok: true, connection };
    starting ??= start(signal);
    try {
      const ready = await starting;
      if (signal.aborted) throw new StartFailure('codex_start_failed');
      connection = ready.connection;
      models = ready.models;
      sighted = ready.sighted;
      status = { state: 'ready', account: 'chatgpt', models };
      return { ok: true, connection };
    } catch (error) {
      const code = error instanceof StartFailure ? error.code : 'codex_start_failed';
      status = { state: 'unavailable', message: ENGINE_ERRORS[code] };
      return { ok: false, code };
    } finally {
      starting = null;
      opening = null;
    }
  }

  async function shut(): Promise<void> {
    lifetime.abort();
    await (opening ?? connection)?.kill();
    await starting?.catch(() => {});
    connection = null;
  }

  async function run(input: RunInput): Promise<EngineOutcome> {
    if (active) throw new Error('Le moteur ne traite qu’un appel à la fois.');
    active = true;
    try {
      return await runTurn(input);
    } finally {
      active = false;
    }
  }

  async function runTurn({ turn, choice, signal, onStage, onThread, onTurn, onText, depart, tools: offered }: RunInput): Promise<EngineOutcome> {
    const tools = offered?.specs.length ? offered : null;
    if (tools && !options.dynamicTools) return engineFailure('rpc_refused', 'Ce moteur n’accepte aucun outil de service. Mino n’a pas lancé l’appel.');
    const toolNames = new Set(tools?.specs.map(spec => spec.name));
    const ready = await ensure();
    if (!ready.ok) return engineFailure(ready.code);
    if (signal.aborted) return { kind: 'cancelled' };
    const resolution = resolveChoice(models, choice);
    if (!resolution.ok) return engineFailure('choice_unavailable', resolution.message);
    const used = resolution.choice;
    const seesImages = sighted.has(used.model);
    const conn = ready.connection;
    const release = (id: string) => void conn.request('thread/unsubscribe', { threadId: id }, requestTimeout).catch(() => {});
    let threadId: string | undefined;
    try {
      const started = ThreadStartSchema.safeParse(await conn.request('thread/start', {
        model: used.model,
        cwd: options.workDir,
        sandbox: 'read-only',
        approvalPolicy: 'untrusted',
        ephemeral: true,
        baseInstructions: turn.baseInstructions,
        config: { mcp_servers: {}, web_search: 'disabled' },
        ...(tools ? { dynamicTools: serviceNamespace(tools.about ?? SERVICE_TOOLS_ABOUT, tools.specs) } : {}),
      }, requestTimeout));
      if (!started.success) return engineFailure('rpc_refused');
      threadId = started.data.thread.id;
      if (typeof started.data.model !== 'string') throw new RpcError('invalid model');
      if (started.data.model !== used.model) {
        release(threadId);
        return engineFailure('rpc_refused', 'Codex a annoncé un autre modèle que celui choisi. Mino a arrêté l’appel.');
      }
      onThread(threadId);
    } catch {
      if (threadId !== undefined) release(threadId);
      return engineFailure(conn.alive ? 'rpc_refused' : 'engine_exited');
    }

    return new Promise<EngineOutcome>(resolve => {
      let settled = false;
      let turnId: string | null = null;
      let finalText: string | null = null;
      let lastErrorCode: EngineErrorCode | null = null;
      let aborting: EngineOutcome | null = null;
      let graceTimer: NodeJS.Timeout | null = null;
      const received = new Map<string, string>();
      const early: (() => void)[] = [];
      const afterTurnStart = (apply: () => void) => {
        if (turnId === null) early.push(apply);
        else apply();
      };
      let resolveTurnKnownOrSettled = () => {};
      const turnKnownOrSettled = new Promise<void>(resolve => { resolveTurnKnownOrSettled = resolve; });
      const toolCalls = new AbortController();
      const accept = (delta: z.infer<typeof AgentDeltaSchema>) => {
        if (delta.turnId !== turnId) return;
        const text = (received.get(delta.itemId) ?? '') + delta.delta;
        received.set(delta.itemId, text);
        onText?.({ threadId, turnId: delta.turnId, itemId: delta.itemId, text, final: false });
      };
      let earlyEventsReplayed = false;
      const knowTurn = (id: string) => {
        turnId = id;
        resolveTurnKnownOrSettled();
        for (const pending of early.splice(0)) {
          if (settled) return;
          pending();
        }
        earlyEventsReplayed = true;
      };

      const acceptItem = (method: string, event: z.infer<typeof ItemEventSchema>) => {
        if (aborting || namesOtherTurn(event, turnId)) return;
        const { type, text, id: itemId } = event.item;
        const ownToolCall = type === DYNAMIC_TOOL_ITEM && event.item.tool !== undefined && toolNames.has(event.item.tool) && event.item.namespace === SERVICE_TOOL_NAMESPACE;
        if (!ALLOWED_ITEMS.has(type) && !ownToolCall) {
          stop(engineFailure('tool_blocked'));
          return;
        }
        if (event.turnId !== turnId) return;
        if (method === 'item/started' && type === 'reasoning') onStage('thinking');
        if (method === 'item/started' && type === 'agentMessage') onStage('writing');
        if (method === 'item/completed' && type === 'agentMessage' && text !== undefined) {
          finalText = text;
          if (itemId !== undefined) {
            received.set(itemId, text);
            onText?.({ threadId, turnId: event.turnId, itemId, text, final: true });
          }
        }
      };

      const end = (completed: z.infer<typeof TurnCompletedSchema>['turn']) => {
        if (aborting) {
          finish(aborting);
          return;
        }
        if (completed.status === 'completed') {
          const reply = finalText === null ? null : parseEngineReply(finalText);
          finish(reply ? { kind: 'succeeded', reply, used, threadId, turnId: completed.id } : engineFailure('invalid_output'));
        } else if (completed.status === 'interrupted') {
          finish(signal.aborted ? { kind: 'cancelled' } : engineFailure('turn_failed'));
        } else {
          const info = completed.error?.codexErrorInfo;
          finish(engineFailure(info === undefined || info === null ? lastErrorCode ?? 'turn_failed' : turnErrorCode(info)));
        }
      };

      const finish = (outcome: EngineOutcome) => {
        if (settled) return;
        settled = true;
        stopClock();
        if (graceTimer) clearTimeout(graceTimer);
        signal.removeEventListener('abort', onAbort);
        toolCalls.abort();
        conn.listener = null;
        resolveTurnKnownOrSettled();
        const closing = conn.closing;
        resolve(closing ? closing.then(() => outcome) : outcome);
      };
      let interrupted = false;
      const interrupt = () => {
        if (!earlyEventsReplayed || settled || interrupted) return;
        interrupted = true;
        conn.request('turn/interrupt', { threadId, turnId }, requestTimeout).catch(() => {});
      };
      const stop = (outcome: EngineOutcome) => {
        if (aborting || settled) return;
        aborting = outcome;
        toolCalls.abort();
        interrupt();
        graceTimer = setTimeout(() => {
          void conn.kill();
          finish(outcome);
        }, interruptGrace);
      };
      const onAbort = () => stop({ kind: 'cancelled' });
      const stopClock = turnClock(turnTimeout, tools?.limits, () => stop(engineFailure('timeout')));

      const refuse = (request: ServerRequest) => {
        request.refuse();
        afterTurnStart(() => stop(engineFailure('request_refused')));
      };
      const answerToolCall = async (request: ServerRequest, call: z.infer<typeof ToolCallSchema>, offer: TurnTools) => {
        afterTurnStart(() => {
          if (call.turnId !== turnId) refuse(request);
        });
        await turnKnownOrSettled;
        if (settled || aborting || call.turnId !== turnId) return request.refuse();
        const asked: ToolCall = { callId: call.callId, tool: call.tool, arguments: call.arguments, ...(seesImages ? { seesImages } : {}) };
        const reply = await offer.call(asked, toolCalls.signal)
          .catch((): ToolReply => ({ success: false, text: 'Action refusée : le service est indisponible. Rien n’a été enregistré.' }));
        // The turn may have stopped while the tool ran: its answer, and its image, go nowhere.
        if (settled || aborting) return refuse(request);
        request.respond(toolAnswer(shownReply(reply, seesImages)));
      };

      const handle = (method: string, params: unknown) => {
        if (method === AGENT_DELTA) {
          const delta = AgentDeltaSchema.safeParse(params);
          if (delta.success && !aborting) accept(delta.data);
          return;
        }
        if (method === 'model/rerouted') {
          if (!namesOtherTurn(params, turnId)) stop(engineFailure('rpc_refused', 'Codex a voulu changer de modèle pendant l’appel. Mino l’a arrêté.'));
          return;
        }
        if (method === 'item/started' || method === 'item/completed') {
          const event = ItemEventSchema.safeParse(params);
          if (event.success) acceptItem(method, event.data);
          return;
        }
        if (method === 'error') {
          const event = ErrorEventSchema.safeParse(params);
          if (event.success && !event.data.willRetry && !namesOtherTurn(params, turnId)) lastErrorCode = turnErrorCode(event.data.error.codexErrorInfo);
          return;
        }
        if (method === 'turn/completed') {
          const named = endedTurn(params);
          if (named !== null && named !== turnId) return;
          const event = TurnCompletedSchema.safeParse(params);
          if (event.success) end(event.data.turn);
          else stop(engineFailure('invalid_output'));
        }
      };

      conn.listener = {
        serverRequest: request => {
          const call = tools && request.method === TOOL_CALL ? ToolCallSchema.safeParse(request.params) : null;
          if (!tools || !call?.success || call.data.threadId !== threadId || call.data.namespace !== SERVICE_TOOL_NAMESPACE || !toolNames.has(call.data.tool) || aborting || settled) {
            return refuse(request);
          }
          void answerToolCall(request, call.data, tools);
        },
        exit: () => finish(aborting ?? engineFailure('engine_exited')),
        notification: (method, params) => {
          const scoped = ThreadScopedSchema.safeParse(params);
          if (!scoped.success || scoped.data.threadId !== threadId) return;
          afterTurnStart(() => handle(method, params));
        },
      };
      signal.addEventListener('abort', onAbort);

      const departure = depart();
      if (!departure.ok) {
        finish(engineFailure('admission_refused', departure.reason));
        return;
      }
      const releaseUsage = holdUsage();
      conn.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: turn.input }],
        model: used.model,
        effort: used.effort,
        serviceTierForTurn: used.speed === STANDARD_SPEED ? 'default' : used.speed,
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        approvalPolicy: 'untrusted',
        outputSchema: turn.outputSchema,
      }, requestTimeout).then(result => {
        try {
          if (settled) return;
          const parsed = TurnStartReplySchema.safeParse(result);
          if (!parsed.success) {
            void conn.kill();
            finish(engineFailure('rpc_refused'));
            return;
          }
          onTurn(parsed.data.turn.id);
          knowTurn(parsed.data.turn.id);
          if (aborting) interrupt();
        } finally {
          releaseUsage();
        }
      }, (error: unknown) => {
        if (error instanceof RpcError && error.message === 'timeout') void conn.kill();
        finish(aborting ?? engineFailure(conn.alive ? 'rpc_refused' : 'engine_exited'));
        releaseUsage();
      });
      if (signal.aborted) onAbort();
    }).finally(() => release(threadId));
  }

  return {
    status: () => status,
    async catalog() {
      const ready = await ensure();
      return ready.ok ? status : { state: 'unavailable', message: ENGINE_ERRORS[ready.code] };
    },
    run,
    onUsage(listener) {
      usageListeners.add(listener);
      return () => usageListeners.delete(listener);
    },
    close() {
      closing ??= shut().finally(() => {
        closing = null;
        lifetime = new AbortController();
      });
      return closing;
    },
  };
}
