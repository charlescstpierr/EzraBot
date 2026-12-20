import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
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
import { pcSession, sessionCookie, sessionFetch as fetch } from './fixtures/pc-session.js';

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

test('the PC app serves its static files with no-store: new bytes after a rebuild, chunks from dist/web/chunks only, and the built index with modulepreload links, falling back to web/react.html', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mino-static-pc-'));
  mkdirSync(join(root, 'web'), { recursive: true });
  mkdirSync(join(root, 'dist/web/chunks'), { recursive: true });
  writeFileSync(join(root, 'web/react.html'), '<!doctype html><head><meta name="mino-csrf" content="__MINO_CSRF__"></head><body>source</body>');
  writeFileSync(
    join(root, 'dist/web/react.html'),
    '<!doctype html><head><meta name="mino-csrf" content="__MINO_CSRF__"><link rel="modulepreload" href="/chunks/a.js"></head><body>built</body>',
  );
  const bundle = join(root, 'dist/web/react-app.js');
  rewrite(bundle, 'console.log("v1");', 1_000);
  rewrite(join(root, 'dist/web/chunks/panel-AB12.js'), 'export const panel = 1;', 1_000);
  writeFileSync(join(root, 'secret.js'), 'export const secret = 1;');
  const store = openStore({ path: join(root, 'mino.sqlite'), mascots: loadMascots(join(repo, 'assets/mascots.json')) });
  const engine: Engine = { status: () => READY, catalog: async () => READY, close: async () => {}, onUsage: () => () => {}, run: () => new Promise(() => {}) };
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  try {
    const probe = createServer();
    const port = await listen(probe);
    await close(probe);
    const csrf = 'c'.repeat(64);
    const server = createHttpServer({ sessions: pcSession(port).sessions, store, worker, engine, port, root, csrfToken: csrf });
    await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
    // Raw request paths: fetch would resolve `..` before sending.
    const raw = (path: string): Promise<{ status: number; headers: IncomingHttpHeaders; text: string }> => new Promise((done, fail) => {
      request({ host: '127.0.0.1', port, path, headers: { cookie: sessionCookie(port) } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString() }));
      }).on('error', fail).end();
    });
    const get = async (path: string) => {
      const response = await raw(path);
      return { status: response.status, cache: response.headers['cache-control'], type: response.headers['content-type'], text: response.text };
    };
    try {
      assert.deepEqual(await get('/react-app.js'), { status: 200, cache: 'no-store', type: 'text/javascript; charset=utf-8', text: 'console.log("v1");' });
      assert.equal((await get('/react-app.js')).text, 'console.log("v1");');
      rewrite(bundle, 'console.log("version 2");', 2_000);
      assert.deepEqual(await get('/react-app.js'), { status: 200, cache: 'no-store', type: 'text/javascript; charset=utf-8', text: 'console.log("version 2");' });
      rewrite(bundle, 'console.log("version 3");', 3_000);
      assert.equal((await get('/react-app.js')).text, 'console.log("version 3");');

      const chunk = await raw('/chunks/panel-AB12.js');
      assert.deepEqual(
        { status: chunk.status, cache: chunk.headers['cache-control'], type: chunk.headers['content-type'], text: chunk.text },
        { status: 200, cache: 'no-store', type: 'text/javascript; charset=utf-8', text: 'export const panel = 1;' },
      );
      assert.equal(chunk.headers['x-content-type-options'], 'nosniff');
      rewrite(join(root, 'dist/web/chunks/panel-AB12.js'), 'export const panel = 2;', 2_000);
      assert.equal((await raw('/chunks/panel-AB12.js')).text, 'export const panel = 2;');
      for (const path of [
        '/chunks/missing-ZZ99.js',
        '/chunks/../../secret.js',
        '/chunks/..%2F..%2Fsecret.js',
        '/chunks/%2e%2e/%2e%2e/secret.js',
        '/chunks/sub/panel-AB12.js',
        '/chunks/panel-AB12.js.map',
        '/chunks/',
      ]) {
        const refused = await raw(path);
        assert.equal(refused.status, 404, path);
        assert.doesNotMatch(refused.text, /secret|panel = /, path);
      }

      const index = await raw('/');
      assert.equal(index.status, 200);
      assert.match(index.text, /<link rel="modulepreload" href="\/chunks\/a\.js">/);
      assert.match(index.text, new RegExp(`content="${csrf}"`));
      assert.match(index.text, /built/);
    } finally {
      await close(server);
    }
    rmSync(join(root, 'dist/web/react.html'));
    const fallbackProbe = createServer();
    const fallbackPort = await listen(fallbackProbe);
    await close(fallbackProbe);
    const fallback = createHttpServer({ sessions: pcSession(fallbackPort).sessions, store, worker, engine, port: fallbackPort, root, csrfToken: csrf });
    await new Promise<void>(r => fallback.listen(fallbackPort, '127.0.0.1', r));
    try {
      const source = await (await fetch(`http://127.0.0.1:${fallbackPort}/`)).text();
      assert.match(source, /source/, 'without a built index the PC page falls back to web/react.html');
      assert.match(source, new RegExp(`content="${csrf}"`));
    } finally {
      await close(fallback);
    }
  } finally {
    await worker.close();
    store.close();
  }
});

test('a phone browser script keeps no-store, is compressed when the client accepts it, and a new export shows and is compressed again', async () => {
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
    assert.equal(plain.headers['cache-control'], 'no-store');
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
    const fresh = await get(path);
    assert.deepEqual([fresh.headers['cache-control'], fresh.body.toString()], ['no-store', v2], 'a new export shows its new bytes and keeps no-store');
    const sameSize = v2.replaceAll('salut', 'hello');
    rewrite(script, sameSize, 3_000);
    assert.equal((await get(path)).body.toString(), sameSize, 'a same-size export with a new time still counts as new');

    const image = await get('/assets/logo.png', { 'accept-encoding': 'br' });
    assert.equal(image.headers['content-encoding'], undefined);
    assert.equal(image.headers.vary, undefined);
    assert.equal(image.body.length, 4096);
  } finally {
    await close(server);
  }
});

test('the PC app serves its bundled Inter font from assets/fonts, as font/woff2 beside its OFL license', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mino-static-font-'));
  const store = openStore({ path: join(root, 'mino.sqlite'), mascots: loadMascots(join(repo, 'assets/mascots.json')) });
  const engine: Engine = { status: () => READY, catalog: async () => READY, close: async () => {}, onUsage: () => () => {}, run: () => new Promise(() => {}) };
  const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
  try {
    const probe = createServer();
    const port = await listen(probe);
    await close(probe);
    const server = createHttpServer({ sessions: pcSession(port).sessions, store, worker, engine, port, root: repo, csrfToken: 'c'.repeat(64) });
    await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
    try {
      for (const name of ['InterVariable.woff2', 'InterVariable-Italic.woff2']) {
        const response = await fetch(`http://127.0.0.1:${port}/assets/fonts/${name}`);
        assert.equal(response.status, 200, name);
        assert.equal(response.headers.get('content-type'), 'font/woff2');
        assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 4).toString('latin1'), 'wOF2', name);
      }
      // The license file ships with the font but is not a route of the app.
      assert.match(readFileSync(join(repo, 'assets/fonts/OFL.txt'), 'utf8'), /SIL Open Font License, Version 1\.1/);
      assert.equal((await fetch(`http://127.0.0.1:${port}/assets/fonts/OFL.txt`)).status, 404);
    } finally {
      await close(server);
    }
  } finally {
    await worker.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
