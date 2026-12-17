import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));
const DATABASES = ['mino.sqlite', 'missions.sqlite'];

const freePort = () => new Promise<number>(resolve => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});

const mode = (path: string) => statSync(path).mode & 0o7777;
const octal = (value: number) => value.toString(8).padStart(4, '0');

/** A fresh folder with an empty `bin` and `home`. The server sees only what the test sets. */
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mino-private-'));
  for (const name of ['bin', 'home']) mkdirSync(join(dir, name));
  return dir;
}

type Started = { child: ChildProcess; ready: boolean; code: number | null; stderr: string };

/**
 * Starts the server with the usual `0002` mask and waits for its `ready` line or its exit.
 * The mask is the one of the ticket: group members get write access to new folders.
 */
async function start(dir: string, dataDir: string): Promise<Started> {
  const port = await freePort();
  const previous = process.umask(0o002);
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [MAIN], {
      env: { PATH: join(dir, 'bin'), HOME: join(dir, 'home'), TMPDIR: dir, MINO_DATA_DIR: dataDir, MINO_PORT: String(port),
        MINO_CHAT_ENGINE: 'codex', MINO_CODEX_BIN: join(dir, 'no-codex'), MINO_DEVICE_URL: '', MINO_BROWSER_IMAGE: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } finally {
    process.umask(previous);
  }
  let stderr = '';
  let stdout = '';
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error('Startup timed out: ' + stdout + stderr)); }, 20_000);
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.includes('"event":"ready"')) { clearTimeout(timer); resolve({ child, ready: true, code: null, stderr }); }
    });
    child.once('close', code => { clearTimeout(timer); resolve({ child, ready: false, code, stderr }); });
  });
}

async function stop(started: Started, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  const { child } = started;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.kill(signal);
  await done;
}

/** The modes of the data folder and of every database file and sidecar that exists, in octal. */
function modes(dataDir: string): Record<string, string> {
  const seen: Record<string, string> = { '.': octal(mode(dataDir)) };
  for (const name of DATABASES) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const path = join(dataDir, name + suffix);
      if (existsSync(path)) seen[name + suffix] = octal(mode(path));
    }
  }
  return seen;
}

/** The folder is `0700`, both databases and their WAL exist, and every database file present is `0600`. */
function assertPrivate(dataDir: string): Record<string, string> {
  const seen = modes(dataDir);
  assert.equal(seen['.'], '0700', JSON.stringify(seen));
  for (const name of DATABASES) for (const suffix of ['', '-wal']) assert.ok(seen[name + suffix], `${name}${suffix} is missing: ${JSON.stringify(seen)}`);
  for (const [name, value] of Object.entries(seen)) if (name !== '.') assert.equal(value, '0600', `${name}: ${JSON.stringify(seen)}`);
  return seen;
}

/**
 * Writes a synthetic row into `mino.sqlite` from a process that exits without closing it. The server opens its
 * databases in exclusive mode and so never makes a `-shm` file. This shared-mode writer leaves both `-wal` and `-shm`.
 */
async function leaveWalAndShm(path: string): Promise<void> {
  const script = `const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE IF NOT EXISTS qa_synthetic(v TEXT); INSERT INTO qa_synthetic VALUES ('synthetic');");
    process.exit(0);`;
  const child = spawn(process.execPath, ['-e', script, path], { stdio: 'inherit' });
  const code = await new Promise(resolve => child.once('close', resolve));
  assert.equal(code, 0);
}

test('a server started on a new data folder keeps the folder and every database file private', async () => {
  const dir = folder();
  const dataDir = join(dir, 'data');
  const started = await start(dir, dataDir);
  try {
    assert.ok(started.ready, started.stderr);
    assertPrivate(dataDir);
  } finally {
    await stop(started);
  }
});

test('a restart makes an old permissive data folder, its databases and their WAL files private', async () => {
  const dir = folder();
  const dataDir = join(dir, 'data');
  const first = await start(dir, dataDir);
  assert.ok(first.ready, first.stderr);
  // A killed server leaves its `-wal` and `-shm` files on disk, like a crash.
  await stop(first, 'SIGKILL');
  await leaveWalAndShm(join(dataDir, 'mino.sqlite'));
  chmodSync(dataDir, 0o775);
  for (const name of Object.keys(modes(dataDir))) if (name !== '.') chmodSync(join(dataDir, name), 0o644);
  const before = modes(dataDir);
  for (const name of ['mino.sqlite-wal', 'mino.sqlite-shm', 'missions.sqlite-wal']) assert.equal(before[name], '0644', JSON.stringify(before));
  const again = await start(dir, dataDir);
  try {
    assert.ok(again.ready, again.stderr);
    const after = assertPrivate(dataDir);
    // `-shm` is never deleted by an exclusive open: it stays and must be private too.
    assert.equal(after['mino.sqlite-shm'], '0600', JSON.stringify(after));
  } finally {
    await stop(again);
  }
  const db = new DatabaseSync(join(dataDir, 'mino.sqlite'), { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT v FROM qa_synthetic').all().map(row => row.v), ['synthetic']);
  } finally {
    db.close();
  }
});
