import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { compareVersions, loadPublicKey, parseVersion, selectRelease, UpdateRefused, verifySignature, type Release } from '../src/update-release';
import { signFile } from './update-support';

const asset = (name: string, state = 'uploaded') => ({ name, state });
const stable = (version: string, extra: Record<string, unknown> = {}) => ({
  tag_name: `v${version}`, draft: false, prerelease: false,
  assets: [asset(`ezrabot_${version}_amd64.deb`), asset(`ezrabot_${version}_amd64.deb.sig`)], ...extra,
});

test('versions are stable X.Y.Z only and compare by number', () => {
  assert.deepEqual(parseVersion('0.2.0'), [0, 2, 0]);
  for (const text of ['v0.2.0', '0.2', '0.2.0-rc.1', '0.2.0+build', '01.2.3', '0.2.0 ', '', '1.2.3.4']) assert.equal(parseVersion(text), null, text);
  assert.ok(compareVersions(parseVersion('0.10.0')!, parseVersion('0.9.9')!) > 0, '0.10.0 is newer than 0.9.9');
  assert.equal(compareVersions(parseVersion('1.2.3')!, parseVersion('1.2.3')!), 0);
});

test('only a published stable vX.Y.Z above the installed version, with package and signature, is an update', () => {
  const releases = [
    // GitHub lists the newest first: a proof archive published after the real release comes before it.
    { tag_name: 'preuves-300', draft: false, prerelease: false, assets: [asset('avant.png'), asset('ezrabot_9.0.0_amd64.deb'), asset('ezrabot_9.0.0_amd64.deb.sig')] },
    { tag_name: 'evidence-207', draft: true, prerelease: false, assets: [asset('capture.png')] },
    stable('0.8.0', { draft: true }),
    stable('0.7.0', { prerelease: true }),
    { tag_name: 'v0.6.0-rc.1', draft: false, prerelease: false, assets: [asset('ezrabot_0.6.0-rc.1_amd64.deb'), asset('ezrabot_0.6.0-rc.1_amd64.deb.sig')] },
    { tag_name: 'v0.5.0', draft: false, prerelease: false, assets: [asset('ezrabot_0.5.0_arm64.deb'), asset('ezrabot_0.5.0_arm64.deb.sig')] },
    { tag_name: 'v0.4.0', draft: false, prerelease: false, assets: [asset('ezrabot_0.4.0_amd64.deb')] },
    stable('0.3.1', { assets: [asset('ezrabot_0.3.1_amd64.deb'), asset('ezrabot_0.3.1_amd64.deb.sig', 'starter')] }),
    { tag_name: '0.3.0', draft: false, prerelease: false, assets: [asset('ezrabot_0.3.0_amd64.deb'), asset('ezrabot_0.3.0_amd64.deb.sig')] },
    stable('0.2.0'),
    stable('0.2.1'),
    stable('0.1.0'),
    stable('0.0.9'),
    null, 'junk', { tag_name: 7 },
  ];
  assert.deepEqual(selectRelease(releases, '0.1.0'), {
    version: '0.2.1', tag: 'v0.2.1', packageName: 'ezrabot_0.2.1_amd64.deb', signatureName: 'ezrabot_0.2.1_amd64.deb.sig',
  });
  assert.equal(selectRelease(releases, '0.2.1'), null, 'the same version is no update');
  assert.equal(selectRelease([stable('0.0.9')], '0.1.0'), null, 'an older version is no update');
  assert.equal(selectRelease([stable('0.2.0')], 'inconnue'), null, 'an unreadable installed version offers nothing');
  assert.equal(selectRelease({ message: 'API rate limit exceeded' }, '0.1.0'), null);
});

const release: Release = { version: '0.2.0', tag: 'v0.2.0', packageName: 'ezrabot_0.2.0_amd64.deb', signatureName: 'ezrabot_0.2.0_amd64.deb.sig' };

test('the signature binds version, file name, size and SHA-256 to the pinned key', () => {
  const keys = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519');
  const publicKey = loadPublicKey(keys.publicKey.export({ type: 'spki', format: 'pem' }).toString());
  const bytes = Buffer.from('paquet synthétique');
  const good = signFile(keys.privateKey, '0.2.0', bytes);
  assert.deepEqual(verifySignature(good, release, publicKey), {
    version: '0.2.0', file: 'ezrabot_0.2.0_amd64.deb', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  });

  const edited = JSON.stringify({ ...JSON.parse(good), size: bytes.length + 1 });
  assert.throws(() => verifySignature(edited, release, publicKey), /n’est pas valide/, 'a changed field breaks the signature');
  assert.throws(() => verifySignature(signFile(other.privateKey, '0.2.0', bytes), release, publicKey), /n’est pas valide/, 'another key is refused');
  assert.throws(() => verifySignature(signFile(keys.privateKey, '0.1.5', bytes), release, publicKey), /ne correspond pas/,
    'a genuine signature of another version cannot be replayed for this one');
  for (const text of ['', '{', '[]', JSON.stringify({ ...JSON.parse(good), format: 'autre' }), JSON.stringify({ ...JSON.parse(good), size: 2 ** 40 })]) {
    assert.throws(() => verifySignature(text, release, publicKey), UpdateRefused, text);
  }
  assert.throws(() => loadPublicKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' }).toString()), /Ed25519/);
});
