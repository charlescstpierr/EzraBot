import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApiEngine, MAX_TOOL_ROUNDS } from '../src/api-engine.js';
import { createClaudeEngine } from '../src/claude-engine.js';
import type { EngineOutcome } from '../src/domain.js';
import { createCodexEngine, type Engine, type TurnTools } from '../src/engine.js';
import type { ApiEngineKind } from '../src/protocol.js';
import type { Claim } from '../src/store.js';
import { desk, imageOf, rig } from './fixtures/desktop-rig.js';
import { sse, startFakeProvider, type Scripted } from './fixtures/fake-provider.js';
import { mkdtempSync } from './fixtures/temp.js';

const REPLY = JSON.stringify({ reply: 'Fait.', deliverable: null });
const ENV = ['MINO_TEST_MODALITIES', 'MINO_TEST_TOOL_ANSWERS', 'MINO_TEST_TOOL_CALLS'];
afterEach(() => { for (const name of ENV) delete process.env[name]; });

type Call = { tool: string; arguments: Record<string, unknown> };
type Dialect = 'openai' | 'anthropic' | 'gemini';
/** One round in which the model makes one call. */
const asking: Record<Dialect, (call: Call, n: number) => Scripted> = {
  openai: (call, n) => ({ events: [
    sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `c${n}`, function: { name: call.tool, arguments: JSON.stringify(call.arguments) } }] } }] }),
    sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }), sse('[DONE]'),
  ] }),
  anthropic: (call, n) => ({ events: [
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `c${n}`, name: call.tool, input: {} } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.arguments) } }),
    sse({ type: 'content_block_stop', index: 0 }), sse({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }), sse({ type: 'message_stop' }),
  ] }),
  gemini: (call, n) => ({ events: [
    sse({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: `c${n}`, name: call.tool, args: call.arguments } }] }, finishReason: 'STOP' }] }),
  ] }),
};
const answering: Record<Dialect, Scripted> = {
  openai: { events: [sse({ choices: [{ index: 0, delta: { content: REPLY } }] }), sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }), sse('[DONE]')] },
  anthropic: { events: [
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: REPLY } }),
    sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }), sse({ type: 'message_stop' }),
  ] },
  gemini: { events: [sse({ candidates: [{ content: { role: 'model', parts: [{ text: REPLY }] }, finishReason: 'STOP' }] })] },
};

type Limits = { turnTimeoutMs?: number };
/** Runs one turn whose model makes these calls, and returns what the model received. Every model is a double. */
type Family = { name: string; sees: boolean; run(calls: Call[], claim: Claim, tools: TurnTools, limits?: Limits): Promise<{ outcome: EngineOutcome; received: string }> };

async function ended(engine: Engine, claim: Claim, tools: TurnTools, model: string | null): Promise<EngineOutcome> {
  try {
    return await engine.run({
      turn: claim.turn, tools, choice: { model, effort: null, speed: 'standard' }, signal: new AbortController().signal,
      depart: () => ({ ok: true }), continueTurn: () => ({ ok: true }), onStage: () => {}, onThread: () => {}, onTurn: () => {},
    });
  } finally {
    await engine.close();
  }
}

const fake = (name: string) => fileURLToPath(new URL(`./fixtures/${name}.js`, import.meta.url));
const cli = (limits: Limits) => ({
  command: process.execPath, workDir: mkdtempSync(join(tmpdir(), 'mino-desktop-engines-')), turnTimeoutMs: limits.turnTimeoutMs ?? 20_000, interruptGraceMs: 300,
});
const scripted = (name: string, engine: (limits: Limits) => Engine): Family => ({ name, sees: true, async run(calls, claim, tools, limits = {}) {
  const file = join(mkdtempSync(join(tmpdir(), 'mino-tool-answers-')), 'answers.jsonl');
  Object.assign(process.env, { MINO_TEST_MODALITIES: '["text","image"]', MINO_TEST_TOOL_ANSWERS: file, MINO_TEST_TOOL_CALLS: JSON.stringify(calls) });
  const outcome = await ended(engine(limits), claim, tools, null);
  return { outcome, received: outcome.kind === 'succeeded' ? readFileSync(file, 'utf8') : '' };
} });
const api = (provider: ApiEngineKind, model: string, sees = true): Family => ({ name: `${provider} ${model}`, sees, async run(calls, claim, tools, limits = {}) {
  const dialect: Dialect = provider === 'anthropic' || provider === 'gemini' ? provider : 'openai';
  const server = await startFakeProvider([
    ...(provider === 'local' ? [{ status: 201, body: JSON.stringify({ data: [{ id: model }] }) }] : []), ...calls.map(asking[dialect]), answering[dialect],
  ]);
  try {
    const outcome = await ended(createApiEngine({ provider, apiKey: 'cle-factice', baseUrl: server.baseUrl, model, ...limits }), claim, tools, model);
    return { outcome, received: JSON.stringify(server.requests.map(request => request.body)) };
  } finally {
    await server.close();
  }
} });
const FAMILIES: readonly Family[] = [
  scripted('Codex', limits => createCodexEngine({ ...cli(limits), args: [fake('fake-app-server'), 'tool-call'], clientVersion: 'test', dynamicTools: true })),
  scripted('Claude Code', limits => createClaudeEngine({ ...cli(limits), args: [fake('fake-claude'), 'mcp'] })),
  api('openai', 'gpt-5.1'), api('xai', 'grok-4.7'), api('anthropic', 'claude-sonnet-5-5'), api('gemini', 'gemini-3.8-flash'),
];
const BLIND: readonly Family[] = [api('local', 'llava', false), api('compatible', 'openai/gpt-5.1', false)];

function turn(t: TestContext) {
  const r = rig(t);
  const claim = r.claim(r.openMode());
  const tools = r.actions.forClaim(claim);
  assert.ok(tools);
  return { ...r, claim, tools };
}
const LOOK: Call = { tool: 'desktop_look', arguments: {} };
const act = (n: number, args: Record<string, unknown>): Call => ({ tool: 'desktop_act', arguments: { image: imageOf(n), effect: 'none', ...args } });
const shot = (n: number) => desk(String(n), 1365, 768).toString('base64');

test('image, gesture, image for each engine: the model sees the screen, its gesture lands, and it sees what comes next', async t => {
  await Promise.all(FAMILIES.filter(family => !['Codex', 'Claude Code'].includes(family.name)).map(family => loop(t, family)));
  // The two CLIs read their script from the environment of this process: one at a time.
  for (const family of FAMILIES.slice(0, 2)) await loop(t, family);
});
async function loop(t: TestContext, { name, run }: Family): Promise<void> {
  const { app, claim, tools } = turn(t);
  const { outcome, received } = await run([
    LOOK, act(0, { action: 'click', x: 100, y: 50, target: 'champ de recherche' }), act(1, { action: 'type', text: 'vélo', target: 'champ de recherche' }),
  ], claim, tools);
  assert.equal(outcome.kind, 'succeeded', name);
  assert.deepEqual(app.gestures.map(message => message.gesture), [
    { kind: 'click', x: 141, y: 71, button: 'left', count: 1, seen: { image: imageOf(0) } }, { kind: 'type', text: 'vélo', seen: { image: imageOf(1) } },
  ], name);
  assert.deepEqual([0, 1, 2].map(n => received.includes(shot(n))), [true, true, true], `${name}: the model received the three screens`);
}

test('an engine whose model sees no image does nothing: no image is read and no gesture leaves', async t => {
  await Promise.all(BLIND.map(async ({ name, run }) => {
    const { app, claim, tools } = turn(t);
    const { received } = await run([LOOK, act(0, { action: 'click', x: 1, y: 1, target: 'dossier' })], claim, tools);
    assert.match(received, /ne voit pas les images rendues par un outil/, name);
    assert.deepEqual([app.frames, app.gestures.length], [0, 0], name);
  }));
});

test('a desktop turn goes past the five rounds of the other turns, which keep them', async t => {
  assert.equal(MAX_TOOL_ROUNDS, 5);
  const { app, claim, tools } = turn(t);
  const clicks = Array.from({ length: 8 }, (_, n) => act(n, { action: 'click', x: 10 * n, y: 50, target: 'dossier' }));
  const { outcome } = await api('openai', 'gpt-5.1').run([LOOK, ...clicks], claim, tools);
  assert.deepEqual([outcome.kind, app.gestures.length], ['succeeded', 8]);
  const other = turn(t);
  const { limits: _limits, ...plain } = other.tools;
  const cut = await api('openai', 'gpt-5.1').run([LOOK, ...clicks], other.claim, plain);
  assert.deepEqual([cut.outcome.kind, other.app.gestures.length], ['failed', 4]);
});

test('each engine follows the time of the turn: the wait for the person does not end it, and without a limit of its own it ends as before', async t => {
  /** One slow call: 900 ms, spent waiting for the person. The engine allows 400 ms, and the turn 400 ms of its own. */
  const slow = (own: boolean): TurnTools => {
    let since: number | null = null;
    let waited = 0;
    return {
      specs: [{ name: 'desktop_look', description: 'Écran factice.', inputSchema: { type: 'object', properties: {} } }],
      call: async () => {
        since = Date.now();
        await new Promise(done => setTimeout(done, 900));
        waited = Date.now() - since;
        since = null;
        return { success: true, text: 'Vu.' };
      },
      ...(own ? { limits: { rounds: 5, ms: 5_000, waitedMs: () => waited + (since === null ? 0 : Date.now() - since) } } : {}),
    };
  };
  const { claim } = turn(t);
  for (const family of FAMILIES) {
    const [waited, cut] = [await family.run([LOOK], claim, slow(true), { turnTimeoutMs: 400 }), await family.run([LOOK], claim, slow(false), { turnTimeoutMs: 400 })];
    assert.equal(waited.outcome.kind, 'succeeded', family.name);
    assert.equal(cut.outcome.kind === 'failed' && cut.outcome.code, 'timeout', family.name);
  }
});
