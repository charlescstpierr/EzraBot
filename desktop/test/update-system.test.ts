import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { debControl, installedVersion, openInstaller, updateSupport, type SupportInput } from '../src/update-system';
import { GITHUB_FEED } from '../src/updater';
import { tempDir } from './support';
import { buildDeb } from './update-support';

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

/** A stand-in for /opt/ezrabot/ezrabot, reached through a link as /usr/bin/ezrabot is. */
function installedApp(dir: string) {
  const installedExecutable = script(dir, 'ezrabot', 'exit 0');
  const link = join(dir, 'ezrabot-link');
  symlinkSync(installedExecutable, link);
  return { installedExecutable, execPath: link };
}

test('the updater runs only on Linux amd64, with the key the package carries', t => {
  const dir = tempDir(t);
  const { publicFile, privateFile } = keyFiles(dir);
  const packaged: SupportInput = { isPackaged: true, platform: 'linux', arch: 'x64', env: {}, packagedKeyFile: publicFile, ...installedApp(dir) };
  const enabled = updateSupport(packaged);
  assert.ok(enabled.enabled);
  assert.deepEqual(enabled.feed, GITHUB_FEED);
  assert.deepEqual(enabled.tools, { dpkgQuery: '/usr/bin/dpkg-query', dpkgDeb: '/usr/bin/dpkg-deb', xdgOpen: '/usr/bin/xdg-open' });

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
  assert.deepEqual(dev.tools, { dpkgQuery: 'dpkg-query', dpkgDeb: 'dpkg-deb', xdgOpen: 'xdg-open' }, 'development finds the tools on PATH');
});

test('an extracted copy of the package gets no updates: only the executable dpkg installed does', t => {
  const dir = tempDir(t);
  const { publicFile } = keyFiles(dir);
  const app = installedApp(dir);
  const copy = join(dir, 'extracted-ezrabot');
  copyFileSync(app.installedExecutable, copy);
  const packaged: SupportInput = { isPackaged: true, platform: 'linux', arch: 'x64', env: {}, packagedKeyFile: publicFile, ...app };
  assert.ok(updateSupport(packaged).enabled, 'the installed binary, through its link');
  assert.deepEqual(updateSupport({ ...packaged, execPath: copy }), { enabled: false, reason: 'not-installed-copy' });
  assert.deepEqual(updateSupport({ ...packaged, installedExecutable: join(dir, 'absent') }), { enabled: false, reason: 'not-installed-copy' },
    'nothing installed: refused, even if neither path resolves');
  assert.deepEqual(updateSupport({ ...packaged, execPath: join(dir, 'absent'), installedExecutable: join(dir, 'absent') }), { enabled: false, reason: 'not-installed-copy' });
});

test('dpkg-deb reads Package, Version and Architecture, and anything else fails', async t => {
  const dir = tempDir(t);
  const file = (name: string, bytes: Buffer) => {
    writeFileSync(join(dir, name), bytes);
    return join(dir, name);
  };
  assert.deepEqual(await debControl('dpkg-deb', file('ok.deb', buildDeb(dir, { version: '0.2.0' }, 16))), { package: 'ezrabot', version: '0.2.0', architecture: 'amd64' });
  assert.deepEqual(await debControl('dpkg-deb', file('old.deb', buildDeb(dir, { version: '0.0.9' }, 16))), { package: 'ezrabot', version: '0.0.9', architecture: 'amd64' });
  await assert.rejects(debControl('dpkg-deb', file('noise.deb', Buffer.from('pas un paquet'))));
  await assert.rejects(debControl(join(dir, 'absent'), file('x.deb', Buffer.alloc(1))), /ENOENT/);
  const fake = (output: string) => script(dir, `fake-${Math.random().toString(16).slice(2)}`, `printf '${output}'`);
  await assert.rejects(debControl(fake('Package: ezrabot\\nVersion: 0.2.0\\n'), '/x.deb'), /dpkg-deb/, 'a missing field');
  await assert.rejects(debControl(fake('Package: ezrabot\\nVersion: 0.2.0\\nVersion: 0.0.9\\nArchitecture: amd64\\n'), '/x.deb'), /dpkg-deb/, 'a repeated field');
  await assert.rejects(debControl(fake('Package: ezrabot\\nVersion: 0.2.0 extra\\nArchitecture: amd64\\n'), '/x.deb'), /dpkg-deb/, 'a field with more than one word');
});

test('only a loopback origin may stand in for GitHub', t => {
  const dir = tempDir(t);
  const { publicFile } = keyFiles(dir);
  const app = installedApp(dir);
  const input = (feed: string): SupportInput => ({ isPackaged: true, platform: 'linux', arch: 'x64', env: { EZRABOT_UPDATE_FEED: feed }, packagedKeyFile: publicFile, ...app });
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

test('the release command only signs the expected Debian package for amd64', t => {
  const dir = tempDir(t);
  const { privateFile, publicFile } = keyFiles(dir);
  const script = join(__dirname, '../../scripts/sign-update.mjs');
  const file = join(dir, 'ezrabot_0.2.0_amd64.deb');
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args, file], { encoding: 'utf8' });
  for (const mismatch of [{ architecture: 'arm64' }, { version: '0.0.9' }, { package: 'other' }]) {
    writeFileSync(file, buildDeb(dir, { version: '0.2.0', ...mismatch }));
    const refused = run('sign', '--key', privateFile);
    assert.notEqual(refused.status, 0, JSON.stringify(mismatch));
    assert.equal(existsSync(file + '.sig'), false);
  }
  writeFileSync(file, buildDeb(dir, { version: '0.2.0' }));
  const signed = run('sign', '--key', privateFile);
  assert.equal(signed.status, 0, signed.stderr);
  const verified = run('verify', '--public', publicFile);
  assert.equal(verified.status, 0, verified.stderr);
});
