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
// `desktop/src/backend.ts:374` finds data already open by this text on stderr: copy its expression again if it changes.
const LOCKED = /Une autre instance de Mino utilise déjà/;

const freePort = () => new Promise<number>(resolve => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});

/** Starts the server on `dataDir` and waits for it to stop. */
async function start(dir: string, dataDir: string): Promise<{ code: number | null; stderr: string }> {
  const port = await freePort();
  const child = spawn(process.execPath, [MAIN], {
    env: { ...process.env, PATH: join(dir, 'bin'), MINO_DATA_DIR: dataDir, MINO_PORT: String(port),
      MINO_CHAT_ENGINE: 'codex', MINO_CODEX_BIN: join(dir, 'no-codex'), MINO_DEVICE_URL: '', MINO_BROWSER_IMAGE: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  return new Promise(resolve => child.once('exit', code => { clearTimeout(timer); resolve({ code, stderr }); }));
}

for (const held of ['store', 'missions'] as const) {
  test(`a server started on data whose ${held} is already open stops with the text the desktop launcher reads`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mino-locked-'));
    const dataDir = join(dir, 'data');
    mkdirSync(join(dir, 'bin'));
    mkdirSync(dataDir, { mode: 0o700 });
    const admission = openStore({ path: join(dir, 'admission.sqlite'), mascots });
    const holder = held === 'store'
      ? openStore({ path: join(dataDir, 'mino.sqlite'), mascots })
      : openMissions({ path: join(dataDir, 'missions.sqlite'), minoRoot: dir, dataDir, admission: admission.admission });
    try {
      const { code, stderr } = await start(dir, dataDir);
      assert.equal(code, 1, stderr);
      assert.match(stderr, LOCKED);
    } finally {
      holder.close();
      admission.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
