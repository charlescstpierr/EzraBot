import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startBackend, type BackendOptions } from '../src/backend';
import { serverEnvironment } from '../src/env';

export const runtime = require('electron') as unknown as string;
export const serverEntry = resolve(__dirname, '../../../server/dist/src/main.js');
export const guard = resolve(__dirname, '../src/server-guard.js');

export function tempDir(t: { after(fn: () => void): void }, prefix = 'ezrabot-desktop-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (typeof address === 'object' && address ? done(address.port) : fail(new Error('no port'))));
    });
  });
}

/** A synthetic session: no engine on PATH, a throwaway HOME, nothing from the developer's shell. */
export function launch(dataDir: string, port: number, extra: Partial<BackendOptions> = {}) {
  const session = { HOME: dataDir, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
  return startBackend({
    runtime, serverEntry, guard, port, dataDir,
    env: serverEnvironment(session, { dataDir, port, engines: { codex: null, claude: null }, searchPath: ['/usr/bin', '/bin'] }),
    readyTimeoutMs: 20_000,
    ...extra,
  });
}

export type Reply = { status: number; body: string };

export function http(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: { host: `127.0.0.1:${port}`, ...options.headers } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => done({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', fail);
    req.end(options.body);
  });
}
