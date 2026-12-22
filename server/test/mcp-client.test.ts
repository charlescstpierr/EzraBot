import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MCP_LIMITS, McpConfigError, TRUNCATED, classifyMcpTool, createMcpClient, createMcpHub, externalData, takeMcpConfig, type McpServerConfig } from '../src/mcp-client.js';
import { schemaSha256 } from '../src/tool-ledger.js';
import { mkdtempSync } from './fixtures/temp.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-mcp-server.js', import.meta.url));
const server = (scenario: string, env: Record<string, string> = {}): McpServerConfig => ({ id: 'fake', command: process.execPath, args: [fixture, scenario], env });
const probes = () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-mcp-'));
  return { log: join(dir, 'log'), pids: join(dir, 'pids'), env: join(dir, 'env') };
};
const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);

/** True while the process runs; a zombie or a missing entry is gone. */
function alive(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] !== 'Z';
  } catch {
    return false;
  }
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 200 && alive(pid); i += 1) await new Promise(r => setTimeout(r, 10));
  return !alive(pid);
}

test('MINO_MCP_SERVERS is parsed strictly, then removed; nothing declared means no client', () => {
  const env: NodeJS.ProcessEnv = { MINO_MCP_SERVERS: JSON.stringify([{ id: 'notes_1', command: '/usr/bin/notes', args: ['--stdio'], env: { NOTES_DIR: '/tmp/x' } }]) };
  assert.deepEqual(takeMcpConfig(env), [{ id: 'notes_1', command: '/usr/bin/notes', args: ['--stdio'], env: { NOTES_DIR: '/tmp/x' } }]);
  assert.equal('MINO_MCP_SERVERS' in env, false, 'no child inherits the declaration');
  assert.equal(takeMcpConfig({}), null);
  assert.equal(takeMcpConfig({ MINO_MCP_SERVERS: '  ' }), null);
  for (const raw of [
    'pas du json',
    JSON.stringify({ id: 'a', command: 'x' }),
    JSON.stringify([]),
    JSON.stringify([{ id: 'Notes', command: 'x' }]),
    JSON.stringify([{ id: '-notes', command: 'x' }]),
    JSON.stringify([{ id: 'a'.repeat(33), command: 'x' }]),
    JSON.stringify([{ id: 'a', command: 'x' }, { id: 'a', command: 'y' }]),
    JSON.stringify([{ id: 'a', command: '' }]),
    JSON.stringify([{ id: 'a', command: 'x', shell: true }]),
    JSON.stringify([{ id: 'a', command: 'x', env: { COMPOSIO_API_KEY: 'k' } }]),
    JSON.stringify([{ id: 'a', command: 'x', env: { honcho_api_key: 'k' } }]),
    JSON.stringify([{ id: 'a', command: 'x', args: ['a\0b'] }]),
    JSON.stringify(Array.from({ length: MCP_LIMITS.servers + 1 }, (_, i) => ({ id: `s${i}`, command: 'x' }))),
  ]) {
    assert.throws(() => takeMcpConfig({ MINO_MCP_SERVERS: raw }), McpConfigError, raw);
  }
});

test('the classifier keeps only plain reads and fails closed on hints, verbs and names it cannot read', () => {
  const read = (name: string, description = '', annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }) =>
    classifyMcpTool({ name, description, inputSchema: {}, ...(annotations ? { annotations } : {}) });
  assert.equal(read('list_notes', 'Lists notes.'), 'read');
  assert.equal(read('search-files', 'Searches files.', { readOnlyHint: true }), 'read');
  assert.equal(read('list_notes', 'Lists notes.', { destructiveHint: true }), 'unknown');
  assert.equal(read('get_status', 'Gets status.', { readOnlyHint: false }), 'unknown');
  assert.equal(read('delete_note'), 'delete');
  assert.equal(read('list_notes', 'Removes stale notes first.'), 'delete');
  assert.equal(read('list_and_send'), 'send');
  assert.equal(read('frobnicate'), 'unknown');
  assert.equal(read('1list'), 'unknown');
});

test('discovery pins every tool by schema; only verified reads are offered, and a write or unknown tool is never called', async () => {
  const probe = probes();
  const client = createMcpClient(server('basic', { MINO_TEST_MCP_LOG: probe.log }), { clientVersion: 'test' });
  try {
    const tools = await client.start();
    const byName = new Map(tools.map(tool => [tool.toolName, tool]));
    assert.equal(byName.get('list_notes')?.schemaSha256, schemaSha256({ type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 10 } } }));
    assert.deepEqual(tools.map(tool => [tool.toolName, tool.actionClass]), [
      ['list_notes', 'read'], ['read_note', 'read'], ['delete_note', 'delete'], ['send_note', 'send'], ['frobnicate', 'unknown'],
      ['fetch_page', 'unknown'], ['show_status', 'unknown'], ['list.dotted', 'unknown'], ['list_loose', 'unknown'],
    ]);
    assert.deepEqual(client.readTools().map(tool => tool.name), ['mcp__fake__list_notes', 'mcp__fake__read_note']);
    assert.deepEqual(lines(probe.log), ['initialize', 'notifications/initialized', 'tools/list']);

    for (const name of ['delete_note', 'send_note', 'frobnicate', 'fetch_page', 'show_status', 'list.dotted', 'list_loose', 'absent']) {
      const refused = (await client.call(name, {})).reply;
      assert.equal(refused.success, false, name);
    }
    assert.equal((await client.call('read_note', {})).reply.success, false, 'arguments are checked against the pinned schema');
    assert.equal((await client.call('list_notes', { limit: 50 })).reply.success, false);
    assert.equal(lines(probe.log).filter(line => line.startsWith('tools/call')).length, 0, 'nothing refused reached the server');

    const reply = (await client.call('read_note', { id: 'n7' })).reply;
    assert.equal(reply.success, true);
    assert.deepEqual(JSON.parse(reply.text), { externalData: true, source: 'mcp:fake/read_note', content: 'Note n7 : acheter du pain synthétique.' });
    const listed = JSON.parse((await client.call('list_notes', {})).reply.text) as { content: string };
    assert.equal(listed.content, 'Notes synthétiques : n1, n2.\n[contenu image omis]');
    assert.deepEqual(lines(probe.log).slice(3), ['tools/list', 'tools/call read_note', 'tools/list', 'tools/call list_notes'], 'each call re-reads the live listing first');
  } finally {
    await client.close();
  }
});

for (const scenario of ['drift-schema', 'drift-class']) {
  test(`a tool whose live listing changed since discovery is refused before any call (${scenario})`, async () => {
    const probe = probes();
    const client = createMcpClient(server(scenario, { MINO_TEST_MCP_LOG: probe.log }), { clientVersion: 'test' });
    try {
      await client.start();
      assert.deepEqual(client.readTools().map(tool => tool.toolName), ['list_notes', 'read_note']);
      const reply = (await client.call('list_notes', {})).reply;
      assert.deepEqual([reply.success, /autrement/.test(reply.text)], [false, true]);
      assert.equal(lines(probe.log).some(line => line.startsWith('tools/call')), false);
    } finally {
      await client.close();
    }
  });
}

test('a result is framed as external data and cut at 16 KiB on a character boundary, with a marker', async () => {
  const client = createMcpClient(server('huge'), { clientVersion: 'test' });
  try {
    await client.start();
    const reply = (await client.call('list_notes', {})).reply;
    assert.equal(reply.success, true);
    assert(Buffer.byteLength(reply.text, 'utf8') <= MCP_LIMITS.resultBytes, String(Buffer.byteLength(reply.text, 'utf8')));
    assert(Buffer.byteLength(reply.text, 'utf8') > MCP_LIMITS.resultBytes - 64, 'the budget is used, not wasted');
    const framed = JSON.parse(reply.text) as { externalData: boolean; source: string; content: string };
    assert.deepEqual([framed.externalData, framed.source], [true, 'mcp:fake/list_notes']);
    assert(framed.content.endsWith(TRUNCATED));
    assert(!framed.content.includes('�'), 'no character is cut in half');
  } finally {
    await client.close();
  }
  for (const limit of [64, 200, 1000]) {
    const text = externalData('mcp:x/y', '"\\'.repeat(500) + 'é'.repeat(300), limit);
    assert(Buffer.byteLength(text, 'utf8') <= limit, `${limit}`);
    assert((JSON.parse(text) as { content: string }).content.endsWith(TRUNCATED));
  }
});

test('a line longer than the cap ends the session; nothing of it is parsed and the call fails', async () => {
  const probe = probes();
  const client = createMcpClient(server('long-line', { MINO_TEST_MCP_LOG: probe.log }), { clientVersion: 'test', lineBytes: 16 * 1024 });
  try {
    await client.start();
    const reply = (await client.call('list_notes', {})).reply;
    assert.equal(reply.success, false);
    assert.doesNotMatch(reply.text, /xxxx/);
  } finally {
    await client.close();
  }
});

test('the server gets a stripped environment plus its own declared variables, never a provider secret', async () => {
  const probe = probes();
  const names = ['COMPOSIO_API_KEY', 'HONCHO_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  for (const name of names) process.env[name] = 'cle-synthetique';
  const client = createMcpClient(server('basic', { MINO_TEST_MCP_ENV: probe.env, MINO_TEST_MCP_EXTRA: 'déclarée' }), { clientVersion: 'test' });
  try {
    await client.start();
    assert.deepEqual(JSON.parse(readFileSync(probe.env, 'utf8')), { provider: [], extra: 'déclarée' });
  } finally {
    await client.close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

for (const way of ['timeout', 'abort', 'close'] as const) {
  test(`a hung call ends the whole process group, a helper that ignores SIGTERM included (${way})`, async t => {
    const probe = probes();
    const callTimeoutMs = way === 'timeout' ? 300 : 30_000;
    const client = createMcpClient(server('hang', { MINO_TEST_MCP_PIDS: probe.pids, MINO_TEST_MCP_LOG: probe.log }), {
      clientVersion: 'test', callTimeoutMs, killGraceMs: 200,
    });
    const deadlines = way === 'timeout' ? holdDeadlines(t, callTimeoutMs) : undefined;
    const endHungCall = async (nth: number, tool: string, args: unknown) => {
      const controller = new AbortController();
      const pending = client.call(tool, args, controller.signal);
      for (let i = 0; i < 200 && !lines(probe.log).includes(`tools/call ${tool}`); i += 1) await new Promise(r => setTimeout(r, 10));
      assert(lines(probe.log).includes(`tools/call ${tool}`), `call ${nth} reached the server`);
      for (let i = 0; i < 200 && lines(probe.pids).length < nth; i += 1) await new Promise(r => setTimeout(r, 10));
      assert.equal(lines(probe.pids).length, nth, `call ${nth} started its own helper`);
      const helper = Number(lines(probe.pids)[nth - 1]);
      assert(alive(helper), 'the helper runs while the call hangs');
      if (way === 'abort') controller.abort();
      else if (way === 'close') await client.close();
      else {
        assert(deadlines);
        deadlines.expireFirst(1);
      }
      const { kind, reply } = await pending;
      assert.deepEqual([kind, reply.success], ['unknown', false], 'this server hangs on every call');
      assert.match(reply.text, { timeout: /pas répondu à temps/, abort: /annulée avec le tour/, close: /Mino s’arrête/ }[way]);
      assert(await gone(helper), 'SIGKILL reached the group after the leader left');
    };
    try {
      await client.start();
      await endHungCall(1, 'list_notes', {});
      if (way !== 'close') {
        await endHungCall(2, 'read_note', { id: 'n1' });
        assert.equal(lines(probe.log).filter(line => line === 'initialize').length, 2, 'the next call starts the server again');
      }
    } finally {
      await client.close();
    }
  });
}

function holdDeadlines(t: TestContext, limit: number) {
  const arm = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const pending = new Map<NodeJS.Timeout, () => void>();
  t.mock.method(globalThis, 'clearTimeout', (timer: NodeJS.Timeout) => {
    pending.delete(timer);
    cancel(timer);
  });
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => {
    if (ms !== limit) return arm(callback, ms, ...args);
    const timer = arm(callback, MCP_LIMITS.callTimeoutMs, ...args);
    pending.set(timer, () => {
      clearTimeout(timer);
      callback.apply(timer, args);
    });
    return timer;
  });
  return {
    count: () => pending.size,
    expireFirst(inFlight: number) {
      assert.equal(pending.size, inFlight, 'each call still has its own deadline');
      const [first] = pending.values();
      assert(first);
      first();
    },
  };
}

for (const way of ['abort', 'timeout'] as const) {
  test(`stopping one call ends only its own session: a concurrent call on the same server still answers (${way})`, async t => {
    const probe = probes();
    const release = probe.log + '.release';
    const callTimeoutMs = way === 'timeout' ? 800 : 30_000;
    const client = createMcpClient(server('hang-read', { MINO_TEST_MCP_PIDS: probe.pids, MINO_TEST_MCP_LOG: probe.log, MINO_TEST_MCP_RELEASE: release }), {
      clientVersion: 'test', callTimeoutMs, killGraceMs: 200,
    });
    const controller = new AbortController();
    const deadlines = way === 'timeout' ? holdDeadlines(t, callTimeoutMs) : undefined;
    try {
      await client.start();
      const stopped = client.call('read_note', { id: 'n1' }, controller.signal);
      for (let i = 0; i < 200 && !lines(probe.pids).length; i += 1) await new Promise(r => setTimeout(r, 10));
      const helper = Number(lines(probe.pids)[0]);
      assert(alive(helper), 'call A hangs on its server');
      const other = client.call('list_notes', {});
      for (let i = 0; i < 200 && !lines(probe.log).includes('tools/call list_notes'); i += 1) await new Promise(r => setTimeout(r, 10));
      assert(lines(probe.log).includes('tools/call list_notes'), 'call B is in flight while A is stopped');
      if (way === 'abort') controller.abort();
      else {
        assert(deadlines);
        deadlines.expireFirst(2);
      }
      const first = await stopped;
      assert.deepEqual([first.kind, first.reply.success], ['unknown', false]);
      assert.match(first.reply.text, way === 'abort' ? /annulée avec le tour/ : /pas répondu à temps/);
      assert(await gone(helper), 'the process group of call A is gone');
      if (deadlines) assert.equal(deadlines.count(), 1, 'stopping A leaves B with its deadline');
      writeFileSync(release, '');
      const second = await other;
      if (deadlines) assert.equal(deadlines.count(), 0, 'the answer of B clears the last deadline');
      assert.deepEqual([second.kind, second.reply.success], ['answered', true], 'call B ran on its own session and still answered');
      assert.equal(lines(probe.log).filter(line => line === 'initialize').length, 2, 'each concurrent call had its own server process');
    } finally {
      await client.close();
    }
  });
}

test('after close() no call starts a server or reaches one', async () => {
  const probe = probes();
  const client = createMcpClient(server('basic', { MINO_TEST_MCP_LOG: probe.log }), { clientVersion: 'test' });
  await client.start();
  await client.close();
  const before = lines(probe.log).length;
  const reply = (await client.call('list_notes', {})).reply;
  assert.deepEqual([reply.success, lines(probe.log).length], [false, before]);
  const unstarted = createMcpClient(server('basic', { MINO_TEST_MCP_LOG: probe.log }), { clientVersion: 'test' });
  await unstarted.close();
  await assert.rejects(unstarted.start());
  assert.equal(lines(probe.log).length, before, 'a closed client never spawns');
});

test('the hub names each read tool once; a server that cannot start gives no tool and the others still do', async () => {
  const hub = createMcpHub([
    server('basic'),
    { id: 'absent', command: join(tmpdir(), 'mino-mcp-absent-binary'), args: [], env: {} },
  ], { clientVersion: 'test', startTimeoutMs: 2000 });
  try {
    const started = await hub.start();
    assert.deepEqual(started.map(s => [s.serverId, s.ok, s.reads]), [['fake', true, 2], ['absent', false, 0]]);
    assert.deepEqual(hub.tools().map(tool => tool.name), ['mcp__fake__list_notes', 'mcp__fake__read_note']);
    assert.equal((await hub.call('mcp__fake__read_note', { id: 'n1' })).reply.success, true);
    assert.equal((await hub.call('mcp__fake__delete_note', { id: 'n1' })).reply.success, false);
    assert.equal((await hub.call('mcp__absent__list_notes', {})).reply.success, false);
  } finally {
    await hub.close();
  }
  // Server `a` lists `b__list_notes`: its function name is the one of `list_notes` on server `a__b`. Neither is offered.
  const twin = createMcpHub([{ ...server('basic'), id: 'a__b' }, { ...server('basic', { MINO_TEST_MCP_TWIN: '1' }), id: 'a' }], { clientVersion: 'test' });
  try {
    await twin.start();
    assert.deepEqual(twin.tools().map(tool => tool.name), ['mcp__a__b__read_note', 'mcp__a__list_notes', 'mcp__a__read_note']);
    assert.equal((await twin.call('mcp__a__b__list_notes', {})).reply.success, false);
  } finally {
    await twin.close();
  }
});
