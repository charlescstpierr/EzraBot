import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AdmissionPolicy, Budgets } from '../src/admission-protocol.js';
import { DEFAULT_POLICY, withApiCapabilities } from '../src/admission.js';
import { createApiEngine } from '../src/api-engine.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import { createEngineRouter } from '../src/engine-pool.js';
import type { Engine, RunInput } from '../src/engine.js';
import type { ApiEngineKind, DispatchOutcome } from '../src/protocol.js';
import { openStore, type Store } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { sse, startFakeProvider, type Scripted } from './fixtures/fake-provider.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const mascots = loadMascots(join(root, 'assets/mascots.json'));
const KEY = 'sk-synthetic-spend-not-a-secret';
const REPLY = JSON.stringify({ reply: 'Réponse API', deliverable: null });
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

function ok(outcome: DispatchOutcome): DispatchOutcome & { ok: true } {
  assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.code}: ${outcome.message}`);
  return outcome as DispatchOutcome & { ok: true };
}
const say = (store: Store, botId: string) => ok(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId, text: 'Bonjour', attachments: [] }));
const pin = (store: Store, botId: string, engine: string) =>
  ok(store.dispatch({ type: 'bot.configure', requestId: randomUUID(), botId, model: null, effort: null, speed: 'standard', engine }));
const lastAttempt = (store: Store, botId: string) => store.view().works.filter(work => work.botId === botId).at(-1)?.attempt;
const reserveChat = (store: Store, capability: string) =>
  store.admission.reserve({ capability, source: { kind: 'lead', id: randomUUID() }, target: { kind: 'chat', id: randomUUID() } });

function fakeCodex(): Engine & { readonly runs: number } {
  let runs = 0;
  const models = [{ id: 'fake', displayName: 'Fake', isDefault: true, efforts: ['low'], defaultEffort: 'low', speeds: [] }];
  return {
    get runs() { return runs; },
    status: () => ({ state: 'ready', account: 'chatgpt', models }),
    catalog: async () => ({ state: 'ready', account: 'chatgpt', models }),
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

for (const provider of ['openai', 'anthropic', 'gemini'] as const) {
  test(`${provider}: calls leave while the recorded spend is under spendPerDay, and none leaves once it reaches it`, async () => {
    const time = steppingClock('2026-12-10T12:00:00.000Z');
    const run = await harness({ [provider]: [REPLY_BILLING_2_25_USD[provider], REPLY_BILLING_2_25_USD[provider], REPLY_BILLING_2_25_USD[provider]] }, { [provider]: { callsPerDay: 200, spendPerDay: CAP } }, time.now);
    try {
      pin(run.store, 'nova', provider);
      assert.equal((await run.turn('nova'))?.state, 'succeeded');
      assert.equal((await run.turn('nova'))?.state, 'succeeded', '$2.25 recorded is under the $4 cap');
      assert.deepEqual(run.store.usageLedger.today().providers.map(p => [p.provider, p.knownCostUsdMicros]), [[provider, usd(4.5)]]);

      const refused = await run.turn('nova');
      assert.equal(refused?.state, 'failed');
      assert.deepEqual(SPENT.exec(refused?.error ?? '')?.slice(1), [provider, '4,50', '4,00']);
      assert.equal(run.fakes[provider]!.requests.length, 2, 'the refused call never reached the provider');

      const denied = reserveChat(run.store, `${provider}.chat`);
      assert.equal(denied.ok === false && denied.code, 'spend_exhausted');
    } finally {
      await run.close();
    }
  });
}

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
    pin(run.store, 'nova', 'openai');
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
    pin(run.store, 'nova', 'openai');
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
    pin(run.store, 'nova', 'openai');
    pin(run.store, 'pixel', 'gemini');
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

test('a zero spendPerDay refuses every paid API call before any request leaves', async () => {
  const time = steppingClock('2026-12-10T12:00:00.000Z');
  const run = await harness({ anthropic: [REPLY_BILLING_2_25_USD.anthropic] }, { anthropic: { callsPerDay: 200, spendPerDay: { currency: 'USD', micros: 0 } } }, time.now);
  try {
    pin(run.store, 'nova', 'anthropic');
    const attempt = await run.turn('nova');
    assert.equal(attempt?.state, 'failed');
    assert.deepEqual(SPENT.exec(attempt?.error ?? '')?.slice(1), ['anthropic', '0,00', '0,00']);
    assert.equal(run.fakes.anthropic!.requests.length, 0);
  } finally {
    await run.close();
  }
});

test('a zero USD spendPerDay on codex does not block Codex chat, documents or missions', async () => {
  const time = steppingClock('2026-12-10T12:00:00.000Z');
  const run = await harness(
    { openai: [] },
    { codex: { callsPerDay: 1000, spendPerDay: { currency: 'USD', micros: 0 } } },
    time.now,
  );
  try {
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
    pin(run.store, 'nova', 'openai');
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
