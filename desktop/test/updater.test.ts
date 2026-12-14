import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadPublicKey, type Release } from '../src/update-release';
import { debControl } from '../src/update-system';
import { createUpdater, updateView, type UpdateLimits, type UpdateState } from '../src/updater';
import { tempDir } from './support';
import { buildDeb, signFile, startFeed } from './update-support';

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const keys = generateKeyPairSync('ed25519');
const publicKey = loadPublicKey(keys.publicKey.export({ type: 'spki', format: 'pem' }).toString());
const FAST: Partial<UpdateLimits> = { requestMs: 2_000, downloadMs: 5_000, stallMs: 300, installerMs: 2_000, pollMs: 10, progressMs: 0 };

type Options = {
  limits?: Partial<UpdateLimits>;
  installerFails?: boolean;
  installs?: boolean;
  /** The package served and signed as 0.2.0; a real ezrabot 0.2.0 amd64 .deb by default. */
  bytes?(dir: string): Buffer;
  onState?(state: UpdateState, updater: ReturnType<typeof createUpdater>): void;
};

/**
 * An updater for 0.1.0 against a loopback feed offering 0.2.0. dpkg-deb is the real one; dpkg-query and
 * the installer only record.
 */
async function setup(t: { after(fn: () => void): void }, options: Options = {}) {
  const work = tempDir(t);
  const bytes = options.bytes?.(work) ?? buildDeb(work, { version: '0.2.0' });
  const feed = await startFeed('0.2.0', bytes, signFile(keys.privateKey, '0.2.0', bytes));
  const dir = join(work, 'updates');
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
    inspectPackage: file => debControl('dpkg-deb', file),
    async openInstaller(file) {
      opened.push(file);
      if (options.installerFails) throw new Error('no handler');
      // Ubuntu's installer finishes a moment later, once the person typed the password.
      if (options.installs !== false) setTimeout(() => { system.installed = '0.2.0'; }, 30);
    },
    async restart(release) { restarts.push(release); },
    onState: state => {
      states.push(state);
      options.onState?.(state, updater);
    },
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
  assert.equal(opened.length, 1, 'a double click opens one installer');
  assert.equal(basename(opened[0]!), 'ezrabot_0.2.0_amd64.deb');
  assert.equal(dirname(dirname(opened[0]!)), dir);
  assert.deepEqual(readFileSync(opened[0]!), bytes);
  assert.equal(statSync(opened[0]!).mode & 0o777, 0o400, 'the verified file is read-only');
  assert.equal(statSync(dir).mode & 0o777, 0o700, 'the download folder is private');
  assert.equal(statSync(dirname(opened[0]!)).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dirname(opened[0]!)), ['ezrabot_0.2.0_amd64.deb']);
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
    assert.deepEqual(readdirSync(dir), [], `${mode}: the refused file is gone`);
    feed.mode = 'ok';
    updater.act('install');
    await settle(['restart']);
    assert.equal(opened.length, 1, `${mode}: the retry installs`);
  }
});

test('a signed package that is not EzraBot 0.2.0 for amd64 is refused before the installer', async t => {
  const controls = [
    { version: '0.0.9' },
    { version: '1:0.2.0' },
    { version: '0.2.0', package: 'autre' },
    { version: '0.2.0', architecture: 'arm64' },
  ];
  for (const control of controls) {
    const { updater, dir, opened, settle } = await setup(t, { bytes: work => buildDeb(work, control) });
    await updater.check();
    updater.act('install');
    const failed = await settle(['error']);
    assert.match(failed.kind === 'error' ? failed.message : '', /n’est pas EzraBot 0\.2\.0 pour amd64/, JSON.stringify(control));
    assert.deepEqual(opened, [], JSON.stringify(control));
    assert.deepEqual(readdirSync(dir), [], 'the refused file is gone');
  }
  const unreadable = await setup(t, { bytes: () => randomBytes(4096) });
  await unreadable.updater.check();
  unreadable.updater.act('install');
  await unreadable.settle(['error']);
  assert.deepEqual(unreadable.opened, [], 'a file dpkg-deb cannot read is refused');
  assert.ok(unreadable.events.some(event => event.event === 'update-control-unreadable'));
});

test('a bad or foreign signature stops the update before the package is downloaded', async t => {
  const other = generateKeyPairSync('ed25519');
  const { updater, feed, bytes, opened, settle } = await setup(t);
  const valid = feed.signature;
  for (const signature of [signFile(other.privateKey, '0.2.0', bytes), signFile(keys.privateKey, '0.1.9', bytes), 'pas du JSON']) {
    feed.signature = signature;
    await updater.check();
    assert.equal(updater.state().kind, 'hidden', 'an unauthenticated offer stays hidden');
  }
  feed.signature = valid;
  await updater.check();
  assert.equal(updater.state().kind, 'available');
  feed.signature = 'signature replaced after the check';
  updater.act('install');
  await settle(['error']);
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

test('cancel stops a download, even one that just completed, and goes back to the button', async t => {
  const { updater, feed, dir, opened, settle, events } = await setup(t, { installs: false });
  feed.mode = 'slow';
  await updater.check();
  updater.act('install');
  await settle(['downloading']);
  await sleep(100);
  updater.act('cancel');
  await settle(['available']);
  assert.ok(events.some(event => event.event === 'update-cancelled' && event.during === 'downloading'));
  assert.deepEqual(opened, []);
  assert.deepEqual(readdirSync(dir), [], 'the partial download is gone');

  // The click lands with the last chunk, before the hash is checked.
  const late = await setup(t, {
    onState: (state, updater) => {
      if (state.kind === 'downloading' && state.total > 0 && state.received === state.total) updater.act('cancel');
    },
  });
  await late.updater.check();
  late.updater.act('install');
  await late.settle(['available']);
  assert.deepEqual(late.opened, [], 'no installer after a cancel');
});

test('once the installer has the file, Annuler is gone and a second click opens nothing', async t => {
  const { updater, opened, settle, events } = await setup(t, { installs: false, limits: { installerMs: 300 } });
  await updater.check();
  updater.act('install');
  const waiting = await settle(['installer']);
  const view = updateView(waiting, '0.1.0');
  assert.ok(view.visible && !view.cancel && view.action === null);
  updater.act('cancel');
  updater.act('install');
  assert.equal(updater.state().kind, 'installer', 'Ubuntu’s window cannot be closed from here: no false cancel');
  assert.equal(events.filter(event => event.event === 'update-action-ignored').length, 2);
  await settle(['error']);
  assert.equal(opened.length, 1, 'no duplicate handoff while waiting');
});

test('each try downloads to a new folder: the file an installer has stays in place', async t => {
  const { updater, opened, settle, system } = await setup(t, { installs: false, limits: { installerMs: 100 } });
  await updater.check();
  updater.act('install');
  await settle(['error']);
  updater.act('install');
  await settle(['installer']);
  assert.equal(opened.length, 2);
  assert.notEqual(opened[0], opened[1]);
  assert.ok(existsSync(opened[0]!), 'the first file is still there for the first installer');
  // The person finishes the first installer after the timeout: the next try sees it and opens nothing.
  system.installed = '0.2.0';
  await settle(['restart']);
  assert.equal(opened.length, 2);
});

test('the installed version is asked again before each handoff: no downgrade, no guess', async t => {
  const { updater, system, opened, settle } = await setup(t, { installs: false, limits: { installerMs: 100 } });
  await updater.check();
  system.installed = '0.3.0';
  updater.act('install');
  const newer = await settle(['hidden', 'error']);
  assert.equal(newer.kind, 'hidden', 'do not offer a retry of an obsolete version');
  assert.deepEqual(opened, []);
  system.installed = '0.1.0';
  await updater.check();
  assert.equal(updater.state().kind, 'available', 'background checks resume');

  const fresh = await setup(t);
  fresh.system.installed = '0.3.0';
  await fresh.updater.check();
  assert.equal(fresh.updater.state().kind, 'hidden', 'a newer version on disk hides an older release');

  system.installed = null;
  updater.act('install');
  const unknown = await settle(['error']);
  assert.match(unknown.kind === 'error' ? unknown.message : '', /ne lit pas sa version installée/);

  system.installed = '0.1.0';
  updater.act('install');
  await settle(['error']);
  assert.equal(opened.length, 1, 'the timed-out handoff is the only one');
  system.installed = '0.2.0';
  updater.act('install');
  await settle(['restart']);
  assert.equal(opened.length, 1, 'a retry after the install completed elsewhere opens nothing');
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
  assert.ok(installer.visible && !installer.cancel && /Ubuntu/.test(installer.detail));
  const restart = updateView({ kind: 'restart', release }, '0.1.0');
  assert.ok(restart.visible && restart.action === 'restart' && restart.label === 'Redémarrer');
  const error = updateView({ kind: 'error', release, message: 'Réseau absent.' }, '0.1.0');
  assert.ok(error.visible && error.action === 'install' && error.label === 'Réessayer');
});
