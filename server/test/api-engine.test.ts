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

type Seen = { texts: AgentText[]; billed: BilledRequest[]; usage: UsageObservation[]; calls: ToolCall[]; departed: boolean; continued: number[]; stages: string[] };

function harness(patch: Partial<RunInput> = {}) {
  const seen: Seen = { texts: [], billed: [], usage: [], calls: [], departed: false, continued: [], stages: [] };
  const input = (signal = new AbortController().signal): RunInput => ({
    turn, choice: { model: null, effort: null, speed: 'standard' }, signal,
    depart: () => { seen.departed = true; return { ok: true }; },
    continueTurn: round => { seen.continued.push(round); return { ok: true }; },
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
const openaiStop = (reason = 'stop') => sse({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
const openaiCall = (id: string, args: string) => sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, function: { name: 'web_search', arguments: args } }] } }] });
const stream = (parts: (string | Uint8Array)[]) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const part of parts) controller.enqueue(typeof part === 'string' ? new TextEncoder().encode(part) : part);
    controller.close();
  },
});
async function drain(parts: (string | Uint8Array)[]) {
  const events = [];
  for await (const event of sseEvents(stream(parts))) events.push(event);
  return events;
}
const openaiUsage = (prompt: number, completion: number) => sse({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 4 } } });

test('the SSE reader joins data lines, skips comments, accepts CRLF and split chunks, and drops an event cut off by the end', async () => {
  const events = await drain([': ping\r\n', 'event: delta\r\ndata: un\r\nda', 'ta: deux\r\n\r\n', 'data: {"a":1}\n\ndata: fin']);
  assert.deepEqual(events, [{ event: 'delta', data: 'un\ndeux' }, { event: 'message', data: '{"a":1}' }]);
  const split = new TextEncoder().encode('data: é\n\n');
  assert.deepEqual(await drain([split.subarray(0, 7), split.subarray(7)]), [{ event: 'message', data: 'é' }], 'a character split across chunks decodes whole');
});

test('the SSE reader counts a line in UTF-8 bytes, whatever the chunks, and refuses one over 1 MiB', async () => {
  const over = 'x'.repeat(MAX_SSE_LINE_BYTES + 1);
  await assert.rejects(drain(['data: ', over]), 'split across chunks');
  await assert.rejects(drain([`data: ${over}\n\n`]), 'in one chunk with its newline');
  const wide = 'é'.repeat(MAX_SSE_LINE_BYTES / 2);
  assert.ok(wide.length < MAX_SSE_LINE_BYTES && Buffer.byteLength(wide) === MAX_SSE_LINE_BYTES);
  await assert.rejects(drain([`data:${wide}\n\n`]), 'two-byte characters: under the cap in UTF-16 units, over it in bytes');
  const fits = 'x'.repeat(MAX_SSE_LINE_BYTES - 'data:'.length);
  assert.equal((await drain([`data:${fits}\n\n`]))[0]?.data.length, fits.length, 'a line of exactly 1 MiB is read');
});

test('the SSE reader does not count the CR of a CRLF line against its 1 MiB cap', async () => {
  const fits = 'x'.repeat(MAX_SSE_LINE_BYTES - 'data:'.length);
  assert.equal((await drain([`data:${fits}\r\n\r\n`]))[0]?.data.length, fits.length, 'a line of exactly 1 MiB ending in CRLF is read');
  assert.equal((await drain([`data:${fits}`, '\r', '\n\r\n']))[0]?.data.length, fits.length, 'the same line with its CR and LF in later chunks');
  await assert.rejects(drain([`data:${fits}x\r\n\r\n`]), 'one byte more is refused with CRLF');
  await assert.rejects(drain([`data:${fits}x\n\n`]), 'one byte more is refused with LF');
  await assert.rejects(drain([`data:${fits}xx`]), 'a pending line two bytes over is refused before its newline');
});

test('OpenAI streams its reply delta by delta, counts the real tokens and sends a structured, streamed request', async () => {
  let open = () => {};
  const gate = new Promise<void>(resolve => { open = resolve; });
  const [head, tail] = [REPLY.slice(0, 12), REPLY.slice(12)];
  await withProvider('openai', [{ events: [openaiText(head), openaiText(tail), openaiStop(), openaiUsage(120, 30), sse('[DONE]')], pauseBefore: 1, gate }], async (engine, fake) => {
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
    sse({ type: 'message_stop' }, 'message_stop'),
  ];
  await withProvider('anthropic', [{ events: toolTurn }, { events: answerTurn }], async (engine, fake) => {
    const { seen, input } = harness();
    const outcome = succeeded(await engine.run({ ...input(), tools: searchTool(seen) }));
    assert.equal(outcome.reply.reply, 'Bonjour depuis l’API');
    assert.deepEqual(seen.calls.map(call => [call.tool, call.arguments]), [['web_search', { query: 'météo' }]]);
    assert.deepEqual(seen.continued, [1], 'the second request took a permit of its own');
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
  const call = sse({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'web_search', args: { query: 'pluie' } }, thoughtSignature: 'ts-1' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 6, thoughtsTokenCount: 10 } });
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
  const scripts: Scripted[] = Array.from({ length: MAX_TOOL_ROUNDS + 1 }, (_, n) => ({ events: [openaiCall(`call_${n}`, `{"query":"q${n}"}`), openaiStop('tool_calls'), openaiUsage(10, 2), sse('[DONE]')] }));
  await withProvider('openai', scripts, async (engine, fake) => {
    const { seen, input } = harness();
    const outcome = await engine.run({ ...input(), tools: searchTool(seen) });
    assert.equal(outcome.kind === 'failed' && outcome.code, 'tool_blocked');
    assert.equal(seen.calls.length, MAX_TOOL_ROUNDS);
    assert.equal(fake.requests.length, MAX_TOOL_ROUNDS + 1);
    assert.deepEqual(fake.requests.map(r => r.body.tool_choice), [...Array<string>(MAX_TOOL_ROUNDS).fill('auto'), 'none']);
    assert.equal(seen.billed.length, MAX_TOOL_ROUNDS + 1, 'every request sent is billed, the refused one too');
    assert.deepEqual(seen.continued, Array.from({ length: MAX_TOOL_ROUNDS }, (_, n) => n + 1), 'each request after the first took its own permit');
  });
});

test('a tool the turn does not offer stops the turn without calling anything', async () => {
  const foreign = sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'shell', arguments: '{}' } }] } }] });
  await withProvider('openai', [{ events: [foreign, openaiStop('tool_calls'), sse('[DONE]')] }], async engine => {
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
  await withProvider('openai', [{ events: [openaiText(REPLY), openaiStop(), sse('[DONE]')] }], async engine => {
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

test('each request takes its permit once its key is ready, in the tick it leaves: a refused key, a cancel or a lost admission during the wait spends none', async () => {
  const answer: Scripted = { events: [openaiText(REPLY), openaiStop(), sse('[DONE]')] };
  const toolTurn: Scripted = { events: [openaiCall('call_1', '{"query":"q"}'), openaiStop('tool_calls'), sse('[DONE]')] };
  const sent = ['key1', 'depart', 'turn', 'fetch'];
  const cases = [
    { name: 'refused key', afterRead: false, fault: 'refused', code: 'unauthorized', log: ['key1'] },
    { name: 'cancel during the key wait', afterRead: false, fault: 'cancelled', code: 'cancelled', log: ['key1'] },
    { name: 'admission lost during the key wait', afterRead: false, fault: 'revoked', code: 'admission_refused', log: ['key1', 'depart refused'] },
    { name: 'ready key', afterRead: false, fault: null, code: 'succeeded', log: sent },
    { name: 'no continuation permit source', afterRead: true, fault: 'missing', code: 'admission_refused', log: sent },
    { name: 'refused key after a read', afterRead: true, fault: 'refused', code: 'unauthorized', log: [...sent, 'key2'] },
    { name: 'cancel during the key wait after a read', afterRead: true, fault: 'cancelled', code: 'cancelled', log: [...sent, 'key2'] },
    { name: 'admission lost during the key wait after a read', afterRead: true, fault: 'revoked', code: 'admission_refused', log: [...sent, 'key2', 'continue1 refused'] },
    { name: 'ready key after a read', afterRead: true, fault: null, code: 'succeeded', log: [...sent, 'key2', 'continue1', 'fetch'] },
  ] as const;
  const realFetch = globalThis.fetch;
  for (const { name, afterRead, fault, code, log: expected } of cases) {
    const fake = await startFakeProvider(afterRead ? [toolTurn, answer] : [answer]);
    const controller = new AbortController();
    const log: string[] = [];
    let keys = 0;
    let admitted = true;
    let permitTick = false;
    const engine = createApiEngine({
      provider: 'xai', apiKey: '', baseUrl: fake.baseUrl,
      getApiKey: async () => {
        keys += 1;
        log.push(`key${keys}`);
        await new Promise(setImmediate);
        if (keys === (afterRead ? 2 : 1)) {
          if (fault === 'refused') throw new Error('renouvellement refusé');
          if (fault === 'cancelled') controller.abort();
          if (fault === 'revoked') admitted = false;
        }
        return KEY;
      },
    });
    const permit = (what: string) => {
      if (!admitted) {
        log.push(`${what} refused`);
        return { ok: false as const, reason: 'Ce travail a changé pendant l’attente.' };
      }
      log.push(what);
      permitTick = true;
      queueMicrotask(() => { permitTick = false; });
      return { ok: true as const };
    };
    globalThis.fetch = (...args) => {
      log.push(permitTick ? 'fetch' : 'fetch after the permit tick');
      return realFetch(...args);
    };
    const { seen, input } = harness({ depart: () => permit('depart'), continueTurn: round => permit(`continue${round}`), onTurn: () => log.push('turn') });
    try {
      const request = input(controller.signal);
      if (fault === 'missing') delete request.continueTurn;
      const outcome = await engine.run({ ...request, ...(afterRead ? { tools: searchTool(seen) } : {}) });
      assert.equal(outcome.kind === 'failed' ? outcome.code : outcome.kind, code, name);
      assert.deepEqual(log, expected, name);
      assert.equal(fake.requests.length, log.filter(step => step === 'fetch').length, `${name}: one request per permit taken`);
      if (fault === 'refused') {
        assert.equal(outcome.kind === 'failed' && /rien envoyé/.test(outcome.message), !afterRead, `${name}: says nothing left only when nothing did`);
      }
    } finally {
      globalThis.fetch = realFetch;
      await engine.close();
      await fake.close();
    }
  }
});

test('a further request of the turn waits for its own permit: refused, it never leaves and no answer is kept', async () => {
  const toolTurn = { events: [openaiCall('call_1', '{"query":"q"}'), openaiStop('tool_calls'), openaiUsage(10, 2), sse('[DONE]')] };
  await withProvider('openai', [toolTurn, { events: [openaiText(REPLY), openaiStop(), sse('[DONE]')] }], async (engine, fake) => {
    const { seen, input } = harness({ continueTurn: round => { seen.continued.push(round); return { ok: false, reason: 'Plafond du jour atteint.' }; } });
    const outcome = await engine.run({ ...input(), tools: searchTool(seen) });
    assert.deepEqual(outcome, { kind: 'failed', code: 'admission_refused', message: 'Plafond du jour atteint.' });
    assert.deepEqual(seen.continued, [1]);
    assert.equal(fake.requests.length, 1, 'only the first request left');
  });
  await withProvider('openai', [toolTurn, { events: [openaiText(REPLY), openaiStop(), sse('[DONE]')] }], async (engine, fake) => {
    const { seen, input } = harness();
    const { continueTurn: _dropped, ...bare } = input();
    const outcome = await engine.run({ ...bare, tools: searchTool(seen) });
    assert.equal(outcome.kind === 'failed' && outcome.code, 'admission_refused', 'without a permit source, no further request leaves');
    assert.equal(fake.requests.length, 1);
  });
});

test('a stream that ends without its terminal marker, or with a bad stop reason, fails cleanly and calls no tool', async () => {
  const cases: [ApiEngineKind, string, Scripted][] = [
    ['openai', 'OpenAI without [DONE]', { events: [openaiCall('call_1', '{"query":"q"}'), openaiStop('tool_calls')] }],
    ['openai', 'OpenAI with [DONE] but no finish_reason', { events: [openaiCall('call_1', '{"query":"q"}'), sse('[DONE]')] }],
    ['openai', 'OpenAI cut at its length', { events: [openaiText(REPLY), openaiStop('length'), sse('[DONE]')] }],
    ['openai', 'OpenAI filtered', { events: [openaiText(REPLY), openaiStop('content_filter'), sse('[DONE]')] }],
    ['openai', 'OpenAI with a malformed frame', { events: [openaiCall('call_1', '{"query":"q"}'), 'data: {"choices":[{"delta":\n\n', openaiStop('tool_calls'), sse('[DONE]')] }],
    ['openai', 'OpenAI with a frame cut by the end of the stream', { events: [openaiCall('call_1', '{"query":"q"}'), openaiStop('tool_calls'), 'data: [DONE]'] }],
    ['anthropic', 'Anthropic without message_stop', { events: [
      sse({ type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 5, output_tokens: 1 } } }, 'message_start'),
      sse({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'web_search', input: {} } }, 'content_block_start'),
      sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"q"}' } }, 'content_block_delta'),
      sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } }, 'message_delta'),
    ] }],
    ['anthropic', 'Anthropic cut at max_tokens', { events: [
      sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
      sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: REPLY } }, 'content_block_delta'),
      sse({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, 'message_delta'),
      sse({ type: 'message_stop' }, 'message_stop'),
    ] }],
    ['openai', 'OpenAI with [DONE] before its finish_reason', { events: [openaiCall('call_1', '{"query":"q"}'), sse('[DONE]'), openaiStop('tool_calls')] }],
    ['openai', 'OpenAI with a frame after [DONE]', { events: [openaiCall('call_1', '{"query":"q"}'), openaiStop('tool_calls'), sse('[DONE]'), openaiUsage(10, 2)] }],
    ['anthropic', 'Anthropic with message_stop before its stop_reason', { events: [
      sse({ type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 5, output_tokens: 1 } } }, 'message_start'),
      sse({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'web_search', input: {} } }, 'content_block_start'),
      sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"q"}' } }, 'content_block_delta'),
      sse({ type: 'message_stop' }, 'message_stop'),
      sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } }, 'message_delta'),
    ] }],
    ['gemini', 'Gemini without finishReason', { events: [sse({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'web_search', args: { query: 'q' } } }] } }] })] }],
    ['gemini', 'Gemini cut at MAX_TOKENS', { events: [sse({ candidates: [{ content: { role: 'model', parts: [{ text: REPLY }] }, finishReason: 'MAX_TOKENS' }] })] }],
    ['gemini', 'Gemini with an unknown finishReason', { events: [sse({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'web_search', args: {} } }] }, finishReason: 'MALFORMED_FUNCTION_CALL' }] })] }],
  ];
  for (const [provider, name, script] of cases) {
    await withProvider(provider, [script], async (engine, fake) => {
      const { seen, input } = harness();
      const outcome = await engine.run({ ...input(), tools: searchTool(seen) });
      assert.equal(outcome.kind, 'failed', name);
      assert.ok(outcome.kind === 'failed' && ['invalid_output', 'turn_failed'].includes(outcome.code), `${name}: ${outcome.kind === 'failed' ? outcome.code : ''}`);
      assert.equal(seen.calls.length, 0, `${name}: no tool ran`);
      assert.equal(fake.requests.length, 1, `${name}: no further request`);
      assert.equal(seen.billed.length, 1, `${name}: the request that left is billed`);
    });
  }
});

test('the ledger names the model the provider says it served, not the one asked for', async () => {
  const billed: BilledRequest[][] = [];
  await withProvider('gemini', [{ events: [sse({ modelVersion: 'gemini-2.5-flash-preview-09-2026', candidates: [{ content: { role: 'model', parts: [{ text: REPLY }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } })] }], async engine => {
    const { seen, input } = harness();
    succeeded(await engine.run({ ...input(), choice: { model: 'gemini-2.5-flash', effort: null, speed: 'standard' } }));
    billed.push(seen.billed);
  });
  await withProvider('openai', [{ events: [sse({ model: 'gpt-5.1-2026-11-13', choices: [{ index: 0, delta: { content: REPLY } }] }), openaiStop(), sse('[DONE]')] }], async engine => {
    const { seen, input } = harness();
    succeeded(await engine.run(input()));
    billed.push(seen.billed);
  });
  assert.deepEqual(billed.map(rows => rows.map(row => row.model)), [['gemini-2.5-flash-preview-09-2026'], ['gpt-5.1-2026-11-13']]);
  assert.ok(!apiModels('gemini').some(model => model.id === 'gemini-3-pro-preview'), 'a retired model is not offered');
});

test('Gemini gets back the id of each function call with its response', async () => {
  const calls = sse({ candidates: [{ content: { role: 'model', parts: [
    { functionCall: { id: 'fc-a', name: 'web_search', args: { query: 'un' } } },
    { functionCall: { id: 'fc-b', name: 'web_search', args: { query: 'deux' } } },
  ] }, finishReason: 'STOP' }] });
  const answer = sse({ candidates: [{ content: { role: 'model', parts: [{ text: REPLY }] }, finishReason: 'STOP' }] });
  await withProvider('gemini', [{ events: [calls] }, { events: [answer] }], async (engine, fake) => {
    const { seen, input } = harness();
    succeeded(await engine.run({ ...input(), tools: searchTool(seen) }));
    assert.deepEqual(seen.calls.map(call => call.callId), ['fc-a', 'fc-b']);
    const contents = fake.requests[1]?.body.contents as { parts: { functionResponse: { id?: string; name: string } }[] }[];
    assert.deepEqual(contents[2]?.parts.map(part => [part.functionResponse.id, part.functionResponse.name]), [['fc-a', 'web_search'], ['fc-b', 'web_search']]);
  });
});

test('each provider receives the images of a turn in its own image blocks, next to the text', async () => {
  const images = [{ mediaType: 'image/png', data: 'aW1hZ2U=', sha256: 'a'.repeat(64) }];
  const anthropicAnswer = [
    sse({ type: 'message_start', message: { id: 'msg_i', model: 'claude-sonnet-5-5', usage: { input_tokens: 10, output_tokens: 1 } } }, 'message_start'),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: REPLY } }, 'content_block_delta'),
    sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }, 'message_delta'),
    sse({ type: 'message_stop' }, 'message_stop'),
  ];
  const scripts: Record<'openai' | 'anthropic' | 'gemini', string[]> = {
    openai: [openaiText(REPLY), openaiStop(), sse('[DONE]')],
    anthropic: anthropicAnswer,
    gemini: [sse({ candidates: [{ content: { role: 'model', parts: [{ text: REPLY }] }, finishReason: 'STOP' }] })],
  };
  const seenBodies: Partial<Record<ApiEngineKind, unknown>> = {};
  for (const provider of ['openai', 'anthropic', 'gemini'] as const) {
    await withProvider(provider, [{ events: scripts[provider] }], async (engine, fake) => {
      const { input } = harness();
      succeeded(await engine.run({ ...input(), turn: { ...turn, images } }));
      const body = fake.requests[0]?.body;
      seenBodies[provider] = provider === 'openai' ? (body?.messages as unknown[])[1]
        : provider === 'anthropic' ? (body?.messages as unknown[])[0] : (body?.contents as unknown[])[0];
    });
  }
  assert.deepEqual(seenBodies.openai, { role: 'user', content: [{ type: 'text', text: turn.input }, { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } }] });
  assert.deepEqual(seenBodies.anthropic, { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } }, { type: 'text', text: turn.input }] });
  assert.deepEqual(seenBodies.gemini, { role: 'user', parts: [{ text: turn.input }, { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } }] });
});
