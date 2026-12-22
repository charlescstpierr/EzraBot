import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AdmissionPolicy, Budgets } from '../src/admission-protocol.js';
import { DEFAULT_POLICY, withApiCapabilities } from '../src/admission.js';
import { apiModels, createApiEngine } from '../src/api-engine.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import { createEngineRouter } from '../src/engine-pool.js';
import type { Engine, RunInput } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { DiagnosticsSchema, type ApiEngineKind, type DispatchOutcome } from '../src/protocol.js';
import { openStore, type Store, type StoreOptions } from '../src/store.js';
import { PRICING_VERSION, RATES, costUsdMicros, type PricedEngineKind } from '../src/usage-ledger.js';
import { createWorker } from '../src/worker.js';
import { sse, startFakeProvider, type Scripted } from './fixtures/fake-provider.js';
import { UNDO_V19 } from './fixtures/undo-v19.js';
import { UNDO_V25 } from './fixtures/undo-v25.js';
import { UNDO_V28 } from './fixtures/undo-v28.js';
import { pcSession, sessionFetch as fetch } from './fixtures/pc-session.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const mascots = loadMascots(join(root, 'assets/mascots.json'));
const KEY = 'sk-synthetic-ledger-not-a-secret';
const REPLY = JSON.stringify({ reply: 'Réponse API', deliverable: null });
const tempPath = () => join(mkdtempSync(join(tmpdir(), 'mino-usage-')), 'mino.sqlite');
const WITH_OPENAI: Partial<StoreOptions> = {
  policy: withApiCapabilities(DEFAULT_POLICY, ['openai']),
  engines: { default: 'codex', configured: ['codex', 'openai'], tools: ['codex', 'openai'] },
  chatCapacity: 2,
};
const open = (path: string, options: Partial<StoreOptions> = {}) => openStore({ path, mascots, ...options });
const raw = <T>(path: string, read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(path);
  try {
    return read(db);
  } finally {
    db.close();
  }
};

function ok(outcome: DispatchOutcome): DispatchOutcome & { ok: true } {
  assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.code}: ${outcome.message}`);
  return outcome as DispatchOutcome & { ok: true };
}
const say = (store: Store, botId: string, text = 'Bonjour') => ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId, text, attachments: [] }));
const pin = (store: Store, botId: string, engine: string | null) =>
  store.dispatch({ type: 'bot.configure', requestId: randomUUID(), botId, model: null, effort: null, speed: 'standard', engine });
const lastAttempt = (store: Store, botId: string) => store.view().works.filter(work => work.botId === botId).at(-1)?.attempt;

/** A Codex stand-in that answers at once and counts its runs. */
function fakeCodex(): Engine & { readonly runs: number } {
  let runs = 0;
  return {
    get runs() { return runs; },
    status: () => ({ state: 'ready', account: 'chatgpt', models: [{ id: 'fake', displayName: 'Fake', isDefault: true, efforts: ['low'], defaultEffort: 'low', speeds: [] }] }),
    catalog: async () => ({ state: 'ready', account: 'chatgpt', models: [{ id: 'fake', displayName: 'Fake', isDefault: true, efforts: ['low'], defaultEffort: 'low', speeds: [] }] }),
    async run(input: RunInput): Promise<EngineOutcome> {
      runs += 1;
      input.onThread(`t-${runs}`);
      if (!input.depart().ok) return { kind: 'failed', code: 'admission_refused', message: 'refusé' };
      input.onTurn(`u-${runs}`);
      return { kind: 'succeeded', reply: { reply: 'Réponse Codex', deliverable: null }, used: { model: 'fake', effort: 'low', speed: 'standard' }, threadId: `t-${runs}`, turnId: `u-${runs}` };
    },
    onUsage: () => () => {},
    close: async () => {},
  };
}

const openaiReply = (prompt: number | null, completion: number | null): Scripted => ({
  events: [
    sse({ choices: [{ index: 0, delta: { content: REPLY } }] }),
    sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    ...(prompt === null || completion === null ? [] : [sse({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion } })]),
    sse('[DONE]'),
  ],
});

test('a cost is exact in microdollars, rounded up per side, and unknown — never zero — without counts or a rate', () => {
  assert.equal(costUsdMicros('anthropic', 'claude-sonnet-5-5', 1000, 500), 2 * 1000 + 10 * 500);
  assert.equal(costUsdMicros('openai', 'gpt-5-nano', 3, 1), 2, '0.15 and 0.4 microdollars each round up to 1');
  assert.equal(costUsdMicros('anthropic', 'claude-haiku-5-5', 100_000, 0), 10_000, 'at the threshold, the base rate');
  assert.equal(costUsdMicros('anthropic', 'claude-haiku-5-5', 200_000, 1000), 100_000 + 2_500, 'past it, the long-context rate for the whole request');
  assert.equal(costUsdMicros('gemini', 'gemini-2.5-flash', 0, 0), 0, 'zero tokens really cost zero');
  assert.equal(costUsdMicros('openai', 'gpt-unknown', 10, 10), null);
  assert.equal(costUsdMicros('openai', 'gpt-5', null, 10), null);
  assert.equal(costUsdMicros('openai', 'gpt-5', 10, null), null);
  assert.equal(costUsdMicros('codex', 'gpt-5', 10, 10), null, 'a subscription CLI has no price per request');
  assert.equal(costUsdMicros('local', 'qwen2.5:14b', 10_000, 500), 0, 'a local model costs zero');
  assert.equal(costUsdMicros('local', 'qwen2.5:14b', null, 500), null, 'without counts, even a local cost is not written');
  for (const provider of Object.keys(RATES) as PricedEngineKind[]) {
    for (const model of apiModels(provider)) assert.ok(RATES[provider][model.id], `${provider}/${model.id} is offered only with a rate`);
    assert.equal(apiModels(provider).filter(model => model.isDefault).length, 1);
  }
});

test('a pinned character runs on its provider, the ledger keeps its tokens and cost, and another character stays on the default', async () => {
  const fake = await startFakeProvider([openaiReply(1000, 200)]);
  const path = tempPath();
  const store = open(path, WITH_OPENAI);
  const codex = fakeCodex();
  const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex, openai: createApiEngine({ provider: 'openai', apiKey: KEY, baseUrl: fake.baseUrl }) } });
  const worker = createWorker({ store, engines: { chat: router, doc: codex } });
  try {
    ok(pin(store, 'nova', 'openai'));
    assert.equal(store.view().bots.find(bot => bot.id === 'nova')?.engine, 'openai');
    say(store, 'nova');
    say(store, 'pixel');
    worker.kick();
    await worker.idle();
    const nova = lastAttempt(store, 'nova');
    assert.equal(nova?.state, 'succeeded');
    assert.equal(nova?.engine, 'openai');
    assert.equal(nova?.used?.model, 'gpt-5.1');
    assert.equal(lastAttempt(store, 'pixel')?.engine, 'codex');
    assert.equal(codex.runs, 1, 'only the unpinned character reached Codex');
    assert.equal(fake.requests.length, 1);
    const today = store.usageLedger.today();
    assert.deepEqual(today.providers, [{ provider: 'openai', requests: 1, inputTokens: 1000, outputTokens: 200, unknownUsageCount: 0, knownCostUsdMicros: 1250 + 2000, unknownCostCount: 0 }]);
    assert.equal(today.pricingVersion, PRICING_VERSION);
    const diagnostics = store.diagnostics();
    const openaiBudget = diagnostics.budgets.find(budget => budget.budget === 'openai');
    assert.deepEqual([openaiBudget?.capabilities, openaiBudget?.calls, openaiBudget?.remaining], [['openai.chat', 'openai.document'], 1, 199]);
    assert.equal(diagnostics.budgets.find(budget => budget.budget === 'codex')?.calls, 1);
  } finally {
    await worker.close();
    await router.close();
    store.close();
    await fake.close();
  }
  raw(path, db => {
    assert.throws(() => db.exec(`UPDATE attempts SET engine = 'gemini'`), /frozen/);
    assert.throws(() => db.exec(`UPDATE usage_ledger SET cost_usd_micros = 0`), /append-only/);
    assert.throws(() => db.exec(`DELETE FROM usage_ledger`), /kept/);
    assert.throws(() => db.exec(`INSERT INTO usage_ledger(id, attempt_id, bot_id, provider, model, input_tokens, output_tokens, cost_usd_micros, pricing_version, created_at)
      SELECT 'u_x', a.id, w.bot_id, 'gemini', 'm', 1, 1, 0, 'v', 'x' FROM attempts a JOIN works w ON w.id = a.work_id WHERE a.engine = 'openai'`), /belongs to a call/);
    assert.throws(() => db.exec(`INSERT INTO usage_ledger(id, attempt_id, bot_id, provider, model, input_tokens, output_tokens, cost_usd_micros, pricing_version, created_at)
      SELECT 'u_y', a.id, w.bot_id, 'openai', 'm', NULL, 1, 0, 'v', 'x' FROM attempts a JOIN works w ON w.id = a.work_id WHERE a.engine = 'openai'`), /CHECK/, 'a cost needs both counts');
  });
});

test('a failing pinned provider fails the call clearly and no other engine answers in its place', async () => {
  const fake = await startFakeProvider([{ status: 503, body: '{}' }]);
  const store = open(tempPath(), WITH_OPENAI);
  const codex = fakeCodex();
  const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex, openai: createApiEngine({ provider: 'openai', apiKey: KEY, baseUrl: fake.baseUrl }) } });
  const worker = createWorker({ store, engines: { chat: router, doc: codex } });
  try {
    ok(pin(store, 'nova', 'openai'));
    say(store, 'nova');
    worker.kick();
    await worker.idle();
    const attempt = lastAttempt(store, 'nova');
    assert.equal(attempt?.state, 'failed');
    assert.match(attempt?.error ?? '', /OpenAI/);
    assert.equal(codex.runs, 0, 'Codex was never tried');
    assert.equal(store.view().messages.filter(message => message.role === 'assistant').length, 0);
    assert.deepEqual(store.usageLedger.today().providers, [], 'a refused request is not billed');
  } finally {
    await worker.close();
    await router.close();
    store.close();
    await fake.close();
  }
});

test('a character pinned to a provider this server lacks is refused at claim: nothing reserved, nothing sent, no substitute', () => {
  const path = tempPath();
  const configured = open(path, WITH_OPENAI);
  ok(pin(configured, 'nova', 'openai'));
  const refused = pin(configured, 'pixel', 'gemini');
  assert.equal(refused.ok === false && refused.code, 'choice_unavailable', 'a provider without a key cannot be chosen');
  configured.close();

  const bare = open(path);
  try {
    say(bare, 'nova');
    assert.equal(bare.claimNext('chat'), null);
    const attempt = lastAttempt(bare, 'nova');
    assert.equal(attempt?.state, 'failed');
    assert.equal(attempt?.engine, 'openai', 'the pin stays frozen in the refused call');
    assert.match(attempt?.error ?? '', /n’est pas configuré.*aucun autre fournisseur/);
    assert.ok(bare.diagnostics().budgets.every(budget => budget.calls === 0), 'no budget was reserved');
  } finally {
    bare.close();
  }
  assert.equal(raw(path, db => db.prepare(`SELECT COUNT(*) AS n FROM reservations`).get()?.n), 0);
});

test('the router refuses an engine it does not run and never hands the call to its default', async () => {
  const codex = fakeCodex();
  const router = createEngineRouter({ defaultKind: 'codex', capacity: 1, engines: { codex } });
  let departed = false;
  const outcome = await router.run({
    engine: 'anthropic', turn: { baseInstructions: '', input: '', outputSchema: {} as RunInput['turn']['outputSchema'] }, choice: { model: null, effort: null, speed: 'standard' },
    signal: new AbortController().signal, depart: () => { departed = true; return { ok: true }; }, onStage: () => {}, onThread: () => {}, onTurn: () => {},
  });
  assert.equal(outcome.kind === 'failed' && outcome.code, 'provider_unavailable');
  assert.equal(codex.runs, 0);
  assert.equal(departed, false);
  assert.deepEqual(router.providers().filter(p => p.configured).map(p => [p.engine, p.isDefault, p.state]), [['codex', true, 'ready']]);
});

test('a v18 database migrates to v19, keeps its data, and a bot with ledger rows is still erased whole', async () => {
  const path = tempPath();
  const seeded = open(path);
  say(seeded, 'nova', 'avant la migration');
  const before = seeded.view();
  seeded.close();
  raw(path, db => db.exec(`${UNDO_V19} PRAGMA user_version = 18;`));
  assert.equal(raw(path, db => db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'usage_ledger'`).get()?.n), 0);

  const fake = await startFakeProvider([openaiReply(50, 5), openaiReply(null, null)]);
  const store = open(path, WITH_OPENAI);
  const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex: fakeCodex(), openai: createApiEngine({ provider: 'openai', apiKey: KEY, baseUrl: fake.baseUrl }) } });
  const worker = createWorker({ store, engines: { chat: router, doc: fakeCodex() } });
  try {
    const after = store.view();
    assert.deepEqual(after.messages.map(m => m.text), before.messages.map(m => m.text));
    assert.ok(after.bots.every(bot => bot.engine === null), 'every character keeps the server default');
    assert.equal(after.works[0]?.attempts, 0);
    ok(pin(store, 'nova', 'openai'));
    worker.kick();
    await worker.idle();
    say(store, 'nova', 'encore');
    worker.kick();
    await worker.idle();
    assert.deepEqual(store.usageLedger.today().providers.map(p => [p.requests, p.unknownUsageCount, p.knownCostUsdMicros, p.unknownCostCount]), [[2, 1, 63 + 50, 1]],
      'the request without usage counts apart: unknown cost, never zero');
    await worker.close();
    const nova = store.view().bots.find(bot => bot.id === 'nova');
    assert.ok(nova);
    ok(store.dispatch({ type: 'bot.delete', requestId: randomUUID(), botId: 'nova', confirmName: nova.name, expected: nova.deletion }, { activeWorkIds: [] }));
    assert.deepEqual(store.usageLedger.today().providers, [], 'the rows of the erased calls are gone');
  } finally {
    await worker.close();
    await router.close();
    store.close();
    await fake.close();
  }
  assert.deepEqual(raw(path, db => [db.prepare('PRAGMA user_version').get()?.user_version, db.prepare('SELECT COUNT(*) AS n FROM usage_ledger').get()?.n]), [38, 0]);
});

test('diagnostics list providers, budgets, today’s usage and reads, and never carry an API key', async () => {
  const port = await new Promise<number>(done => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => done(typeof address === 'object' && address ? address.port : 0));
    });
  });
  const store = open(tempPath(), WITH_OPENAI);
  const codex = fakeCodex();
  const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex, openai: createApiEngine({ provider: 'openai', apiKey: KEY, baseUrl: 'http://127.0.0.1:9' }) } });
  const worker = createWorker({ store, engines: { chat: router, doc: codex } });
  const server = createHttpServer({ sessions: pcSession(port).sessions, store, worker, engine: router, port, root, csrfToken: 'c'.repeat(64), reads: { mcp: false, webSearch: true, browser: false, composio: false } });
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done));
  try {
    const text = await (await fetch(`http://127.0.0.1:${port}/api/diagnostics`)).text();
    assert.ok(!text.includes(KEY) && !text.includes('127.0.0.1:9'), 'no key and no base URL');
    const diagnostics = DiagnosticsSchema.parse(JSON.parse(text));
    assert.deepEqual(diagnostics.providers.map(p => [p.engine, p.configured, p.isDefault]),
      [['codex', true, true], ['claude', false, false], ['openai', true, false], ['anthropic', false, false], ['gemini', false, false], ['local', false, false], ['xai', false, false], ['compatible', false, false]]);
    assert.deepEqual(diagnostics.providers.find(p => p.engine === 'openai')?.models, apiModels('openai').map(m => m.id));
    assert.deepEqual(diagnostics.reads, { mcp: false, webSearch: true, browser: false, composio: false });
    assert.ok(diagnostics.budgets.some(budget => budget.budget === 'openai' && budget.remaining === 200));
    assert.deepEqual(diagnostics.usageToday.providers, []);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    await worker.close();
    store.close();
  }
});

const openaiToolCall: Scripted = {
  events: [
    sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'web_search', arguments: '{"query":"q"}' } }] } }] }),
    sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    sse({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }),
    sse('[DONE]'),
  ],
};
const searchTools = { forClaim: () => ({
  specs: [{ name: 'web_search', description: 'Recherche.', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
  call: async () => ({ success: true, text: 'résultats' }),
}) };

test('each request of a tool loop reserves its own slot: a spent budget stops the turn before the next request leaves', async () => {
  for (const callsPerDay of [1, 2]) {
    const fake = await startFakeProvider([openaiToolCall, openaiReply(20, 5)]);
    const path = tempPath();
    const policy = withApiCapabilities(DEFAULT_POLICY, ['openai']);
    const store = open(path, { ...WITH_OPENAI, policy: { ...policy, budgets: { ...policy.budgets, openai: { callsPerDay } } } });
    const codex = fakeCodex();
    const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex, openai: createApiEngine({ provider: 'openai', apiKey: KEY, baseUrl: fake.baseUrl }) } });
    const worker = createWorker({ store, engines: { chat: router, doc: codex }, tools: searchTools });
    try {
      ok(pin(store, 'nova', 'openai'));
      say(store, 'nova');
      worker.kick();
      await worker.idle();
      const attempt = lastAttempt(store, 'nova');
      if (callsPerDay === 1) {
        assert.equal(fake.requests.length, 1, 'the continuation never left');
        assert.equal(attempt?.state, 'failed');
        assert.match(attempt?.error ?? '', /Plafond d’appels du jour atteint/);
      } else {
        assert.equal(fake.requests.length, 2);
        assert.equal(attempt?.state, 'succeeded');
      }
      assert.equal(store.diagnostics().budgets.find(budget => budget.budget === 'openai')?.calls, callsPerDay);
      assert.equal(store.usageLedger.today().providers[0]?.requests, fake.requests.length, 'one ledger row per request that left');
    } finally {
      await worker.close();
      await router.close();
      store.close();
      await fake.close();
    }
    const states = raw(path, db => db.prepare(`SELECT state FROM reservations WHERE capability = 'openai.chat'`).all().map(row => row.state));
    assert.deepEqual(states, Array<string>(callsPerDay).fill('settled'), 'one settled reservation per request that left');
  }
});

test('a request takes its slot once its key is ready: a refused key keeps no slot, and a key wait past UTC midnight leaves on no stale one', async () => {
  const cases = [
    { name: 'refused key', scripts: [openaiReply(20, 5)], at: 1, fault: 'refused', requests: 0, rows: ['released 2026-12-10'] },
    { name: 'refused key after a read', scripts: [openaiToolCall, openaiReply(20, 5)], at: 2, fault: 'refused', requests: 1, rows: ['settled 2026-12-10'] },
    { name: 'key wait past midnight', scripts: [openaiReply(20, 5)], at: 1, fault: 'midnight', requests: 0, rows: ['released 2026-12-10'] },
    { name: 'renewal after a read crosses midnight', scripts: [openaiToolCall, openaiReply(20, 5)], at: 2, fault: 'midnight', requests: 2, rows: ['settled 2026-12-10', 'settled 2026-12-11'] },
  ] as const;
  for (const { name, scripts, at, fault, requests, rows } of cases) {
    const time = steppingClock('2026-12-10T23:59:59.000Z');
    const fake = await startFakeProvider([...scripts]);
    const path = tempPath();
    const store = open(path, { ...WITH_OPENAI, now: time.now });
    let keys = 0;
    const getApiKey = async () => {
      keys += 1;
      if (keys === at) {
        if (fault === 'refused') throw new Error('renouvellement refusé');
        time.set('2026-12-11T00:00:01.000Z');
      }
      return KEY;
    };
    const codex = fakeCodex();
    const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex, openai: createApiEngine({ provider: 'openai', apiKey: '', getApiKey, baseUrl: fake.baseUrl }) } });
    const worker = createWorker({ store, engines: { chat: router, doc: codex }, tools: searchTools });
    try {
      ok(pin(store, 'nova', 'openai'));
      say(store, 'nova');
      worker.kick();
      await worker.idle();
      assert.equal(lastAttempt(store, 'nova')?.state, requests === 2 ? 'succeeded' : 'failed', name);
      assert.equal(fake.requests.length, requests, `${name}: requests that left`);
    } finally {
      await worker.close();
      await router.close();
      store.close();
      await fake.close();
    }
    const kept = raw(path, db => db.prepare(`SELECT state, day FROM reservations WHERE capability = 'openai.chat' ORDER BY rowid`).all().map(row => `${String(row.state)} ${String(row.day)}`));
    assert.deepEqual(kept, rows, `${name}: one slot per request that left, none for the rest`);
  }
});

test('stopping the worker while a provider streams still keeps the usage row of the accepted request', async () => {
  const fake = await startFakeProvider([{ events: [sse({ choices: [{ index: 0, delta: { content: '{"re' } }] })], hang: true }]);
  const path = tempPath();
  const store = open(path, WITH_OPENAI);
  const codex = fakeCodex();
  const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex, openai: createApiEngine({ provider: 'openai', apiKey: KEY, baseUrl: fake.baseUrl }) } });
  let streaming = () => {};
  const started = new Promise<void>(resolve => { streaming = resolve; });
  const worker = createWorker({ store, engines: { chat: router, doc: codex }, live: { publishReply: () => streaming(), endReply: () => {}, retire: () => {} } });
  try {
    ok(pin(store, 'nova', 'openai'));
    say(store, 'nova');
    worker.kick();
    await started;
    await worker.close();
    assert.deepEqual(store.usageLedger.today().providers, [{ provider: 'openai', requests: 1, inputTokens: 0, outputTokens: 0, unknownUsageCount: 1, knownCostUsdMicros: 0, unknownCostCount: 1 }]);
    assert.equal(lastAttempt(store, 'nova')?.state, 'running', 'the outcome is left for the restart to recover');
  } finally {
    await router.close();
    store.close();
    await fake.close();
  }
});

test('the ledger keeps the model Gemini says it served, and an unpriced served model has no cost', async () => {
  const fake = await startFakeProvider([{ events: [sse({
    modelVersion: 'gemini-2.5-flash-preview-09-2026',
    candidates: [{ content: { role: 'model', parts: [{ text: REPLY }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200 },
  })] }]);
  const path = tempPath();
  const store = open(path, {
    policy: withApiCapabilities(DEFAULT_POLICY, ['gemini']),
    engines: { default: 'codex', configured: ['codex', 'gemini'], tools: ['codex', 'gemini'] },
    chatCapacity: 2,
  });
  const codex = fakeCodex();
  const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex, gemini: createApiEngine({ provider: 'gemini', apiKey: KEY, baseUrl: fake.baseUrl }) } });
  const worker = createWorker({ store, engines: { chat: router, doc: codex } });
  try {
    ok(pin(store, 'nova', 'gemini'));
    say(store, 'nova');
    worker.kick();
    await worker.idle();
    assert.equal(lastAttempt(store, 'nova')?.state, 'succeeded');
    assert.equal(fake.requests[0]?.url, '/models/gemini-2.5-flash:streamGenerateContent?alt=sse', 'the default model was asked for');
  } finally {
    await worker.close();
    await router.close();
    store.close();
    await fake.close();
  }
  assert.deepEqual(raw(path, db => db.prepare(`SELECT model, input_tokens, output_tokens, cost_usd_micros FROM usage_ledger`).all().map(row => ({ ...row }))),
    [{ model: 'gemini-2.5-flash-preview-09-2026', input_tokens: 1000, output_tokens: 200, cost_usd_micros: null }]);
});

test('an accepted request with no body (HTTP 204) is kept in the ledger with unknown tokens, and its turn fails', async () => {
  const fake = await startFakeProvider([{ status: 204 }]);
  const path = tempPath();
  const store = open(path, WITH_OPENAI);
  const codex = fakeCodex();
  const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex, openai: createApiEngine({ provider: 'openai', apiKey: KEY, baseUrl: fake.baseUrl }) } });
  const worker = createWorker({ store, engines: { chat: router, doc: codex } });
  try {
    ok(pin(store, 'nova', 'openai'));
    say(store, 'nova');
    worker.kick();
    await worker.idle();
    assert.equal(lastAttempt(store, 'nova')?.state, 'failed');
    assert.equal(fake.requests.length, 1);
  } finally {
    await worker.close();
    await router.close();
    store.close();
    await fake.close();
  }
  assert.deepEqual(raw(path, db => db.prepare(`SELECT provider, model, input_tokens, output_tokens, cost_usd_micros FROM usage_ledger`).all().map(row => ({ ...row }))),
    [{ provider: 'openai', model: apiModels('openai')[0]?.id, input_tokens: null, output_tokens: null, cost_usd_micros: null }]);
});

test('two concurrent settings requests never store a model next to an engine whose catalog lacks it', async () => {
  const port = await new Promise<number>(done => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => done(typeof address === 'object' && address ? address.port : 0));
    });
  });
  const path = tempPath();
  const store = open(path, WITH_OPENAI);
  let openGate = () => {};
  const gate = new Promise<void>(resolve => { openGate = resolve; });
  let atCatalog = () => {};
  const catalogReached = new Promise<'catalog'>(resolve => { atCatalog = () => resolve('catalog'); });
  const codex = fakeCodex();
  const slowCodex: Engine = { ...codex, run: input => codex.run(input), catalog: async () => { atCatalog(); await gate; return codex.status(); } };
  const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex: slowCodex, openai: createApiEngine({ provider: 'openai', apiKey: KEY, baseUrl: 'http://127.0.0.1:9' }) } });
  const worker = createWorker({ store, engines: { chat: router, doc: slowCodex } });
  const csrf = 'c'.repeat(64);
  const server = createHttpServer({ sessions: pcSession(port).sessions, store, worker, engine: router, port, root, csrfToken: csrf, reads: { mcp: false, webSearch: false, browser: false, composio: false } });
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done));
  const configure = async (body: object) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/commands`, {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${port}`, 'x-mino-csrf': csrf, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ type: 'bot.configure', requestId: randomUUID(), botId: 'nova', effort: null, speed: 'standard', ...body }),
    });
    const reply = await response.json() as { code?: string };
    return { status: response.status, code: reply.code };
  };
  const codexModel = configure({ model: 'fake' });
  try {
    assert.equal(await Promise.race([catalogReached, codexModel.then(early => early.status)]), 'catalog', 'the first request waits in the Codex catalog before the engine changes');
    const toOpenai = await configure({ model: null, engine: 'openai' });
    assert.equal(toOpenai.status, 200);
    openGate();
    const late = await codexModel;
    assert.equal(late.status, 409);
    assert.equal(late.code, 'stale_base');
    assert.equal(store.botEngine('nova'), 'openai');
    assert.equal(store.botChoice('nova')?.model, null, 'the Codex model was not written next to OpenAI');
  } finally {
    openGate();
    await Promise.allSettled([codexModel]);
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    await worker.close();
    await router.close();
    store.close();
  }
  const saved = raw(path, db => db.prepare(`SELECT engine, model FROM bots WHERE id = 'nova'`).get());
  assert.deepEqual({ ...saved }, { engine: 'openai', model: null }, 'the stored engine and model still match after shutdown');
});

/** Seeds two OpenAI calls, takes the database back to `from` with `undo`, then checks that reopening migrates it whole. */
async function migrateBack(undo: string, from: number, prepare: (db: DatabaseSync) => void, verify: (db: DatabaseSync) => void) {
  const path = tempPath();
  const fake = await startFakeProvider([openaiReply(1000, 200), openaiReply(null, null)]);
  const seeded = open(path, WITH_OPENAI);
  const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex: fakeCodex(), openai: createApiEngine({ provider: 'openai', apiKey: KEY, baseUrl: fake.baseUrl }) } });
  const worker = createWorker({ store: seeded, engines: { chat: router, doc: fakeCodex() } });
  try {
    ok(pin(seeded, 'nova', 'openai'));
    for (const text of ['un', 'deux']) {
      say(seeded, 'nova', text);
      worker.kick();
      await worker.idle();
    }
  } finally {
    await worker.close();
    await router.close();
    seeded.close();
    await fake.close();
  }
  const snapshot = (db: DatabaseSync) => ({
    ledger: db.prepare('SELECT * FROM usage_ledger ORDER BY seq').all().map(row => ({ ...row })),
    attempts: db.prepare('SELECT id, engine, state FROM attempts ORDER BY id').all().map(row => ({ ...row })),
    bots: db.prepare('SELECT id, engine, deleted_at FROM bots ORDER BY id').all().map(row => ({ ...row })),
    sequence: db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'usage_ledger'`).get()?.seq,
    guards: db.prepare(`SELECT type, name FROM sqlite_schema WHERE tbl_name IN ('bots', 'attempts', 'usage_ledger') AND name NOT LIKE 'sqlite_%' ORDER BY name`).all().map(row => ({ ...row })),
  });
  const before = raw(path, db => {
    // A deleted character keeps a null engine: the column swap never meets its guard.
    db.exec(`UPDATE bots SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = 'atlas'`);
    db.exec(`${undo} PRAGMA user_version = ${from};`);
    prepare(db);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    return snapshot(db);
  });
  assert.equal(before.ledger.length, 2);
  assert.ok(before.guards.some(guard => guard.name === 'attempts_engine_frozen'));

  open(path).close();
  raw(path, db => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 38);
    assert.deepEqual(snapshot(db), before, 'rows, sequence, triggers and indexes are the same');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row => ({ ...row })), [{ integrity_check: 'ok' }]);
    assert.throws(() => db.exec(`DELETE FROM usage_ledger`), /kept/);
    verify(db);
  });
}

test('a v24 database migrates to v25 and a v27 one to v28: engine checks accept local, then xai and compatible, and every row, trigger, index and link survives', async () => {
  await migrateBack(UNDO_V25, 24, db => {
    assert.throws(() => db.exec(`UPDATE bots SET engine = 'local' WHERE id = 'pixel'`), /CHECK/, 'v24 refuses local');
  }, db => {
    db.exec(`UPDATE bots SET engine = 'local' WHERE id = 'pixel'`);
    assert.throws(() => db.exec(`UPDATE bots SET engine = 'ollama' WHERE id = 'pixel'`), /CHECK/);
    assert.throws(() => db.exec(`UPDATE attempts SET engine = 'local'`), /frozen/);
    assert.throws(() => db.exec(`INSERT INTO usage_ledger(id, attempt_id, bot_id, provider, model, input_tokens, output_tokens, cost_usd_micros, pricing_version, created_at)
      SELECT 'u_l', a.id, w.bot_id, 'local', 'qwen2.5:14b', 1, 1, 0, 'v', 'x' FROM attempts a JOIN works w ON w.id = a.work_id WHERE a.engine = 'openai' LIMIT 1`), /belongs to a call/);
  });
  await migrateBack(UNDO_V28, 27, db => {
    assert.throws(() => db.exec(`UPDATE bots SET engine = 'xai' WHERE id = 'pixel'`), /CHECK/, 'v27 refuses xai');
    assert.throws(() => db.exec(`UPDATE bots SET engine = 'compatible' WHERE id = 'pixel'`), /CHECK/, 'v27 refuses compatible');
    db.exec(`UPDATE bots SET engine = 'local' WHERE id = 'pixel'`);
    db.exec(`UPDATE bots SET engine = NULL WHERE id = 'pixel'`);
  }, db => {
    db.exec(`UPDATE bots SET engine = 'xai' WHERE id = 'pixel'`);
    db.exec(`UPDATE bots SET engine = 'compatible' WHERE id = 'pixel'`);
    assert.throws(() => db.exec(`UPDATE bots SET engine = 'openrouter' WHERE id = 'pixel'`), /CHECK/);
    assert.throws(() => db.exec(`UPDATE attempts SET engine = 'xai'`), /frozen/);
    assert.throws(() => db.exec(`INSERT INTO usage_ledger(id, attempt_id, bot_id, provider, model, input_tokens, output_tokens, cost_usd_micros, pricing_version, created_at)
      SELECT 'u_x', a.id, w.bot_id, 'compatible', 'glm-latest', 1, 1, NULL, 'v', 'x' FROM attempts a JOIN works w ON w.id = a.work_id WHERE a.engine = 'openai' LIMIT 1`), /belongs to a call/);
  });
});

// --- Daily spend ceilings per API provider. ---

const usd = (dollars: number) => dollars * 1_000_000;
const CAP = { currency: 'USD', micros: usd(4) } as const;

type Provider = Exclude<ApiEngineKind, 'local' | 'xai' | 'compatible'>;

const REPLY_BILLING_2_25_USD: Record<Provider, Scripted> = {
  openai: {
    events: [
      sse({ choices: [{ index: 0, delta: { content: REPLY } }] }),
      sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
      sse({ choices: [], usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000 } }),
      sse('[DONE]'),
    ],
  },
  anthropic: {
    events: [
      sse({ type: 'message_start', message: { id: 'msg_1', model: 'claude-sonnet-5-5', usage: { input_tokens: 1_000_000, output_tokens: 1 } } }, 'message_start'),
      sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
      sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: REPLY } }, 'content_block_delta'),
      sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 25_000 } }, 'message_delta'),
      sse({ type: 'message_stop' }, 'message_stop'),
    ],
  },
  gemini: {
    events: [sse({
      modelVersion: 'gemini-2.5-flash',
      candidates: [{ content: { role: 'model', parts: [{ text: REPLY }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 5_000_000, candidatesTokenCount: 300_000 },
    })],
  },
};

function steppingClock(start: string) {
  let at = Date.parse(start);
  return { now: () => new Date(at++).toISOString(), set: (instant: string) => { at = Date.parse(instant); } };
}

const reserveChat = (store: Store, capability: string) =>
  store.admission.reserve({ capability, source: { kind: 'lead', id: randomUUID() }, target: { kind: 'chat', id: randomUUID() } });

async function harness(providers: Record<string, Scripted[]>, budgetOverrides: Budgets, now: () => string, tools?: Parameters<typeof createWorker>[0]['tools']) {
  const engines = Object.keys(providers) as ApiEngineKind[];
  const shipped = withApiCapabilities(DEFAULT_POLICY, engines);
  const policy: AdmissionPolicy = { ...shipped, budgets: { ...shipped.budgets, ...budgetOverrides } };
  const fakes = Object.fromEntries(await Promise.all(Object.entries(providers).map(async ([engine, scripts]) => [engine, await startFakeProvider(scripts)] as const)));
  const dbPath = join(mkdtempSync(join(tmpdir(), 'mino-spend-')), 'mino.sqlite');
  const store = openStore({
    path: dbPath, mascots, now, policy, chatCapacity: 2,
    engines: { default: 'codex', configured: ['codex', ...engines], tools: ['codex', ...engines] },
  });
  const codex = fakeCodex();
  const router = createEngineRouter({
    defaultKind: 'codex', capacity: 2,
    engines: { codex, ...Object.fromEntries(engines.map(engine => [engine, createApiEngine({ provider: engine, apiKey: KEY, baseUrl: fakes[engine]!.baseUrl })])) },
  });
  const worker = createWorker({ store, engines: { chat: router, doc: codex }, ...(tools ? { tools } : {}) });
  return {
    dbPath, store, codex, fakes,
    async turn(botId: string) {
      say(store, botId);
      worker.kick();
      await worker.idle();
      return lastAttempt(store, botId);
    },
    async close() {
      await worker.close();
      await router.close();
      store.close();
      await Promise.all(Object.values(fakes).map(fake => fake.close()));
    },
  };
}

const SPENT = /Plafond de dépense du jour atteint pour « (\w+) » : (\d+,\d{2,6}) \$ US dépensés sur (\d+,\d{2,6}) \$ US\. Aucun appel n’est parti\. Le compteur repart à minuit UTC ; le plafond se règle avec MINO_BUDGETS\./;

test('each API provider: calls leave while the recorded spend is under spendPerDay, and none leaves once it reaches it', async () => {
  const time = steppingClock('2026-12-10T12:00:00.000Z');
  const pinned = { openai: 'nova', anthropic: 'pixel', gemini: 'atlas' } as const;
  const providers = Object.keys(pinned) as Provider[];
  const run = await harness(
    Object.fromEntries(providers.map(provider => [provider, [REPLY_BILLING_2_25_USD[provider], REPLY_BILLING_2_25_USD[provider], REPLY_BILLING_2_25_USD[provider]]])),
    Object.fromEntries(providers.map(provider => [provider, { callsPerDay: 200, spendPerDay: CAP }])),
    time.now,
  );
  try {
    for (const provider of providers) {
      const botId = pinned[provider];
      ok(pin(run.store, botId, provider));
      assert.equal((await run.turn(botId))?.state, 'succeeded', provider);
      assert.equal((await run.turn(botId))?.state, 'succeeded', `${provider}: $2.25 recorded is under the $4 cap`);
      assert.equal(run.store.usageLedger.today().providers.find(p => p.provider === provider)?.knownCostUsdMicros, usd(4.5), provider);

      const refused = await run.turn(botId);
      assert.equal(refused?.state, 'failed', provider);
      assert.deepEqual(SPENT.exec(refused?.error ?? '')?.slice(1), [provider, '4,50', '4,00']);
      assert.equal(run.fakes[provider]!.requests.length, 2, `${provider}: the refused call never reached the provider`);

      const denied = reserveChat(run.store, `${provider}.chat`);
      assert.equal(denied.ok === false && denied.code, 'spend_exhausted', provider);
    }
    assert.deepEqual(run.store.usageLedger.today().providers.map(p => [p.provider, p.knownCostUsdMicros]).sort(), providers.map(provider => [provider, usd(4.5)]).sort());
    assert.equal(run.codex.runs, 0, 'no pinned call falls back to Codex');
  } finally {
    await run.close();
  }
});

test('a tool round is refused before its request leaves once the first request spent the day’s cap', async () => {
  const toolCall: Scripted = {
    events: [
      sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'web_search', arguments: '{"query":"q"}' } }] } }] }),
      sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
      sse({ choices: [], usage: { prompt_tokens: 4_000_000, completion_tokens: 0 } }),
      sse('[DONE]'),
    ],
  };
  const tools = { forClaim: () => ({
    specs: [{ name: 'web_search', description: 'Recherche.', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
    call: async () => ({ success: true, text: 'résultats' }),
  }) };
  const time = steppingClock('2026-12-10T12:00:00.000Z');
  const run = await harness({ openai: [toolCall, REPLY_BILLING_2_25_USD.openai] }, { openai: { callsPerDay: 200, spendPerDay: CAP } }, time.now, tools);
  try {
    ok(pin(run.store, 'nova', 'openai'));
    const attempt = await run.turn('nova');
    assert.equal(attempt?.state, 'failed');
    assert.deepEqual(SPENT.exec(attempt?.error ?? '')?.slice(1), ['openai', '5,00', '4,00']);
    assert.equal(run.fakes.openai!.requests.length, 1, 'the continuation never left');
  } finally {
    await run.close();
  }
});

test('the spend counter starts again at UTC midnight', async () => {
  const time = steppingClock('2026-12-10T23:58:00.000Z');
  const run = await harness({ openai: [REPLY_BILLING_2_25_USD.openai, REPLY_BILLING_2_25_USD.openai] }, { openai: { callsPerDay: 200, spendPerDay: { currency: 'USD', micros: usd(2) } } }, time.now);
  try {
    ok(pin(run.store, 'nova', 'openai'));
    assert.equal((await run.turn('nova'))?.state, 'succeeded');
    assert.match((await run.turn('nova'))?.error ?? '', SPENT);
    assert.equal(run.fakes.openai!.requests.length, 1);

    time.set('2026-12-11T00:00:01.000Z');
    assert.equal((await run.turn('nova'))?.state, 'succeeded', 'the new UTC day has no recorded spend');
    assert.equal(run.fakes.openai!.requests.length, 2);
    const today = run.store.usageLedger.today();
    assert.deepEqual([today.day, today.providers.map(p => p.knownCostUsdMicros)], ['2026-12-11', [usd(2.25)]]);
  } finally {
    await run.close();
  }
});

test('a budget without spendPerDay, the local budget, Codex and another provider’s budget are not held by one spent provider', async () => {
  const time = steppingClock('2026-12-10T12:00:00.000Z');
  const run = await harness(
    { openai: [REPLY_BILLING_2_25_USD.openai, REPLY_BILLING_2_25_USD.openai], gemini: [REPLY_BILLING_2_25_USD.gemini], local: [] },
    { openai: { callsPerDay: 200, spendPerDay: { currency: 'USD', micros: usd(2) } } },
    time.now,
  );
  try {
    ok(pin(run.store, 'nova', 'openai'));
    ok(pin(run.store, 'pixel', 'gemini'));
    assert.equal((await run.turn('nova'))?.state, 'succeeded');
    assert.match((await run.turn('nova'))?.error ?? '', SPENT);
    assert.equal((await run.turn('pixel'))?.state, 'succeeded', 'gemini has no spendPerDay: its $2.25 never blocks it');
    assert.equal(reserveChat(run.store, 'gemini.chat').ok, true, 'still allowed after its own spend');
    assert.equal(reserveChat(run.store, 'local.chat').ok, true, 'a local call costs a known zero under its zero cap');
    assert.equal((await run.turn('atlas'))?.state, 'succeeded', 'Codex keeps its own budget');
    assert.equal(run.codex.runs, 1);
  } finally {
    await run.close();
  }
});

test('a zero spendPerDay refuses every paid API call before any request leaves, and a zero USD one on codex does not block Codex chat, documents or missions', async () => {
  const time = steppingClock('2026-12-10T12:00:00.000Z');
  const zero = { currency: 'USD', micros: 0 } as const;
  const run = await harness({ anthropic: [REPLY_BILLING_2_25_USD.anthropic] }, { anthropic: { callsPerDay: 200, spendPerDay: zero }, codex: { callsPerDay: 1000, spendPerDay: zero } }, time.now);
  try {
    ok(pin(run.store, 'nova', 'anthropic'));
    const attempt = await run.turn('nova');
    assert.equal(attempt?.state, 'failed');
    assert.deepEqual(SPENT.exec(attempt?.error ?? '')?.slice(1), ['anthropic', '0,00', '0,00']);
    assert.equal(run.fakes.anthropic!.requests.length, 0);

    assert.equal((await run.turn('atlas'))?.state, 'succeeded');
    assert.equal(run.codex.runs, 1);
    assert.equal(run.store.admission.reserve({ capability: 'codex.document', source: { kind: 'lead', id: randomUUID() }, target: { kind: 'document', id: randomUUID(), revision: '1' } }).ok, true);
    assert.equal(run.store.admission.reserve({ capability: 'codex.mission', source: { kind: 'lead', id: randomUUID() }, target: { kind: 'mission', id: randomUUID(), revision: '1' } }).ok, true);
  } finally {
    await run.close();
  }
});

test('sub-cent caps keep microdollar precision and sums above Number.MAX_SAFE_INTEGER still deny cleanly using the day index', async () => {
  const time = steppingClock('2026-12-10T12:00:00.000Z');
  const tinyReply: Scripted = {
    events: [
      sse({ choices: [{ index: 0, delta: { content: REPLY } }] }),
      sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
      sse({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 0 } }),
      sse('[DONE]'),
    ],
  };
  const run = await harness({ openai: [tinyReply] }, { openai: { callsPerDay: 200, spendPerDay: { currency: 'USD', micros: 1 } } }, time.now);
  let dbPath = run.dbPath;
  try {
    ok(pin(run.store, 'nova', 'openai'));
    assert.equal((await run.turn('nova'))?.state, 'succeeded');
    const tinyRefused = reserveChat(run.store, 'openai.chat');
    assert.equal(tinyRefused.ok, false);
    assert.deepEqual(SPENT.exec(tinyRefused.ok ? '' : tinyRefused.message)?.slice(1), ['openai', '0,000002', '0,000001']);
  } finally {
    await run.close();
  }

  const db = new DatabaseSync(dbPath);
  try {
    const attempt = db.prepare(`SELECT a.id, w.bot_id FROM attempts a JOIN works w ON w.id = a.work_id WHERE a.engine = 'openai' LIMIT 1`).get() as { id: string; bot_id: string };
    const halfMax = Math.floor(Number.MAX_SAFE_INTEGER / 2) + 1000;
    const insert = db.prepare(`INSERT INTO usage_ledger(id, attempt_id, bot_id, provider, model, input_tokens, output_tokens, cost_usd_micros, pricing_version, created_at) VALUES (?, ?, ?, 'openai', 'gpt-5.1', 1, 1, ?, '2026-12-01', ?)`);
    insert.run('use_big_1', attempt.id, attempt.bot_id, halfMax, '2026-12-10T12:05:00.000Z');
    insert.run('use_big_2', attempt.id, attempt.bot_id, halfMax, '2026-12-10T12:06:00.000Z');

    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT cost_usd_micros FROM usage_ledger WHERE created_at >= ? AND created_at < ? AND provider = ? AND cost_usd_micros IS NOT NULL`)
      .all('2026-12-10T00:00:00', '2026-12-11T00:00:00', 'openai') as { detail: string }[];
    assert.ok(plan.some(step => /usage_ledger_by_day/.test(step.detail)), `expected usage_ledger_by_day index, got: ${plan.map(s => s.detail).join(' | ')}`);
  } finally {
    db.close();
  }

  const reopened = openStore({
    path: dbPath, mascots, now: time.now,
    policy: { ...withApiCapabilities(DEFAULT_POLICY, ['openai']), budgets: { ...DEFAULT_POLICY.budgets, openai: { callsPerDay: 200, spendPerDay: { currency: 'USD', micros: Number.MAX_SAFE_INTEGER } } } },
    chatCapacity: 2,
    engines: { default: 'codex', configured: ['codex', 'openai'], tools: ['codex', 'openai'] },
  });
  try {
    assert.ok(reopened.usageLedger.usdMicrosOnUtcDay('openai', '2026-12-10') > BigInt(Number.MAX_SAFE_INTEGER));
    const overflowDenied = reserveChat(reopened, 'openai.chat');
    assert.equal(overflowDenied.ok === false && overflowDenied.code, 'spend_exhausted');
  } finally {
    reopened.close();
  }
});
