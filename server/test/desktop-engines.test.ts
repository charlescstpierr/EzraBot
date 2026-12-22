import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY } from '../src/admission.js';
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

/** One slow call, spent waiting for the person. `counted`: how much of the wait the turn announces. */
const waiting = (limits: { ms: number; counted: boolean } | null, waitMs: number): TurnTools => {
  let since: number | null = null;
  let waited = 0;
  return {
    specs: [{ name: 'desktop_look', description: 'Écran factice.', inputSchema: { type: 'object', properties: {} } }],
    call: async () => {
      since = performance.now();
      await new Promise(done => setTimeout(done, waitMs));
      waited = performance.now() - since;
      since = null;
      return { success: true, text: 'Vu.' };
    },
    ...(limits ? { limits: { rounds: 5, ms: limits.ms, waitedMs: () => (limits.counted ? waited + (since === null ? 0 : performance.now() - since) : 0) } } : {}),
  };
};
test('each engine takes the wait for the person off the time of the turn: without it, the same turn ends, and without a limit of its own it ends as before', async t => {
  const { claim } = turn(t);
  // The wait alone is longer than the turn. The rest of the turn, the start of a CLI included, is far shorter.
  const [ms, waitMs] = [2_500, 3_000];
  const codeOf = ({ outcome }: { outcome: EngineOutcome }) => (outcome.kind === 'failed' ? outcome.code : outcome.kind);
  const check = async (family: Family) => {
    assert.equal(codeOf(await family.run([LOOK], claim, waiting({ ms, counted: true }, waitMs), { turnTimeoutMs: 400 })), 'succeeded', family.name);
    assert.equal(codeOf(await family.run([LOOK], claim, waiting({ ms, counted: false }, waitMs), { turnTimeoutMs: 20_000 })), 'timeout', `${family.name}: the wait counts`);
    assert.equal(codeOf(await family.run([LOOK], claim, waiting(null, 900), { turnTimeoutMs: 400 })), 'timeout', `${family.name}: its own limit`);
  };
  // The two CLIs read their script from the environment of this process: one at a time.
  await Promise.all([Promise.all(FAMILIES.slice(2).map(check)), (async () => { for (const family of FAMILIES.slice(0, 2)) await check(family); })()]);
});

test('an engine that sends its history again sends no screen, and nothing that followed it, once the turn lost the desktop', async t => {
  type Live = ReturnType<typeof turn>;
  const losses: [string, (live: Live) => void][] = [
    ['the mode closed', live => { live.mode.end('link'); }], ['another GNOME session', live => live.app.open('session-gnome-2')],
    ['desktop.act withdrawn', live => { live.store.admission.policy = () => DEFAULT_POLICY; }], ['nothing', () => {}],
  ];
  const providers = [['openai', 'gpt-5.1', 'openai'], ['anthropic', 'claude-sonnet-5-5', 'anthropic'], ['gemini', 'gemini-3.8-flash', 'gemini']] as const;
  await Promise.all(losses.flatMap(([name, lose]) => providers.map(async ([provider, model, dialect]) => {
    const live = turn(t);
    const calls = [LOOK, act(0, { action: 'type', text: 'Texte-fictif-53025', target: 'champ de recherche' })];
    const server = await startFakeProvider([...calls.map(asking[dialect]), answering[dialect]]);
    let requests = 0;
    // The condition is lost between the last tool call and the request that would send everything again.
    const getApiKey = async () => {
      requests += 1;
      if (requests === 3) lose(live);
      return 'cle-factice';
    };
    try {
      await ended(createApiEngine({ provider, apiKey: '', getApiKey, baseUrl: server.baseUrl, model }), live.claim, live.tools, model);
      assert.equal(server.requests.length, 3, `${provider}, ${name}`);
      const [second, third] = [1, 2].map(n => JSON.stringify(server.requests[n]?.body));
      assert.ok(second!.includes(shot(0)), `${provider}, ${name}: the first screen left while the turn could see it`);
      const kept = name === 'nothing';
      assert.deepEqual([shot(0), shot(1), 'Texte-fictif-53025'].map(piece => third!.includes(piece)), [kept, kept, kept], `${provider}, ${name}`);
      if (!kept) assert.match(third!, /Pas d’image de l’écran/, `${provider}, ${name}`);
    } finally {
      await server.close();
    }
  })));
});
