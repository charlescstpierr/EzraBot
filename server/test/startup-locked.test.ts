import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadMascots } from '../src/domain.js';
import { openMissions } from '../src/missions.js';
import { openStore } from '../src/store.js';

const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));
const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
// `desktop/src/backend.ts:373-374` reads these texts on stderr: copy its expressions again if they change.
const LOCKED = /Une autre instance de Mino utilise déjà/;
const PORT_BUSY = /EADDRINUSE/;

const freePort = () => new Promise<number>(resolve => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});

/**
 * Starts the server on `dir/data` and `port`, and waits until it stops and its stderr is read to the end. The
 * environment holds only what the test sets: no `MINO_*` or Honcho setting of the shell can stop it for another reason.
 */
async function start(dir: string, port: number): Promise<{ code: number | null; stderr: string }> {
  const child = spawn(process.execPath, [MAIN], {
    env: { PATH: join(dir, 'bin'), HOME: join(dir, 'home'), TMPDIR: dir, MINO_DATA_DIR: join(dir, 'data'), MINO_PORT: String(port),
      MINO_CHAT_ENGINE: 'codex', MINO_CODEX_BIN: join(dir, 'no-codex'), MINO_DEVICE_URL: '', MINO_BROWSER_IMAGE: '' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  child.stderr!.setEncoding('utf8');
  let stderr = '';
  child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  return new Promise(resolve => child.once('close', code => { clearTimeout(timer); resolve({ code, stderr }); }));
}

/** A fresh folder with an empty `bin`, an empty `home` and a private `data`, removed after `use`. */
async function inFolder(use: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'mino-locked-'));
  try {
    for (const name of ['bin', 'home']) mkdirSync(join(dir, name));
    mkdirSync(join(dir, 'data'), { mode: 0o700 });
    await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const held of ['store', 'missions'] as const) {
  test(`a server started on data whose ${held} is already open stops with the text the desktop launcher reads`, () => inFolder(async dir => {
    const dataDir = join(dir, 'data');
    const admission = openStore({ path: join(dir, 'admission.sqlite'), mascots });
    try {
      const holder = held === 'store'
        ? openStore({ path: join(dataDir, 'mino.sqlite'), mascots })
        : openMissions({ path: join(dataDir, 'missions.sqlite'), minoRoot: dir, dataDir, admission: admission.admission });
      try {
        const { code, stderr } = await start(dir, await freePort());
        assert.equal(code, 1, stderr);
        assert.match(stderr, LOCKED);
      } finally {
        holder.close();
      }
    } finally {
      admission.close();
    }
  }));
}

test('a server started on a busy port stops with the text the desktop launcher reads', () => inFolder(async dir => {
  const busy = createServer();
  await new Promise<void>(done => busy.listen(0, '127.0.0.1', done));
  try {
    const { code, stderr } = await start(dir, (busy.address() as { port: number }).port);
    assert.equal(code, 1, stderr);
    assert.match(stderr, PORT_BUSY);
  } finally {
    await new Promise<void>(done => busy.close(() => done()));
  }
}));
