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
const LAZY_VISUALS = pathToFileURL(fileURLToPath(new URL('../src/lazy-visuals.js', import.meta.url))).href;
const MARK = 'asked:@composio/core';
const AJV_MARK = 'asked:ajv';
/** Modules a server started with the default settings never loads: a phone, the bots' browser or a reply loads them. */
const OPTIONAL = ['markdown-it', 'qrcode', 'inline-visuals.js', 'devices.js', 'device-http.js', 'browser-session.js', 'browser-session-tools.js', 'browser-session-http.js'];
const asked = (name: string) => `asked:${name}`;
/**
 * Writes a line to stdout, in order with the program's own output, each time an `import` or a `require` asks for a
 * watched package, or for a watched file of the server by its name.
 */
const WATCH = `data:text/javascript,${encodeURIComponent(`import { registerHooks } from 'node:module';
const watched = new Set(${JSON.stringify(['@composio/core', 'ajv', ...OPTIONAL])});
registerHooks({ resolve(specifier, context, next) {
  const name = /^(\\.|\\/|file:)/.test(specifier) ? specifier.slice(specifier.lastIndexOf('/') + 1) : specifier;
  if (watched.has(name)) process.stdout.write('asked:' + name + '\\n');
  return next(specifier, context);
} });`)}`;

const freePort = () => new Promise<number>(resolve => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});

const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url));

/** Runs node with the watch until `done` sees the output, then stops it. */
async function run(args: string[], env: NodeJS.ProcessEnv, done: (out: string) => boolean): Promise<string> {
  const child = spawn(process.execPath, ['--import', WATCH, ...args], { cwd: SERVER_DIR, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let out = '';
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.stdout!.on('data', chunk => { out += chunk; });
  child.stderr!.on('data', chunk => { out += chunk; });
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

test('a server started with the default settings loads neither the Composio SDK, Ajv, markdown-it, the phone nor the bots’ browser', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-composio-start-'));
  const { COMPOSIO_API_KEY: _key, ...env } = process.env;
  const out = await run([MAIN], {
    ...env, MINO_DATA_DIR: join(dir, 'data'), MINO_PORT: String(await freePort()),
    MINO_CHAT_ENGINE: 'codex', MINO_CODEX_BIN: join(dir, 'no-codex'), MINO_DEVICE_URL: '',
  }, text => text.includes('"event":"ready"'));
  assert.ok(!out.includes(MARK), out);
  assert.ok(!out.includes(AJV_MARK), out);
  for (const name of OPTIONAL) assert.ok(!out.includes(asked(name)), `${name} loaded at start:\n${out}`);
});

test('the watch sees each optional module when it is loaded, markdown-it included through the server’s require', async () => {
  const files = OPTIONAL.filter(name => name.endsWith('.js')).map(name => pathToFileURL(fileURLToPath(new URL(`../src/${name}`, import.meta.url))).href);
  const code = `const { inlineVisuals } = await import(${JSON.stringify(LAZY_VISUALS)}); console.log('ready');
console.log(inlineVisuals().parseInlineVisuals('a').segments.length, 'required');
await import('qrcode'); for (const file of ${JSON.stringify(files)}) await import(file); console.log('imported');`;
  const out = await run(['--input-type=module', '-e', code], process.env, text => text.includes('imported'));
  const [before, rest] = out.split('ready');
  const [required, imported] = rest!.split('required');
  for (const name of OPTIONAL) assert.ok(!before!.includes(asked(name)), out);
  for (const name of ['inline-visuals.js', 'markdown-it']) assert.ok(required!.includes(asked(name)), `${name} not seen through require:\n${out}`);
  for (const name of OPTIONAL.filter(name => name !== 'inline-visuals.js' && name !== 'markdown-it')) assert.ok(imported!.includes(asked(name)), `${name} not seen:\n${out}`);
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
