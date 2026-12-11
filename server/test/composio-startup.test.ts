import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { providerOnFirstCall, type Provider } from '../src/tool-provider.js';
import { mkdtempSync } from './fixtures/temp.js';

const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));
const COMPOSIO = pathToFileURL(fileURLToPath(new URL('../src/composio.js', import.meta.url))).href;
const TOOL_LEDGER = pathToFileURL(fileURLToPath(new URL('../src/tool-ledger.js', import.meta.url))).href;
const MARK = 'composio-sdk-asked';
const AJV_MARK = 'ajv-asked';
/** Writes a line to stdout, in order with the program's own output, each time a module asks for the Composio SDK or for Ajv. */
const WATCH = `data:text/javascript,${encodeURIComponent(`import { registerHooks } from 'node:module';
const marks = { '@composio/core': '${MARK}', ajv: '${AJV_MARK}' };
registerHooks({ resolve(specifier, context, next) { if (marks[specifier]) process.stdout.write(marks[specifier] + '\\n'); return next(specifier, context); } });`)}`;

const freePort = () => new Promise<number>(resolve => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});

/** Runs node with the watch until `done` sees the output, then stops it. */
async function run(args: string[], env: NodeJS.ProcessEnv, done: (out: string) => boolean): Promise<string> {
  const child = spawn(process.execPath, ['--import', WATCH, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { out += chunk; });
  try {
    for (const end = Date.now() + 20_000; !done(out); await new Promise(resolve => setTimeout(resolve, 20))) {
      if (child.exitCode !== null || Date.now() > end) throw new Error(`stopped before the expected output:\n${out}`);
    }
    return out;
  } finally {
    child.kill('SIGTERM');
    await exited;
  }
}

test('a server started without a Composio key never loads the Composio SDK nor Ajv', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-composio-start-'));
  const { COMPOSIO_API_KEY: _key, ...env } = process.env;
  const out = await run([MAIN], {
    ...env, MINO_DATA_DIR: join(dir, 'data'), MINO_PORT: String(await freePort()),
    MINO_CHAT_ENGINE: 'codex', MINO_CODEX_BIN: join(dir, 'no-codex'), MINO_DEVICE_URL: '',
  }, text => text.includes('"event":"ready"'));
  assert.ok(!out.includes(MARK), out);
  assert.ok(!out.includes(AJV_MARK), out);
});

test('the watch sees Ajv as soon as a tool schema is compiled', async () => {
  const code = `const { compileValidator } = await import(${JSON.stringify(TOOL_LEDGER)}); console.log('ready'); console.log(compileValidator({ type: 'object', required: ['a'] })({}) ? 'refused' : 'accepted');`;
  const out = await run(['--input-type=module', '-e', code], process.env, text => /refused|accepted/.test(text));
  const [before, after] = out.split('ready');
  assert.ok(!before!.includes(AJV_MARK), out);
  assert.ok(after!.includes(AJV_MARK), out);
  assert.ok(after!.includes('refused'), out);
});

test('the watch sees the Composio SDK as soon as the adapter is loaded', async () => {
  const out = await run(['--input-type=module', '-e', `await import(${JSON.stringify(COMPOSIO)}); console.log('loaded');`], process.env, text => text.includes('loaded'));
  assert.ok(out.includes(MARK), out);
});

test('providerOnFirstCall clears a rejected load so a retry succeeds while concurrent calls share one load', async () => {
  let loads = 0;
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const stub: Provider = {
    catalog: async () => [],
    startLink: async () => ({ accountId: 'a', toolkit: 't', redirectUrl: 'https://example.invalid' }),
    account: async () => null,
    toolsFor: async () => [],
    send: async () => ({ kind: 'not_sent', reason: 'session' }),
  };
  const provider = providerOnFirstCall(async () => {
    loads++;
    if (loads === 1) {
      await gate;
      throw new Error('transient import failure');
    }
    return stub;
  });
  const first = provider.catalog();
  const second = provider.catalog();
  release();
  await assert.rejects(first, /transient import failure/);
  await assert.rejects(second, /transient import failure/);
  assert.equal(loads, 1);
  assert.deepEqual(await provider.catalog(), []);
  assert.equal(loads, 2);
});
