import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test as nodeTest } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DataDirError, preparePrivateDataDir } from '../src/data-dir.js';

const test = typeof process.getuid === 'function' ? nodeTest : nodeTest.skip;
const GROUP_WRITABLE_MASK = 0o002;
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

function isolatedServerRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mino-private-'));
  for (const name of ['bin', 'home', 'work']) mkdirSync(join(dir, name));
  return dir;
}

type Started = { child: ChildProcess; ready: boolean; code: number | null; stderr: string };

async function start(dir: string, dataDir: string): Promise<Started> {
  const port = await freePort();
  const previous = process.umask(GROUP_WRITABLE_MASK);
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [MAIN], {
      cwd: join(dir, 'work'),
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

function modes(dataDir: string): Record<string, string> {
  const seen: Record<string, string> = { '.': octal(mode(dataDir)) };
  for (const name of DATABASES) {
    for (const suffix of ['', '-wal', '-shm', '-journal', '.pre-v2']) {
      const path = join(dataDir, name + suffix);
      if (existsSync(path)) seen[name + suffix] = octal(mode(path));
    }
  }
  return seen;
}

function assertPrivate(dataDir: string): Record<string, string> {
  const seen = modes(dataDir);
  assert.equal(seen['.'], '0700', JSON.stringify(seen));
  for (const name of DATABASES) for (const suffix of ['', '-wal']) assert.ok(seen[name + suffix], `${name}${suffix} is missing: ${JSON.stringify(seen)}`);
  for (const [name, value] of Object.entries(seen)) if (name !== '.') assert.equal(value, '0600', `${name}: ${JSON.stringify(seen)}`);
  return seen;
}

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
  const dir = isolatedServerRoot();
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
  const dir = isolatedServerRoot();
  const dataDir = join(dir, 'data');
  const first = await start(dir, dataDir);
  assert.ok(first.ready, first.stderr);
  await stop(first, 'SIGKILL');
  await leaveWalAndShm(join(dataDir, 'mino.sqlite'));
  chmodSync(dataDir, 0o775);
  for (const name of Object.keys(modes(dataDir))) if (name !== '.') chmodSync(join(dataDir, name), 0o644);
  const before = modes(dataDir);
  for (const name of ['mino.sqlite-wal', 'mino.sqlite-shm', 'mino.sqlite.pre-v2', 'missions.sqlite-wal']) assert.equal(before[name], '0644', JSON.stringify(before));
  const again = await start(dir, dataDir);
  try {
    assert.ok(again.ready, again.stderr);
    const after = assertPrivate(dataDir);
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

test('a server whose MINO_DATA_DIR is its home stops with a clear text and leaves home as it was', async () => {
  const dir = isolatedServerRoot();
  const home = join(dir, 'home');
  chmodSync(home, 0o755);
  const started = await start(dir, home);
  await stop(started);
  assert.equal(started.ready, false);
  assert.equal(started.code, 1, started.stderr);
  assert.match(started.stderr, /MINO_DATA_DIR désigne un dossier trop large/);
  assert.equal(octal(mode(home)), '0755');
  assert.equal(existsSync(join(home, 'mino.sqlite')), false);
});

function layout(): { dir: string; data: string; home: string; outside: string } {
  const dir = isolatedServerRoot();
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'unrelated.txt'), 'synthetic');
  chmodSync(join(outside, 'unrelated.txt'), 0o644);
  return { dir, data: join(dir, 'data'), home: join(dir, 'home'), outside: join(outside, 'unrelated.txt') };
}

test('a missing data folder and its missing parents are created private, with both databases empty and private', () => {
  const { dir, home } = layout();
  const data = join(dir, 'a', 'b', 'data');
  const previous = process.umask(GROUP_WRITABLE_MASK);
  try {
    assert.equal(preparePrivateDataDir(data, home).dataDir, data);
  } finally {
    process.umask(previous);
  }
  assert.equal(octal(mode(data)), '0700');
  for (const name of DATABASES) assert.equal(octal(mode(join(data, name))), '0600');
  assert.equal(statSync(join(data, 'mino.sqlite')).size, 0);
  assert.equal(existsSync(join(data, 'devices.sqlite')), false);
});

test('other files in the data folder keep their mode', () => {
  const { data, home } = layout();
  mkdirSync(data, { mode: 0o775 });
  chmodSync(data, 0o775);
  writeFileSync(join(data, 'notes.txt'), 'synthetic');
  chmodSync(join(data, 'notes.txt'), 0o644);
  writeFileSync(join(data, 'devices.sqlite-journal'), '');
  chmodSync(join(data, 'devices.sqlite-journal'), 0o664);
  preparePrivateDataDir(data, home);
  assert.equal(octal(mode(data)), '0700');
  assert.equal(octal(mode(join(data, 'notes.txt'))), '0644');
  assert.equal(octal(mode(join(data, 'devices.sqlite-journal'))), '0600');
});

for (const kind of ['symbolic', 'hard'] as const) {
  test(`a database sidecar that is a ${kind} link to another file stops the start and leaves that file as it was`, () => {
    const { data, home, outside } = layout();
    mkdirSync(data, { mode: 0o700 });
    const link = join(data, 'mino.sqlite-wal');
    if (kind === 'symbolic') symlinkSync(outside, link);
    else linkSync(outside, link);
    assert.throws(() => preparePrivateDataDir(data, home), DataDirError);
    assert.equal(octal(mode(outside)), '0644');
  });
}

test('a database that is a folder stops the start', () => {
  const { data, home } = layout();
  mkdirSync(join(data, 'missions.sqlite'), { recursive: true });
  assert.throws(() => preparePrivateDataDir(data, home), /n'est pas un fichier ordinaire/);
});

test('home, a parent of home and the root are too broad, and keep their mode', () => {
  const { dir, home } = layout();
  chmodSync(home, 0o755);
  for (const path of [home, dir, '/']) assert.throws(() => preparePrivateDataDir(path, home), /trop large/);
  assert.equal(octal(mode(home)), '0755');
});

test('a shared folder with the sticky bit, or one every account can write, is refused and keeps its mode', () => {
  const { dir, home } = layout();
  const shared = join(dir, 'shared');
  const open = join(dir, 'open');
  for (const [path, value] of [[shared, 0o1777], [open, 0o777]] as const) {
    mkdirSync(path);
    chmodSync(path, value);
    assert.throws(() => preparePrivateDataDir(path, home), DataDirError);
    assert.equal(mode(path), value);
  }

});

test('an account can create its own private folder under a shared sticky parent', () => {
  const { dir, home } = layout();
  const shared = join(dir, 'shared');
  mkdirSync(shared);
  chmodSync(shared, 0o1777);
  const { dataDir } = preparePrivateDataDir(join(shared, 'data'), home);
  assert.equal(octal(mode(dataDir)), '0700');
});

test('a parent that every account can write without the sticky bit is refused before anything is created', () => {
  const { dir, home } = layout();
  const parent = join(dir, 'open');
  mkdirSync(parent);
  chmodSync(parent, 0o777);
  assert.throws(() => preparePrivateDataDir(join(parent, 'data'), home), /modifiable par tous les comptes/);
  assert.equal(existsSync(join(parent, 'data')), false);
});

test('a folder of another account is refused without trying to change it', { skip: process.getuid?.() === 0 }, () => {
  const { home } = layout();
  assert.equal(statSync('/usr').uid, 0);
  const before = mode('/usr');
  assert.throws(() => preparePrivateDataDir('/usr', home), /appartient à un autre compte/);
  assert.equal(mode('/usr'), before);
});

test('a data folder reached through a link of one\'s own is made private, a link to a folder of another account is refused', () => {
  const { dir, home } = layout();
  const target = join(dir, 'real-data');
  mkdirSync(target);
  chmodSync(target, 0o775);
  symlinkSync(target, join(dir, 'data'));
  assert.equal(preparePrivateDataDir(join(dir, 'data'), home).dataDir, join(dir, 'data'));
  assert.equal(octal(mode(target)), '0700');
  assert.equal(octal(mode(join(target, 'mino.sqlite'))), '0600');
  symlinkSync('/usr', join(dir, 'system'));
  if (process.getuid?.() !== 0) assert.throws(() => preparePrivateDataDir(join(dir, 'system'), home), /appartient à un autre compte/);
});

test('only the store’s migration backup and its SQLite companions become private', () => {
  const { data, home } = layout();
  mkdirSync(data);
  const backup = join(data, 'mino.sqlite.pre-v2');
  const companions = [backup, backup + '-wal', backup + '-shm', backup + '-journal'];
  const unrelated = join(data, 'missions.sqlite.pre-v2');
  for (const file of [...companions, unrelated]) {
    writeFileSync(file, '');
    chmodSync(file, 0o644);
  }
  preparePrivateDataDir(data, home);
  for (const file of companions) assert.equal(octal(mode(file)), '0600', file);
  assert.equal(octal(mode(unrelated)), '0644');
});

test('a home name beginning with two dots does not allow changing its parent', () => {
  const { dir } = layout();
  const home = join(dir, '..person');
  mkdirSync(home);
  chmodSync(dir, 0o755);
  assert.throws(() => preparePrivateDataDir(dir, home), /trop large/);
  assert.equal(octal(mode(dir)), '0755');
});

for (const requested of ['', '.', '   ', '../work-link']) {
  test(`starting with MINO_DATA_DIR=${JSON.stringify(requested)} leaves the working directory untouched`, async () => {
    const dir = isolatedServerRoot();
    const work = join(dir, 'work');
    chmodSync(work, 0o755);
    symlinkSync(work, join(dir, 'work-link'));
    const started = await start(dir, requested);
    await stop(started);
    assert.equal(started.ready, false);
    assert.equal(started.code, 1, started.stderr);
    assert.match(started.stderr, /MINO_DATA_DIR/);
    assert.equal(octal(mode(work)), '0755');
    assert.equal(existsSync(join(work, 'mino.sqlite')), false);
    assert.equal(existsSync(join(work, '   ')), false);
  });
}

test('a link created by another account cannot redirect startup into a personal folder', t => {
  const { dir, data, home } = layout();
  const documents = join(dir, 'documents');
  mkdirSync(documents);
  chmodSync(documents, 0o755);
  symlinkSync(documents, data);
  const differentUid = statSync(dir).uid + 1;
  const original = process.getuid;
  assert.ok(original);
  t.after(() => { process.getuid = original; });
  process.getuid = () => differentUid;
  assert.throws(() => preparePrivateDataDir(data, home), /Le lien .* appartient à un autre compte/);
  assert.equal(octal(mode(documents)), '0755');
  assert.equal(existsSync(join(documents, 'mino.sqlite')), false);
});

for (const viaLink of [false, true]) {
  test(`the desktop starts inside its absolute data directory ${viaLink ? 'through a linked parent' : 'directly'}`, async () => {
    const dir = isolatedServerRoot();
    const work = join(dir, 'work');
    chmodSync(work, 0o775);
    if (viaLink) symlinkSync(dir, join(dir, 'share'));
    const data = viaLink ? join(dir, 'share', 'work') : work;
    const started = await start(dir, data);
    try {
      assert.ok(started.ready, started.stderr);
      assertPrivate(work);
    } finally {
      await stop(started);
    }
  });
}
