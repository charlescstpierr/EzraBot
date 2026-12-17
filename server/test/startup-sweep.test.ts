import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));

const freePort = () => new Promise<number>(resolve => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});
const accepts = (port: number) => new Promise<boolean>(resolve => {
  const socket = connect(port, '127.0.0.1');
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
});
const until = async (check: () => boolean, ms = 20_000) => {
  for (const end = Date.now() + ms; !check(); await new Promise(resolve => setTimeout(resolve, 20))) {
    if (Date.now() > end) throw new Error('timed out');
  }
};

for (const podmanFails of [false, true]) {
  test(`no port opens before the startup browser sweep settles${podmanFails ? ', and a failing Podman does not stop the start' : ''}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mino-startup-'));
    const bin = join(dir, 'bin');
    const trace = join(dir, 'podman.log');
    const release = join(dir, 'release');
    // `bin` holds only the fake Podman, so no real container is ever touched.
    mkdirSync(bin);
    // The `ps` of the sweep waits for the test to release it; a failing Podman answers every command with an error.
    writeFileSync(join(bin, 'podman'), `#!/bin/sh
echo "$1" >> "${trace}"
${podmanFails ? `while [ ! -e "${release}" ]; do sleep 0.02; done; exit 125` : `case "$1" in
  info) echo true ;;
  ps) while [ ! -e "${release}" ]; do sleep 0.02; done; echo swept >> "${trace}" ;;
esac`}
`);
    chmodSync(join(bin, 'podman'), 0o755);
    const port = await freePort();
    const child = spawn(process.execPath, [MAIN], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, MINO_DATA_DIR: join(dir, 'data'), MINO_PORT: String(port),
        MINO_BROWSER_IMAGE: 'localhost/absent:test', MINO_CHAT_ENGINE: 'codex', MINO_CODEX_BIN: join(dir, 'no-codex'), MINO_DEVICE_URL: '' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let out = '';
    child.stdout!.on('data', chunk => { out += chunk; });
    child.stderr!.on('data', chunk => { out += chunk; });
    try {
      await until(() => existsSync(trace) && readFileSync(trace, 'utf8').split('\n').includes(podmanFails ? 'info' : 'ps'));
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(await accepts(port), false, 'the port stays closed while the sweep runs');
      assert.ok(!out.includes('"event":"ready"'), out);
      writeFileSync(release, '');
      await until(() => out.includes('"event":"ready"'));
      assert.match(out, new RegExp(`"event":"browser-sweep","state":"${podmanFails ? 'unknown' : 'dead'}"`));
      assert.ok(out.indexOf('"event":"browser-sweep"') < out.indexOf('"event":"ready"'));
      if (!podmanFails) assert.ok(readFileSync(trace, 'utf8').includes('swept'));
      assert.equal(await accepts(port), true);
    } finally {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
    }
  });
}
