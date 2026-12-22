import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAgentEngine } from '../src/agent-engine.js';
import { createCodexEngine, type AgentText, type Engine, type ToolCall, type ToolReply, type TurnTools } from '../src/engine.js';
import { composeContext } from '../src/context.js';
import { ENGINE_ERRORS, type EngineOutcome, type UsageObservation } from '../src/domain.js';
import type { BotChoice } from '../src/protocol.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-app-server.js', import.meta.url));
const agentFixture = fileURLToPath(new URL('./fixtures/fake-agent-server.js', import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), 'mino-engine-'));
const { turn } = composeContext({
  bot: { name: 'Mino', title: 'test', instructions: '', replyStyle: 'concise', contextSize: 'short' },
  memories: [],
  exchanges: [],
  request: { text: 'Bonjour', attachments: [] },
});
const defaultChoice: BotChoice = { model: null, effort: null, speed: 'standard' };

function engineFor(scenario: string, overrides: { command?: string; turnTimeoutMs?: number; requestTimeoutMs?: number; dynamicTools?: true; procRoot?: string } = {}): Engine {
  return createCodexEngine({
    ...(overrides.dynamicTools ? { dynamicTools: true as const } : {}),
    ...(overrides.procRoot ? { procRoot: overrides.procRoot } : {}),
    command: overrides.command ?? process.execPath,
    args: overrides.command ? [] : [fixture, scenario],
    workDir,
    clientVersion: 'test',
    turnTimeoutMs: overrides.turnTimeoutMs ?? 5000,
    requestTimeoutMs: overrides.requestTimeoutMs ?? 2000,
    interruptGraceMs: 500,
  });
}

async function runOnce(scenario: string, options: { choice?: BotChoice; signal?: AbortSignal; turnTimeoutMs?: number; command?: string } = {}): Promise<EngineOutcome> {
  const engine = engineFor(scenario, options);
  try {
    return await engine.run({ turn, choice: options.choice ?? defaultChoice, signal: options.signal ?? new AbortController().signal, depart: () => ({ ok: true }), onStage: () => {}, onThread: () => {}, onTurn: () => {} });
  } finally {
    await engine.close();
  }
}

function failureCode(outcome: EngineOutcome): string {
  assert.equal(outcome.kind, 'failed');
  return outcome.kind === 'failed' ? outcome.code : '';
}

test('a structured reply records the model actually used with its thread and turn', async () => {
  const outcome = await runOnce('deliverable');
  assert.equal(outcome.kind, 'succeeded');
  if (outcome.kind !== 'succeeded') return;
  assert.deepEqual(outcome.used, { model: 'fake-sol', effort: 'low', speed: 'standard' });
  assert.match(outcome.threadId, /^thread-/);
  assert.match(outcome.turnId, /^turn-/);
  assert.deepEqual(outcome.reply, { reply: 'Voici le texte.', deliverable: { title: 'Invitation', body: 'Viens samedi.' } });
});

test('the catalogue hides hidden models and keeps announced efforts and speeds', async () => {
  const engine = engineFor('reply');
  try {
    const status = await engine.catalog();
    assert.equal(status.state, 'ready');
    if (status.state !== 'ready') return;
    assert.deepEqual(status.models.map(m => m.id), ['fake-sol']);
    assert.deepEqual(status.models[0]?.efforts, ['low', 'high']);
    assert.deepEqual(status.models[0]?.speeds.map(s => s.id), ['priority']);
  } finally {
    await engine.close();
  }
});

test('an impossible model choice fails before any call instead of falling back', async () => {
  assert.equal(failureCode(await runOnce('reply', { choice: { model: 'other-model', effort: null, speed: 'standard' } })), 'choice_unavailable');
  assert.equal(failureCode(await runOnce('reply', { choice: { model: 'fake-sol', effort: 'ultra', speed: 'standard' } })), 'choice_unavailable');
  assert.equal(failureCode(await runOnce('reply', { choice: { model: 'fake-sol', effort: 'low', speed: 'turbo' } })), 'choice_unavailable');
});

test('protocol failures become explicit failures, never replies', async () => {
  assert.equal(failureCode(await runOnce('invalid-output')), 'invalid_output');
  assert.equal(failureCode(await runOnce('tool')), 'tool_blocked');
  assert.equal(failureCode(await runOnce('approval')), 'request_refused');
  assert.equal(failureCode(await runOnce('token-refresh')), 'request_refused');
  const turnFailed = await runOnce('turn-failed');
  assert.equal(failureCode(turnFailed), 'usage_limit');
  if (turnFailed.kind === 'failed') assert.doesNotMatch(turnFailed.message, /raw upstream/, 'the failure text shown to the person carries no raw upstream message');
  assert.equal(failureCode(await runOnce('exit-mid-turn')), 'engine_exited');
  assert.equal(failureCode(await runOnce('hang', { turnTimeoutMs: 200 })), 'timeout');
});

test('startup refuses an API-key account, unconfirmed tool settings and a missing binary', async () => {
  assert.equal(failureCode(await runOnce('api-key')), 'not_chatgpt');
  assert.equal(failureCode(await runOnce('unsafe-config')), 'unsafe_config');
  for (const scenario of ['unsafe-context', 'unsafe-skill-budget', 'unsafe-bundled-skills', 'unsafe-project-docs']) {
    assert.equal(failureCode(await runOnce(scenario)), 'unsafe_config', scenario);
  }
  assert.equal(failureCode(await runOnce('reply', { command: join(workDir, 'no-such-codex') })), 'codex_missing');
});

async function rpcLines(scenario: string, check: (engine: Engine) => Promise<void>, extra: { procRoot?: string; command?: string } = {}): Promise<string[]> {
  const probe = join(mkdtempSync(join(tmpdir(), 'mino-mcp-')), 'rpc.log');
  process.env.MINO_TEST_RPC_PROBE = probe;
  const engine = engineFor(scenario, extra);
  try {
    await check(engine);
  } finally {
    delete process.env.MINO_TEST_RPC_PROBE;
    await engine.close();
  }
  return readFileSync(probe, 'utf8').split('\n');
}

async function startsOf(scenario: string, check: (engine: Engine) => Promise<void>, extra: { procRoot?: string; command?: string } = {}): Promise<number> {
  return (await rpcLines(scenario, check, extra)).filter(line => line === 'initialize').length;
}

function processState(pid: number): string {
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] ?? 'gone'; } catch { return 'gone'; }
}

test('MCP servers of the user config are turned off by name, confirmed off, and stay masked on the next start', async () => {
  const starts = await startsOf('mcp-user', async engine => {
    assert.equal((await engine.catalog()).state, 'ready');
    await engine.close();
    assert.equal((await engine.catalog()).state, 'ready');
  });
  assert.equal(starts, 3, 'one start finds the servers, one confirms them off, the restart masks them at once');
});

test('an MCP server still on after masking, or one whose name cannot be masked, keeps Codex closed', async () => {
  for (const [scenario, expected] of [['mcp-stuck', 2], ['mcp-unmaskable', 1]] as const) {
    const starts = await startsOf(scenario, async engine => {
      const status = await engine.catalog();
      assert.deepEqual(status, { state: 'unavailable', message: ENGINE_ERRORS.unsafe_config }, scenario);
    });
    assert.equal(starts, expected, scenario);
  }
});

test('before the masked restart, every process the first Codex started is dead', async () => {
  const helperFile = join(mkdtempSync(join(tmpdir(), 'mino-mcp-helper-')), 'helper.pid');
  process.env.MINO_TEST_HELPER_PID = helperFile;
  let lines: string[];
  try {
    lines = await rpcLines('mcp-helper', async engine => assert.equal((await engine.catalog()).state, 'ready'));
  } finally {
    delete process.env.MINO_TEST_HELPER_PID;
  }
  const pid = Number(readFileSync(helperFile, 'utf8'));
  const state = processState(pid);
  if (state !== 'gone' && state !== 'Z') process.kill(pid, 'SIGKILL');
  assert.ok(state === 'gone' || state === 'Z', 'the helper of the first start is dead');
  assert.equal(lines.filter(line => line === 'initialize').length, 2);
  assert.equal(lines.includes('helper-alive'), false, 'the helper was dead before the masked restart began');
});

test('a process of the first start that Mino cannot confirm ended keeps Codex closed', async () => {
  const procDir = mkdtempSync(join(tmpdir(), 'mino-fake-proc-'));
  process.env.MINO_TEST_PROC_DIR = procDir;
  try {
    const starts = await startsOf('mcp-immortal', async engine => {
      assert.deepEqual(await engine.catalog(), { state: 'unavailable', message: ENGINE_ERRORS.unsafe_config });
    }, { procRoot: procDir });
    assert.equal(starts, 1, 'no restart while a process of the first start may still run');
  } finally {
    delete process.env.MINO_TEST_PROC_DIR;
  }
});

test('a helper that holds the stdio of the first Codex cannot stall the refusal when /proc is unreadable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-mcp-stdio-'));
  const helperFile = join(dir, 'helper.pid');
  const wrapper = join(dir, 'codex.sh');
  const keep = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)';
  writeFileSync(wrapper, `#!/bin/sh\n"${process.execPath}" -e '${keep}' &\necho $! > "${helperFile}"\nexec "${process.execPath}" "${fixture}" mcp-user "$@"\n`);
  chmodSync(wrapper, 0o755);
  const started = Date.now();
  let starts: number;
  try {
    starts = await startsOf('mcp-user', async engine => {
      assert.deepEqual(await engine.catalog(), { state: 'unavailable', message: ENGINE_ERRORS.unsafe_config });
    }, { command: wrapper, procRoot: join(dir, 'no-proc') });
  } finally {
    const pid = Number(readFileSync(helperFile, 'utf8'));
    if (pid > 0) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  assert.ok(Date.now() - started < 3000, 'the refusal does not wait for the helper');
  assert.equal(starts, 1, 'no restart while Mino cannot see the processes of the first start');
});

test('the executor engine refuses the masked restart while a process of the first start may still run', async () => {
  const procDir = mkdtempSync(join(tmpdir(), 'mino-fake-proc-'));
  const probe = join(procDir, 'rpc.log');
  process.env.MINO_TEST_RPC_PROBE = probe;
  const engine = createAgentEngine({ command: process.execPath, args: [agentFixture, `mcp-immortal@${procDir}`], tmpDir: join(workDir, 'agent-tmp'), clientVersion: 'test', requestTimeoutMs: 2000, procRoot: procDir });
  try {
    const catalog = await engine.catalog();
    assert.equal(catalog.ok, false);
    assert.match(catalog.ok ? '' : catalog.message, /ne relance pas Codex/);
  } finally {
    delete process.env.MINO_TEST_RPC_PROBE;
    await engine.close();
  }
  assert.equal(readFileSync(probe, 'utf8').split('\n').filter(line => line === 'initialize').length, 1);
});

test('the executor engine masks MCP servers of the user config the same way', async () => {
  const engine = createAgentEngine({ command: process.execPath, args: [agentFixture, 'mcp-config'], tmpDir: join(workDir, 'agent-tmp'), clientVersion: 'test', requestTimeoutMs: 2000 });
  try {
    const catalog = await engine.catalog();
    assert.equal(catalog.ok, true);
  } finally {
    await engine.close();
  }
});

test('aborting a running turn interrupts it and reports a cancellation', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  const outcome = await runOnce('slow', { signal: controller.signal });
  assert.equal(outcome.kind, 'cancelled');
});

type Seen = { texts: AgentText[]; turns: string[]; threads: string[] };
async function observe(scenario: string): Promise<{ outcome: EngineOutcome; seen: Seen }> {
  const engine = engineFor(scenario);
  const seen: Seen = { texts: [], turns: [], threads: [] };
  try {
    const outcome = await engine.run({
      turn, choice: defaultChoice, signal: new AbortController().signal, depart: () => ({ ok: true }), onStage: () => {},
      onThread: id => seen.threads.push(id), onTurn: id => seen.turns.push(id), onText: text => seen.texts.push(text),
    });
    return { outcome, seen };
  } finally {
    await engine.close();
  }
}

test('agent text arrives in growing states bound to the call thread, turn and item, and the completed item replaces it exactly', async () => {
  const { outcome, seen } = await observe('stream');
  assert.equal(outcome.kind, 'succeeded');
  if (outcome.kind !== 'succeeded') return;
  assert(seen.texts.length > 3, 'several received states');
  for (const text of seen.texts) {
    assert.equal(text.threadId, outcome.threadId);
    assert.equal(text.turnId, outcome.turnId);
    assert.equal(text.itemId, 'm-stream');
    assert.doesNotMatch(text.text, /BRUIT/);
  }
  const last = seen.texts.at(-1);
  assert.equal(last?.final, true);
  assert.deepEqual(JSON.parse(last?.text ?? ''), outcome.reply);
  for (const [i, text] of seen.texts.entries()) assert(last?.text.startsWith(text.text), `state ${i} is a prefix of the final item`);
  assert.equal(seen.texts.filter(t => t.final).length, 1);
});

test('a completed item replaces a partial reconstruction instead of being appended to it', async () => {
  const { outcome, seen } = await observe('reply');
  assert.equal(outcome.kind, 'succeeded');
  assert.deepEqual(seen.texts.map(t => [t.text.length, t.final]), [[5, false], [JSON.stringify({ reply: 'Bonjour depuis le faux moteur.', deliverable: null }).length, true]]);
});

test('a completed item from another turn or without a turn cannot replace the requested answer or its progress', async () => {
  const { outcome, seen } = await observe('wrong-item-turn');
  assert.equal(outcome.kind, 'succeeded');
  if (outcome.kind !== 'succeeded') return;
  assert.equal(outcome.reply.reply, 'Bonjour depuis le faux moteur.');
  assert.equal(outcome.reply.deliverable, null);
  for (const text of seen.texts) {
    assert.equal(text.turnId, outcome.turnId);
    assert.doesNotMatch(text.text, /WRONG_TURN|OTHER_TURN|MISSING_TURN/);
  }
});

test('items received before turn acceptance wait for the matching accepted turn', async () => {
  const { outcome, seen } = await observe('early-item');
  assert.equal(outcome.kind, 'succeeded');
  if (outcome.kind !== 'succeeded') return;
  assert.equal(outcome.reply.reply, 'Bonjour depuis le faux moteur.');
  assert.equal(seen.texts.at(-1)?.turnId, outcome.turnId);
  assert.equal(seen.texts.at(-1)?.final, true);
});

test('a turn the App Server refuses never reports a turn id, so nothing is called transmitted', async () => {
  const { outcome, seen } = await observe('reject-turn');
  assert.equal(failureCode(outcome), 'rpc_refused');
  assert.equal(seen.threads.length, 1);
  assert.deepEqual(seen.turns, []);
  assert.deepEqual(seen.texts, []);
});

test('only the turn named in the answer to turn/start can reply: another turn that speaks and ends first is ignored, and a refused start stays refused', async () => {
  const stale = await observe('stale-turn');
  assert.equal(stale.outcome.kind, 'succeeded', JSON.stringify(stale.outcome));
  if (stale.outcome.kind !== 'succeeded') return;
  assert.equal(stale.outcome.reply.reply, 'Bonjour depuis le faux moteur.');
  assert.deepEqual(stale.seen.turns, [stale.outcome.turnId]);
  for (const text of stale.seen.texts) assert.equal(text.turnId, stale.outcome.turnId);

  const refused = await observe('stale-turn-refused');
  assert.equal(failureCode(refused.outcome), 'rpc_refused');
  assert.deepEqual(refused.seen.turns, []);
  assert.deepEqual(refused.seen.texts, []);
});

test('events of the confirmed turn are taken in their order and stop at its end: later text, another turn’s error and its usage change nothing', async () => {
  const { outcome, seen } = await observe('after-end');
  assert.equal(outcome.kind, 'succeeded', JSON.stringify(outcome));
  if (outcome.kind !== 'succeeded') return;
  assert.equal(outcome.reply.reply, 'AVANT_FIN');
  for (const text of seen.texts) assert.doesNotMatch(text.text, /APRES_FIN/);
});

test('an approval is refused immediately but only stops a turn that has not ended yet', async () => {
  assert.equal((await runOnce('approval-after-end')).kind, 'succeeded');
  assert.equal(failureCode(await runOnce('approval-after-foreign-end')), 'request_refused');
});

test('a blocked item stops the replay of early events: no text that follows it is shown', async () => {
  const { outcome, seen } = await observe('blocked-then-text');
  assert.equal(failureCode(outcome), 'tool_blocked');
  assert.deepEqual(seen.texts, []);
});

test('an unreadable end of the confirmed turn received before the answer to turn/start fails the call: its turn is bound first, no text after that end is shown, and nothing reaches the caller once the call settled', async () => {
  for (const scenario of ['malformed-end-early', 'malformed-end-then-text']) {
    const engine = engineFor(scenario);
    const seen: Seen = { texts: [], turns: [], threads: [] };
    try {
      const outcome = await engine.run({
        turn, choice: defaultChoice, signal: new AbortController().signal, depart: () => ({ ok: true }), onStage: () => {},
        onThread: id => seen.threads.push(id), onTurn: id => seen.turns.push(id), onText: text => seen.texts.push(text),
      });
      const atSettle = JSON.stringify(seen);
      assert.equal(failureCode(outcome), 'invalid_output', scenario);
      assert.equal(seen.turns.length, 1, scenario);
      assert.ok(seen.texts.length > 0, scenario);
      for (const text of seen.texts) {
        assert.equal(text.turnId, seen.turns[0], scenario);
        assert.doesNotMatch(text.text, /APRES_FIN_ILLISIBLE/, scenario);
      }
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(JSON.stringify(seen), atSettle, `${scenario}: no callback after the call settled`);
    } finally {
      await engine.close();
    }
  }
});

test('an answer to turn/start that arrives after the call settled binds no turn and shows no text', async () => {
  const engine = engineFor('late-turn-answer');
  const seen: Seen = { texts: [], turns: [], threads: [] };
  const controller = new AbortController();
  try {
    const outcome = await engine.run({
      turn, choice: defaultChoice, signal: controller.signal, depart: () => { controller.abort(); return { ok: true }; }, onStage: () => {},
      onThread: id => seen.threads.push(id), onTurn: id => seen.turns.push(id), onText: text => seen.texts.push(text),
    });
    assert.equal(outcome.kind, 'cancelled');
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.deepEqual([seen.turns, seen.texts], [[], []]);
  } finally {
    await engine.close();
  }
});

function interruptsOf(probe: string): string[] {
  return existsSync(probe) ? readFileSync(probe, 'utf8').trim().split('\n') : [];
}

test('events received before the answer to turn/start keep their order: an unreadable or unfinished end hides no earlier refusal, and the confirmed turn is asked to stop once', async () => {
  for (const [scenario, code] of [
    ['blocked-then-malformed-end', 'tool_blocked'],
    ['reroute-then-malformed-end', 'rpc_refused'],
    ['malformed-end-midturn', 'invalid_output'],
    ['end-in-progress', 'invalid_output'],
    ['end-unknown-status', 'invalid_output'],
  ] as const) {
    const probe = join(mkdtempSync(join(tmpdir(), 'mino-interrupt-')), 'interrupts.log');
    process.env.MINO_TEST_INTERRUPT_PROBE = probe;
    try {
      const { outcome, seen } = await observe(scenario);
      assert.equal(failureCode(outcome), code, scenario);
      assert.equal(seen.turns.length, 1, scenario);
      assert.deepEqual(interruptsOf(probe), seen.turns, scenario);
    } finally {
      delete process.env.MINO_TEST_INTERRUPT_PROBE;
    }
  }
});

test('a refusal replayed together with the end of the confirmed turn keeps the refusal and sends no interrupt: that turn already ended', async () => {
  const probe = join(mkdtempSync(join(tmpdir(), 'mino-interrupt-')), 'interrupts.log');
  process.env.MINO_TEST_INTERRUPT_PROBE = probe;
  try {
    const { outcome } = await observe('blocked-then-end');
    assert.equal(failureCode(outcome), 'tool_blocked');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(interruptsOf(probe), []);
  } finally {
    delete process.env.MINO_TEST_INTERRUPT_PROBE;
  }
});

test('a blank turn id never proves that a model change, a forbidden item or an end belongs to another turn', async () => {
  assert.equal(failureCode(await runOnce('reroute-blank')), 'rpc_refused');
  assert.equal(failureCode(await runOnce('blank-turn-item')), 'tool_blocked');
  assert.equal(failureCode(await runOnce('blank-end-then-end')), 'invalid_output');
});

const LAUNCH_TIMEOUT_MS = 30_000;
const TURN_START_TIMEOUT_MS = 300;

/**
 * Runs one call on an engine whose requests all wait `LAUNCH_TIMEOUT_MS`, so a slow launch of Codex changes no result.
 * For `turn-start-silent`, the `turn/start` sent as `depart` returns really expires after `TURN_START_TIMEOUT_MS`.
 * Any other silence outlives the turn and gives `timeout`, so it never passes for a blank id or a refusal.
 */
async function assertTurnStartFails(t: TestContext, engine: Engine, scenario: string): Promise<void> {
  const silent = scenario === 'turn-start-silent';
  let departed = false;
  let expired = false;
  const depart = () => {
    departed = true;
    if (silent) {
      const arm = globalThis.setTimeout;
      const shortened = t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) =>
        ms === LAUNCH_TIMEOUT_MS ? arm(() => { expired = true; callback(); }, TURN_START_TIMEOUT_MS) : arm(callback, ms));
      queueMicrotask(() => shortened.mock.restore());
    }
    return { ok: true } as const;
  };
  const outcome = await engine.run({ turn, choice: defaultChoice, signal: new AbortController().signal, depart, onStage: () => {}, onThread: () => {}, onTurn: () => {} });
  assert.equal(failureCode(outcome), 'rpc_refused', scenario);
  assert.equal(departed, true, `${scenario}: the call reached turn/start`);
  assert.equal(expired, silent, `${scenario}: only the silent start reaches its deadline`);
}

test('a call that closes the connection of an unknown turn returns only once Codex ended, and close() does not return before either', async t => {
  for (const scenario of ['turn-start-silent', 'blank-turn']) {
    const pids = join(mkdtempSync(join(tmpdir(), 'mino-exit-')), 'pids');
    process.env.MINO_TEST_SLOW_EXIT = pids;
    const engine = engineFor(scenario, { requestTimeoutMs: LAUNCH_TIMEOUT_MS });
    let closed = false;
    try {
      await assertTurnStartFails(t, engine, scenario);
      const [first] = readFileSync(pids, 'utf8').trim().split('\n').map(Number);
      assert.equal(running(first ?? 0), false, `${scenario}: Codex ended before the call returned`);
      await engine.close();
      closed = true;
      assert.equal(running(first ?? 0), false, `${scenario}: Codex ended before close returned`);
    } finally {
      delete process.env.MINO_TEST_SLOW_EXIT;
      if (!closed) await engine.close();
    }
  }
});

test('a stop whose grace ends before the answer to turn/start returns once Codex ended: the usage it held is reported, and the next call starts Codex again', async () => {
  const rpc = join(mkdtempSync(join(tmpdir(), 'mino-rpc-')), 'rpc.log');
  process.env.MINO_TEST_RPC_PROBE = rpc;
  const engine = engineFor('usage-then-silent');
  const counts: number[] = [];
  engine.onUsage(observation => counts.push(observation.usage.total.total));
  const controller = new AbortController();
  try {
    const outcome = await engine.run({ turn, choice: defaultChoice, signal: controller.signal, depart: () => { controller.abort(); return { ok: true }; }, onStage: () => {}, onThread: () => {}, onTurn: () => {} });
    assert.equal(outcome.kind, 'cancelled');
    assert.deepEqual(counts, [440], 'the usage held for the unanswered start is reported before the call returns');
    await engine.catalog();
    assert.equal(readFileSync(rpc, 'utf8').split('\n').filter(line => line === 'initialize').length, 2, 'the closing connection is never reused');
  } finally {
    delete process.env.MINO_TEST_RPC_PROBE;
    await engine.close();
  }
});

test('an error or a model change announced for another turn leaves the requested turn alone', async () => {
  assert.equal(failureCode(await runOnce('foreign-error')), 'turn_failed');
  const probe = join(mkdtempSync(join(tmpdir(), 'mino-interrupt-')), 'interrupts.log');
  process.env.MINO_TEST_INTERRUPT_PROBE = probe;
  try {
    const { outcome } = await observe('foreign-reroute');
    assert.equal(outcome.kind, 'succeeded', JSON.stringify(outcome));
    assert.equal(existsSync(probe), false, 'no turn was interrupted');
  } finally {
    delete process.env.MINO_TEST_INTERRUPT_PROBE;
  }
  for (const scenario of ['reroute-own', 'reroute-unscoped']) assert.equal(failureCode(await runOnce(scenario)), 'rpc_refused', scenario);
});

test('an unreadable end that follows the real end, or that names another turn, changes nothing: the confirmed turn still replies', async () => {
  for (const scenario of ['malformed-end-after-end', 'malformed-foreign-end-early', 'malformed-foreign-end-midturn']) {
    const { outcome, seen } = await observe(scenario);
    assert.equal(outcome.kind, 'succeeded', `${scenario}: ${JSON.stringify(outcome)}`);
    if (outcome.kind !== 'succeeded') continue;
    assert.equal(outcome.reply.reply, 'Bonjour depuis le faux moteur.', scenario);
    assert.deepEqual(seen.turns, [outcome.turnId], scenario);
  }
});

test('during a cancellation, an unreadable end or the end of another turn neither confirms the stop nor spares the connection', async () => {
  for (const scenario of ['foreign-end-deaf', 'foreign-end-on-interrupt', 'malformed-end-on-interrupt', 'malformed-foreign-end-on-interrupt', 'end-in-progress-on-interrupt']) {
    const probe = join(mkdtempSync(join(tmpdir(), 'mino-rpc-')), 'rpc.log');
    process.env.MINO_TEST_RPC_PROBE = probe;
    const engine = engineFor(scenario);
    const controller = new AbortController();
    try {
      const started = Date.now();
      const outcome = await engine.run({ turn, choice: defaultChoice, signal: controller.signal, depart: () => ({ ok: true }), onStage: () => {}, onThread: () => {}, onTurn: () => controller.abort() });
      assert.equal(outcome.kind, 'cancelled', scenario);
      assert(Date.now() - started >= 450, `${scenario}: the stop waited for the requested turn until the grace delay`);
      const starts = () => readFileSync(probe, 'utf8').split('\n').filter(line => line === 'initialize').length;
      for (let i = 0; i < 100 && starts() < 2; i += 1) {
        await engine.catalog();
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(starts(), 2, `${scenario}: the connection of the unconfirmed stop was closed, so the engine starts again`);
    } finally {
      delete process.env.MINO_TEST_RPC_PROBE;
      await engine.close();
    }
  }
});

test('the requested turn that ends before the answer to turn/start still replies once that answer names it', async () => {
  const { outcome, seen } = await observe('early-end');
  assert.equal(outcome.kind, 'succeeded');
  if (outcome.kind !== 'succeeded') return;
  assert.equal(outcome.reply.reply, 'Bonjour depuis le faux moteur.');
  assert.deepEqual(seen.turns, [outcome.turnId]);
  assert.equal(seen.texts.at(-1)?.turnId, outcome.turnId);
  assert.equal(seen.texts.at(-1)?.final, true);
});

test('a turn/start with no answer or no usable turn id closes its connection, so the next call starts Codex again; a refused start keeps it', async t => {
  for (const [scenario, closes] of [['turn-start-silent', true], ['blank-turn', true], ['reject-turn', false]] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'mino-start-'));
    const rpc = join(dir, 'rpc.log');
    const pid = join(dir, 'pid');
    process.env.MINO_TEST_RPC_PROBE = rpc;
    process.env.MINO_TEST_PID_PROBE = pid;
    const engine = engineFor(scenario, { requestTimeoutMs: LAUNCH_TIMEOUT_MS });
    try {
      await assertTurnStartFails(t, engine, scenario);
      assert.equal((await engine.catalog()).state, 'ready', scenario);
      assert.equal(readFileSync(rpc, 'utf8').split('\n').filter(line => line === 'initialize').length, closes ? 2 : 1, scenario);
      if (scenario === 'turn-start-silent') {
        const first = Number(readFileSync(pid, 'utf8'));
        await until(() => (running(first) ? null : true), 'the process of the unconfirmed start ended');
      }
    } finally {
      delete process.env.MINO_TEST_RPC_PROBE;
      delete process.env.MINO_TEST_PID_PROBE;
      await engine.close();
    }
  }
});

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('a blank thread or turn id is refused before Mino binds it or shows any text', async () => {
  for (const scenario of ['blank-thread', 'blank-turn']) {
    const { outcome, seen } = await observe(scenario);
    assert.equal(failureCode(outcome), 'rpc_refused', scenario);
    assert.equal(seen.threads.length, scenario === 'blank-thread' ? 0 : 1, scenario);
    assert.deepEqual(seen.turns, [], scenario);
    assert.deepEqual(seen.texts, [], scenario);
  }
});

test('a cancellation interrupts only the turn named in the answer to turn/start, never another turn of the thread', async () => {
  const probe = join(mkdtempSync(join(tmpdir(), 'mino-interrupt-')), 'interrupts.log');
  process.env.MINO_TEST_INTERRUPT_PROBE = probe;
  const engine = engineFor('stale-turn-hang');
  const turns: string[] = [];
  const controller = new AbortController();
  try {
    const outcome = await engine.run({ turn, choice: defaultChoice, signal: controller.signal, depart: () => ({ ok: true }), onStage: () => {}, onThread: () => {}, onTurn: id => { turns.push(id); controller.abort(); } });
    assert.equal(outcome.kind, 'cancelled', outcome.kind === 'failed' ? outcome.code : outcome.kind);
    assert.equal(turns.length, 1);
    assert.deepEqual([...new Set(readFileSync(probe, 'utf8').trim().split('\n'))], turns);
  } finally {
    delete process.env.MINO_TEST_INTERRUPT_PROBE;
    await engine.close();
  }
});

test('a stop asks the confirmed turn to stop at most once, and not at all once the replay of its end settled the call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-interrupt-'));
  process.env.MINO_TEST_INTERRUPT_PROBE = join(dir, 'blocked.log');
  try {
    const { outcome, seen } = await observe('blocked-then-text');
    assert.equal(failureCode(outcome), 'tool_blocked');
    assert.deepEqual(readFileSync(join(dir, 'blocked.log'), 'utf8').trim().split('\n'), seen.turns);

    process.env.MINO_TEST_INTERRUPT_PROBE = join(dir, 'ended.log');
    const engine = engineFor('early-end');
    const controller = new AbortController();
    try {
      const stopped = await engine.run({ turn, choice: defaultChoice, signal: controller.signal, depart: () => { controller.abort(); return { ok: true }; }, onStage: () => {}, onThread: () => {}, onTurn: () => {} });
      assert.equal(stopped.kind, 'cancelled');
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(existsSync(join(dir, 'ended.log')), false, 'the turn had already ended');
    } finally {
      await engine.close();
    }
  } finally {
    delete process.env.MINO_TEST_INTERRUPT_PROBE;
  }
});

test('two engine instances run two turns at the same time, each on its own connection', async () => {
  const chat = engineFor('reply');
  const doc = engineFor('stream');
  try {
    const order: string[] = [];
    const run = (engine: Engine, name: string) => engine.run({ turn, choice: defaultChoice, signal: new AbortController().signal, depart: () => ({ ok: true }), onStage: () => {}, onThread: () => {}, onTurn: () => {} })
      .then(outcome => { order.push(name); return outcome; });
    const [a, b] = await Promise.all([run(doc, 'doc'), run(chat, 'chat')]);
    assert.equal(a.kind, 'succeeded');
    assert.equal(b.kind, 'succeeded');
    assert.deepEqual(order, ['chat', 'doc']);
  } finally {
    await Promise.all([chat.close(), doc.close()]);
  }
});

const SPEC = { name: 'GMAIL_SEND_EMAIL', description: 'Action synthétique de test.', inputSchema: { type: 'object', properties: {} } };
const MAIL = { to: 'personne@exemple.invalid', subject: 'Bonjour', body: 'Texte synthétique du faux moteur.' };

function gateway(answer: (call: ToolCall) => ToolReply | Promise<ToolReply> = () => ({ success: true, text: 'PROPOSITION-ENREGISTRÉE' })) {
  const events: string[] = [];
  const calls: ToolCall[] = [];
  const tools: TurnTools = {
    specs: [SPEC],
    async call(call) {
      events.push('call');
      calls.push(call);
      await new Promise(resolve => setTimeout(resolve, 15));
      return answer(call);
    },
  };
  return { events, calls, tools };
}

async function runWithTools(scenario: string, tools: TurnTools | undefined, events: string[] = [], dynamicTools = true): Promise<EngineOutcome> {
  const engine = engineFor(scenario, dynamicTools ? { dynamicTools: true } : {});
  try {
    return await engine.run({ turn, choice: defaultChoice, signal: new AbortController().signal, depart: () => ({ ok: true }), onStage: () => {}, onThread: () => {}, onTurn: () => events.push('turn'), ...(tools ? { tools } : {}) });
  } finally {
    await engine.close();
  }
}

const replyText = (outcome: EngineOutcome): string => {
  assert.equal(outcome.kind, 'succeeded', outcome.kind === 'failed' ? outcome.code : outcome.kind);
  return outcome.kind === 'succeeded' ? outcome.reply.reply : '';
};

test('a registered tool call is answered exactly once, with a string or a number request id, and the model gets that answer before it replies', async () => {
  for (const scenario of ['tool-call', 'tool-call-number-id']) {
    const { calls, tools } = gateway();
    assert.match(replyText(await runWithTools(scenario, tools)), /Réponse de l’outil \(true, 1 réponse\) : PROPOSITION-ENREGISTRÉE/, scenario);
    assert.deepEqual(calls, [{ callId: 'call-1', tool: 'GMAIL_SEND_EMAIL', arguments: MAIL }], scenario);
  }
});

test('service tools are directly visible in their owned namespace while the code execution host stays disabled', async () => {
  const { calls, tools } = gateway();
  assert.match(replyText(await runWithTools('tool-call-owned-namespace', tools)), /PROPOSITION-ENREGISTRÉE/);
  assert.equal(calls.length, 1);
});

test('a tool call that arrives before the turn is acknowledged waits for the turn identity, then is answered once', async () => {
  const { calls, events, tools } = gateway();
  assert.match(replyText(await runWithTools('tool-call-early', tools, events)), /\(true, 1 réponse\) : PROPOSITION-ENREGISTRÉE/);
  assert.deepEqual(events, ['turn', 'call']);
  assert.equal(calls.length, 1);
});

test('a tool call for another turn, another thread, a namespace or an unregistered tool is refused and stops the turn without reaching the gateway', async () => {
  for (const scenario of ['tool-call-wrong-turn', 'tool-call-wrong-thread', 'tool-call-namespace', 'tool-call-no-namespace', 'tool-call-unknown-tool']) {
    const { calls, tools } = gateway();
    assert.equal(failureCode(await runWithTools(scenario, tools)), 'request_refused', scenario);
    assert.equal(calls.length, 0, scenario);
  }
});

test('a tool request for another turn is refused before interrupting the confirmed turn', async () => {
  const probe = join(mkdtempSync(join(tmpdir(), 'mino-interrupt-')), 'rpc.log');
  process.env.MINO_TEST_INTERRUPT_PROBE = probe;
  try {
    const { calls, tools } = gateway();
    assert.equal(failureCode(await runWithTools('tool-call-wrong-turn', tools)), 'request_refused');
    assert.deepEqual(calls, []);
    const order = interruptsOf(probe);
    assert.equal(order.length, 2);
    assert.equal(order[0], 'refused');
    assert.match(order[1] ?? '', /^turn-/);
  } finally {
    delete process.env.MINO_TEST_INTERRUPT_PROBE;
  }
});

test('a tool call of another turn that arrives before the answer to turn/start is refused without reaching the gateway', async () => {
  const { calls, tools } = gateway();
  assert.equal(failureCode(await runWithTools('stale-tool-call', tools)), 'request_refused');
  assert.deepEqual(calls, []);
});

test('a refusal precedes the end even in one batch, but a finished turn cannot launch a pending tool', async () => {
  const { tools, calls } = gateway();
  assert.equal(failureCode(await runWithTools('stale-tool-call-with-end', tools)), 'request_refused');
  assert.equal((await runWithTools('tool-call-with-end', tools)).kind, 'succeeded');
  assert.deepEqual(calls, []);
});

test('with tools registered, a native approval request is still refused and a foreign tool item still blocks the turn', async () => {
  const approval = gateway();
  assert.equal(failureCode(await runWithTools('tool-then-approval', approval.tools)), 'request_refused');
  assert.equal(approval.calls.length, 1);
  for (const scenario of ['tool-item-foreign', 'tool-item-foreign-namespace', 'tool-item-no-namespace']) {
    const foreign = gateway();
    assert.equal(failureCode(await runWithTools(scenario, foreign.tools)), 'tool_blocked');
    assert.equal(foreign.calls.length, 0);
  }
});

test('every call goes to the gateway, whose refusal or failure is returned to the model as a failed tool answer', async () => {
  const twice = gateway(call => call.callId === 'call-1' ? { success: true, text: 'PREMIÈRE' } : { success: false, text: 'UNE SEULE' });
  assert.match(replyText(await runWithTools('tool-call-twice', twice.tools)), /PREMIÈRE \| deuxième appel : false/);
  assert.deepEqual(twice.calls.map(call => call.callId), ['call-1', 'call-2']);
  const broken = gateway(() => { throw new Error('panne synthétique'); });
  assert.match(replyText(await runWithTools('tool-call', broken.tools)), /\(false, 1 réponse\) : Action refusée/);
});

test('an engine without the tool option keeps the experimental API off and refuses a run that offers tools before any thread starts', async () => {
  const probe = join(workDir, 'init-probe.json');
  process.env.MINO_TEST_INIT_PROBE = probe;
  try {
    assert.equal(replyText(await runWithTools('reply', undefined, [], false)), 'Bonjour depuis le faux moteur.');
    assert.deepEqual(JSON.parse(readFileSync(probe, 'utf8')), { experimentalApi: false });
    const { calls, tools } = gateway();
    assert.equal(failureCode(await runWithTools('tool-call', tools, [], false)), 'rpc_refused');
    assert.equal(calls.length, 0);
    assert.equal(replyText(await runWithTools('tool-call', undefined)), 'Bonjour depuis le faux moteur.', 'no tool offered, no tool registered');
    assert.deepEqual(JSON.parse(readFileSync(probe, 'utf8')), { experimentalApi: true }, 'only the instance created for tools announces the experimental API');
    assert.equal(failureCode(await runWithTools('reply', gateway().tools)), 'rpc_refused', 'the fake refuses tools in every scenario that does not expect them');
  } finally {
    delete process.env.MINO_TEST_INIT_PROBE;
  }
});

async function withReleaseProbe(answer: 'refuse' | 'silent' | 'late-usage' | null, body: (probe: { released(): string[]; starts(): number }) => Promise<void>): Promise<void> {
  const file = join(mkdtempSync(join(tmpdir(), 'mino-release-')), 'rpc.log');
  const lines = () => (existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []);
  const { MINO_TEST_RPC_PROBE: previousProbe, MINO_TEST_UNSUBSCRIBE: previousAnswer } = process.env;
  process.env.MINO_TEST_RPC_PROBE = file;
  process.env.MINO_TEST_UNSUBSCRIBE = answer ?? '';
  try {
    await body({ released: () => lines().filter(line => /^(unsubscribed|notSubscribed|notLoaded|refused) /.test(line)), starts: () => lines().filter(line => line === 'initialize').length });
  } finally {
    if (previousProbe === undefined) delete process.env.MINO_TEST_RPC_PROBE;
    else process.env.MINO_TEST_RPC_PROBE = previousProbe;
    if (previousAnswer === undefined) delete process.env.MINO_TEST_UNSUBSCRIBE;
    else process.env.MINO_TEST_UNSUBSCRIBE = previousAnswer;
  }
}

async function until<T>(read: () => T | null, label: string): Promise<T> {
  for (let i = 0; i < 200; i += 1) {
    const value = read();
    if (value !== null) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`never happened: ${label}`);
}

function runOn(engine: Engine, options: { depart?: boolean; abortOnTurn?: boolean; failBinding?: boolean } = {}): Promise<{ outcome: EngineOutcome; threads: string[] }> {
  const controller = new AbortController();
  const threads: string[] = [];
  return engine.run({
    turn, choice: defaultChoice, signal: controller.signal, onStage: () => {},
    depart: () => (options.depart === false ? { ok: false, reason: 'Plafond atteint.' } : { ok: true }),
    onThread: id => {
      threads.push(id);
      if (options.failBinding) throw new Error('binding failed');
    },
    onTurn: () => { if (options.abortOnTurn) setTimeout(() => controller.abort(), 20); },
  }).then(outcome => ({ outcome, threads }));
}

test('each temporary thread is released on its own connection once its call ends, whatever the outcome', async () => {
  for (const [scenario, options, expected] of [
    ['reply', {}, 'succeeded'],
    ['turn-failed', {}, 'usage_limit'],
    ['reject-turn', {}, 'rpc_refused'],
    ['reply', { depart: false }, 'admission_refused'],
    ['reply', { failBinding: true }, 'rpc_refused'],
    ['item:commandExecution', {}, 'tool_blocked'],
    ['slow', { abortOnTurn: true }, 'cancelled'],
  ] as const) {
    await withReleaseProbe(null, async probe => {
      const engine = engineFor(scenario);
      try {
        const { outcome, threads } = await runOn(engine, options);
        assert.equal(outcome.kind === 'failed' ? outcome.code : outcome.kind, expected, scenario);
        assert.equal(threads.length, 1, scenario);
        const released = await until(() => probe.released().length ? probe.released() : null, `${scenario} released`);
        assert.deepEqual(released, [`unsubscribed ${threads[0]}`], scenario);
      } finally {
        await engine.close();
      }
    });
  }
});

test('a thread whose model is different or missing is released, and the call is still refused', async () => {
  for (const scenario of ['model-swap', 'no-model']) {
    await withReleaseProbe(null, async probe => {
      const engine = engineFor(scenario);
      try {
        const { outcome, threads } = await runOn(engine);
        assert.equal(failureCode(outcome), 'rpc_refused', scenario);
        assert.deepEqual(threads, [], scenario);
        await until(() => probe.released().length ? true : null, `${scenario} thread released`);
      } finally {
        await engine.close();
      }
      assert.equal(probe.released().length, 1, scenario);
      assert.match(probe.released()[0] ?? '', /^unsubscribed thread-/, scenario);
    });
  }
});

test('two successive calls on one App Server each release only their own thread, and the process stays', async () => {
  await withReleaseProbe(null, async probe => {
    const engine = engineFor('reply');
    try {
      const first = await runOn(engine);
      const second = await runOn(engine);
      assert.deepEqual([first.outcome.kind, second.outcome.kind], ['succeeded', 'succeeded']);
      const released = await until(() => probe.released().length === 2 ? probe.released() : null, 'both threads released');
      assert.deepEqual(released, [`unsubscribed ${first.threads[0]}`, `unsubscribed ${second.threads[0]}`]);
      assert.equal(probe.starts(), 1);
    } finally {
      await engine.close();
    }
  });
});

test('usage that arrives after the release still reaches the listeners, after a reply and after an interruption', async () => {
  for (const [scenario, options] of [['reply', {}], ['slow', { abortOnTurn: true }]] as const) {
    await withReleaseProbe('late-usage', async probe => {
      const engine = engineFor(scenario);
      const late: { usage: UsageObservation; releasedBefore: number }[] = [];
      engine.onUsage(usage => late.push({ usage, releasedBefore: probe.released().length }));
      try {
        const { threads } = await runOn(engine, options);
        const seen = await until(() => late.find(entry => entry.usage.usage.total.total === 3300) ?? null, `${scenario} late usage`);
        assert.equal(seen.usage.threadId, threads[0], scenario);
        assert.equal(seen.releasedBefore, 1, `${scenario}: the thread was already released when its usage arrived`);
      } finally {
        await engine.close();
      }
    });
  }
});

test('a release that the App Server refuses or never answers changes no outcome and delays neither the next call nor the close', { timeout: 10_000 }, async () => {
  for (const answer of ['refuse', 'silent'] as const) {
    await withReleaseProbe(answer, async probe => {
      const engine = engineFor('reply', { requestTimeoutMs: 30_000 });
      try {
        const first = await runOn(engine);
        await until(() => probe.released().length ? true : null, `${answer}: first release sent`);
        const second = await runOn(engine);
        assert.deepEqual([first.outcome.kind, second.outcome.kind], ['succeeded', 'succeeded'], answer);
        const status = answer === 'refuse' ? 'refused' : 'unsubscribed';
        const released = await until(() => probe.released().length === 2 ? probe.released() : null, `${answer}: both releases sent`);
        assert.deepEqual(released, [`${status} ${first.threads[0]}`, `${status} ${second.threads[0]}`], answer);
        assert.equal(probe.starts(), 1, `${answer}: the App Server process is kept`);
      } finally {
        await engine.close();
      }
    });
  }
});
