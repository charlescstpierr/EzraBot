import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBrowserStatic } from '../src/browser-static.js';
import { loadMascots } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import type { EngineStatus } from '../src/protocol.js';
import { openStore } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { mkdtempSync } from './fixtures/temp.js';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const READY: EngineStatus = { state: 'ready', account: 'chatgpt', models: [] };

async function listen(server: Server): Promise<number> {
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  return address.port;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(r => server.close(() => r()));
}

/** Writes new bytes and moves the file time, so a same-size rewrite still counts as a new version. */
function rewrite(path: string, text: string, second: number): void {
  writeFileSync(path, text);
  utimesSync(path, second, second);
}

test('a PC static file shows its new bytes after a rebuild and keeps no-store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mino-static-pc-'));
  mkdirSync(join(root, 'web'), { recursive: true });
  mkdirSync(join(root, 'dist/web'), { recursive: true });
  writeFileSync(join(root, 'web/react.html'), '<!doctype html><meta name="csrf" content="__MINO_CSRF__">');
  const bundle = join(root, 'dist/web/react-app.js');
  rewrite(bundle, 'console.log("v1");', 1_000);
  const store = openStore({ path: join(root, 'mino.sqlite'), mascots: loadMascots(join(repo, 'assets/mascots.json')) });
  const engine: Engine = { status: () => READY, catalog: async () => READY, close: async () => {}, onUsage: () => () => {}, run: () => new Promise(() => {}) };
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const probe = createServer();
  const port = await listen(probe);
  await close(probe);
  const server = createHttpServer({ store, worker, engine, port, root, csrfToken: 's'.repeat(64) });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  const get = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/react-app.js`);
    return { status: response.status, cache: response.headers.get('cache-control'), type: response.headers.get('content-type'), text: await response.text() };
  };
  try {
    assert.deepEqual(await get(), { status: 200, cache: 'no-store', type: 'text/javascript; charset=utf-8', text: 'console.log("v1");' });
    assert.equal((await get()).text, 'console.log("v1");');
    rewrite(bundle, 'console.log("version 2");', 2_000);
    assert.deepEqual(await get(), { status: 200, cache: 'no-store', type: 'text/javascript; charset=utf-8', text: 'console.log("version 2");' });
    rewrite(bundle, 'console.log("version 3");', 3_000);
    assert.equal((await get()).text, 'console.log("version 3");');
  } finally {
    await close(server);
    await worker.close();
    store.close();
  }
});

test('a phone browser file shows its new bytes after a new export and keeps no-store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mino-static-phone-'));
  mkdirSync(join(root, '_expo/static/js/web'), { recursive: true });
  const script = join(root, '_expo/static/js/web/entry-abc.js');
  rewrite(script, 'export const v = 1;', 1_000);
  const serve = createBrowserStatic(root);
  const handler: RequestListener = (req, res) => {
    if (!serve(req, res)) { res.writeHead(404); res.end(); }
  };
  const server = createServer(handler);
  const port = await listen(server);
  const get = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/_expo/static/js/web/entry-abc.js`);
    return { status: response.status, cache: response.headers.get('cache-control'), text: await response.text() };
  };
  try {
    assert.deepEqual(await get(), { status: 200, cache: 'no-store', text: 'export const v = 1;' });
    assert.equal((await get()).text, 'export const v = 1;');
    rewrite(script, 'export const v = 2;', 2_000);
    assert.deepEqual(await get(), { status: 200, cache: 'no-store', text: 'export const v = 2;' });
    rewrite(script, 'export const version = 3;', 3_000);
    assert.equal((await get()).text, 'export const version = 3;');
  } finally {
    await close(server);
  }
});
