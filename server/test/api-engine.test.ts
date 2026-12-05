import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_SSE_LINE_BYTES, MAX_TOOL_ROUNDS, apiModels, createApiEngine, sseEvents } from '../src/api-engine.js';
import { composeContext } from '../src/context.js';
import type { EngineOutcome, UsageObservation } from '../src/domain.js';
import type { AgentText, RunInput, ToolCall, TurnTools } from '../src/engine.js';
import type { ApiEngineKind } from '../src/protocol.js';
import type { BilledRequest } from '../src/usage-ledger.js';
import { sse, startFakeProvider, type Scripted } from './fixtures/fake-provider.js';

const KEY = 'sk-synthetic-not-a-secret';
const REPLY = JSON.stringify({ reply: 'Bonjour depuis l’API', deliverable: null });
const { turn } = composeContext({
  bot: { name: 'Nova', title: 'test', instructions: '', replyStyle: 'concise', contextSize: 'short' },
  memories: [],
  exchanges: [],
  request: { text: 'Bonjour', attachments: [] },
});

type Seen = { texts: AgentText[]; billed: BilledRequest[]; usage: UsageObservation[]; calls: ToolCall[]; departed: boolean; stages: string[] };

function harness(patch: Partial<RunInput> = {}) {
  const seen: Seen = { texts: [], billed: [], usage: [], calls: [], departed: false, stages: [] };
  const input = (signal = new AbortController().signal): RunInput => ({
    turn, choice: { model: null, effort: null, speed: 'standard' }, signal,
    depart: () => { seen.departed = true; return { ok: true }; },
    onStage: stage => seen.stages.push(stage), onThread: () => {}, onTurn: () => {},
    onText: text => seen.texts.push(text), onBilled: request => seen.billed.push(request),
    ...patch,
  });
  return { seen, input };
}

const searchTool = (seen: Seen): TurnTools => ({
  specs: [{ name: 'web_search', description: 'Recherche sur le web.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }],
  call: async call => {
    seen.calls.push(call);
    return { success: true, text: `résultats pour ${JSON.stringify(call.arguments)}` };
  },
});

async function withProvider(provider: ApiEngineKind, scripts: Scripted[], body: (engine: ReturnType<typeof createApiEngine>, fake: Awaited<ReturnType<typeof startFakeProvider>>) => Promise<void>, options: { turnTimeoutMs?: number } = {}) {
  const fake = await startFakeProvider(scripts);
  const engine = createApiEngine({ provider, apiKey: KEY, baseUrl: fake.baseUrl, ...options });
  try {
    await body(engine, fake);
  } finally {
    await engine.close();
    await fake.close();
  }
}

const succeeded = (outcome: EngineOutcome) => {
  assert.equal(outcome.kind, 'succeeded', outcome.kind === 'failed' ? `${outcome.code}: ${outcome.message}` : outcome.kind);
  return outcome as Extract<EngineOutcome, { kind: 'succeeded' }>;
};

const openaiText = (text: string) => sse({ choices: [{ index: 0, delta: { content: text } }] });
const openaiUsage = (prompt: number, completion: number) => sse({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 4 } } });

test('the SSE reader joins data lines, skips comments, accepts CRLF and split chunks, and refuses an endless line', async () => {
  const stream = (parts: string[]) => new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });
  const events = [];
  for await (const event of sseEvents(stream([': ping\r\n', 'event: delta\r\ndata: un\r\nda', 'ta: deux\r\n\r\n', 'data: {"a":1}\n\ndata: fin']))) events.push(event);
  assert.deepEqual(events, [{ event: 'delta', data: 'un\ndeux' }, { event: 'message', data: '{"a":1}' }, { event: 'message', data: 'fin' }]);
  await assert.rejects(async () => {
    for await (const event of sseEvents(stream(['data: ', 'x'.repeat(MAX_SSE_LINE_BYTES + 1)]))) assert.fail(`no event expected, got ${event.data}`);
  });
});

test('OpenAI streams its reply delta by delta, counts the real tokens and sends a structured, streamed request', async () => {
  let open = () => {};
  const gate = new Promise<void>(resolve => { open = resolve; });
  const [head, tail] = [REPLY.slice(0, 12), REPLY.slice(12)];
  await withProvider('openai', [{ events: [openaiText(head), openaiText(tail), openaiUsage(120, 30), sse('[DONE]')], pauseBefore: 1, gate }], async (engine, fake) => {
    const { seen, input } = harness({ onText: text => { seen.texts.push(text); if (!text.final) open(); } });
    engine.onUsage(observation => seen.usage.push(observation));
    const outcome = succeeded(await engine.run(input()));
    assert.equal(outcome.reply.reply, 'Bonjour depuis l’API');
    assert.equal(outcome.used.model, apiModels('openai')[0]?.id);
    assert.deepEqual(seen.texts.map(text => [text.text, text.final]), [[head, false], [REPLY, false], [REPLY, true]], 'the first delta reached the caller before the server sent the rest');
    assert.deepEqual(seen.billed, [{ provider: 'openai', model: outcome.used.model, inputTokens: 120, outputTokens: 30 }]);
    assert.deepEqual(seen.usage.map(u => u.usage.total), [{ input: 120, cachedInput: 10, cacheWriteInput: 0, output: 30, reasoningOutput: 4, total: 150 }]);
    const [request] = fake.requests;
    assert.equal(request?.url, '/chat/completions');
    assert.equal(request?.headers.authorization, `Bearer ${KEY}`);
    assert.equal(request?.body.stream, true);
    assert.deepEqual(request?.body.stream_options, { include_usage: true });
    assert.deepEqual((request?.body.response_format as { json_schema: { schema: unknown } }).json_schema.schema, turn.outputSchema);
    assert.equal(request?.body.tools, undefined, 'a turn without tools declares none');
  });
});

test('Anthropic runs a read, replays its thinking and tool call unchanged, and bills each request with its own tokens', async () => {
  const toolTurn = [
    sse({ type: 'message_start', message: { id: 'msg_1', model: 'claude-sonnet-5-5', usage: { input_tokens: 200, output_tokens: 1, cache_read_input_tokens: 50 } } }, 'message_start'),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }, 'content_block_start'),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Je cherche.' } }, 'content_block_delta'),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } }, 'content_block_delta'),
    sse({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'web_search', input: {} } }, 'content_block_start'),
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":' } }, 'content_block_delta'),
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"météo"}' } }, 'content_block_delta'),
    sse({ type: 'content_block_stop', index: 1 }, 'content_block_stop'),
    sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 40 } }, 'message_delta'),
    sse({ type: 'message_stop' }, 'message_stop'),
  ];
  const answerTurn = [
    sse({ type: 'message_start', message: { id: 'msg_2', model: 'claude-sonnet-5-5', usage: { input_tokens: 300, output_tokens: 1 } } }, 'message_start'),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: REPLY.slice(0, 5) } }, 'content_block_delta'),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: REPLY.slice(5) } }, 'content_block_delta'),
    sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 25 } }, 'message_delta'),
  ];
  await withProvider('anthropic', [{ events: toolTurn }, { events: answerTurn }], async (engine, fake) => {
    const { seen, input } = harness();
    const outcome = succeeded(await engine.run({ ...input(), tools: searchTool(seen) }));
    assert.equal(outcome.reply.reply, 'Bonjour depuis l’API');
    assert.deepEqual(seen.calls.map(call => [call.tool, call.arguments]), [['web_search', { query: 'météo' }]]);
    assert.deepEqual(seen.billed, [
      { provider: 'anthropic', model: 'claude-sonnet-5-5', inputTokens: 250, outputTokens: 40 },
      { provider: 'anthropic', model: 'claude-sonnet-5-5', inputTokens: 300, outputTokens: 25 },
    ]);
    assert.ok(seen.stages.includes('thinking') && seen.stages.includes('writing'));
    const [first, second] = fake.requests;
    assert.equal(first?.url, '/messages');
    assert.equal(first?.headers['x-api-key'], KEY);
    assert.equal(first?.headers['anthropic-version'], '2023-06-01');
    assert.equal(first?.headers.authorization, undefined);
    assert.deepEqual(first?.body.tool_choice, { type: 'auto' });
    assert.deepEqual((first?.body.output_config as { format: unknown }).format, { type: 'json_schema', schema: turn.outputSchema });
    const messages = second?.body.messages as { role: string; content: unknown }[];
    assert.deepEqual(messages[1], { role: 'assistant', content: [
      { type: 'thinking', thinking: 'Je cherche.', signature: 'sig-1' },
      { type: 'tool_use', id: 'toolu_1', name: 'web_search', input: { query: 'météo' } },
    ] });
    assert.deepEqual(messages[2], { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'résultats pour {"query":"météo"}' }] });
  });
});

test('Gemini calls a function, sends its response back with the model turn, and reads usageMetadata', async () => {
  const call = sse({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'web_search', args: { query: 'pluie' } }, thoughtSignature: 'ts-1' }] } }], usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 6, thoughtsTokenCount: 10 } });
  const answer = [
    sse({ candidates: [{ content: { role: 'model', parts: [{ text: REPLY.slice(0, 9) }] } }] }),
    sse({ candidates: [{ content: { role: 'model', parts: [{ text: REPLY.slice(9) }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 140, candidatesTokenCount: 20 } }),
  ];
  await withProvider('gemini', [{ events: [call] }, { events: answer }], async (engine, fake) => {
    const { seen, input } = harness();
    const outcome = succeeded(await engine.run({ ...input(), tools: searchTool(seen), choice: { model: 'gemini-2.5-pro', effort: null, speed: 'standard' } }));
    assert.equal(outcome.reply.reply, 'Bonjour depuis l’API');
    assert.deepEqual(seen.calls.map(c => c.arguments), [{ query: 'pluie' }]);
    assert.deepEqual(seen.billed.map(b => [b.model, b.inputTokens, b.outputTokens]), [['gemini-2.5-pro', 80, 16], ['gemini-2.5-pro', 140, 20]]);
    const [first, second] = fake.requests;
    assert.equal(first?.url, '/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    assert.equal(first?.headers['x-goog-api-key'], KEY);
    assert.ok(!first?.url.includes(KEY), 'the key never goes in the URL');
    const contents = second?.body.contents as unknown[];
    assert.deepEqual(contents[1], { role: 'model', parts: [{ functionCall: { name: 'web_search', args: { query: 'pluie' } }, thoughtSignature: 'ts-1' }] });
    assert.deepEqual(contents[2], { role: 'user', parts: [{ functionResponse: { name: 'web_search', response: { success: true, result: 'résultats pour {"query":"pluie"}' } } }] });
  });
});

test('the tool loop stops after its rounds: the next request offers no call, and a call past it stops the turn', async () => {
  const toolCall = (n: number) => sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${n}`, function: { name: 'web_search', arguments: `{"query":"q${n}"}` } }] } }] });
  const scripts: Scripted[] = Array.from({ length: MAX_TOOL_ROUNDS + 1 }, (_, n) => ({ events: [toolCall(n), openaiUsage(10, 2), sse('[DONE]')] }));
  await withProvider('openai', scripts, async (engine, fake) => {
    const { seen, input } = harness();
    const outcome = await engine.run({ ...input(), tools: searchTool(seen) });
    assert.equal(outcome.kind === 'failed' && outcome.code, 'tool_blocked');
    assert.equal(seen.calls.length, MAX_TOOL_ROUNDS);
    assert.equal(fake.requests.length, MAX_TOOL_ROUNDS + 1);
    assert.deepEqual(fake.requests.map(r => r.body.tool_choice), [...Array<string>(MAX_TOOL_ROUNDS).fill('auto'), 'none']);
    assert.equal(seen.billed.length, MAX_TOOL_ROUNDS + 1, 'every request sent is billed, the refused one too');
  });
});

test('a tool the turn does not offer stops the turn without calling anything', async () => {
  const foreign = sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'shell', arguments: '{}' } }] } }] });
  await withProvider('openai', [{ events: [foreign, sse('[DONE]')] }], async engine => {
    const { seen, input } = harness();
    const outcome = await engine.run({ ...input(), tools: searchTool(seen) });
    assert.equal(outcome.kind === 'failed' && outcome.code, 'tool_blocked');
    assert.equal(seen.calls.length, 0);
  });
});

test('cancelling the turn aborts the stream at once and bills the request with unknown tokens', async () => {
  const gate = new Promise<void>(() => {});
  await withProvider('anthropic', [{ events: [sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }), sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"re' } })], pauseBefore: 2, gate, hang: true }], async engine => {
    const controller = new AbortController();
    const { seen, input } = harness({ onText: text => { seen.texts.push(text); controller.abort(); } });
    const started = Date.now();
    const outcome = await engine.run(input(controller.signal));
    assert.equal(outcome.kind, 'cancelled');
    assert.ok(Date.now() - started < 2000);
    assert.deepEqual(seen.billed, [{ provider: 'anthropic', model: 'claude-sonnet-5-5', inputTokens: null, outputTokens: null }]);
  });
});

test('a provider that omits usage leaves both counts null and reports no token snapshot', async () => {
  await withProvider('openai', [{ events: [openaiText(REPLY), sse('[DONE]')] }], async engine => {
    const { seen, input } = harness();
    engine.onUsage(observation => seen.usage.push(observation));
    succeeded(await engine.run(input()));
    assert.deepEqual(seen.billed.map(b => [b.inputTokens, b.outputTokens]), [[null, null]]);
    assert.equal(seen.usage.length, 0);
  });
});

test('a refused key, an unknown model, a refused departure and a timeout each fail clearly, and the key never shows', async () => {
  await withProvider('gemini', [{ status: 401, body: `{"error":"bad key ${KEY}"}` }], async engine => {
    const { seen, input } = harness();
    const outcome = await engine.run(input());
    assert.equal(outcome.kind === 'failed' && outcome.code, 'unauthorized');
    assert.ok(outcome.kind === 'failed' && outcome.message.includes('GEMINI_API_KEY') && !outcome.message.includes(KEY));
    assert.equal(seen.billed.length, 0, 'a refused request is not billed');
  });
  await withProvider('openai', [], async (engine, fake) => {
    const { seen, input } = harness();
    const outcome = await engine.run({ ...input(), choice: { model: 'claude-opus-5-5', effort: null, speed: 'standard' } });
    assert.equal(outcome.kind === 'failed' && outcome.code, 'choice_unavailable');
    assert.equal(seen.departed, false);
    const refused = await engine.run({ ...input(), depart: () => ({ ok: false, reason: 'Plafond atteint.' }) });
    assert.deepEqual(refused, { kind: 'failed', code: 'admission_refused', message: 'Plafond atteint.' });
    assert.equal(fake.requests.length, 0, 'nothing left without a permit');
  });
  await withProvider('openai', [{ events: [openaiText('{')], hang: true }], async engine => {
    const { input } = harness();
    const outcome = await engine.run(input());
    assert.equal(outcome.kind === 'failed' && outcome.code, 'timeout');
  }, { turnTimeoutMs: 200 });
});
