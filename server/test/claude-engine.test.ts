import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CLAUDE_FLAGS, createClaudeEngine } from '../src/claude-engine.js';
import { composeContext } from '../src/context.js';
import type { EngineOutcome, UsageObservation } from '../src/domain.js';
import type { AgentText, Engine, RunInput } from '../src/engine.js';
import { decodeReplyProgress } from '../src/partial-json.js';
import type { RunStage } from '../src/protocol.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-claude.js', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'mino-claude-'));
const { turn } = composeContext({
  bot: { name: 'Mino', title: 'test', instructions: '', replyStyle: 'concise', contextSize: 'short' },
  memories: [],
  exchanges: [],
  request: { text: 'Bonjour', attachments: [] },
});
const REPLY = { reply: 'Bonjour, voici la réponse.', deliverable: null };

function engineFor(scenario: string, overrides: { command?: string; turnTimeoutMs?: number; statusTimeoutMs?: number } = {}): Engine {
  return createClaudeEngine({
    command: overrides.command ?? process.execPath,
    args: overrides.command ? [] : [fixture, scenario],
    workDir: dir,
    turnTimeoutMs: overrides.turnTimeoutMs ?? 5000,
    interruptGraceMs: 300,
    ...(overrides.statusTimeoutMs ? { statusTimeoutMs: overrides.statusTimeoutMs } : {}),
  });
}

type Seen = { texts: AgentText[]; stages: RunStage[]; threads: string[]; turns: string[]; usage: UsageObservation[]; departed: boolean };

async function runOnce(scenario: string, options: { signal?: AbortSignal; turnTimeoutMs?: number; command?: string; input?: Partial<RunInput> } = {}): Promise<{ outcome: EngineOutcome; seen: Seen }> {
  const engine = engineFor(scenario, options);
  const seen: Seen = { texts: [], stages: [], threads: [], turns: [], usage: [], departed: false };
  const off = engine.onUsage(observation => seen.usage.push(observation));
  try {
    const outcome = await engine.run({
      turn, choice: { model: null, effort: null, speed: 'standard' }, signal: options.signal ?? new AbortController().signal,
      depart: () => { seen.departed = true; return { ok: true }; },
      onStage: stage => seen.stages.push(stage), onThread: id => seen.threads.push(id), onTurn: id => seen.turns.push(id),
      onText: text => seen.texts.push(text),
      ...options.input,
    });
    return { outcome, seen };
  } finally {
    off();
    await engine.close();
  }
}

function failureCode(outcome: EngineOutcome): string {
  assert.equal(outcome.kind, 'failed');
  return outcome.kind === 'failed' ? outcome.code : '';
}

function withProbe<T>(name: string, value: string, body: () => Promise<T>): Promise<T> {
  process.env[name] = value;
  return body().finally(() => { delete process.env[name]; });
}

test('the reply streams from the StructuredOutput deltas, then the saved reply is the one streamed', async () => {
  const probe = join(dir, 'reply.json');
  const { outcome, seen } = await withProbe('MINO_TEST_CLAUDE_PROBE', probe, () => runOnce('reply'));
  assert.equal(outcome.kind, 'succeeded');
  if (outcome.kind !== 'succeeded') return;
  assert.deepEqual(outcome.reply, REPLY);
  assert.deepEqual(outcome.used, { model: 'claude-sonnet-5-5', effort: 'medium', speed: 'standard' });
  assert.deepEqual(seen.threads, [outcome.threadId]);
  assert.deepEqual(seen.turns, [outcome.turnId]);
  assert.deepEqual(seen.stages, ['thinking', 'writing']);

  const progress = seen.texts.filter(text => !text.final).map(text => decodeReplyProgress(text.text)?.reply?.text ?? '');
  assert.ok(progress.length > 3, 'several partial states before the end');
  progress.forEach((text, i) => assert.ok(text.startsWith(progress[i - 1] ?? ''), 'each state extends the previous one'));
  assert.equal(progress.at(-1), REPLY.reply);
  const final = seen.texts.at(-1);
  assert.equal(final?.final, true);
  assert.deepEqual(JSON.parse(final?.text ?? ''), REPLY);
  assert.ok(seen.texts.every(text => text.threadId === outcome.threadId && text.turnId === outcome.turnId));

  const sent = JSON.parse(readFileSync(probe, 'utf8')) as { args: string[]; stdin: string };
  assert.deepEqual(sent.args.slice(0, CLAUDE_FLAGS.length), [...CLAUDE_FLAGS]);
  assert.ok(!sent.args.includes('--bare'), '--bare ignores the OAuth sign-in');
  const flag = (name: string) => sent.args[sent.args.indexOf(name) + 1];
  assert.equal(flag('--session-id'), outcome.threadId);
  assert.equal(flag('--model'), 'claude-sonnet-5-5');
  assert.equal(flag('--effort'), 'medium');
  assert.equal(flag('--system-prompt'), turn.baseInstructions);
  assert.deepEqual(JSON.parse(flag('--json-schema') ?? ''), turn.outputSchema);
  assert.equal(sent.stdin, turn.input, 'the request goes through stdin, never through a shell');
});

test('a text draft before the StructuredOutput call never streams: the live reply only grows toward the saved one', async () => {
  const { outcome, seen } = await runOnce('draft');
  assert.equal(outcome.kind, 'succeeded');
  if (outcome.kind !== 'succeeded') return;
  assert.deepEqual(outcome.reply, REPLY);
  const progress = seen.texts.filter(text => !text.final).map(text => decodeReplyProgress(text.text)?.reply?.text ?? '');
  assert.ok(progress.length > 3);
  progress.forEach((text, i) => assert.ok(text.startsWith(progress[i - 1] ?? ''), `state ${i} extends the previous one`));
  assert.ok(seen.texts.every(text => text.itemId === 'msg_2:1'), 'only the StructuredOutput block streams');
});

test('usage is reported once for the call thread and turn, with cached input counted inside input', async () => {
  const { outcome, seen } = await runOnce('reply');
  assert.equal(outcome.kind, 'succeeded');
  if (outcome.kind !== 'succeeded') return;
  const counts = { input: 17, cachedInput: 5, cacheWriteInput: 2, output: 7, reasoningOutput: 3, total: 24 };
  assert.deepEqual(seen.usage, [{ threadId: outcome.threadId, turnId: outcome.turnId, usage: { last: counts, total: counts, modelContextWindow: 200_000 } }]);
});

test('is_error decides failure even when subtype says success, and the engine then reports itself unavailable', async () => {
  const engine = engineFor('auth-error');
  try {
    assert.equal((await engine.catalog()).state, 'ready');
    const outcome = await engine.run({ turn, choice: { model: null, effort: null, speed: 'standard' }, signal: new AbortController().signal, depart: () => ({ ok: true }), onStage: () => {}, onThread: () => {}, onTurn: () => {} });
    assert.equal(failureCode(outcome), 'unauthorized');
    assert.equal(engine.status().state, 'unavailable');
  } finally {
    await engine.close();
  }
});

function gone(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.startsWith('Z') ?? true;
  } catch {
    return true;
  }
}

async function waitGone(pid: number): Promise<boolean> {
  for (const until = Date.now() + 2000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 20))) if (gone(pid)) return true;
  return false;
}

for (const scenario of ['hang', 'stubborn']) {
  test(`aborting a ${scenario} call ends the CLI and every process it started`, async () => {
    const helper = join(dir, `${scenario}.pid`);
    const controller = new AbortController();
    let pid = 0;
    const { outcome } = await withProbe('MINO_TEST_CLAUDE_HELPER', helper, () => runOnce(scenario, {
      signal: controller.signal,
      input: { onTurn: () => { void helperPid(helper).then(found => { pid = found; controller.abort(); }); } },
    }));
    assert.equal(outcome.kind, 'cancelled');
    assert.ok(await waitGone(pid), 'no orphan left behind');
  });
}

async function helperPid(file: string): Promise<number> {
  for (let i = 0; i < 200; i += 1, await new Promise(resolve => setTimeout(resolve, 10))) {
    const pid = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
    if (pid > 0) return pid;
  }
  throw new Error('the fake CLI started no helper');
}

function killLeftover(pid: number): void {
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}

for (const how of ['cancel', 'timeout', 'close'] as const) {
  test(`a helper that ignores SIGTERM is dead once a ${how} returns, even though the CLI exited on SIGTERM`, async () => {
    const file = join(dir, `orphan-${how}.pid`);
    const engine = engineFor('orphan', { turnTimeoutMs: how === 'timeout' ? 300 : 5000 });
    const controller = new AbortController();
    let pid = 0;
    try {
      const outcome = await withProbe('MINO_TEST_CLAUDE_HELPER', file, async () => {
        const running = engine.run({ turn, choice: { model: null, effort: null, speed: 'standard' }, signal: controller.signal, depart: () => ({ ok: true }), onStage: () => {}, onThread: () => {}, onTurn: () => {} });
        pid = await helperPid(file);
        if (how === 'cancel') controller.abort();
        if (how === 'close') {
          await engine.close();
          assert.ok(gone(pid), 'the helper is dead when close() returns');
        }
        return running;
      });
      assert.ok(gone(pid), 'the helper is dead when run() returns');
      assert.deepEqual(outcome.kind === 'failed' ? outcome.code : outcome.kind, how === 'timeout' ? 'timeout' : 'cancelled');
    } finally {
      killLeftover(pid);
      await engine.close();
    }
  });
}

test('a sign-in check whose helper holds the output open settles within its time limit and grace, and the helper dies', { timeout: 5000 }, async () => {
  const file = join(dir, 'auth-held.pid');
  const engine = engineFor('auth-held', { statusTimeoutMs: 200 });
  let pid = 0;
  try {
    const started = Date.now();
    const status = await withProbe('MINO_TEST_CLAUDE_HELPER', file, () => engine.catalog());
    const took = Date.now() - started;
    pid = await helperPid(file);
    assert.equal(status.state, 'unavailable');
    assert.ok(took < 200 + 300 + 500, `the check took ${took} ms`);
    assert.ok(gone(pid), 'the helper is dead when the check settles');
  } finally {
    killLeftover(pid);
    await engine.close();
  }
});

test('close() during the sign-in check stops the call before it takes a permit or starts the CLI', async () => {
  const probe = join(dir, 'closed-mid-auth.json');
  const engine = engineFor('slow-auth');
  let departed = false;
  const turns: string[] = [];
  const outcome = await withProbe('MINO_TEST_CLAUDE_PROBE', probe, async () => {
    const running = engine.run({ turn, choice: { model: null, effort: null, speed: 'standard' }, signal: new AbortController().signal, depart: () => { departed = true; return { ok: true }; }, onStage: () => {}, onThread: () => {}, onTurn: id => turns.push(id) });
    await new Promise(resolve => setTimeout(resolve, 100));
    await engine.close();
    return running;
  });
  assert.equal(outcome.kind, 'cancelled');
  assert.equal(departed, false, 'no permit taken after close()');
  assert.deepEqual(turns, []);
  assert.equal(existsSync(probe), false, 'no CLI turn started after close()');
});

test('a call past its time limit is stopped as a timeout', async () => {
  const { outcome } = await runOnce('hang', { turnTimeoutMs: 200 });
  assert.equal(failureCode(outcome), 'timeout');
});

test('a refused permit starts no process', async () => {
  const probe = join(dir, 'refused.json');
  const { outcome, seen } = await withProbe('MINO_TEST_CLAUDE_PROBE', probe, () => runOnce('reply', { input: { depart: () => ({ ok: false, reason: 'budget' }) } }));
  assert.deepEqual(outcome, { kind: 'failed', code: 'admission_refused', message: 'budget' });
  assert.equal(seen.turns.length, 0);
  assert.equal(existsSync(probe), false);
});

test('provider secrets never reach the CLI', async () => {
  const probe = join(dir, 'env.json');
  process.env.COMPOSIO_API_KEY = 'secret';
  process.env.HONCHO_API_KEY = 'secret';
  try {
    const { outcome } = await withProbe('MINO_TEST_CLAUDE_PROBE', probe, () => runOnce('reply'));
    assert.equal(outcome.kind, 'succeeded');
  } finally {
    delete process.env.COMPOSIO_API_KEY;
    delete process.env.HONCHO_API_KEY;
  }
  assert.deepEqual(JSON.parse(readFileSync(probe, 'utf8')).env, []);
});

test('a missing binary or a signed-out CLI keeps the engine unavailable and starts no call', async () => {
  const missing = await runOnce('reply', { command: join(dir, 'no-such-claude') });
  assert.equal(failureCode(missing.outcome), 'claude_missing');
  assert.equal(missing.seen.departed, false);
  const signedOut = await runOnce('logged-out');
  assert.equal(failureCode(signedOut.outcome), 'unauthorized');
  assert.equal(signedOut.seen.departed, false);
});

test('tools, MCP servers or another model announced by the CLI stop the call before any reply', async () => {
  for (const [scenario, code] of [['unsafe-tools', 'unsafe_config'], ['unsafe-mcp', 'unsafe_config'], ['other-model', 'rpc_refused'], ['tool', 'tool_blocked']] as const) {
    const { outcome, seen } = await runOnce(scenario);
    assert.equal(failureCode(outcome), code, scenario);
    assert.equal(seen.texts.length, 0, scenario);
  }
});

test('a stream without a valid system:init never streams nor succeeds', async () => {
  for (const scenario of ['no-init', 'bad-init']) {
    const { outcome, seen } = await runOnce(scenario);
    assert.equal(failureCode(outcome), 'unsafe_config', scenario);
    assert.equal(seen.texts.length, 0, scenario);
  }
});

test('service tools, an output outside the schema or an exit without result never become a reply', async () => {
  const tools = await runOnce('reply', { input: { tools: { specs: [{ name: 'x', description: 'x', inputSchema: {} }], call: async () => ({ success: true, text: '' }) } } });
  assert.equal(failureCode(tools.outcome), 'rpc_refused');
  assert.equal(tools.seen.departed, false);
  assert.equal(failureCode((await runOnce('bad-output')).outcome), 'invalid_output');
  assert.equal(failureCode((await runOnce('exit')).outcome), 'engine_exited');
});

test('the catalogue lists Claude models with their efforts, and the default model is the only default', async () => {
  const engine = engineFor('reply');
  try {
    const status = await engine.catalog();
    assert.equal(status.state, 'ready');
    if (status.state !== 'ready') return;
    assert.deepEqual(status.models.filter(model => model.isDefault).map(model => model.id), ['claude-sonnet-5-5']);
    assert.ok(status.models.every(model => model.efforts.includes(model.defaultEffort) && model.speeds.length === 0));
  } finally {
    await engine.close();
  }
});
