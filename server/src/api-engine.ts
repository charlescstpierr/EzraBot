import { randomUUID } from 'node:crypto';
import { engineFailure, parseEngineReply, resolveChoice, type EngineOutcome, type UsageObservation } from './domain.js';
import type { Engine, RunInput, ToolCall, ToolReply, ToolSpec } from './engine.js';
import type { ApiEngineKind, CatalogModel, EngineStatus, ResolvedChoice, TokenCounts } from './protocol.js';
import { MAX_READ_TOOL_CALLS_PER_TURN } from './tools-protocol.js';
import { RATES } from './usage-ledger.js';

/**
 * Chat turns on a provider's HTTP API, streamed with Server-Sent Events over the built-in `fetch`.
 * The reply is the turn's JSON schema as structured text. Service tools are plain functions: each call comes back to the
 * server, which answers it, then the next request continues the turn. Nothing else runs at the provider.
 */
export type ApiEngineOptions = {
  provider: ApiEngineKind;
  apiKey: string;
  baseUrl: string;
  turnTimeoutMs?: number;
  maxOutputTokens?: number;
};

const LABELS: Record<ApiEngineKind, { name: string; key: string }> = {
  openai: { name: 'OpenAI', key: 'OPENAI_API_KEY' },
  anthropic: { name: 'Anthropic', key: 'ANTHROPIC_API_KEY' },
  gemini: { name: 'Gemini', key: 'GEMINI_API_KEY' },
};

const DISPLAY_NAMES: Record<string, string> = {
  'gpt-5.1': 'GPT-5.1', 'gpt-5': 'GPT-5', 'gpt-5-mini': 'GPT-5 mini', 'gpt-5-nano': 'GPT-5 nano',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5', 'claude-opus-5-5': 'Claude Opus 5.5', 'claude-haiku-5-5': 'Claude Haiku 5.5', 'claude-fable-5-2': 'Claude Fable 5.2',
  'gemini-2.5-flash': 'Gemini 2.5 Flash', 'gemini-2.5-pro': 'Gemini 2.5 Pro', 'gemini-2.5-flash-lite': 'Gemini 2.5 Flash-Lite', 'gemini-3-pro-preview': 'Gemini 3 Pro (aperçu)',
};

/** The effort each provider accepts. Gemini gets no knob: its one level is a label. */
const EFFORTS: Record<ApiEngineKind, { efforts: string[]; defaultEffort: string }> = {
  openai: { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  anthropic: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
  gemini: { efforts: ['medium'], defaultEffort: 'medium' },
};

/** Exactly the priced models: a model without a rate is never offered. The first one is the default. */
export function apiModels(provider: ApiEngineKind): CatalogModel[] {
  return Object.keys(RATES[provider]).map((id, index) => ({
    id, displayName: DISPLAY_NAMES[id] ?? id, isDefault: index === 0, ...EFFORTS[provider], speeds: [],
  }));
}

export const MAX_SSE_LINE_BYTES = 1 << 20;
export const MAX_SSE_BODY_BYTES = 16 << 20;
const MAX_ERROR_BODY_BYTES = 64 << 10;
/** Tool rounds per turn. The request after the last one offers no tool, so the model has to answer. */
export const MAX_TOOL_ROUNDS = MAX_READ_TOOL_CALLS_PER_TURN;

class StreamTooLarge extends Error {}

export type SseEvent = { event: string; data: string };

/** Parses `text/event-stream`. A line or a body over its cap throws; the caller's abort ends the read. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let total = 0;
  let event = '';
  let data: string[] = [];
  const line = (raw: string): SseEvent | null => {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (text === '') {
      const ready = data.length ? { event: event || 'message', data: data.join('\n') } : null;
      event = '';
      data = [];
      return ready;
    }
    if (text.startsWith(':')) return null;
    const colon = text.indexOf(':');
    const field = colon < 0 ? text : text.slice(0, colon);
    const value = colon < 0 ? '' : text.slice(colon + (text[colon + 1] === ' ' ? 2 : 1));
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
    return null;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_SSE_BODY_BYTES) throw new StreamTooLarge();
      buffer += decoder.decode(value, { stream: true });
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const ready = line(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (ready) yield ready;
      }
      if (buffer.length > MAX_SSE_LINE_BYTES) throw new StreamTooLarge();
    }
    buffer += decoder.decode();
    const last = line(buffer) ?? line('');
    if (last) yield last;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

type Usage = { input: number | null; output: number | null; cachedInput: number; cacheWriteInput: number; reasoningOutput: number };
type Call = { id: string; name: string; arguments: unknown };
/** One request and its streamed answer. `replay` is the provider's own assistant message, sent back unchanged. */
type Round = { text: string; calls: Call[]; usage: Usage; replay: unknown; failure: EngineOutcome | null };
type RoundInput = {
  model: ResolvedChoice;
  instructions: string;
  input: string;
  schema: unknown;
  tools: readonly ToolSpec[];
  /** True once the turn used its tool rounds: the tools stay declared but none may be called. */
  noMoreTools: boolean;
  history: unknown[];
  onText: (text: string) => void;
  onThinking: () => void;
};
type Request = { url: string; headers: Record<string, string>; body: unknown };
type Provider = {
  request(input: RoundInput, maxTokens: number): Request;
  /** Reads one event into the round. */
  accept(event: SseEvent, round: Round, input: RoundInput): void;
  finish(round: Round): void;
  /** The messages that carry the tool results back. */
  results(round: Round, replies: { call: Call; reply: ToolReply }[]): unknown[];
};

const emptyUsage = (): Usage => ({ input: null, output: null, cachedInput: 0, cacheWriteInput: 0, reasoningOutput: 0 });
const tokens = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null);
const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const parseArguments = (text: string): unknown => (text.trim() === '' ? {} : parseJson(text) ?? text);

const SCHEMA_RULE = 'Ta réponse finale est uniquement un objet JSON conforme à ce schéma, sans texte autour :';

function openai(options: ApiEngineOptions): Provider {
  type Pending = { id: string; name: string; args: string };
  const pending = new WeakMap<Round, Pending[]>();
  return {
    request(input, maxTokens) {
      return {
        url: `${options.baseUrl}/chat/completions`,
        headers: { authorization: `Bearer ${options.apiKey}` },
        body: {
          model: input.model.model,
          stream: true,
          stream_options: { include_usage: true },
          reasoning_effort: input.model.effort,
          max_completion_tokens: maxTokens,
          response_format: { type: 'json_schema', json_schema: { name: 'mino_reply', schema: input.schema, strict: true } },
          messages: [{ role: 'system', content: input.instructions }, { role: 'user', content: input.input }, ...input.history],
          ...(input.tools.length ? {
            tools: input.tools.map(spec => ({ type: 'function', function: { name: spec.name, description: spec.description, parameters: spec.inputSchema } })),
            tool_choice: input.noMoreTools ? 'none' : 'auto',
          } : {}),
        },
      };
    },
    accept(event, round, input) {
      if (event.data === '[DONE]') return;
      const chunk = record(parseJson(event.data));
      if (chunk.error !== undefined) {
        round.failure = engineFailure('turn_failed', 'OpenAI a signalé une erreur pendant la réponse.');
        return;
      }
      const usage = record(chunk.usage);
      if (chunk.usage !== undefined && chunk.usage !== null) {
        round.usage = {
          input: tokens(usage.prompt_tokens), output: tokens(usage.completion_tokens),
          cachedInput: tokens(record(usage.prompt_tokens_details).cached_tokens) ?? 0, cacheWriteInput: 0,
          reasoningOutput: tokens(record(usage.completion_tokens_details).reasoning_tokens) ?? 0,
        };
      }
      const delta = record(record(list(chunk.choices)[0]).delta);
      if (typeof delta.refusal === 'string' && delta.refusal) {
        round.failure = engineFailure('turn_failed', 'OpenAI a refusé de répondre à cette demande.');
      }
      if (typeof delta.content === 'string' && delta.content) {
        round.text += delta.content;
        input.onText(round.text);
      }
      const calls = pending.get(round) ?? [];
      pending.set(round, calls);
      for (const raw of list(delta.tool_calls)) {
        const call = record(raw);
        const index = tokens(call.index) ?? calls.length;
        const fn = record(call.function);
        const slot = calls[index] ??= { id: '', name: '', args: '' };
        if (typeof call.id === 'string') slot.id = call.id;
        if (typeof fn.name === 'string') slot.name += fn.name;
        if (typeof fn.arguments === 'string') slot.args += fn.arguments;
      }
    },
    finish(round) {
      const calls = (pending.get(round) ?? []).filter(call => call.name);
      round.calls = calls.map(call => ({ id: call.id || randomUUID(), name: call.name, arguments: parseArguments(call.args) }));
      round.replay = {
        role: 'assistant', content: round.text || null,
        ...(calls.length ? { tool_calls: round.calls.map((call, i) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: calls[i]?.args ?? '' } })) } : {}),
      };
    },
    results: (_round, replies) => replies.map(({ call, reply }) => ({ role: 'tool', tool_call_id: call.id, content: reply.text })),
  };
}

function anthropic(options: ApiEngineOptions): Provider {
  type Block = Record<string, unknown> & { type: string; partial?: string };
  const blocks = new WeakMap<Round, Block[]>();
  return {
    request(input, maxTokens) {
      return {
        url: `${options.baseUrl}/messages`,
        headers: { 'x-api-key': options.apiKey, 'anthropic-version': '2023-06-01' },
        body: {
          model: input.model.model,
          stream: true,
          max_tokens: maxTokens,
          system: input.instructions,
          output_config: { effort: input.model.effort, format: { type: 'json_schema', schema: input.schema } },
          messages: [{ role: 'user', content: input.input }, ...input.history],
          ...(input.tools.length ? {
            tools: input.tools.map(spec => ({ name: spec.name, description: spec.description, input_schema: spec.inputSchema })),
            tool_choice: { type: input.noMoreTools ? 'none' : 'auto' },
          } : {}),
        },
      };
    },
    accept(event, round, input) {
      const payload = record(parseJson(event.data));
      const own = blocks.get(round) ?? [];
      blocks.set(round, own);
      switch (payload.type) {
        case 'message_start': {
          const usage = record(record(payload.message).usage);
          const read = tokens(usage.cache_read_input_tokens) ?? 0;
          const written = tokens(usage.cache_creation_input_tokens) ?? 0;
          const base = tokens(usage.input_tokens);
          round.usage = { ...round.usage, input: base === null ? null : base + read + written, cachedInput: read, cacheWriteInput: written, output: tokens(usage.output_tokens) };
          return;
        }
        case 'content_block_start': {
          const block = record(payload.content_block);
          const index = tokens(payload.index);
          if (index === null || typeof block.type !== 'string') return;
          own[index] = { ...block, type: block.type, ...(block.type === 'tool_use' ? { partial: '' } : {}) };
          if (block.type === 'thinking' || block.type === 'redacted_thinking') input.onThinking();
          return;
        }
        case 'content_block_delta': {
          const block = own[tokens(payload.index) ?? -1];
          const delta = record(payload.delta);
          if (!block) return;
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            block.text = `${typeof block.text === 'string' ? block.text : ''}${delta.text}`;
            round.text += delta.text;
            input.onText(round.text);
          } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            block.thinking = `${typeof block.thinking === 'string' ? block.thinking : ''}${delta.thinking}`;
          } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
            block.signature = delta.signature;
          } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            block.partial = (block.partial ?? '') + delta.partial_json;
          }
          return;
        }
        case 'message_delta': {
          const usage = record(payload.usage);
          const output = tokens(usage.output_tokens);
          if (output !== null) round.usage = { ...round.usage, output };
          const stop = record(payload.delta).stop_reason;
          if (stop === 'refusal') round.failure = engineFailure('turn_failed', 'Claude a refusé de répondre à cette demande.');
          else if (stop === 'max_tokens') round.failure = engineFailure('invalid_output', 'La réponse de Claude a atteint sa longueur maximale. Aucune réponse n’a été enregistrée.');
          return;
        }
        case 'error': {
          const kind = record(payload.error).type;
          round.failure = kind === 'overloaded_error'
            ? engineFailure('overloaded', 'Anthropic est saturé pour le moment. Réessayez dans quelques minutes.')
            : engineFailure('turn_failed', 'Anthropic a signalé une erreur pendant la réponse.');
          return;
        }
        default:
      }
    },
    finish(round) {
      const content = (blocks.get(round) ?? []).filter(Boolean).map(({ partial, ...block }) =>
        block.type === 'tool_use' ? { ...block, input: parseArguments(partial ?? '') } : block);
      round.calls = content.filter(block => block.type === 'tool_use').map(block => ({
        id: typeof block.id === 'string' ? block.id : randomUUID(), name: typeof block.name === 'string' ? block.name : '', arguments: block.input,
      }));
      round.replay = { role: 'assistant', content };
    },
    results: (_round, replies) => [{
      role: 'user',
      content: replies.map(({ call, reply }) => ({ type: 'tool_result', tool_use_id: call.id, content: reply.text, ...(reply.success ? {} : { is_error: true }) })),
    }],
  };
}

function gemini(options: ApiEngineOptions): Provider {
  const parts = new WeakMap<Round, Record<string, unknown>[]>();
  return {
    request(input, maxTokens) {
      // A JSON response type with function calls is not accepted by every Gemini model: with tools, the schema goes in the instructions.
      const instructions = input.tools.length ? `${input.instructions}\n\n${SCHEMA_RULE}\n${JSON.stringify(input.schema)}` : input.instructions;
      return {
        url: `${options.baseUrl}/models/${encodeURIComponent(input.model.model)}:streamGenerateContent?alt=sse`,
        headers: { 'x-goog-api-key': options.apiKey },
        body: {
          systemInstruction: { parts: [{ text: instructions }] },
          contents: [{ role: 'user', parts: [{ text: input.input }] }, ...input.history],
          generationConfig: input.tools.length
            ? { maxOutputTokens: maxTokens }
            : { maxOutputTokens: maxTokens, responseMimeType: 'application/json', responseJsonSchema: input.schema },
          ...(input.tools.length ? {
            tools: [{ functionDeclarations: input.tools.map(spec => ({ name: spec.name, description: spec.description, parametersJsonSchema: spec.inputSchema })) }],
            toolConfig: { functionCallingConfig: { mode: input.noMoreTools ? 'NONE' : 'AUTO' } },
          } : {}),
        },
      };
    },
    accept(event, round, input) {
      const chunk = record(parseJson(event.data));
      const own = parts.get(round) ?? [];
      parts.set(round, own);
      if (record(chunk.promptFeedback).blockReason !== undefined) {
        round.failure = engineFailure('turn_failed', 'Gemini a bloqué cette demande.');
      }
      if (chunk.usageMetadata !== undefined) {
        const usage = record(chunk.usageMetadata);
        const candidates = tokens(usage.candidatesTokenCount);
        const thoughts = tokens(usage.thoughtsTokenCount) ?? 0;
        round.usage = {
          input: tokens(usage.promptTokenCount), output: candidates === null ? null : candidates + thoughts,
          cachedInput: tokens(usage.cachedContentTokenCount) ?? 0, cacheWriteInput: 0, reasoningOutput: thoughts,
        };
      }
      const candidate = record(list(chunk.candidates)[0]);
      if (candidate.finishReason === 'SAFETY' || candidate.finishReason === 'RECITATION' || candidate.finishReason === 'PROHIBITED_CONTENT') {
        round.failure = engineFailure('turn_failed', 'Gemini a arrêté sa réponse pour une raison de sécurité.');
      } else if (candidate.finishReason === 'MAX_TOKENS') {
        round.failure = engineFailure('invalid_output', 'La réponse de Gemini a atteint sa longueur maximale. Aucune réponse n’a été enregistrée.');
      }
      for (const raw of list(record(candidate.content).parts)) {
        const part = record(raw);
        own.push(part);
        if (part.thought === true) input.onThinking();
        else if (typeof part.text === 'string') {
          round.text += part.text;
          input.onText(round.text);
        }
      }
    },
    finish(round) {
      const own = parts.get(round) ?? [];
      round.calls = own.map(part => record(part.functionCall)).filter(call => typeof call.name === 'string').map(call => ({
        id: typeof call.id === 'string' ? call.id : randomUUID(), name: call.name as string, arguments: call.args ?? {},
      }));
      round.replay = { role: 'model', parts: own };
    },
    results: (_round, replies) => [{
      role: 'user',
      parts: replies.map(({ call, reply }) => ({ functionResponse: { name: call.name, response: { success: reply.success, result: reply.text } } })),
    }],
  };
}

const PROVIDERS: Record<ApiEngineKind, (options: ApiEngineOptions) => Provider> = { openai, anthropic, gemini };

async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  let text = '';
  const decoder = new TextDecoder();
  try {
    while (text.length < MAX_ERROR_BODY_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return text;
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text;
}

export function createApiEngine(options: ApiEngineOptions): Engine {
  const provider = PROVIDERS[options.provider](options);
  const label = LABELS[options.provider];
  const models = apiModels(options.provider);
  const status: EngineStatus = { state: 'ready', account: 'api', models };
  const turnTimeout = options.turnTimeoutMs ?? 5 * 60_000;
  const maxTokens = options.maxOutputTokens ?? 32_000;
  const usageListeners = new Set<(observation: UsageObservation) => void>();
  const running = new Set<{ stop: () => void; done: Promise<unknown> }>();
  let closed = false;

  async function httpFailure(response: Response): Promise<EngineOutcome> {
    const detail = await boundedText(response);
    const status = response.status;
    if (status === 401 || status === 403) return engineFailure('unauthorized', `${label.name} refuse la clé API. Vérifiez ${label.key} puis redémarrez Mino.`);
    if (status === 404) return engineFailure('model_not_found', `${label.name} ne propose pas ce modèle à cette clé API.`);
    if (status === 429) return engineFailure('usage_limit', `${label.name} limite les appels de cette clé pour le moment. Réessayez plus tard.`);
    if (status >= 500) return engineFailure('overloaded', `${label.name} est indisponible ou saturé (HTTP ${status}). Réessayez dans quelques minutes.`);
    if (/context|too long|too many tokens|maximum.*tokens/i.test(detail)) return engineFailure('too_long', `La demande est trop longue pour ce modèle ${label.name}.`);
    return engineFailure('rpc_refused', `${label.name} a refusé la requête (HTTP ${status}). Mino n’a essayé aucun autre fournisseur.`);
  }

  async function run(input: RunInput): Promise<EngineOutcome> {
    if (closed) return { kind: 'cancelled' };
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    input.signal.addEventListener('abort', onAbort);
    if (input.signal.aborted) controller.abort();
    const deadline = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, turnTimeout);
    const done = runTurn(input, controller.signal).catch((): EngineOutcome => (
      controller.signal.aborted ? { kind: 'cancelled' } : engineFailure('connection_failed', `Connexion à ${label.name} impossible. Vérifiez votre accès à Internet.`)));
    const entry = { stop: () => controller.abort(), done };
    running.add(entry);
    try {
      const outcome = await done;
      if (timedOut && outcome.kind !== 'succeeded') return engineFailure('timeout', `${label.name} n’a pas répondu à temps. L’appel est arrêté.`);
      return outcome;
    } finally {
      clearTimeout(deadline);
      input.signal.removeEventListener('abort', onAbort);
      running.delete(entry);
    }
  }

  async function runTurn(input: RunInput, signal: AbortSignal): Promise<EngineOutcome> {
    const { turn, onStage, onThread, onTurn, onText, onBilled, depart } = input;
    const tools = input.tools?.specs.length ? input.tools : null;
    const toolNames = new Set(tools?.specs.map(spec => spec.name));
    const resolution = resolveChoice(models, input.choice);
    if (!resolution.ok) {
      return engineFailure('choice_unavailable', input.choice.model === null
        ? `${label.name} n’annonce aucun modèle par défaut.`
        : `${label.name} ne propose pas le modèle « ${input.choice.model} » ici. Choisissez un autre modèle dans les réglages du personnage.`);
    }
    const used = resolution.choice;
    if (signal.aborted) return { kind: 'cancelled' };
    const threadId = randomUUID();
    onThread(threadId);
    const departure = depart();
    if (!departure.ok) return engineFailure('admission_refused', departure.reason);
    const turnId = randomUUID();
    onTurn(turnId);

    const history: unknown[] = [];
    const total: TokenCounts = { input: 0, cachedInput: 0, cacheWriteInput: 0, output: 0, reasoningOutput: 0, total: 0 };
    let usageKnown = true;
    let writing = false;
    for (let roundNo = 0; ; roundNo += 1) {
      const itemId = `${turnId}:${roundNo}`;
      const roundInput: RoundInput = {
        model: used, instructions: turn.baseInstructions, input: turn.input, schema: turn.outputSchema,
        tools: tools?.specs ?? [], noMoreTools: roundNo >= MAX_TOOL_ROUNDS, history,
        onText: text => {
          if (!writing) {
            writing = true;
            onStage('writing');
          }
          onText?.({ threadId, turnId, itemId, text, final: false });
        },
        onThinking: () => onStage('thinking'),
      };
      const request = provider.request(roundInput, maxTokens);
      const response = await fetch(request.url, {
        method: 'POST',
        headers: { ...request.headers, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(request.body),
        redirect: 'error',
        signal,
      });
      if (!response.ok || !response.body) return httpFailure(response);
      const round: Round = { text: '', calls: [], usage: emptyUsage(), replay: null, failure: null };
      try {
        for await (const event of sseEvents(response.body)) {
          provider.accept(event, round, roundInput);
          if (round.failure) break;
        }
      } catch (error) {
        if (signal.aborted) return { kind: 'cancelled' };
        if (error instanceof StreamTooLarge) return engineFailure('invalid_output', `La réponse de ${label.name} dépasse la taille permise. Aucune réponse n’a été enregistrée.`);
        throw error;
      } finally {
        onBilled?.({ provider: options.provider, model: used.model, inputTokens: round.usage.input, outputTokens: round.usage.output });
        const { input: inputTokens, output } = round.usage;
        usageKnown &&= inputTokens !== null && output !== null;
        if (usageKnown && inputTokens !== null && output !== null) {
          const last: TokenCounts = {
            input: inputTokens, cachedInput: round.usage.cachedInput, cacheWriteInput: round.usage.cacheWriteInput,
            output, reasoningOutput: round.usage.reasoningOutput, total: inputTokens + output,
          };
          for (const key of Object.keys(total) as (keyof TokenCounts)[]) total[key] += last[key];
          for (const listener of usageListeners) listener({ threadId, turnId, usage: { last, total: { ...total }, modelContextWindow: null } });
        }
      }
      if (signal.aborted) return { kind: 'cancelled' };
      if (round.failure) return round.failure;
      provider.finish(round);
      if (round.calls.length) {
        if (!tools || roundInput.noMoreTools || round.calls.some(call => !toolNames.has(call.name))) {
          return engineFailure('tool_blocked', `${label.name} a demandé un outil que ce tour n’offre pas. Mino l’a bloqué et a arrêté l’appel.`);
        }
        onStage('thinking');
        const replies: { call: Call; reply: ToolReply }[] = [];
        for (const call of round.calls) {
          const asked: ToolCall = { callId: call.id, tool: call.name, arguments: call.arguments };
          const reply = await tools.call(asked, signal).catch((): ToolReply => ({ success: false, text: 'Action refusée : le service est indisponible. Rien n’a été enregistré.' }));
          if (signal.aborted) return { kind: 'cancelled' };
          replies.push({ call, reply });
        }
        history.push(round.replay, ...provider.results(round, replies));
        continue;
      }
      const reply = parseEngineReply(round.text);
      if (!reply) return engineFailure('invalid_output', `La réponse de ${label.name} ne respectait pas le format attendu. Aucune réponse n’a été enregistrée.`);
      onText?.({ threadId, turnId, itemId, text: round.text, final: true });
      return { kind: 'succeeded', reply, used, threadId, turnId };
    }
  }

  return {
    status: () => status,
    catalog: async () => status,
    run,
    onUsage(listener) {
      usageListeners.add(listener);
      return () => usageListeners.delete(listener);
    },
    async close() {
      closed = true;
      for (const entry of running) entry.stop();
      await Promise.allSettled([...running].map(entry => entry.done));
    },
  };
}
