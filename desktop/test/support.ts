import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { startBackend, type BackendOptions } from '../src/backend';
import { serverEnvironment } from '../src/env';
import type { SafeStoragePort } from '../src/secret-vault';

export const runtime = require('electron') as unknown as string;
export const serverEntry = resolve(__dirname, '../../../server/dist/src/main.js');
export const guard = resolve(__dirname, '../src/server-guard.js');

export function tempDir(t: { after(fn: () => void): void }, prefix = 'ezrabot-desktop-test-'): string {
  const home = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'data');
  mkdirSync(dir, { mode: 0o700 });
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
  const session = { HOME: dirname(dataDir), PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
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

/** AES-256-GCM stand-in for Electron's OS-keyring safeStorage: ciphertext never exposes the plaintext. */
export function fakeSafeStorage(options: { available?: boolean; backend?: string } = {}): SafeStoragePort {
  const secret = randomBytes(32);
  return {
    isEncryptionAvailable: () => options.available ?? true,
    getSelectedStorageBackend: () => options.backend ?? 'gnome_libsecret',
    encryptString(plainText) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', secret, iv);
      const body = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decryptString(encrypted) {
      const iv = encrypted.subarray(0, 12);
      const tag = encrypted.subarray(12, 28);
      const body = encrypted.subarray(28);
      const decipher = createDecipheriv('aes-256-gcm', secret, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    },
  };
}
