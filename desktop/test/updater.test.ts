import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadPublicKey, type Release } from '../src/update-release';
import { createUpdater, updateView, type UpdateLimits, type UpdateState } from '../src/updater';
import { tempDir } from './support';
import { signFile, startFeed } from './update-support';

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const keys = generateKeyPairSync('ed25519');
const publicKey = loadPublicKey(keys.publicKey.export({ type: 'spki', format: 'pem' }).toString());
const FAST: Partial<UpdateLimits> = { requestMs: 2_000, downloadMs: 5_000, stallMs: 300, installerMs: 2_000, pollMs: 10, progressMs: 0 };

/** An updater for 0.1.0 against a loopback feed offering 0.2.0, with a dpkg and an installer that only record. */
async function setup(t: { after(fn: () => void): void }, options: { limits?: Partial<UpdateLimits>; installerFails?: boolean; installs?: boolean } = {}) {
  const bytes = randomBytes(64 * 1024);
  const feed = await startFeed('0.2.0', bytes, signFile(keys.privateKey, '0.2.0', bytes));
  const dir = join(tempDir(t), 'updates');
  const states: UpdateState[] = [];
  const events: Record<string, unknown>[] = [];
  const opened: string[] = [];
  const restarts: Release[] = [];
  const system = { installed: '0.1.0' as string | null };
  const updater = createUpdater({
    currentVersion: '0.1.0',
    publicKey,
    feed: { api: feed.origin, downloads: feed.origin },
    fetch: (url, init) => fetch(url, init),
    dir,
    installedVersion: async () => system.installed,
    async openInstaller(file) {
      opened.push(file);
      if (options.installerFails) throw new Error('no handler');
      // Ubuntu's installer finishes a moment later, once the person typed the password.
      if (options.installs !== false) setTimeout(() => { system.installed = '0.2.0'; }, 30);
    },
    async restart(release) { restarts.push(release); },
    onState: state => states.push(state),
    log: event => events.push(event),
    limits: { ...FAST, ...options.limits },
  });
  t.after(() => {
    updater.dispose();
    void feed.close();
  });
  const settle = async (kinds: UpdateState['kind'][], ms = 4_000) => {
    const deadline = Date.now() + ms;
    while (!kinds.includes(updater.state().kind)) {
      if (Date.now() > deadline) throw new Error(`still ${updater.state().kind}: ${JSON.stringify(states.map(s => s.kind))}`);
      await sleep(5);
    }
    return updater.state();
  };
  return { updater, feed, dir, bytes, states, events, opened, restarts, system, settle };
}

const kinds = (states: UpdateState[]) => states.map(state => state.kind).filter((kind, i, all) => kind !== all[i - 1]);

test('a check shows a newer release, and nothing when there is none or the network fails', async t => {
  const { updater, feed, events } = await setup(t);
  await updater.check();
  assert.equal(updater.state().kind, 'available');
  feed.releases = [];
  await updater.check();
  assert.equal(updater.state().kind, 'hidden', 'a release withdrawn from GitHub hides the button again');
  await feed.close();
  await updater.check();
  assert.equal(updater.state().kind, 'hidden');
  assert.ok(events.some(event => event.event === 'update-check-failed'), 'a failed background check is only logged');
});

test('one click downloads, verifies, opens the installer once, then offers the restart', async t => {
  const { updater, feed, dir, bytes, states, opened, restarts, settle } = await setup(t);
  await updater.check();
  updater.act('install');
  updater.act('install');
  await settle(['restart']);
  updater.act('install');
  assert.deepEqual(kinds(states), ['available', 'downloading', 'verifying', 'installer', 'restart']);
  assert.equal(feed.downloads, 1, 'a double click downloads once');
  assert.deepEqual(opened, [join(dir, 'ezrabot_0.2.0_amd64.deb')], 'a double click opens one installer');
  assert.deepEqual(readFileSync(opened[0]!), bytes);
  assert.equal(statSync(opened[0]!).mode & 0o777, 0o400, 'the verified file is read-only');
  assert.equal(statSync(dir).mode & 0o777, 0o700, 'the download folder is private');
  assert.deepEqual(readdirSync(dir), ['ezrabot_0.2.0_amd64.deb']);
  const progress = states.filter(state => state.kind === 'downloading').map(state => state.kind === 'downloading' ? state.received : 0);
  assert.ok(progress.length >= 2 && progress.at(-1) === bytes.length, `progress reaches the signed size (${progress.join(', ')})`);

  updater.act('restart');
  updater.act('restart');
  await sleep(50);
  assert.equal(restarts.length, 1, 'the restart is asked once');
  assert.equal(restarts[0]!.version, '0.2.0');
});

test('an altered or wrongly sized package is refused before any installer, and a retry can succeed', async t => {
  for (const mode of ['tamper', 'short'] as const) {
    const { updater, feed, dir, opened, settle } = await setup(t);
    feed.mode = mode;
    await updater.check();
    updater.act('install');
    const failed = await settle(['error']);
    assert.match(failed.kind === 'error' ? failed.message : '', /refusé/, mode);
    assert.deepEqual(opened, [], `${mode}: no installer`);
    assert.ok(!existsSync(join(dir, 'ezrabot_0.2.0_amd64.deb')), `${mode}: the refused file is gone`);
    feed.mode = 'ok';
    updater.act('install');
    await settle(['restart']);
    assert.equal(opened.length, 1, `${mode}: the retry installs`);
  }
});

test('a bad or foreign signature stops the update before the package is downloaded', async t => {
  const other = generateKeyPairSync('ed25519');
  const { updater, feed, bytes, opened, settle } = await setup(t);
  for (const signature of [signFile(other.privateKey, '0.2.0', bytes), signFile(keys.privateKey, '0.1.9', bytes), 'pas du JSON']) {
    feed.signature = signature;
    await updater.check();
    updater.act('install');
    await settle(['error']);
  }
  assert.equal(feed.downloads, 0);
  assert.deepEqual(opened, []);
});

test('a network cut, a stalled mirror or a missing file leaves an error to retry', async t => {
  for (const mode of ['reset', 'stall', 'missing'] as const) {
    const { updater, feed, opened, settle } = await setup(t);
    feed.mode = mode;
    await updater.check();
    updater.act('install');
    const view = updateView(await settle(['error']), '0.1.0');
    assert.ok(view.visible && view.kind === 'error' && /0\.1\.0 reste utilisable/.test(view.detail), mode);
    feed.mode = 'ok';
    updater.act('install');
    await settle(['restart']);
    assert.equal(opened.length, 1, mode);
  }
});

test('cancel stops a download or the wait for the installer and goes back to the button', async t => {
  const { updater, feed, opened, settle, events } = await setup(t, { installs: false });
  feed.mode = 'slow';
  await updater.check();
  updater.act('install');
  await settle(['downloading']);
  await sleep(100);
  updater.act('cancel');
  await settle(['available']);
  assert.ok(events.some(event => event.event === 'update-cancelled' && event.during === 'downloading'));
  assert.deepEqual(opened, []);

  feed.mode = 'ok';
  updater.act('install');
  await settle(['installer']);
  updater.act('cancel');
  await settle(['available']);
  assert.ok(events.some(event => event.event === 'update-cancelled' && event.during === 'installer'));
});

test('an installer that does not open, a refused password or a closed installer ends in an error to retry', async t => {
  const failing = await setup(t, { installerFails: true });
  await failing.updater.check();
  failing.updater.act('install');
  const error = await failing.settle(['error']);
  assert.match(error.kind === 'error' ? error.message : '', /ne s’est pas ouvert/);

  const refused = await setup(t, { installs: false, limits: { installerMs: 100 } });
  await refused.updater.check();
  refused.updater.act('install');
  const timeout = await refused.settle(['error']);
  assert.match(timeout.kind === 'error' ? timeout.message : '', /n’a pas été confirmée/);
  assert.equal(refused.system.installed, '0.1.0', 'the installed version did not move');
});

test('the restart is offered only while dpkg reports the new version', async t => {
  const { updater, system, restarts, settle } = await setup(t);
  system.installed = '0.2.0';
  await updater.check();
  assert.equal(updater.state().kind, 'restart', 'installed outside the app: the button offers the restart directly');
  system.installed = '0.1.0';
  updater.act('restart');
  await settle(['error']);
  assert.deepEqual(restarts, []);
});

test('an action outside its state is ignored and logged', async t => {
  const { updater, events, feed } = await setup(t);
  updater.act('install');
  updater.act('restart');
  updater.act('cancel');
  assert.equal(updater.state().kind, 'hidden');
  assert.equal(feed.downloads, 0);
  assert.equal(events.filter(event => event.event === 'update-action-ignored').length, 3);
});

test('the view names the target version and says what each step does', () => {
  const release: Release = { version: '0.2.0', tag: 'v0.2.0', packageName: 'ezrabot_0.2.0_amd64.deb', signatureName: 'ezrabot_0.2.0_amd64.deb.sig' };
  assert.deepEqual(updateView({ kind: 'hidden' }, '0.1.0'), { visible: false });
  const available = updateView({ kind: 'available', release }, '0.1.0');
  assert.ok(available.visible && available.label === 'Mettre à jour' && available.action === 'install' && /0\.2\.0/.test(available.detail));
  const downloading = updateView({ kind: 'downloading', release, received: 333, total: 1000 }, '0.1.0');
  assert.ok(downloading.visible && downloading.progress === 33 && downloading.cancel && downloading.action === null && downloading.label === 'Mise à jour 33 %');
  const verifying = updateView({ kind: 'verifying', release }, '0.1.0');
  assert.ok(verifying.visible && !verifying.cancel && verifying.action === null);
  const installer = updateView({ kind: 'installer', release }, '0.1.0');
  assert.ok(installer.visible && installer.cancel && /Ubuntu/.test(installer.detail));
  const restart = updateView({ kind: 'restart', release }, '0.1.0');
  assert.ok(restart.visible && restart.action === 'restart' && restart.label === 'Redémarrer');
  const error = updateView({ kind: 'error', release, message: 'Réseau absent.' }, '0.1.0');
  assert.ok(error.visible && error.action === 'install' && error.label === 'Réessayer');
});
