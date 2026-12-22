import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { CLAUDE_FLAGS, createClaudeEngine } from '../src/claude-engine.js';
import { composeContext } from '../src/context.js';
import type { EngineOutcome, UsageObservation } from '../src/domain.js';
import type { AgentText, Engine, RunInput, ToolCall, ToolReply, TurnTools } from '../src/engine.js';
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

async function runOnce(scenario: string, options: { signal?: AbortSignal; command?: string; turnTimeoutMs?: number; input?: Partial<RunInput> } = {}): Promise<{ outcome: EngineOutcome; seen: Seen }> {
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
  assert.ok(!sent.args.includes('--mcp-config') && !sent.args.includes('--allowedTools'), 'a turn without tools adds no MCP server');
  const counts = { input: 17, cachedInput: 5, cacheWriteInput: 2, output: 7, reasoningOutput: 3, total: 24 };
  assert.deepEqual(seen.usage, [{ threadId: outcome.threadId, turnId: outcome.turnId, usage: { last: counts, total: counts, modelContextWindow: 200_000 } }], 'usage is reported once, cached input inside input');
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
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(') ') + 2).startsWith('Z');
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH')) return true;
    throw error;
  }
}

function helperFile(t: TestContext, name: string): string {
  const file = join(dir, name + '.pid');
  writeFileSync(file, '', { flag: 'wx' });
  t.after(() => rmSync(file, { force: true }));
  return file;
}

async function waitGone(pid: number): Promise<boolean> {
  for (const until = Date.now() + 2000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 20))) if (gone(pid)) return true;
  return false;
}

test('aborting a stubborn call ends the CLI and every process it started', async t => {
  const helper = helperFile(t, 'stubborn');
  const controller = new AbortController();
  let pid = 0;
  const { outcome } = await withProbe('MINO_TEST_CLAUDE_HELPER', helper, async () => {
    const running = runOnce('stubborn', { signal: controller.signal });
    try {
      pid = await helperPid(helper);
    } finally {
      controller.abort();
      await running;
    }
    return running;
  });
  assert.equal(outcome.kind, 'cancelled');
  assert.ok(await waitGone(pid), 'no orphan left behind');
});

async function helperPid(file: string): Promise<number> {
  for (let i = 0; i < 200; i += 1, await wait(10)) {
    const pid = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
    if (Number.isSafeInteger(pid) && pid > 1) {
      assert.equal(gone(pid), false, 'the announced helper must be alive');
      return pid;
    }
  }
  throw new Error('the fake CLI started no helper');
}

for (const when of ['before', 'after'] as const) {
  test(`an abandoned helper exits cleanly if its file disappears ${when} the PID announcement`, async t => {
    const file = helperFile(t, 'abandoned-' + when);
    if (when === 'before') rmSync(file);
    const child = spawn(process.execPath, [fixture, 'helper', 'orphan'], {
      env: { ...process.env, MINO_TEST_CLAUDE_HELPER: file }, stdio: 'ignore',
    });
    const exit = once(child, 'exit');
    try {
      assert.ok(child.pid);
      if (when === 'after') {
        assert.equal(await helperPid(file), child.pid);
        writeFileSync(file, '');
        rmSync(file);
      }
      assert.ok(await waitGone(child.pid));
      assert.deepEqual(await exit, [0, null]);
      assert.equal(existsSync(file), false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });
}

function holdNextDeadline(t: TestContext, limit: number): () => void {
  const arm = globalThis.setTimeout;
  let timer: NodeJS.Timeout | undefined;
  let released = false;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => {
    assert.equal(ms, limit);
    timer = arm(() => { if (released) callback(); }, ms);
    return timer;
  }, { times: 1 });
  return () => {
    assert.ok(timer, 'the engine armed no deadline');
    released = true;
    // Restarts a pending timer, and re-arms one that fired while held.
    timer.refresh();
  };
}

const TURN_LIMIT_MS = 300;
const SIGN_IN_LIMIT_MS = 200;
const LATE_HELPER_MS = String(TURN_LIMIT_MS + SIGN_IN_LIMIT_MS);

for (const how of ['cancel', 'timeout', 'close'] as const) {
  test(`a helper that ignores SIGTERM is dead once a ${how} returns, even though the CLI exited on SIGTERM`, async t => {
    const file = helperFile(t, `orphan-${how}`);
    const limit = how === 'timeout' ? TURN_LIMIT_MS : 5000;
    const engine = engineFor('orphan', { turnTimeoutMs: limit });
    const controller = new AbortController();
    let pid = 0;
    try {
      assert.equal((await engine.catalog()).state, 'ready');
      const late = how === 'timeout' ? LATE_HELPER_MS : '0';
      const outcome = await withProbe('MINO_TEST_CLAUDE_HELPER_DELAY_MS', late, () => withProbe('MINO_TEST_CLAUDE_HELPER', file, async () => {
        const release = holdNextDeadline(t, limit);
        const running = engine.run({ turn, choice: { model: null, effort: null, speed: 'standard' }, signal: controller.signal, depart: () => ({ ok: true }), onStage: () => {}, onThread: () => {}, onTurn: () => {} });
        pid = await helperPid(file);
        release();
        if (how === 'cancel') controller.abort();
        if (how === 'close') {
          await engine.close();
          assert.ok(gone(pid), 'the helper is dead when close() returns');
        }
        return running;
      }));
      assert.ok(gone(pid), 'the helper is dead when run() returns');
      assert.deepEqual(outcome.kind === 'failed' ? outcome.code : outcome.kind, how === 'timeout' ? 'timeout' : 'cancelled');
    } finally {
      await engine.close();
    }
  });
}

test('a sign-in check whose helper holds the output open settles within its time limit and grace, and the helper dies', { timeout: 5000 }, async t => {
  const file = helperFile(t, 'auth-held');
  const engine = engineFor('auth-held', { statusTimeoutMs: SIGN_IN_LIMIT_MS });
  let pid = 0;
  try {
    const { status, took } = await withProbe('MINO_TEST_CLAUDE_HELPER_DELAY_MS', LATE_HELPER_MS, () => withProbe('MINO_TEST_CLAUDE_HELPER', file, async () => {
      const release = holdNextDeadline(t, SIGN_IN_LIMIT_MS);
      const checking = engine.catalog();
      pid = await helperPid(file);
      const started = Date.now();
      release();
      const status = await checking;
      return { status, took: Date.now() - started };
    }));
    assert.equal(status.state, 'unavailable');
    assert.ok(took < SIGN_IN_LIMIT_MS + 300 + 500, `the check took ${took} ms from the start of its time limit`);
    assert.ok(gone(pid), 'the helper is dead when the check settles');
  } finally {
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

test('an output outside the schema or an exit without result never becomes a reply', async () => {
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

const SPECS = [
  { name: 'web_search', description: 'Cherche sur le web.', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'browser_read', description: 'Lit une page web.', inputSchema: { type: 'object', properties: { url: { type: 'string' } } } },
];
/** The arguments the fake CLI sends with its tool call. */
const TOOL_ARGUMENTS = { query: 'piscine samedi' };

type Probe = { args: string[]; token?: string; toolTimeout?: string };

async function readProbe(file: string): Promise<Probe> {
  for (let i = 0; i < 200; i += 1, await new Promise(resolve => setTimeout(resolve, 10))) {
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as Probe;
  }
  throw new Error('the fake CLI wrote no probe');
}

function endpointOf(probe: Probe): { url: string; headers: Record<string, string> } {
  const config = JSON.parse(probe.args[probe.args.indexOf('--mcp-config') + 1] ?? '') as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
  const server = config.mcpServers.ezrabot;
  assert.ok(server, 'the only server is ezrabot');
  return server;
}

function callTool(url: string, headers: Record<string, string>, method = 'POST'): Promise<Response> {
  return fetch(url, {
    method,
    headers: { ...headers, 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'web_search', arguments: {} } }) } : {}),
  });
}

function toolsWith(call: (call: ToolCall, signal: AbortSignal) => Promise<ToolReply>): { tools: TurnTools; calls: ToolCall[] } {
  const calls: ToolCall[] = [];
  return { calls, tools: { specs: SPECS, call: (request, signal) => { calls.push(request); return call(request, signal); } } };
}

test('offered tools reach the desk with their arguments, and the tool reply becomes the saved reply', async () => {
  const probe = join(dir, 'mcp.json');
  const statuses: number[] = [];
  const { tools, calls } = toolsWith(async () => {
    const { url } = endpointOf(await readProbe(probe));
    const { token } = await readProbe(probe);
    for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: `Bearer ${token}x` }, { authorization: `bearer ${token}` }]) {
      statuses.push((await callTool(url, headers)).status);
    }
    statuses.push((await callTool(url, { authorization: `Bearer ${token}` }, 'GET')).status);
    const huge = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: 'x'.repeat((1 << 20) + 1) });
    statuses.push(huge.status);
    return { success: true, text: 'La piscine ouvre à 9 h.' };
  });
  const { outcome, seen } = await withProbe('MINO_TEST_CLAUDE_PROBE', probe, () => runOnce('mcp', { input: { tools } }));
  assert.equal(outcome.kind, 'succeeded');
  if (outcome.kind !== 'succeeded') return;
  assert.deepEqual(outcome.reply, { reply: 'La piscine ouvre à 9 h.', deliverable: null });
  assert.deepEqual(calls.map(call => ({ tool: call.tool, arguments: call.arguments })), [{ tool: 'web_search', arguments: TOOL_ARGUMENTS }]);
  assert.deepEqual(statuses, [401, 401, 401, 401, 405, 413], 'a request without the exact token, or too large, reaches no tool');
  assert.ok(seen.texts.length > 0 && seen.texts.every(text => text.itemId === 'msg_2:1'), 'only the StructuredOutput block streams, never the tool input');

  const sent = await readProbe(probe);
  const { url, headers } = endpointOf(sent);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\//);
  assert.deepEqual(headers, { Authorization: 'Bearer ${EZRABOT_MCP_TOKEN}' });
  assert.ok(sent.token && sent.token.length >= 32, 'the CLI gets the token through its environment');
  assert.ok(sent.args.every(arg => !arg.includes(sent.token ?? '')), 'the token never appears in argv');
  assert.equal(sent.args[sent.args.indexOf('--allowedTools') + 1], 'mcp__ezrabot');
  assert.equal(sent.toolTimeout, '5000', 'a tool call may last as long as the turn');
  await assert.rejects(callTool(url, { authorization: `Bearer ${sent.token}` }), 'the endpoint is closed once run() returns');
});

test('a tool call or a tool_use for a tool not offered stops the turn and reaches no tool', async () => {
  for (const scenario of ['mcp-unoffered', 'mcp-stream-unoffered']) {
    const { tools, calls } = toolsWith(async () => ({ success: true, text: 'jamais' }));
    const { outcome, seen } = await runOnce(scenario, { input: { tools } });
    assert.equal(failureCode(outcome), 'tool_blocked', scenario);
    assert.equal(calls.length, 0, scenario);
    assert.equal(seen.texts.length, 0, scenario);
  }
});

test('a tool call that comes before system:init reaches no tool', async () => {
  const { tools, calls } = toolsWith(async () => ({ success: true, text: 'jamais' }));
  const { outcome } = await runOnce('mcp-early', { input: { tools } });
  assert.equal(outcome.kind, 'succeeded');
  if (outcome.kind !== 'succeeded') return;
  assert.equal(calls.length, 0);
  assert.match(outcome.reply.reply, /Action refusée/);
});

/** Listening servers of this process, once closed ones have released their handle: a turn's endpoint must not outlive its turn. */
async function listening(): Promise<number> {
  await new Promise(resolve => setTimeout(resolve, 20));
  return process.getActiveResourcesInfo().filter(name => name === 'TCPServerWrap').length;
}

test('a refused permit or a CLI that cannot start leaves no turn endpoint listening', async () => {
  const before = await listening();
  const refused = toolsWith(async () => ({ success: true, text: 'jamais' }));
  const { outcome } = await runOnce('mcp', { input: { tools: refused.tools, depart: () => ({ ok: false, reason: 'budget' }) } });
  assert.deepEqual(outcome, { kind: 'failed', code: 'admission_refused', message: 'budget' });
  assert.equal(await listening(), before, 'the endpoint closed after the refused permit');
  const unstartable = toolsWith(async () => ({ success: true, text: 'jamais' }));
  // A NUL byte in an argument makes spawn throw before any process exists.
  await assert.rejects(runOnce('mcp', { input: { tools: unstartable.tools, turn: { ...turn, baseInstructions: 'consignes\u0000' } } }));
  assert.equal(await listening(), before, 'the endpoint closed after spawn threw');
  assert.equal(refused.calls.length + unstartable.calls.length, 0);
});

test('an init with another tool, without an offered tool, or without exactly the turn server connected stops the turn', async () => {
  for (const scenario of ['mcp-extra-tool', 'mcp-missing-tool', 'mcp-no-server', 'mcp-other-server', 'mcp-two-servers', 'mcp-failed-server']) {
    const { tools, calls } = toolsWith(async () => ({ success: true, text: 'jamais' }));
    const { outcome, seen } = await runOnce(scenario, { input: { tools } });
    assert.equal(failureCode(outcome), 'unsafe_config', scenario);
    assert.equal(calls.length, 0, scenario);
    assert.equal(seen.texts.length, 0, scenario);
  }
});

for (const how of ['cancel', 'timeout'] as const) {
  test(`a ${how} during a pending tool call aborts the call, and the endpoint is closed once run() returns`, async () => {
    const probe = join(dir, `mcp-${how}.json`);
    const controller = new AbortController();
    let aborted = false;
    const { tools } = toolsWith((_call, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => { aborted = true; resolve({ success: false, text: 'arrêté' }); });
      if (how === 'cancel') controller.abort();
    }));
    const { outcome } = await withProbe('MINO_TEST_CLAUDE_PROBE', probe, () => runOnce('mcp', { signal: controller.signal, turnTimeoutMs: how === 'timeout' ? 500 : 5000, input: { tools } }));
    assert.deepEqual(outcome.kind === 'failed' ? outcome.code : outcome.kind, how === 'timeout' ? 'timeout' : 'cancelled');
    assert.ok(aborted, 'the tool call saw its signal abort');
    const sent = await readProbe(probe);
    await assert.rejects(callTool(endpointOf(sent).url, { authorization: `Bearer ${sent.token}` }));
  });
}
