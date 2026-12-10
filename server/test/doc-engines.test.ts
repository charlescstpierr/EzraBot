import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, chatCapability, docCapability, withApiCapabilities } from '../src/admission.js';
import type { AdmissionPolicy } from '../src/admission-protocol.js';
import { createApiEngine } from '../src/api-engine.js';
import { createClaudeEngine } from '../src/claude-engine.js';
import { DOCUMENT_SCHEMA } from '../src/context.js';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import { createEngineRouter } from '../src/engine-pool.js';
import type { Engine, RunInput } from '../src/engine.js';
import type { DispatchOutcome, EngineKind, StoreView } from '../src/protocol.js';
import { openStore, type Store } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { sse, startFakeProvider, type Scripted } from './fixtures/fake-provider.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const tempDir = () => mkdtempSync(join(tmpdir(), 'mino-doc-engines-'));
const rid = () => randomUUID();
const KEY = 'sk-synthetic-doc-key';

const DRAFT = { reply: 'Voici le plan.', deliverable: { title: 'Plan', body: 'Étape 1 : réserver la salle.' } };
const REVISED = { reply: 'Voici le budget.', deliverable: { title: 'Budget', body: 'Salle : 300 $.' } };

function sent(outcome: DispatchOutcome): { workId: string; taskId: string } {
  assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.code}: ${outcome.message}`);
  if (!outcome.ok || outcome.result.kind !== 'message' || !outcome.result.taskId) throw new Error('not a document request');
  return { workId: outcome.result.workId, taskId: outcome.result.taskId };
}
const write = (store: Store, text: string, botId = 'nova') =>
  sent(store.dispatch({ type: 'message.send', requestId: rid(), botId, text, attachments: [], document: { reviewerBotId: null } }));
const pin = (store: Store, engine: EngineKind, botId = 'nova') => {
  const outcome = store.dispatch({ type: 'bot.configure', requestId: rid(), botId, model: null, effort: null, speed: 'standard', engine });
  assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.code}: ${outcome.message}`);
};
const workOf = (view: StoreView, workId: string) => {
  const found = view.works.find(work => work.id === workId);
  assert(found, 'work exists');
  return found;
};
const versions = (store: Store, workId: string) => workOf(store.view(), workId).versions.map(version => [version.n, version.title, version.body]);

function rows(path: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all().map(row => ({ ...row }));
  } finally {
    db.close();
  }
}

/** Codex as the router's always-configured engine. `answer` makes it draft; without it, any call fails the test. */
function fakeCodex(answer?: typeof DRAFT) {
  const calls: RunInput[] = [];
  const models = [{ id: 'fake', displayName: 'Fake', isDefault: true, efforts: ['low'], defaultEffort: 'low', speeds: [] }];
  const engine: Engine = {
    status: () => ({ state: 'ready', account: 'chatgpt', models }),
    catalog: async () => ({ state: 'ready', account: 'chatgpt', models }),
    run: async (input): Promise<EngineOutcome> => {
      calls.push(input);
      if (!answer) throw new Error('Codex must not run');
      input.onThread('codex-thread');
      const departure = input.depart();
      if (!departure.ok) return { kind: 'failed', code: 'admission_refused', message: departure.reason };
      input.onTurn('codex-turn');
      return { kind: 'succeeded', reply: answer, used: { model: 'fake', effort: 'low', speed: 'standard' }, threadId: 'codex-thread', turnId: 'codex-turn' };
    },
    onUsage: () => () => {},
    close: async () => {},
  };
  return { engine, calls };
}

const openaiAnswer = (answer: object, usage: [number, number]): Scripted => {
  const json = JSON.stringify(answer);
  return { events: [
    sse({ choices: [{ index: 0, delta: { content: json.slice(0, 12) } }] }),
    sse({ choices: [{ index: 0, delta: { content: json.slice(12) } }] }),
    sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    sse({ choices: [], usage: { prompt_tokens: usage[0], completion_tokens: usage[1] } }),
    sse('[DONE]'),
  ] };
};

const anthropicAnswer = (answer: object, usage: [number, number]): Scripted => {
  const json = JSON.stringify(answer);
  return { events: [
    sse({ type: 'message_start', message: { id: 'msg_doc', model: 'claude-sonnet-5-5', usage: { input_tokens: usage[0], output_tokens: 1 } } }, 'message_start'),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: json.slice(0, 9) } }, 'content_block_delta'),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: json.slice(9) } }, 'content_block_delta'),
    sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: usage[1] } }, 'message_delta'),
    sse({ type: 'message_stop' }, 'message_stop'),
  ] };
};

/** A store whose configured engines and policy match the doc router the test builds. */
function storeWith(path: string, configured: EngineKind[], policy: AdmissionPolicy) {
  return openStore({ path, mascots, policy, engines: { default: 'codex', configured, tools: configured.filter(kind => kind !== 'claude') } });
}

async function runDocs(store: Store, engines: Partial<Record<EngineKind, Engine>>, body: () => Promise<void>) {
  const chat = fakeCodex();
  const doc = createEngineRouter({ defaultKind: 'codex', capacity: 1, engines });
  const worker = createWorker({ store, engines: { chat: chat.engine, doc } });
  try {
    await body();
    worker.kick();
    await worker.idle();
  } finally {
    await worker.close();
    await doc.close();
  }
  assert.equal(chat.calls.length, 0, 'the chat lane never ran');
  return worker;
}

test('each API provider and both CLIs have a document capability on the same budget as their chat', () => {
  for (const engine of ['codex', 'claude'] as const) assert.equal(docCapability(engine), 'codex.document');
  for (const engine of ['openai', 'anthropic', 'gemini', 'local'] as const) assert.equal(docCapability(engine), `${engine}.document`);
  const policy = withApiCapabilities(DEFAULT_POLICY, ['openai', 'local']);
  for (const provider of ['openai', 'local'] as const) {
    assert.deepEqual(policy.capabilities[docCapability(provider)], policy.capabilities[chatCapability(provider)]);
    assert.equal(policy.capabilities[docCapability(provider)]?.budget, provider);
  }
  assert.equal(policy.capabilities['anthropic.document'], undefined, 'an unconfigured provider declares nothing');
  assert.equal(DEFAULT_POLICY.capabilities['codex.document']?.budget, 'codex');
});

test('a Bot pinned to OpenAI drafts its document on OpenAI, bills it in the usage ledger, and never calls Codex', async () => {
  const path = join(tempDir(), 'mino.sqlite');
  const store = storeWith(path, ['codex', 'openai'], withApiCapabilities(DEFAULT_POLICY, ['openai']));
  const fake = await startFakeProvider([openaiAnswer(DRAFT, [400, 90])]);
  const codex = fakeCodex();
  let doc = { workId: '', taskId: '' };
  try {
    pin(store, 'openai');
    await runDocs(store, { codex: codex.engine, openai: createApiEngine({ provider: 'openai', apiKey: KEY, baseUrl: fake.baseUrl }) }, async () => {
      doc = write(store, 'Rédige un plan pour la fête');
    });
    const work = workOf(store.view(), doc.workId);
    assert.equal(work.attempt?.state, 'succeeded', work.attempt?.error ?? '');
    assert.equal(work.attempt?.engine, 'openai');
    assert.deepEqual(versions(store, doc.workId), [[1, 'Plan', 'Étape 1 : réserver la salle.']]);
    assert.ok(store.view().messages.some(message => message.role === 'assistant' && message.text === 'Voici le plan.'), 'the reply is posted in the thread');
    assert.equal(codex.calls.length, 0, 'Codex never ran');

    assert.equal(fake.requests.length, 1);
    const body = fake.requests[0]?.body ?? {};
    assert.equal(fake.requests[0]?.url, '/chat/completions');
    assert.deepEqual((body.response_format as { json_schema: { schema: unknown; strict: boolean } }).json_schema, { name: 'mino_reply', schema: DOCUMENT_SCHEMA, strict: true });
    assert.equal(body.tools, undefined, 'the document lane offers no tool');
    const openai = store.admission.usage().find(entry => entry.budget === 'openai');
    assert.deepEqual([openai?.calls, store.admission.usage().find(entry => entry.budget === 'codex')?.calls], [1, 0]);
  } finally {
    store.close();
    await fake.close();
  }
  assert.deepEqual(rows(path, 'SELECT provider, input_tokens, output_tokens FROM usage_ledger'), [{ provider: 'openai', input_tokens: 400, output_tokens: 90 }]);
  assert.deepEqual(rows(path, 'SELECT capability, budget, target_kind, state FROM reservations'),
    [{ capability: 'openai.document', budget: 'openai', target_kind: 'document', state: 'settled' }]);
});

test('a Bot pinned to Anthropic revises its own document there: version 2 is saved and Codex never runs', async () => {
  const path = join(tempDir(), 'mino.sqlite');
  const store = storeWith(path, ['codex', 'anthropic'], withApiCapabilities(DEFAULT_POLICY, ['anthropic']));
  const fake = await startFakeProvider([anthropicAnswer(DRAFT, [300, 40]), anthropicAnswer(REVISED, [500, 30])]);
  const codex = fakeCodex();
  const engines = () => ({ codex: codex.engine, anthropic: createApiEngine({ provider: 'anthropic', apiKey: KEY, baseUrl: fake.baseUrl }) });
  let doc = { workId: '', taskId: '' };
  try {
    pin(store, 'anthropic');
    await runDocs(store, engines(), async () => {
      doc = write(store, 'Rédige un plan pour la fête');
    });
    assert.deepEqual(versions(store, doc.workId), [[1, 'Plan', 'Étape 1 : réserver la salle.']]);
    await runDocs(store, engines(), async () => {
      assert.equal(store.dispatch({ type: 'task.intent', requestId: rid(), taskId: doc.taskId, intent: { kind: 'change_goal', text: 'Plutôt un budget' } }).ok, true);
      assert.equal(store.dispatch({ type: 'task.continue', requestId: rid(), taskId: doc.taskId }).ok, true);
    });
    const work = workOf(store.view(), doc.workId);
    assert.equal(work.attempt?.state, 'succeeded', work.attempt?.error ?? '');
    assert.equal(work.attempt?.engine, 'anthropic');
    assert.deepEqual(versions(store, doc.workId).map(([n, title]) => [n, title]), [[1, 'Plan'], [2, 'Budget']]);
    assert.equal(codex.calls.length, 0, 'Codex never ran');
    assert.deepEqual(fake.requests.map(request => request.url), ['/messages', '/messages']);
    const revise = fake.requests[1]?.body ?? {};
    assert.match(JSON.stringify(revise.messages), /Plutôt un budget/);
    assert.equal(revise.tools, undefined, 'the document lane offers no tool');
  } finally {
    store.close();
    await fake.close();
  }
  assert.deepEqual(rows(path, 'SELECT provider, input_tokens, output_tokens FROM usage_ledger ORDER BY seq'),
    [{ provider: 'anthropic', input_tokens: 300, output_tokens: 40 }, { provider: 'anthropic', input_tokens: 500, output_tokens: 30 }]);
  assert.deepEqual(rows(path, 'SELECT DISTINCT capability FROM reservations'), [{ capability: 'anthropic.document' }]);
});

/** A `claude` CLI that signs in and answers each turn with the structured document. It writes its arguments to `probe`. */
function fakeClaudeCli(dir: string): { script: string; probe: string } {
  const script = join(dir, 'fake-claude-doc.mjs');
  const probe = join(dir, 'claude-args.json');
  writeFileSync(script, `
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const after = flag => args[args.indexOf(flag) + 1] ?? '';
const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
if (args[0] === 'auth') emit({ loggedIn: true });
else {
  let stdin = '';
  for await (const chunk of process.stdin) stdin += chunk;
  writeFileSync(${JSON.stringify(probe)}, JSON.stringify({ args, stdin }));
  const model = after('--model');
  const answer = ${JSON.stringify(DRAFT)};
  const json = JSON.stringify(answer);
  emit({ type: 'system', subtype: 'init', session_id: after('--session-id'), tools: ['StructuredOutput'], mcp_servers: [], model });
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1' } } });
  emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'StructuredOutput', input: {} } } });
  emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json } } });
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: answer }] } });
  emit({ type: 'result', subtype: 'success', is_error: false, result: json, structured_output: answer, usage: { input_tokens: 10, output_tokens: 7 }, modelUsage: { [model]: { contextWindow: 200000 } } });
}
`);
  return { script, probe };
}

test('a Bot pinned to the Claude CLI drafts its document there, on the shared CLI budget, and never calls Codex', async () => {
  const dir = tempDir();
  const path = join(dir, 'mino.sqlite');
  const store = storeWith(path, ['codex', 'claude'], DEFAULT_POLICY);
  const cli = fakeClaudeCli(dir);
  const codex = fakeCodex();
  let doc = { workId: '', taskId: '' };
  try {
    pin(store, 'claude');
    const claude = createClaudeEngine({ command: process.execPath, args: [cli.script], workDir: dir, turnTimeoutMs: 10_000, interruptGraceMs: 300 });
    await runDocs(store, { codex: codex.engine, claude }, async () => {
      doc = write(store, 'Rédige un plan pour la fête');
    });
    const work = workOf(store.view(), doc.workId);
    assert.equal(work.attempt?.state, 'succeeded', work.attempt?.error ?? '');
    assert.equal(work.attempt?.engine, 'claude');
    assert.deepEqual(versions(store, doc.workId), [[1, 'Plan', 'Étape 1 : réserver la salle.']]);
    assert.equal(codex.calls.length, 0, 'Codex never ran');
    const seen = JSON.parse(readFileSync(cli.probe, 'utf8')) as { args: string[]; stdin: string };
    assert.deepEqual(JSON.parse(seen.args[seen.args.indexOf('--json-schema') + 1] ?? 'null'), DOCUMENT_SCHEMA);
    assert.match(seen.stdin, /Rédige un plan pour la fête/);
    assert.equal(store.admission.usage().find(entry => entry.budget === 'codex')?.calls, 1);
  } finally {
    store.close();
  }
  assert.deepEqual(rows(path, 'SELECT capability, budget, state FROM reservations'), [{ capability: 'codex.document', budget: 'codex', state: 'settled' }]);
  assert.deepEqual(rows(path, 'SELECT provider FROM usage_ledger'), [], 'a CLI call has no per-token bill');
});

test('a Bot pinned to an engine this server lacks is refused with provider_unavailable: nothing reserved, Codex never used instead', async () => {
  const path = join(tempDir(), 'mino.sqlite');
  const before = storeWith(path, ['codex', 'gemini'], withApiCapabilities(DEFAULT_POLICY, ['gemini']));
  pin(before, 'gemini');
  before.close();
  const store = storeWith(path, ['codex'], DEFAULT_POLICY);
  const codex = fakeCodex(DRAFT);
  let doc = { workId: '', taskId: '' };
  try {
    await runDocs(store, { codex: codex.engine }, async () => {
      doc = write(store, 'Rédige un plan pour la fête');
    });
    const work = workOf(store.view(), doc.workId);
    assert.equal(work.attempt?.state, 'failed');
    assert.equal(work.attempt?.engine, 'gemini');
    assert.match(work.attempt?.error ?? '', /« gemini », qui n’est pas configuré sur ce serveur\. Mino n’a rien envoyé et n’a essayé aucun autre fournisseur/);
    assert.deepEqual(versions(store, doc.workId), []);
    assert.equal(codex.calls.length, 0, 'Codex was not used in its place');
  } finally {
    store.close();
  }
  assert.deepEqual(rows(path, 'SELECT error_code FROM attempts'), [{ error_code: 'provider_unavailable' }]);
  assert.deepEqual(rows(path, 'SELECT id FROM reservations'), [], 'zero reservations');
});

test('documents count against their own engine’s budget: Codex for an unpinned Bot, OpenAI for an OpenAI pin, which shares its ceiling with chat', async () => {
  const path = join(tempDir(), 'mino.sqlite');
  const policy = withApiCapabilities({ ...DEFAULT_POLICY, budgets: { ...DEFAULT_POLICY.budgets, openai: { callsPerDay: 1 } } }, ['openai']);
  const store = storeWith(path, ['codex', 'openai'], policy);
  const fake = await startFakeProvider([openaiAnswer(DRAFT, [100, 20])]);
  const codex = fakeCodex(REVISED);
  const engines = () => ({ codex: codex.engine, openai: createApiEngine({ provider: 'openai', apiKey: KEY, baseUrl: fake.baseUrl }) });
  const docs: { workId: string; taskId: string }[] = [];
  try {
    pin(store, 'openai', 'pixel');
    await runDocs(store, engines(), async () => {
      docs.push(write(store, 'Rédige un budget'), write(store, 'Rédige un plan', 'pixel'));
    });
    await runDocs(store, engines(), async () => {
      docs.push(write(store, 'Rédige un second plan', 'pixel'));
    });
    const [unpinned, openai, overCeiling] = docs.map(doc => workOf(store.view(), doc.workId).attempt);
    assert.deepEqual([unpinned?.engine, unpinned?.state], ['codex', 'succeeded']);
    assert.deepEqual([openai?.engine, openai?.state], ['openai', 'succeeded']);
    assert.deepEqual([overCeiling?.engine, overCeiling?.state], ['openai', 'failed']);
    assert.match(overCeiling?.error ?? '', /Plafond d’appels du jour atteint pour « openai » : 1 sur 1/);
    assert.equal(codex.calls.length, 1, 'only the unpinned Bot ran on Codex; the refused OpenAI document did not move there');
    assert.equal(fake.requests.length, 1, 'the refused document sent nothing to OpenAI');
    const usage = (budget: string) => store.admission.usage().find(entry => entry.budget === budget)?.calls;
    assert.deepEqual([usage('codex'), usage('openai')], [1, 1]);
  } finally {
    store.close();
    await fake.close();
  }
  assert.deepEqual(rows(path, `SELECT capability, budget, state FROM reservations WHERE state <> 'released' ORDER BY capability`), [
    { capability: 'codex.document', budget: 'codex', state: 'settled' },
    { capability: 'openai.document', budget: 'openai', state: 'settled' },
  ]);
});

test('a Bot pinned to local drafts a document through the local OpenAI-compatible server at zero cost without calling Codex', async () => {
  const path = join(tempDir(), 'mino.sqlite');
  const store = storeWith(path, ['codex', 'local'], withApiCapabilities(DEFAULT_POLICY, ['local']));
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'qwen2.5:14b' }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ model: 'qwen2.5:14b', choices: [{ index: 0, delta: { content: JSON.stringify(DRAFT) } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ model: 'qwen2.5:14b', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 40 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  const codex = fakeCodex();
  const local = createApiEngine({ provider: 'local', apiKey: '', baseUrl: `http://127.0.0.1:${port}/v1`, model: 'qwen2.5:14b' });
  let doc = { workId: '', taskId: '' };
  try {
    pin(store, 'local');
    await runDocs(store, { codex: codex.engine, local }, async () => {
      doc = write(store, 'Rédige un plan pour la fête');
    });
    const work = workOf(store.view(), doc.workId);
    assert.equal(work.attempt?.state, 'succeeded', work.attempt?.error ?? '');
    assert.equal(work.attempt?.engine, 'local');
    assert.deepEqual(versions(store, doc.workId), [[1, DRAFT.deliverable.title, DRAFT.deliverable.body]]);
    assert.equal(codex.calls.length, 0, 'Codex never ran');
  } finally {
    store.close();
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
  assert.deepEqual(rows(path, 'SELECT capability, budget, state, cost_kind, cost_micros FROM reservations'), [
    { capability: 'local.document', budget: 'local', state: 'settled', cost_kind: 'known', cost_micros: 0 },
  ]);
  assert.deepEqual(rows(path, 'SELECT provider, cost_usd_micros FROM usage_ledger'), [
    { provider: 'local', cost_usd_micros: 0 },
  ]);
});
