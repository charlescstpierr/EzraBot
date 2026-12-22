import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type { CatalogModel, EngineStatus } from './protocol.js';
import { childEnv } from './child-env.js';
import { openTurnServer, TOKEN_VARIABLE, TURN_SERVER, type TurnServer } from './claude-mcp.js';
import {
  ENGINE_ERRORS,
  engineFailure,
  parseEngineReply,
  resolveChoice,
  type EngineErrorCode,
  type EngineOutcome,
  type UsageObservation,
} from './domain.js';
import type { Engine, RunInput } from './engine.js';
import { sighted } from './tool-image.js';
import { turnClock } from './turn-limits.js';

/**
 * Chat turns on the official `claude` CLI, one process per turn. No built-in tool, no settings file, no slash command
 * and no saved session. `--bare` is never used: it ignores the OAuth sign-in. `--strict-mcp-config` drops every MCP server
 * of the user. A turn offered tools adds only its own server (`--mcp-config`, see `claude-mcp.ts`) and allows only its tools.
 */
export const CLAUDE_FLAGS = [
  '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--setting-sources', '', '--disable-slash-commands',
] as const;

/** The only tool `--json-schema` adds. Its input is the reply. */
const STRUCTURED_OUTPUT = 'StructuredOutput';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const CLAUDE_MODELS: CatalogModel[] = [
  { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', isDefault: true, efforts: EFFORTS, defaultEffort: 'medium', speeds: [] },
  { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', isDefault: false, efforts: EFFORTS, defaultEffort: 'medium', speeds: [] },
  { id: 'claude-haiku-5-5', displayName: 'Claude Haiku 5.5', isDefault: false, efforts: EFFORTS, defaultEffort: 'medium', speeds: [] },
];

/**
 * The models that see an image returned by a tool: Anthropic gives every current Claude model image input. A model missing here is blind.
 * `--no-session-persistence` keeps the image in memory: without it, Claude Code saves the image of an MCP tool in a file.
 */
const SIGHTED_MODELS: ReadonlySet<string> = new Set(['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5']);

export type ClaudeEngineOptions = {
  command: string;
  args?: readonly string[];
  workDir: string;
  turnTimeoutMs?: number;
  interruptGraceMs?: number;
  statusTimeoutMs?: number;
};

const MESSAGES: Partial<Record<EngineErrorCode, string>> = {
  unsafe_config: 'Claude Code n’a pas confirmé que seuls les outils de ce tour sont actifs. Mino a arrêté l’appel.',
  tool_blocked: 'Claude a tenté d’utiliser un outil non offert. Mino l’a bloqué et a arrêté l’appel.',
  invalid_output: 'La réponse de Claude ne respectait pas le format attendu. Aucune réponse n’a été enregistrée.',
  timeout: 'Claude n’a pas répondu à temps. L’appel est arrêté.',
  engine_exited: 'Claude Code s’est arrêté pendant l’appel.',
  unauthorized: 'Claude Code n’est pas connecté. Lancez « claude » puis /login dans un terminal.',
  turn_failed: 'Claude a signalé un échec sans réponse.',
};

const failure = (code: EngineErrorCode, message = MESSAGES[code] ?? ENGINE_ERRORS[code]) => engineFailure(code, message);

const AuthStatusSchema = z.object({ loggedIn: z.boolean() });

const InitSchema = z.object({
  subtype: z.literal('init'),
  tools: z.array(z.string()),
  mcp_servers: z.array(z.object({ name: z.string(), status: z.string() })),
  model: z.string(),
});
type Init = z.infer<typeof InitSchema>;

/** The CLI must announce `StructuredOutput` and the offered tools, nothing more, and only the turn's own server, connected. */
function safeInit(init: Init, server: TurnServer | null): boolean {
  const allowed = new Set([STRUCTURED_OUTPUT, ...(server?.names ?? [])]);
  const announced = new Set(init.tools);
  if (announced.size !== allowed.size || [...announced].some(tool => !allowed.has(tool))) return false;
  if (!server) return init.mcp_servers.length === 0;
  return init.mcp_servers.length === 1 && init.mcp_servers[0]?.name === TURN_SERVER && init.mcp_servers[0].status === 'connected';
}
const StreamEventSchema = z.object({
  event: z.discriminatedUnion('type', [
    z.object({ type: z.literal('message_start'), message: z.object({ id: z.string(), model: z.string().optional() }) }),
    z.object({ type: z.literal('content_block_start'), index: z.number(), content_block: z.object({ type: z.string(), name: z.string().optional() }) }),
    z.object({ type: z.literal('content_block_delta'), index: z.number(), delta: z.object({ type: z.string(), partial_json: z.string().optional() }) }),
  ]),
});
const AssistantSchema = z.object({
  message: z.object({ content: z.array(z.object({ type: z.string(), name: z.string().optional(), input: z.unknown().optional() })) }),
  error: z.string().optional(),
});
const tokens = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const ResultSchema = z.object({
  is_error: z.boolean(),
  api_error_status: z.number().nullish(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
  usage: z.object({
    input_tokens: tokens,
    output_tokens: tokens,
    cache_read_input_tokens: tokens.nullish(),
    cache_creation_input_tokens: tokens.nullish(),
    output_tokens_details: z.object({ thinking_tokens: tokens.nullish() }).nullish(),
  }).optional(),
  modelUsage: z.record(z.string(), z.object({ contextWindow: tokens.optional() })).optional(),
});
type Result = z.infer<typeof ResultSchema>;

/** Codex counts cached input inside `input`; Anthropic counts it apart. The snapshot keeps the Codex meaning. */
function usageOf(result: Result): UsageObservation['usage'] | null {
  const usage = result.usage;
  if (!usage) return null;
  const cachedInput = usage.cache_read_input_tokens ?? 0;
  const cacheWriteInput = usage.cache_creation_input_tokens ?? 0;
  const input = usage.input_tokens + cachedInput + cacheWriteInput;
  const counts = {
    input, cachedInput, cacheWriteInput,
    output: usage.output_tokens,
    reasoningOutput: usage.output_tokens_details?.thinking_tokens ?? 0,
    total: input + usage.output_tokens,
  };
  const windows = Object.values(result.modelUsage ?? {}).map(model => model.contextWindow).filter(size => size !== undefined);
  return { last: counts, total: counts, modelContextWindow: windows[0] ?? null };
}

/** `is_error` decides; `subtype` stays "success" on a sign-in failure. */
function errorCode(assistantError: string | undefined, status: number | null | undefined): EngineErrorCode {
  if (assistantError === 'authentication_failed' || status === 401 || status === 403) return 'unauthorized';
  if (assistantError === 'rate_limit' || assistantError === 'billing_error' || status === 429) return 'usage_limit';
  if (assistantError === 'server_error' || (status !== null && status !== undefined && status >= 500)) return 'overloaded';
  return 'turn_failed';
}

function replyText(result: Result, toolInput: unknown): string | null {
  if (result.structured_output !== undefined && result.structured_output !== null) return JSON.stringify(result.structured_output);
  if (toolInput !== undefined) return JSON.stringify(toolInput);
  return result.result ?? null;
}

function spawnFailure(error: Error): EngineErrorCode {
  const code = 'code' in error ? error.code : undefined;
  return code === 'ENOENT' || code === 'EACCES' ? 'claude_missing' : 'claude_start_failed';
}

/** Sends `signal` to the process group of a CLI spawned `detached`. False once the group has no process left. */
function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
  }
}

/** A helper killed after its CLI exits is reaped by init; the group lists it until then. */
async function emptyGroup(pid: number): Promise<void> {
  for (const until = Date.now() + 2000; signalGroup(pid, 'SIGKILL') && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20));
}

/**
 * Supervises a CLI spawned `detached`, so its PID names a process group that also holds every process it starts.
 * The group is killed as soon as the CLI exits: a helper never outlives it, even one that ignores SIGTERM or holds
 * its output open. `ended` settles once the CLI is closed and its group is empty.
 */
function superviseGroup(child: ChildProcess, graceMs: number): { stop: () => void; ended: Promise<void> } {
  let killTimer: NodeJS.Timeout | undefined;
  let drainTimer: NodeJS.Timeout | undefined;
  const kill = () => { if (child.pid !== undefined) signalGroup(child.pid, 'SIGKILL'); };
  child.once('exit', () => {
    kill();
    drainTimer = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); }, graceMs);
  });
  const ended = new Promise<void>(resolve => {
    const settle = async () => {
      clearTimeout(killTimer);
      clearTimeout(drainTimer);
      if (child.pid !== undefined) await emptyGroup(child.pid);
      resolve();
    };
    child.once('close', () => void settle());
    child.once('error', () => { if (child.pid === undefined) void settle(); });
  });
  const stop = () => {
    if (child.pid === undefined || killTimer) return;
    signalGroup(child.pid, 'SIGTERM');
    killTimer = setTimeout(kill, graceMs);
  };
  return { stop, ended };
}

export function createClaudeEngine(options: ClaudeEngineOptions): Engine {
  const turnTimeout = options.turnTimeoutMs ?? 5 * 60_000;
  const interruptGrace = options.interruptGraceMs ?? 5_000;
  const statusTimeout = options.statusTimeoutMs ?? 15_000;
  let status: EngineStatus = { state: 'starting' };
  let checking: Promise<EngineErrorCode | null> | null = null;
  let active = false;
  /** Set once by `close()`: no turn takes a permit or starts a CLI after it. */
  let closed = false;
  let stopProbe: (() => void) | null = null;
  let running: Promise<EngineOutcome> | null = null;
  let current: { stop: (outcome: EngineOutcome) => void; done: Promise<EngineOutcome>; verified: () => boolean; seesImages: () => boolean } | null = null;
  const usageListeners = new Set<(observation: UsageObservation) => void>();

  /** Asks the CLI whether it is signed in. Mino reads only `loggedIn` and never opens a credential file. */
  function checkSignIn(): Promise<EngineErrorCode | null> {
    const child = spawn(options.command, [...(options.args ?? []), 'auth', 'status', '--json'], { cwd: options.workDir, env: childEnv(process.env), stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    const group = superviseGroup(child, interruptGrace);
    stopProbe = group.stop;
    const timer = setTimeout(group.stop, statusTimeout);
    let out = '';
    let spawnError: EngineErrorCode | null = null;
    child.stdout.on('data', (chunk: Buffer) => { if (out.length < 65_536) out += chunk.toString('utf8'); });
    child.once('error', error => { spawnError = spawnFailure(error); });
    return group.ended.then(() => {
      clearTimeout(timer);
      stopProbe = null;
      if (spawnError) return spawnError;
      let parsed: ReturnType<typeof AuthStatusSchema.safeParse>;
      try {
        parsed = AuthStatusSchema.safeParse(JSON.parse(out));
      } catch {
        return 'claude_start_failed';
      }
      return !parsed.success ? 'claude_start_failed' : parsed.data.loggedIn ? null : 'unauthorized';
    });
  }

  async function ensure(): Promise<EngineErrorCode | null> {
    if (status.state === 'ready') return null;
    checking ??= checkSignIn();
    try {
      const code = await checking;
      status = code === null ? { state: 'ready', account: 'chatgpt', models: CLAUDE_MODELS } : { state: 'unavailable', message: MESSAGES[code] ?? ENGINE_ERRORS[code] };
      return code;
    } finally {
      checking = null;
    }
  }

  async function run(input: RunInput): Promise<EngineOutcome> {
    if (active) throw new Error('Le moteur ne traite qu’un appel à la fois.');
    active = true;
    running = runChild(input);
    try {
      return await running;
    } finally {
      active = false;
      current = null;
      running = null;
    }
  }

  async function runChild(input: RunInput): Promise<EngineOutcome> {
    const { turn, choice, signal, onThread, depart, tools } = input;
    if (closed) return { kind: 'cancelled' };
    const notReady = await ensure();
    if (closed) return { kind: 'cancelled' };
    if (notReady) return failure(notReady);
    if (signal.aborted) return { kind: 'cancelled' };
    const resolution = resolveChoice(CLAUDE_MODELS, choice);
    if (!resolution.ok) return failure('choice_unavailable', resolution.message);
    let server: TurnServer | null = null;
    if (tools?.specs.length) {
      try {
        server = await openTurnServer(tools, {
          verified: () => current?.verified() ?? false,
          seesImages: () => current?.seesImages() ?? false,
          onUnoffered: () => current?.stop(failure('tool_blocked')),
        });
      } catch {
        return failure('claude_start_failed', 'Mino n’a pas pu ouvrir les outils de ce tour. Rien n’est parti.');
      }
    }
    if (closed || signal.aborted) {
      await server?.close();
      return { kind: 'cancelled' };
    }
    const threadId = randomUUID();
    onThread(threadId);
    const departure = depart();
    if (!departure.ok) {
      await server?.close();
      return failure('admission_refused', departure.reason);
    }
    const args = [
      ...(options.args ?? []),
      ...CLAUDE_FLAGS,
      '--session-id', threadId,
      '--model', resolution.choice.model,
      '--effort', resolution.choice.effort,
      '--system-prompt', turn.baseInstructions,
      '--json-schema', JSON.stringify(turn.outputSchema),
      ...(server ? ['--mcp-config', server.config, '--allowedTools', `mcp__${TURN_SERVER}`] : []),
    ];
    const toolTimeout = String(tools?.limits?.ms ?? turnTimeout);
    const env = server ? { ...childEnv(process.env), [TOKEN_VARIABLE]: server.token, MCP_TOOL_TIMEOUT: toolTimeout } : childEnv(process.env);
    let child: ChildProcess;
    try {
      child = spawn(options.command, args, { cwd: options.workDir, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (error) {
      await server?.close();
      throw error;
    }
    const turnRun = runTurn(child, input, threadId, resolution.choice, server);
    current = turnRun;
    const outcome = await turnRun.done;
    if (outcome.kind === 'failed' && outcome.code === 'unauthorized') status = { state: 'unavailable', message: outcome.message };
    return outcome;
  }

  /** `server` is the turn's MCP endpoint, or null when no tool is offered. Its calls abort as soon as the turn stops. */
  function runTurn(child: ChildProcess, input: RunInput, threadId: string, used: { model: string; effort: string; speed: string }, server: TurnServer | null) {
    const { turn, signal, onStage, onTurn, onText } = input;
    const turnId = randomUUID();
    let stopped: EngineOutcome | null = null;
    let settled = false;
    /** No delta streams and no result counts before `system:init` confirms the model and that nothing else is on. */
    let initVerified = false;
    let messageId = '';
    /** The model of the last message: Claude Code may announce another one than `init` did. */
    let served = used.model;
    let toolInput: unknown;
    let assistantError: string | undefined;
    let result: Result | null = null;
    let lastBlock: string | null = null;
    /** StructuredOutput inputs by block index. A text block is never the saved reply: the CLI asks again for the tool. */
    const replies = new Map<number, string>();
    const offered = server?.names ?? new Set<string>();
    const group = superviseGroup(child, interruptGrace);
    let resolveDone: (outcome: EngineOutcome) => void = () => {};
    const done = new Promise<EngineOutcome>(resolve => { resolveDone = resolve; });

    const finish = (outcome: EngineOutcome) => {
      if (settled) return;
      settled = true;
      stopClock();
      signal.removeEventListener('abort', onAbort);
      resolveDone(outcome);
    };
    const stop = (outcome: EngineOutcome) => {
      if (stopped || settled) return;
      stopped = outcome;
      void server?.close();
      group.stop();
    };
    const onAbort = () => stop({ kind: 'cancelled' });
    const stopClock = turnClock(turnTimeout, input.tools?.limits, () => stop(failure('timeout')));

    const openBlock = (index: number, type: string, name: string | undefined) => {
      if (type === 'thinking' || type === 'redacted_thinking') {
        onStage('thinking');
      } else if (type === 'text') {
        onStage('writing');
      } else if (type === 'tool_use' && name === STRUCTURED_OUTPUT) {
        onStage('writing');
        replies.set(index, '');
      } else if (type === 'tool_use' && name !== undefined && offered.has(name)) {
        replies.delete(index);
      } else {
        stop(failure('tool_blocked'));
      }
    };
    const extendReply = (index: number, delta: { type: string; partial_json?: string | undefined }) => {
      const sofar = replies.get(index);
      if (sofar === undefined || delta.type !== 'input_json_delta' || !delta.partial_json) return;
      const text = sofar + delta.partial_json;
      replies.set(index, text);
      lastBlock = `${messageId}:${index}`;
      onText?.({ threadId, turnId, itemId: lastBlock, text, final: false });
    };

    const receive = (line: string) => {
      if (stopped || settled) return;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        return;
      }
      const type = raw !== null && typeof raw === 'object' && 'type' in raw ? raw.type : undefined;
      const subtype = raw !== null && typeof raw === 'object' && 'subtype' in raw ? raw.subtype : undefined;
      if (type === 'system' && subtype === 'init') {
        const init = InitSchema.safeParse(raw);
        if (!init.success || !safeInit(init.data, server)) stop(failure('unsafe_config'));
        else if (init.data.model !== used.model) stop(failure('rpc_refused', 'Claude a annoncé un autre modèle que celui choisi. Mino a arrêté l’appel.'));
        else initVerified = true;
      } else if (type !== 'system' && !initVerified) {
        stop(failure('unsafe_config'));
      } else if (type === 'stream_event') {
        const parsed = StreamEventSchema.safeParse(raw);
        if (!parsed.success) return;
        const event = parsed.data.event;
        if (event.type === 'message_start') {
          messageId = event.message.id;
          served = event.message.model ?? served;
        } else if (event.type === 'content_block_start') openBlock(event.index, event.content_block.type, event.content_block.name);
        else extendReply(event.index, event.delta);
      } else if (type === 'assistant') {
        const parsed = AssistantSchema.safeParse(raw);
        if (!parsed.success) return;
        assistantError = parsed.data.error ?? assistantError;
        for (const block of parsed.data.message.content) {
          if (block.type !== 'tool_use') continue;
          if (block.name === STRUCTURED_OUTPUT) toolInput = block.input;
          else if (block.name === undefined || !offered.has(block.name)) stop(failure('tool_blocked'));
        }
      } else if (type === 'result') {
        const parsed = ResultSchema.safeParse(raw);
        if (!parsed.success) return;
        result = parsed.data;
        const usage = usageOf(parsed.data);
        if (usage) for (const listener of usageListeners) listener({ threadId, turnId, usage });
      }
    };

    const outcome = (): EngineOutcome => {
      if (stopped) return stopped;
      if (!initVerified) return failure('unsafe_config');
      if (!result) return failure('engine_exited');
      if (result.is_error) return failure(errorCode(assistantError, result.api_error_status));
      const text = replyText(result, toolInput);
      const reply = text === null ? null : parseEngineReply(text);
      if (!reply || text === null) return failure('invalid_output');
      onText?.({ threadId, turnId, itemId: lastBlock ?? `${turnId}:reply`, text, final: true });
      return { kind: 'succeeded', reply, used, threadId, turnId };
    };

    child.stdin?.on('error', () => {});
    child.stderr?.resume();
    if (child.stdout) createInterface({ input: child.stdout }).on('line', receive);
    let spawned = false;
    let spawnError: Error | null = null;
    child.once('spawn', () => {
      spawned = true;
      onTurn(turnId);
      child.stdin?.end(turn.input);
    });
    child.once('error', error => { if (!spawned) spawnError = error; });
    void group.ended.then(async () => {
      await server?.close();
      finish(stopped ?? (spawnError ? failure(spawnFailure(spawnError)) : outcome()));
    });
    signal.addEventListener('abort', onAbort);
    if (signal.aborted) onAbort();
    return { stop, done, verified: () => initVerified, seesImages: () => sighted(SIGHTED_MODELS, served) };
  }

  return {
    status: () => status,
    async catalog() {
      await ensure();
      return status;
    },
    run,
    onUsage(listener) {
      usageListeners.add(listener);
      return () => usageListeners.delete(listener);
    },
    async close() {
      closed = true;
      stopProbe?.();
      current?.stop({ kind: 'cancelled' });
      await Promise.allSettled([checking, running]);
    },
  };
}
