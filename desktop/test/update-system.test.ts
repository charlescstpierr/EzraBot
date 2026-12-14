import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { installedVersion, openInstaller, updateSupport, type SupportInput } from '../src/update-system';
import { GITHUB_FEED } from '../src/updater';
import { tempDir } from './support';

function keyFiles(dir: string) {
  const keys = generateKeyPairSync('ed25519');
  const publicFile = join(dir, 'public.pem');
  const privateFile = join(dir, 'private.pem');
  writeFileSync(publicFile, keys.publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync(privateFile, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  return { publicFile, privateFile };
}

const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n');

function script(dir: string, name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

test('the updater runs only on Linux amd64, with the key the package carries', t => {
  const dir = tempDir(t);
  const { publicFile, privateFile } = keyFiles(dir);
  const packaged: SupportInput = { isPackaged: true, platform: 'linux', arch: 'x64', env: {}, packagedKeyFile: publicFile };
  const enabled = updateSupport(packaged);
  assert.ok(enabled.enabled);
  assert.deepEqual(enabled.feed, GITHUB_FEED);
  assert.deepEqual(enabled.tools, { dpkgQuery: '/usr/bin/dpkg-query', xdgOpen: '/usr/bin/xdg-open' });

  assert.deepEqual(updateSupport({ ...packaged, arch: 'arm64' }), { enabled: false, reason: 'platform' });
  assert.deepEqual(updateSupport({ ...packaged, platform: 'win32' }), { enabled: false, reason: 'platform' });
  assert.deepEqual(updateSupport({ ...packaged, packagedKeyFile: join(dir, 'absent.pem') }), { enabled: false, reason: 'no-key' });
  assert.deepEqual(updateSupport({ ...packaged, packagedKeyFile: join(dir, 'absent.pem'), env: { EZRABOT_UPDATE_PUBLIC_KEY_FILE: publicFile } }),
    { enabled: false, reason: 'no-key' }, 'the package ignores a key from the environment');
  assert.deepEqual(updateSupport({ ...packaged, packagedKeyFile: privateFile }).enabled, true, 'a private key yields its public half');

  const development = { ...packaged, isPackaged: false, packagedKeyFile: '' };
  assert.deepEqual(updateSupport(development), { enabled: false, reason: 'development' });
  const dev = updateSupport({ ...development, env: { EZRABOT_UPDATE_PUBLIC_KEY_FILE: publicFile } });
  assert.ok(dev.enabled);
  assert.deepEqual(dev.tools, { dpkgQuery: 'dpkg-query', xdgOpen: 'xdg-open' }, 'development finds the tools on PATH');
});

test('only a loopback origin may stand in for GitHub', t => {
  const { publicFile } = keyFiles(tempDir(t));
  const input = (feed: string): SupportInput => ({ isPackaged: true, platform: 'linux', arch: 'x64', env: { EZRABOT_UPDATE_FEED: feed }, packagedKeyFile: publicFile });
  const local = updateSupport(input('http://127.0.0.1:8765'));
  assert.ok(local.enabled);
  assert.deepEqual(local.feed, { api: 'http://127.0.0.1:8765', downloads: 'http://127.0.0.1:8765' });
  for (const feed of ['https://evil.example', 'http://localhost:8765', 'http://127.0.0.1:8765/chemin', 'http://user@127.0.0.1:1', 'file:///tmp', 'n’importe quoi']) {
    assert.deepEqual(updateSupport(input(feed)), { enabled: false, reason: 'feed' }, feed);
  }
});

test('dpkg-query: only a fully installed ezrabot counts', async t => {
  const dir = tempDir(t);
  assert.equal(await installedVersion(script(dir, 'ii', 'printf "ii 0.2.0"')), '0.2.0');
  assert.equal(await installedVersion(script(dir, 'rc', 'printf "rc 0.2.0"')), null, 'removed, configuration left');
  assert.equal(await installedVersion(script(dir, 'missing', 'echo "dpkg-query: no packages found" >&2; exit 1')), null);
  assert.equal(await installedVersion(join(dir, 'absent')), null);
  const args = join(dir, 'args');
  await installedVersion(script(dir, 'record', `printf '%s\\n' "$@" > '${args}'; printf "ii 1.0.0"`));
  assert.deepEqual(lines(args), ['-W', '-f=${db:Status-Abbrev}${Version}', 'ezrabot']);
});

test('the installer opens through xdg-open, and a failure is reported', async t => {
  const dir = tempDir(t);
  const args = join(dir, 'args');
  await openInstaller(script(dir, 'ok', `printf '%s\\n' "$@" > '${args}'`), '/chemin/ezrabot_0.2.0_amd64.deb');
  assert.deepEqual(lines(args), ['/chemin/ezrabot_0.2.0_amd64.deb']);
  await assert.rejects(openInstaller(script(dir, 'fails', 'exit 3'), '/x.deb'), /exit 3/);
  await assert.rejects(openInstaller(join(dir, 'absent'), '/x.deb'), /ENOENT/);
});
