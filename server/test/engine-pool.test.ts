import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { composeContext } from '../src/context.js';
import type { EngineOutcome, UsageObservation } from '../src/domain.js';
import { createCodexEngine, type RunInput } from '../src/engine.js';
import { ChatEngineConfigError, ConcurrencyConfigError, chatConcurrency, chatEngineKind, chatEngineSlots, claudeSlots, createEnginePool, createEngineRouter, type EngineAdapter } from '../src/engine-pool.js';
import type { Engine } from '../src/engine.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-app-server.js', import.meta.url));
const claudeFixture = fileURLToPath(new URL('./fixtures/fake-claude.js', import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), 'mino-pool-'));
const { turn } = composeContext({
  bot: { name: 'Mino', title: 'test', instructions: '', replyStyle: 'concise', contextSize: 'short' },
  memories: [],
  exchanges: [],
  request: { text: 'Bonjour', attachments: [] },
});

const input = (signal = new AbortController().signal): RunInput => ({
  turn, choice: { model: null, effort: null, speed: 'standard' }, signal, depart: () => ({ ok: true }), onStage: () => {}, onThread: () => {}, onTurn: () => {},
});

const codex = (scenario: string): EngineAdapter => ({
  ...createCodexEngine({ command: process.execPath, args: [fixture, scenario], workDir, clientVersion: 'test', requestTimeoutMs: 2000, interruptGraceMs: 200 }),
  id: 'codex',
});

/** A slot that answers when the test says so, and reports what it was asked. */
function manual(): EngineAdapter & { release(): void; readonly runs: number; readonly closed: boolean; usage(observation: UsageObservation): void } {
  let runs = 0;
  let closed = false;
  let release = () => {};
  const listeners = new Set<(observation: UsageObservation) => void>();
  return {
    id: 'codex',
    get runs() { return runs; },
    get closed() { return closed; },
    release: () => release(),
    usage: observation => listeners.forEach(listener => listener(observation)),
    status: () => ({ state: 'starting' }),
    catalog: async () => ({ state: 'starting' }),
    run: () => {
      runs += 1;
      return new Promise<EngineOutcome>(resolve => {
        release = () => resolve({ kind: 'cancelled' });
      });
    },
    onUsage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() { closed = true; },
  };
}

test('MINO_CHAT_CONCURRENCY defaults to 2 and accepts only an integer from 1 to 4', () => {
  assert.equal(chatConcurrency(undefined), 2);
  assert.equal(chatConcurrency(''), 2);
  assert.equal(chatConcurrency('1'), 1);
  assert.equal(chatConcurrency('4'), 4);
  for (const bad of ['0', '5', '1.5', 'deux', '-1']) assert.throws(() => chatConcurrency(bad), ConcurrencyConfigError, bad);
});

test('MINO_CHAT_ENGINE defaults to codex and accepts only codex or claude', () => {
  assert.equal(chatEngineKind(undefined), 'codex');
  assert.equal(chatEngineKind(''), 'codex');
  assert.equal(chatEngineKind('codex'), 'codex');
  assert.equal(chatEngineKind('claude'), 'claude');
  for (const api of ['openai', 'anthropic', 'gemini'] as const) assert.equal(chatEngineKind(api), api);
  for (const bad of ['Claude', 'gpt', ' claude', 'claude-cli']) assert.throws(() => chatEngineKind(bad), ChatEngineConfigError, bad);
});

test('the chosen engine kind fills every slot with its own adapter', async () => {
  const options = {
    codex: { command: process.execPath, args: [fixture, 'reply'], workDir, clientVersion: 'test', requestTimeoutMs: 2000 },
    claude: { command: process.execPath, args: [claudeFixture, 'reply'], workDir },
  };
  const claude = chatEngineSlots('claude', options, 3);
  assert.deepEqual(claude.map(slot => slot.id), ['claude', 'claude', 'claude']);
  assert.equal(new Set(claude).size, 3);
  assert.deepEqual(chatEngineSlots('codex', options, 2).map(slot => slot.id), ['codex', 'codex']);
  const pool = createEnginePool(claudeSlots(options.claude, 2));
  try {
    const outcome = await pool.run(input());
    assert.equal(outcome.kind, 'succeeded');
    if (outcome.kind === 'succeeded') assert.equal(outcome.used.model, 'claude-sonnet-5-5');
  } finally {
    await pool.close();
  }
});

test('the pool runs one call per free slot, refuses a call when every slot is busy, and frees a slot when its call ends', async () => {
  const a = manual();
  const b = manual();
  const pool = createEnginePool([a, b]);
  assert.equal(pool.capacity, 2);
  const first = pool.run(input());
  const second = pool.run(input());
  assert.deepEqual([a.runs, b.runs, pool.busy], [1, 1, 2]);
  await assert.rejects(pool.run(input()), /occupés/);
  a.release();
  assert.deepEqual(await first, { kind: 'cancelled' });
  assert.equal(pool.busy, 1);
  const third = pool.run(input());
  assert.deepEqual([a.runs, b.runs], [2, 1], 'the freed slot takes the next call');
  a.release();
  b.release();
  await Promise.all([second, third]);
  assert.equal(pool.busy, 0);
});

test('the pool reports usage from every slot until unsubscribed, and closes every slot', async () => {
  const a = manual();
  const b = manual();
  const pool = createEnginePool([a, b]);
  const seen: string[] = [];
  const off = pool.onUsage(observation => seen.push(observation.threadId));
  const usage = (threadId: string): UsageObservation => {
    const counts = { input: 1, cachedInput: 0, cacheWriteInput: 0, output: 1, reasoningOutput: 0, total: 2 };
    return { threadId, turnId: 't', usage: { last: counts, total: counts, modelContextWindow: null } };
  };
  a.usage(usage('from-a'));
  b.usage(usage('from-b'));
  off();
  a.usage(usage('after'));
  assert.deepEqual(seen, ['from-a', 'from-b']);
  await pool.close();
  assert.deepEqual([a.closed, b.closed], [true, true]);
});

test('stopping a call on one slot leaves the other slot’s call and App Server process running', async () => {
  const probe = join(workDir, 'rpc.log');
  process.env.MINO_TEST_RPC_PROBE = probe;
  const stuck = codex('hang');
  const streaming = codex('stream');
  const pool = createEnginePool([stuck, streaming]);
  try {
    const stop = new AbortController();
    let accepted = () => {};
    const turnAccepted = new Promise<void>(resolve => { accepted = resolve; });
    const hanging = pool.run({ ...input(stop.signal), onTurn: () => accepted() });
    const texts: string[] = [];
    const answered = pool.run({ ...input(), onText: text => texts.push(text.text) });
    await turnAccepted;
    stop.abort();
    assert.equal((await hanging).kind, 'cancelled');
    assert.equal((await answered).kind, 'succeeded');
    assert.ok(texts.length > 2, 'the other call kept streaming');
    assert.equal((await streaming.run(input())).kind, 'succeeded');
    const initialized = readFileSync(probe, 'utf8').split('\n').filter(line => line === 'initialize').length;
    assert.equal(initialized, 2, 'one App Server per slot, and the streaming one never restarted');
  } finally {
    delete process.env.MINO_TEST_RPC_PROBE;
    await pool.close();
  }
});

const COUNTS = { input: 1, cachedInput: 0, cacheWriteInput: 0, output: 1, reasoningOutput: 0, total: 2 };

/** A scripted engine: each run waits for `release`, then succeeds. It counts its closes and lets the test emit usage. */
function scripted(name: string) {
  const models = [{ id: name, displayName: name, isDefault: true, efforts: ['medium'], defaultEffort: 'medium', speeds: [] }];
  const usage = new Set<(observation: UsageObservation) => void>();
  let release: () => void = () => {};
  const engine: Engine & { closes: number; runs: number; emit(turnId: string): void; release(): void } = {
    closes: 0,
    runs: 0,
    status: () => ({ state: 'ready', account: 'api', models }),
    catalog: async () => ({ state: 'ready', account: 'api', models }),
    async run(): Promise<EngineOutcome> {
      engine.runs += 1;
      await new Promise<void>(done => { release = done; });
      return { kind: 'succeeded', reply: { reply: name, deliverable: null }, used: { model: name, effort: 'medium', speed: 'standard' }, threadId: 't', turnId: name };
    },
    onUsage(listener) {
      usage.add(listener);
      return () => usage.delete(listener);
    },
    async close() { engine.closes += 1; },
    emit: turnId => { for (const listener of usage) listener({ threadId: 't', turnId, usage: { last: COUNTS, total: COUNTS, modelContextWindow: null } }); },
    release: () => release(),
  };
  return engine;
}

test('a router adds, replaces and removes an API engine while it runs: lists, usage and calls follow at once', async () => {
  const codexEngine = scripted('codex');
  codexEngine.run = async () => {
    codexEngine.runs += 1;
    assert.fail('the default engine answered a call meant for openai');
  };
  const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex: codexEngine } });
  const seen: string[] = [];
  router.onUsage(observation => seen.push(observation.turnId));
  assert.deepEqual(router.kinds, ['codex']);

  const first = scripted('openai-1');
  await router.setEngine('openai', first);
  assert.deepEqual(router.kinds, ['codex', 'openai']);
  assert.deepEqual(router.providers().find(provider => provider.engine === 'openai')?.models, ['openai-1']);
  first.emit('usage-from-added-engine');
  assert.deepEqual(seen, ['usage-from-added-engine'], 'a listener added before the engine still hears it');

  const running = router.run({ ...input(), engine: 'openai' });
  await new Promise(done => setImmediate(done));
  const second = scripted('openai-2');
  await router.setEngine('openai', second);
  assert.equal(first.closes, 0, 'the replaced engine is not closed under a running turn');
  first.release();
  const outcome = await running;
  assert.equal(outcome.kind === 'succeeded' && outcome.turnId, 'openai-1');
  await new Promise(done => setImmediate(done));
  assert.equal(first.closes, 1, 'the replaced engine closes once its turn ended');
  first.emit('late-usage');
  assert.deepEqual(seen, ['usage-from-added-engine'], 'a closed engine is no longer followed');

  await router.removeEngine('openai');
  assert.deepEqual(router.kinds, ['codex']);
  assert.equal(second.closes, 1);
  const refused = await router.run({ ...input(), engine: 'openai' });
  assert.equal(refused.kind === 'failed' && refused.code, 'provider_unavailable');
  assert.equal(codexEngine.runs, 0, 'no other engine answered');
  await assert.rejects(router.removeEngine('codex'), /par défaut/);
  await router.close();
  assert.equal(codexEngine.closes, 1);
});

test('a retired engine still running its last turn closes once, even when the router closes at the same time', async () => {
  const router = createEngineRouter({ defaultKind: 'codex', capacity: 2, engines: { codex: scripted('codex'), openai: scripted('openai') } });
  const openai = router.engineFor('openai') as ReturnType<typeof scripted>;
  const running = router.run({ ...input(), engine: 'openai' });
  await new Promise(done => setImmediate(done));
  await router.removeEngine('openai');
  assert.equal(openai.closes, 0, 'the removed engine waits for its turn');
  const closed = router.close();
  openai.release();
  await running;
  await closed;
  await new Promise(done => setImmediate(done));
  assert.equal(openai.closes, 1);
});
