import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { startBackend, type BackendOptions } from '../src/backend';
import { pilotState } from '../src/pilot-link';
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

/** The cookie of the PC session each started server gave the desktop process, by port. */
const sessions = new Map<number, string>();

/**
 * What a fake server sends before `ready`: the PC session that `backend.ts` waits for on the IPC channel. The cookie is
 * synthetic: the fake server checks nothing.
 */
export const FAKE_SESSION = "process.send({ type: 'pc-session:open', cookie: { name: 'mino_session_' + process.env.MINO_PORT, value: 'session-synthetique' } });";

/** A synthetic session: no engine on PATH, a throwaway HOME, nothing from the developer's shell. */
export async function launch(dataDir: string, port: number, extra: Partial<BackendOptions> = {}) {
  const session = { HOME: dirname(dataDir), PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
  const backend = await startBackend({
    runtime, serverEntry, guard, port, dataDir,
    env: serverEnvironment(session, { dataDir, port, engines: { codex: null, claude: null }, searchPath: ['/usr/bin', '/bin'] }),
    readyTimeoutMs: 20_000,
    ...extra,
  });
  sessions.set(port, `${backend.session.name}=${backend.session.value}`);
  // As the app does when it attaches the pilot's link: no pilot runs, so the server takes the person's decisions (#443).
  // A fake server entry reads every message as its own: only the real server hears it.
  if (!extra.serverEntry) backend.pilot?.send(pilotState('idle', null));
  return backend;
}

export type Reply = { status: number; body: string; headers: Record<string, string | string[] | undefined> };

/** A request to the server on `port`, with the session the desktop process holds for it unless `signedIn` is false. */
export function http(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string; signedIn?: boolean } = {}): Promise<Reply> {
  const cookie = options.signedIn === false ? undefined : sessions.get(port);
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: { host: `127.0.0.1:${port}`, ...(cookie ? { cookie } : {}), ...options.headers } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => done({ status: res.statusCode ?? 0, body, headers: res.headers }));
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
