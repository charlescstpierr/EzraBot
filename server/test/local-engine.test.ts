import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, withApiCapabilities } from '../src/admission.js';
import { createApiEngine, MAX_CATALOG_BYTES } from '../src/api-engine.js';
import { ApiProviderConfigError, childEnv, takeApiProviderConfig } from '../src/child-env.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import { createEngineRouter } from '../src/engine-pool.js';
import type { Engine, RunInput } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { CommandSchema, DiagnosticsSchema } from '../src/protocol.js';
import { openStore, type StoreOptions } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { sse } from './fixtures/fake-provider.js';
import { pcSession, sessionFetch as fetch } from './fixtures/pc-session.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));
const mascots = loadMascots(join(root, 'assets/mascots.json'));
const REPLY = JSON.stringify({ reply: 'Réponse du modèle local', deliverable: null });
const MODELS = ['qwen2.5:14b', 'meta-llama/Llama-3.3-70B', 'llama3.2:latest'];
const tempPath = () => join(mkdtempSync(join(tmpdir(), 'mino-local-')), 'mino.sqlite');

type Seen = { path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> };
/** Ollama answers one tool call, then the reply. A whole turn: two requests, the second reports its usage late. */
type Turn = 'tool-then-reply' | 'reply-without-usage';

/**
 * An OpenAI-compatible server as strict as a local one: it lists its models, and answers HTTP 400 to `reasoning_effort`,
 * to a strict JSON schema, to `max_completion_tokens`, and to an authorization header other than the expected one.
 */
async function startFakeOllama(options: { key?: string; turn?: Turn } = {}) {
  const seen: Seen[] = [];
  let chats = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {};
      seen.push({ path: req.url ?? '', headers: req.headers, body });
      const refuse = (why: string) => { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: why } })); };
      if (req.headers.authorization !== (options.key ? `Bearer ${options.key}` : undefined)) return refuse('authorization');
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [...MODELS, 'bad model id', '../escape'].map(id => ({ id, object: 'model', owned_by: 'library' })) }));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return refuse('route');
      if ('reasoning_effort' in body) return refuse('reasoning_effort is not supported');
      if ('max_completion_tokens' in body) return refuse('max_completion_tokens is not supported');
      if ((body.response_format as { type?: string } | undefined)?.type !== 'json_object') return refuse('response_format');
      const model = String(body.model);
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
        sse({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model, system_fingerprint: 'fp_ollama', choices: [{ index: 0, delta, finish_reason: finish }] });
      const usage = (prompt: number, completion: number) => sse({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model, choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } });
      chats += 1;
      const events = options.turn === 'reply-without-usage'
        ? [chunk({ role: 'assistant', content: REPLY.slice(0, 10) }), chunk({ content: REPLY.slice(10) }), chunk({}, 'stop')]
        : chats % 2 === 1
          // Ollama sends a tool call whole, in one chunk and without `index`.
          ? [chunk({ role: 'assistant', content: '', tool_calls: [{ id: 'call_ollama', type: 'function', function: { name: 'web_search', arguments: '{"query":"météo"}' } }] }), chunk({}, 'tool_calls'), usage(40, 8)]
          : [chunk({ role: 'assistant', content: REPLY.slice(0, 10) }), chunk({ content: REPLY.slice(10) }), chunk({}, 'stop'), usage(60, 12)];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end([...events, sse('[DONE]')].join(''));
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    seen,
    chats: () => seen.filter(request => request.path === '/v1/chat/completions'),
    async close() {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    },
  };
}

const freePort = () => new Promise<number>(done => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as AddressInfo;
    probe.close(() => done(port));
  });
});

function fakeCodex(): Engine {
  const models = [{ id: 'fake', displayName: 'Fake', isDefault: true, efforts: ['low'], defaultEffort: 'low', speeds: [] }];
  return {
    status: () => ({ state: 'ready', account: 'chatgpt', models }),
    catalog: async () => ({ state: 'ready', account: 'chatgpt', models }),
    run: async (): Promise<EngineOutcome> => { throw new Error('Codex must not run'); },
    onUsage: () => () => {},
    close: async () => {},
  };
}

const searchTools = { forClaim: () => ({
  specs: [{ name: 'web_search', description: 'Recherche.', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
  call: async () => ({ success: true, text: 'résultats' }),
}) };

const WITH_LOCAL: Partial<StoreOptions> = {
  policy: withApiCapabilities(withApiCapabilities(DEFAULT_POLICY, ['openai']), ['local']),
  engines: { default: 'codex', configured: ['codex', 'openai', 'local'], tools: ['codex', 'openai', 'local'] },
  chatCapacity: 2,
};

test('a model id may hold `:` and `/`, never a space, a control character or `..`', () => {
  const configure = (model: string) => CommandSchema.safeParse({ type: 'bot.configure', requestId: randomUUID(), botId: 'nova', model, effort: null, speed: 'standard', engine: 'local' }).success;
  for (const model of [...MODELS, 'gpt-5.1', 'claude-opus-5-5', 'x'.repeat(120)]) assert.equal(configure(model), true, model);
  for (const model of ['', 'qwen 2.5', 'qwen\n', 'qwen\u0000', '../etc', 'meta-llama/../x', 'a..b', '/abs', ':tag', 'x'.repeat(121), 'é']) {
    assert.equal(configure(model), false, JSON.stringify(model));
  }
});

test('the local server is configured by its loopback address alone; its key leaves the environment and never reaches a child', () => {
  const bare: NodeJS.ProcessEnv = { MINO_LOCAL_BASE_URL: 'http://127.0.0.1:11434/v1/', PATH: '/bin' };
  assert.deepEqual(takeApiProviderConfig(bare), { local: { apiKey: '', baseUrl: 'http://127.0.0.1:11434/v1' } });
  assert.deepEqual(bare, { PATH: '/bin' });

  const keyed: NodeJS.ProcessEnv = { MINO_LOCAL_BASE_URL: 'https://127.0.0.2:8000/v1', MINO_LOCAL_API_KEY: 'vllm-synthetic-key', MINO_LOCAL_MODEL: 'meta-llama/Llama-3.3-70B' };
  assert.deepEqual(takeApiProviderConfig(keyed), { local: { apiKey: 'vllm-synthetic-key', baseUrl: 'https://127.0.0.2:8000/v1', model: 'meta-llama/Llama-3.3-70B' } });
  assert.deepEqual(keyed, {}, 'the key, the address and the model leave the environment');
  assert.deepEqual(childEnv({ MINO_LOCAL_API_KEY: 'k', MINO_LOCAL_BASE_URL: 'u', MINO_LOCAL_MODEL: 'm', HOME: '/h' }), { HOME: '/h' });
  assert.deepEqual(takeApiProviderConfig({ MINO_LOCAL_BASE_URL: 'http://[::1]:11434/v1' }).local?.baseUrl, 'http://[::1]:11434/v1');

  for (const url of ['http://localhost:11434/v1', 'https://localhost:8000/v1', 'http://localhost.example.com:11434/v1', 'http://192.168.1.10:11434/v1', 'https://ollama.example.com/v1', 'http://user:pw@127.0.0.1:11434/v1',
    'http://127.0.0.1:11434/v1?x=1', 'http://127.0.0.1:11434/v1#f', 'ftp://127.0.0.1/v1', 'pas une adresse']) {
    assert.throws(() => takeApiProviderConfig({ MINO_LOCAL_BASE_URL: url }), ApiProviderConfigError, url);
  }
  assert.throws(() => takeApiProviderConfig({ MINO_LOCAL_BASE_URL: 'https://ollama.example.com/v1' }), /doit viser cet ordinateur/, 'https off this computer is not local');
  assert.throws(() => takeApiProviderConfig({ MINO_LOCAL_BASE_URL: 'http://localhost:11434/v1' }), /IP de bouclage littérale : 127\.0\.0\.1 .* ou \[::1\].*localhost est refusé/,
    'a name is resolved by DNS, so only a literal loopback IP is local');
  for (const url of ['http://127.1:11434/v1', 'http://0x7f000001:11434/v1', 'http://2130706433:11434/v1', 'http://0177.0.0.1:11434/v1', 'http://127.0.0.01:11434/v1']) {
    assert.throws(() => takeApiProviderConfig({ MINO_LOCAL_BASE_URL: url }), /IP de bouclage littérale/, `${url} only becomes 127.0.0.1 after URL normalization`);
  }
  assert.deepEqual(takeApiProviderConfig({ OPENAI_API_KEY: 'k', MINO_OPENAI_BASE_URL: 'http://localhost:9/v1' }).openai?.baseUrl, 'http://localhost:9/v1', 'cloud rules are unchanged');
  assert.throws(() => takeApiProviderConfig({ MINO_LOCAL_API_KEY: 'k' }), /exigent MINO_LOCAL_BASE_URL/);
  assert.throws(() => takeApiProviderConfig({ MINO_LOCAL_BASE_URL: 'http://127.0.0.1:11434/v1', MINO_LOCAL_MODEL: 'qwen 2.5' }), /MINO_LOCAL_MODEL/);
});

test('a local chat call has its own budget at a known zero cost and never takes from OpenAI', () => {
  const policy = withApiCapabilities(DEFAULT_POLICY, ['openai', 'local']);
  assert.deepEqual(policy.capabilities['local.chat'], { budget: 'local', cost: { kind: 'known', currency: 'USD', micros: 0 } });
  assert.deepEqual(policy.budgets.local, { callsPerDay: 200, spendPerDay: { currency: 'USD', micros: 0 } });
  assert.equal(policy.capabilities['openai.chat']?.budget, 'openai');
  const ceiling = withApiCapabilities({ ...DEFAULT_POLICY, budgets: { ...DEFAULT_POLICY.budgets, local: { callsPerDay: 7 } } }, ['local']);
  assert.deepEqual(ceiling.budgets.local, { callsPerDay: 7, spendPerDay: { currency: 'USD', micros: 0 } }, 'MINO_BUDGETS keeps its ceiling');
});

test('a stopped local server leaves the engine unavailable with a readable message, and a turn sends nothing', async () => {
  const engine = createApiEngine({ provider: 'local', apiKey: '', baseUrl: `http://127.0.0.1:${await freePort()}/v1` });
  try {
    assert.equal(engine.status().state, 'starting');
    const status = await engine.catalog();
    assert.equal(status.state, 'unavailable');
    assert.match(status.state === 'unavailable' ? status.message : '', /Ollama \/ vLLM ne répond pas.*MINO_LOCAL_BASE_URL/);
    assert.equal(engine.status().state, 'unavailable');
    let departed = false;
    const outcome = await engine.run({
      turn: { baseInstructions: '', input: '', outputSchema: {} as RunInput['turn']['outputSchema'] }, choice: { model: 'qwen2.5:14b', effort: null, speed: 'standard' },
      signal: new AbortController().signal, depart: () => { departed = true; return { ok: true }; }, onStage: () => {}, onThread: () => {}, onTurn: () => {},
    });
    assert.equal(outcome.kind === 'failed' && outcome.code, 'provider_unavailable');
    assert.equal(departed, false, 'no budget slot was used');
  } finally {
    await engine.close();
  }
});

/** A local server that accepts each connection and calls `answer`; `hang` never answers. */
async function startRawServer(answer: (res: import('node:http').ServerResponse) => void) {
  const server = createServer((_req, res) => answer(res));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    },
  };
}

test('cancelling a turn while /v1/models hangs ends the turn at once as cancelled, and keeps the status', async () => {
  const hung = await startRawServer(() => {});
  const engine = createApiEngine({ provider: 'local', apiKey: '', baseUrl: hung.baseUrl });
  const controller = new AbortController();
  let departed = false;
  try {
    const started = performance.now();
    setTimeout(() => controller.abort(), 50);
    const outcome = await engine.run({
      turn: { baseInstructions: '', input: '', outputSchema: {} as RunInput['turn']['outputSchema'] }, choice: { model: 'qwen2.5:14b', effort: null, speed: 'standard' },
      signal: controller.signal, depart: () => { departed = true; return { ok: true }; }, onStage: () => {}, onThread: () => {}, onTurn: () => {},
    });
    const elapsed = performance.now() - started;
    assert.equal(outcome.kind, 'cancelled', JSON.stringify(outcome));
    assert.ok(elapsed < 500, `settled in ${Math.round(elapsed)} ms`);
    assert.equal(departed, false);
    assert.equal(engine.status().state, 'starting', 'an aborted probe says nothing about the server');
  } finally {
    await engine.close();
    await hung.close();
  }
});

test('a /v1/models body larger than the byte cap is refused with its own message, counted in UTF-8 bytes', async () => {
  // Each `é` is two UTF-8 bytes: the body holds fewer characters than the cap but more bytes.
  const padding = 'é'.repeat(MAX_CATALOG_BYTES / 2);
  const oversized = await startRawServer(res => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen2.5:14b', object: 'model', note: padding }] }));
  });
  try {
    const status = await createApiEngine({ provider: 'local', apiKey: '', baseUrl: oversized.baseUrl }).catalog();
    assert.equal(status.state, 'unavailable');
    const message = status.state === 'unavailable' ? status.message : '';
    assert.match(message, /Le catalogue local dépasse la taille maximale autorisée/);
    assert.doesNotMatch(message, /n’annonce aucun modèle/);
  } finally {
    await oversized.close();
  }
});

test('the catalog lists the local models with a safe id, and MINO_LOCAL_MODEL is the default when the server holds it', async () => {
  const fake = await startFakeOllama({ key: 'vllm-synthetic-key' });
  try {
    const keyed = createApiEngine({ provider: 'local', apiKey: 'vllm-synthetic-key', baseUrl: fake.baseUrl, model: 'meta-llama/Llama-3.3-70B' });
    const status = await keyed.catalog();
    assert.equal(status.state, 'ready');
    const models = status.state === 'ready' ? status.models : [];
    assert.deepEqual(models.map(model => model.id), MODELS, 'ids with a space or `..` are left out');
    assert.deepEqual(models.filter(model => model.isDefault).map(model => model.id), ['meta-llama/Llama-3.3-70B']);
    assert.deepEqual(models[0]?.efforts, ['medium']);
    const missing = await createApiEngine({ provider: 'local', apiKey: 'vllm-synthetic-key', baseUrl: fake.baseUrl, model: 'absent:1b' }).catalog();
    assert.equal(missing.state === 'ready' && missing.models.find(model => model.isDefault)?.id, 'qwen2.5:14b');
    const unkeyed = await createApiEngine({ provider: 'local', apiKey: '', baseUrl: fake.baseUrl }).catalog();
    assert.match(unkeyed.state === 'unavailable' ? unkeyed.message : '', /HTTP 400/, 'the server that wants a key refuses the list');
  } finally {
    await fake.close();
  }
});

test('a local model with `:` or `/` in its id is configured over HTTP, streams a tool loop and writes a zero-cost local ledger row', async () => {
  const fake = await startFakeOllama();
  const port = await freePort();
  const store = openStore({ path: tempPath(), mascots, ...WITH_LOCAL });
  const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex: fakeCodex(), local: createApiEngine({ provider: 'local', apiKey: '', baseUrl: fake.baseUrl }) } });
  const worker = createWorker({ store, engines: { chat: router, doc: fakeCodex() }, tools: searchTools });
  const csrf = 'c'.repeat(64);
  const server = createHttpServer({ sessions: pcSession(port).sessions, store, worker, engine: router, port, root, csrfToken: csrf, reads: { mcp: false, webSearch: true, browser: false, composio: false } });
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done));
  const post = (body: object) => fetch(`http://127.0.0.1:${port}/api/commands`, {
    method: 'POST', headers: { origin: `http://127.0.0.1:${port}`, 'x-mino-csrf': csrf, 'content-type': 'application/json' }, body: JSON.stringify({ requestId: randomUUID(), ...body }),
  });
  try {
    for (const model of ['meta-llama/Llama-3.3-70B', 'qwen2.5:14b']) {
      const saved = await post({ type: 'bot.configure', botId: 'nova', model, effort: null, speed: 'standard', engine: 'local' });
      assert.equal(saved.status, 200, await saved.clone().text());
    }
    const absent = await post({ type: 'bot.configure', botId: 'nova', model: 'mistral:7b', effort: null, speed: 'standard' });
    assert.equal(absent.status, 422, 'a model the server does not hold is refused');
    assert.equal((await absent.json() as { code: string }).code, 'choice_unavailable');
    const unconfigured = await post({ type: 'bot.configure', botId: 'nova', model: null, effort: null, speed: 'standard', engine: 'claude' });
    const refused = [unconfigured.status, (await unconfigured.json() as { code: string }).code];
    assert.deepEqual(refused, [422, 'choice_unavailable'], 'an engine this server lacks is refused');
    assert.equal(store.botEngine('nova'), 'local');
    assert.equal(store.botChoice('nova')?.model, 'qwen2.5:14b');

    assert.equal((await post({ type: 'message.send', botId: 'nova', text: 'Quel temps fait-il ?', attachments: [] })).status, 200);
    worker.kick();
    await worker.idle();
    const attempt = store.view().works.find(work => work.botId === 'nova')?.attempt;
    assert.equal(attempt?.state, 'succeeded', attempt?.error ?? '');
    assert.equal(attempt?.engine, 'local');
    assert.equal(attempt?.used?.model, 'qwen2.5:14b');
    assert.ok(store.view().messages.some(message => message.role === 'assistant' && message.text === 'Réponse du modèle local'));

    const chats = fake.chats();
    assert.equal(chats.length, 2, 'one request for the tool call, one for the reply');
    for (const { headers, body } of chats) {
      assert.equal(headers.authorization, undefined, 'no key, no authorization header');
      assert.equal('reasoning_effort' in body, false);
      assert.deepEqual(body.response_format, { type: 'json_object' });
      assert.equal(body.model, 'qwen2.5:14b');
      assert.match(String((body.messages as { content: string }[])[0]?.content), /uniquement un objet JSON conforme à ce schéma/);
    }
    const replayed = (chats[1]?.body.messages as { role: string; tool_call_id?: string }[]).slice(-2);
    assert.deepEqual(replayed.map(message => [message.role, message.tool_call_id]), [['assistant', undefined], ['tool', 'call_ollama']]);

    const diagnostics = DiagnosticsSchema.parse(JSON.parse(await (await fetch(`http://127.0.0.1:${port}/api/diagnostics`)).text()));
    assert.deepEqual(diagnostics.usageToday.providers, [{ provider: 'local', requests: 2, inputTokens: 100, outputTokens: 20, unknownUsageCount: 0, knownCostUsdMicros: 0, unknownCostCount: 0 }]);
    const local = diagnostics.budgets.find(budget => budget.budget === 'local');
    assert.deepEqual([local?.capabilities, local?.calls, local?.knownMicros, local?.unpricedCalls], [['local.chat', 'local.document'], 2, 0, 0]);
    assert.equal(diagnostics.budgets.find(budget => budget.budget === 'openai')?.calls, 0, 'OpenAI quota untouched');
    assert.deepEqual(diagnostics.providers.find(provider => provider.engine === 'local'), { engine: 'local', configured: true, isDefault: false, state: 'ready', models: MODELS });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    await worker.close();
    await router.close();
    store.close();
    await fake.close();
  }
});

test('a local reply without a usage chunk succeeds and counts its tokens as unknown, never as a cloud cost', async () => {
  const fake = await startFakeOllama({ turn: 'reply-without-usage' });
  const engine = createApiEngine({ provider: 'local', apiKey: '', baseUrl: fake.baseUrl });
  const billed: unknown[] = [];
  try {
    const outcome = await engine.run({
      turn: { baseInstructions: 'Réponds.', input: 'Bonjour', outputSchema: {} as RunInput['turn']['outputSchema'] }, choice: { model: 'llama3.2:latest', effort: null, speed: 'standard' },
      signal: new AbortController().signal, depart: () => ({ ok: true }), onStage: () => {}, onThread: () => {}, onTurn: () => {}, onBilled: request => billed.push(request),
    });
    assert.equal(outcome.kind, 'succeeded', outcome.kind === 'failed' ? outcome.message : '');
    assert.deepEqual(billed, [{ provider: 'local', model: 'llama3.2:latest', inputTokens: null, outputTokens: null }]);
  } finally {
    await engine.close();
    await fake.close();
  }
});

/** Starts the real server until `until` shows in its output, then stops it. Returns the output and the exit code if it exited. */
async function boot(env: NodeJS.ProcessEnv, until: (out: string) => boolean): Promise<{ out: string; code: number | null; port: number }> {
  const dir = mkdtempSync(join(tmpdir(), 'mino-local-boot-'));
  const port = await freePort();
  const child = spawn(process.execPath, [MAIN], {
    env: { PATH: process.env.PATH ?? '', HOME: dir, MINO_DATA_DIR: join(dir, 'data'), MINO_PORT: String(port), MINO_CODEX_BIN: join(dir, 'no-codex'), MINO_DEVICE_URL: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let out = '';
  let code: number | null = null;
  child.stdout!.on('data', chunk => { out += chunk; });
  child.stderr!.on('data', chunk => { out += chunk; });
  const exited = new Promise<void>(done => child.once('exit', status => { code = status; done(); }));
  try {
    for (const end = Date.now() + 20_000; !until(out) && code === null; await new Promise(r => setTimeout(r, 20))) {
      if (Date.now() > end) throw new Error(`timed out:\n${out}`);
    }
    return { out, code, port };
  } finally {
    if (code === null) child.kill('SIGTERM');
    await exited;
  }
}

test('the server boots with a stopped local server as its default engine and reports it unavailable', async () => {
  const dead = await freePort();
  const { out, code } = await boot({ MINO_CHAT_ENGINE: 'local', MINO_LOCAL_BASE_URL: `http://127.0.0.1:${dead}/v1` },
    text => text.includes('"event":"engine"'));
  assert.equal(code, null, out);
  assert.match(out, /"event":"ready"/);
  assert.match(out, /"event":"engine","state":"unavailable"/);
});

test('the server refuses to start with a local address off this computer', async () => {
  const { out, code } = await boot({ MINO_LOCAL_BASE_URL: 'http://192.168.1.10:11434/v1' }, () => false);
  assert.equal(code, 1);
  assert.match(out, /MINO_LOCAL_BASE_URL doit viser cet ordinateur par une IP de bouclage littérale/);
});
