import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type RequestListener, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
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

test('a page chunk of the PC app is served from dist/web/chunks only, with no-store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mino-static-chunks-'));
  mkdirSync(join(root, 'web'), { recursive: true });
  mkdirSync(join(root, 'dist/web/chunks'), { recursive: true });
  writeFileSync(join(root, 'web/react.html'), '<!doctype html><meta name="csrf" content="__MINO_CSRF__">');
  writeFileSync(join(root, 'dist/web/react-app.js'), 'import("./chunks/panel-AB12.js");');
  rewrite(join(root, 'dist/web/chunks/panel-AB12.js'), 'export const panel = 1;', 1_000);
  writeFileSync(join(root, 'secret.js'), 'export const secret = 1;');
  const store = openStore({ path: join(root, 'mino.sqlite'), mascots: loadMascots(join(repo, 'assets/mascots.json')) });
  const engine: Engine = { status: () => READY, catalog: async () => READY, close: async () => {}, onUsage: () => () => {}, run: () => new Promise(() => {}) };
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const probe = createServer();
  const port = await listen(probe);
  await close(probe);
  const server = createHttpServer({ store, worker, engine, port, root, csrfToken: 's'.repeat(64) });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  // Raw request paths: fetch would resolve `..` before sending.
  const get = (path: string): Promise<{ status: number; headers: IncomingHttpHeaders; text: string }> => new Promise((done, fail) => {
    request({ host: '127.0.0.1', port, path }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    }).on('error', fail).end();
  });
  try {
    const chunk = await get('/chunks/panel-AB12.js');
    assert.deepEqual(
      { status: chunk.status, cache: chunk.headers['cache-control'], type: chunk.headers['content-type'], text: chunk.text },
      { status: 200, cache: 'no-store', type: 'text/javascript; charset=utf-8', text: 'export const panel = 1;' },
    );
    assert.equal(chunk.headers['x-content-type-options'], 'nosniff');
    rewrite(join(root, 'dist/web/chunks/panel-AB12.js'), 'export const panel = 2;', 2_000);
    assert.equal((await get('/chunks/panel-AB12.js')).text, 'export const panel = 2;');
    for (const path of [
      '/chunks/missing-ZZ99.js',
      '/chunks/../../secret.js',
      '/chunks/..%2F..%2Fsecret.js',
      '/chunks/%2e%2e/%2e%2e/secret.js',
      '/chunks/sub/panel-AB12.js',
      '/chunks/panel-AB12.js.map',
      '/chunks/',
    ]) {
      const refused = await get(path);
      assert.equal(refused.status, 404, path);
      assert.doesNotMatch(refused.text, /secret|panel = /, path);
    }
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

test('a phone browser script is compressed when the client accepts it, and a new export is compressed again', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mino-static-coding-'));
  mkdirSync(join(root, '_expo/static/js/web'), { recursive: true });
  mkdirSync(join(root, 'assets'), { recursive: true });
  const script = join(root, '_expo/static/js/web/entry-abc.js');
  const v1 = 'export const message = "bonjour";\n'.repeat(200);
  rewrite(script, v1, 1_000);
  writeFileSync(join(root, 'assets/logo.png'), Buffer.alloc(4096, 7));
  const serve = createBrowserStatic(root);
  const server = createServer((req, res) => { if (!serve(req, res)) { res.writeHead(404); res.end(); } });
  const port = await listen(server);
  const get = (path: string, headers: Record<string, string> = {}): Promise<{ headers: IncomingHttpHeaders; body: Buffer }> => new Promise((done, fail) => {
    request({ host: '127.0.0.1', port, path, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done({ headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', fail).end();
  });
  const path = '/_expo/static/js/web/entry-abc.js';
  try {
    const plain = await get(path);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(plain.headers.vary, 'Accept-Encoding');
    assert.equal(plain.body.toString(), v1);

    const brotli = await get(path, { 'accept-encoding': 'gzip, br' });
    assert.equal(brotli.headers['content-encoding'], 'br');
    assert.equal(brotli.headers['cache-control'], 'no-store');
    assert.equal(Number(brotli.headers['content-length']), brotli.body.length);
    assert.equal(brotliDecompressSync(brotli.body).toString(), v1);

    const gzip = await get(path, { 'accept-encoding': 'gzip' });
    assert.equal(gzip.headers['content-encoding'], 'gzip');
    assert.equal(gunzipSync(gzip.body).toString(), v1);

    const v2 = 'export const message = "salut";\n'.repeat(200);
    rewrite(script, v2, 2_000);
    assert.equal(brotliDecompressSync((await get(path, { 'accept-encoding': 'br' })).body).toString(), v2);

    const image = await get('/assets/logo.png', { 'accept-encoding': 'br' });
    assert.equal(image.headers['content-encoding'], undefined);
    assert.equal(image.headers.vary, undefined);
    assert.equal(image.body.length, 4096);
  } finally {
    await close(server);
  }
});

test('the PC index prefers built dist/web/react.html with modulepreload links and falls back to web/react.html', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mino-static-html-'));
  mkdirSync(join(root, 'web'), { recursive: true });
  mkdirSync(join(root, 'dist/web'), { recursive: true });
  writeFileSync(join(root, 'web/react.html'), '<!doctype html><head><meta name="mino-csrf" content="__MINO_CSRF__"></head><body>source</body>');
  writeFileSync(
    join(root, 'dist/web/react.html'),
    '<!doctype html><head><meta name="mino-csrf" content="__MINO_CSRF__"><link rel="modulepreload" href="/chunks/a.js"></head><body>built</body>',
  );
  const store = openStore({ path: join(root, 'mino.sqlite'), mascots: loadMascots(join(repo, 'assets/mascots.json')) });
  const engine: Engine = { status: () => READY, catalog: async () => READY, close: async () => {}, onUsage: () => () => {}, run: () => new Promise(() => {}) };
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  const probe = createServer();
  const port = await listen(probe);
  await close(probe);
  const csrf = 'c'.repeat(64);
  const server = createHttpServer({ store, worker, engine, port, root, csrfToken: csrf });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /<link rel="modulepreload" href="\/chunks\/a\.js">/);
    assert.match(body, new RegExp(`content="${csrf}"`));
    assert.match(body, /built/);
  } finally {
    await close(server);
    await worker.close();
    store.close();
  }
});
