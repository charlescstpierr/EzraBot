import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { BackendError, census, countActiveWork, MARKER } from '../src/backend';
import { serverEnvironment, shouldWarnMissingEngines } from '../src/env';
import { createSecretVault, vaultPath, type SecretVault } from '../src/secret-vault';
import { fakeSafeStorage, freePort, http, launch, tempDir } from './support';

/** Kills whatever a failed test left with the marker of `dir`. */
function killLeftovers(t: { after(fn: () => void): void }, dir: string): void {
  t.after(() => {
    for (const pid of census(dir)) {
      try { process.kill(pid, 'SIGKILL'); } catch { continue; }
    }
  });
}

async function until(condition: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
}

async function csrf(port: number): Promise<string> {
  const page = await http(port, '/');
  const token = /name="mino-csrf" content="([0-9a-f]{64})"/.exec(page.body)?.[1];
  assert.ok(token, 'the page carries its CSRF token');
  return token;
}

test('the real server starts under Electron Node, keeps its Host and Origin checks, and leaves no process behind', async t => {
  const dir = tempDir(t);
  const port = await freePort();
  const backend = await launch(dir, port);
  assert.equal(backend.url, `http://127.0.0.1:${port}`);
  assert.deepEqual(census(dir).includes(backend.pid), true);

  assert.equal((await http(port, '/')).status, 200);
  assert.equal((await http(port, '/', { headers: { host: 'evil.example' } })).status, 421);
  const foreign = await http(port, '/api/commands', {
    method: 'POST', body: '{}',
    headers: { origin: 'http://evil.example', 'content-type': 'application/json', 'x-mino-csrf': await csrf(port) },
  });
  assert.equal(foreign.status, 403);
  assert.equal(await backend.activeWork(), 0);

  assert.equal(await backend.stop(), true, 'the server announced "stopped"');
  assert.throws(() => process.kill(backend.pid, 0), /ESRCH/);
  assert.deepEqual(census(dir), []);
});

test('active work counts chats, documents and live missions; an unanswered or malformed reply is unknown, not zero', () => {
  const missions = [{ status: 'running' }, { status: 'queued' }, { status: 'done' }, { status: 'failed' }];
  assert.equal(countActiveWork({ activeWorkIds: ['a'] }, { missions }), 3);
  assert.equal(countActiveWork({ activeWorkIds: [] }, { missions: [] }), 0);
  assert.equal(countActiveWork(null, { missions: [] }), null, 'diagnostics did not answer');
  assert.equal(countActiveWork({ activeWorkIds: [] }, null), null, 'the missions view did not answer');
  assert.equal(countActiveWork({ error: 'x' }, { missions: 'x' }), null);
});

test('a synthetic conversation survives a stop and a restart', async t => {
  const dir = tempDir(t);
  const port = await freePort();
  const text = 'Message synthétique de persistance';
  const first = await launch(dir, port);
  const view = JSON.parse((await http(port, '/api/view')).body) as { activeBotId: string };
  const sent = await http(port, '/api/commands', {
    method: 'POST',
    headers: { origin: first.url, 'content-type': 'application/json', 'x-mino-csrf': await csrf(port) },
    body: JSON.stringify({ type: 'message.say', requestId: 'desktop-persist-1', botId: view.activeBotId, text, attachments: [] }),
  });
  assert.equal(sent.status, 200, sent.body);
  await first.stop();

  const second = await launch(dir, port);
  t.after(() => second.stop());
  const again = JSON.parse((await http(port, '/api/view')).body) as { messages: { text: string }[] };
  assert.ok(again.messages.some(message => message.text === text));
});

test('an occupied port gives a readable French error and starts nothing', async t => {
  const dir = tempDir(t);
  const port = await freePort();
  const holder: Server = createServer();
  await new Promise<void>(done => holder.listen(port, '127.0.0.1', done));
  t.after(() => holder.close());
  await assert.rejects(launch(dir, port), (error: unknown) => {
    assert.ok(error instanceof BackendError);
    assert.equal(error.code, 'port_busy');
    assert.match(error.message, new RegExp(`Le port ${port} est déjà utilisé`));
    return true;
  });
  assert.deepEqual(census(dir), []);
});

test('a server that crashes at start is reported with its error output', async t => {
  const dir = tempDir(t);
  const entry = join(dir, 'crash.mjs');
  writeFileSync(entry, "process.stderr.write('panne synthétique\\n'); process.exit(3);\n");
  await assert.rejects(launch(dir, await freePort(), { serverEntry: entry }), (error: unknown) => {
    assert.ok(error instanceof BackendError);
    assert.equal(error.code, 'crashed');
    assert.match(error.message, /code 3/);
    assert.match(error.detail, /panne synthétique/);
    return true;
  });
});

test('a missing server and a silent server are both reported, and the silent one is killed', async t => {
  const dir = tempDir(t);
  await assert.rejects(launch(dir, await freePort(), { serverEntry: join(dir, 'absent.js') }), { code: 'missing_server' });

  const entry = join(dir, 'silent.mjs');
  writeFileSync(entry, "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\n");
  await assert.rejects(launch(dir, await freePort(), { serverEntry: entry, readyTimeoutMs: 500, stopTimeoutMs: 500 }), { code: 'timeout' });
  assert.deepEqual(census(dir), []);
});

test('a server left by a desktop process that died is stopped before the next start', async t => {
  const dir = tempDir(t);
  const port = await freePort();
  const orphan = await launch(dir, port);
  const next = await launch(dir, port);
  t.after(() => next.stop());
  assert.equal(await orphan.exited, 0, 'the orphan shut down on SIGTERM');
  assert.deepEqual(census(dir), [next.pid]);
});

test('the server stops itself when the desktop process is killed with SIGKILL', async t => {
  const dir = tempDir(t);
  const port = await freePort();
  const host = spawn(process.execPath, [join(__dirname, 'host.js'), dir, String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
  const line = await new Promise<string>(done => createInterface({ input: host.stdout! }).once('line', done));
  const { pid } = JSON.parse(line) as { pid: number };
  assert.deepEqual(census(dir), [pid]);
  host.kill('SIGKILL');
  const deadline = Date.now() + 20_000;
  while (census(dir).length > 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(census(dir), []);
});

test('an engine in its own process group is stopped when its server dies by SIGKILL', async t => {
  const dir = tempDir(t);
  killLeftovers(t, dir);
  const entry = join(dir, 'engine-server.cjs');
  writeFileSync(entry, [
    "require('node:child_process').spawn('sleep', ['600'], { detached: true, stdio: 'ignore' }).unref();",
    "process.stdout.write(JSON.stringify({ event: 'ready', url: 'http://127.0.0.1:' + process.env.MINO_PORT }) + '\\n');",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  const backend = await launch(dir, await freePort(), { serverEntry: entry });
  await until(() => census(dir).length === 2, 5000);
  const engine = census(dir).find(pid => pid !== backend.pid);
  assert.ok(engine, 'the engine runs with the marker, outside the server group');

  process.kill(backend.pid, 'SIGKILL');
  await backend.exited;
  assert.deepEqual(census(dir), [], 'no engine outlives the crashed server');
});

test('a running mission counts as active work, so closing the window asks first', async t => {
  const dir = tempDir(t);
  const project = tempDir(t, 'ezrabot-desktop-project-');
  killLeftovers(t, dir);
  const codex = join(dir, 'codex');
  writeFileSync(codex, '#!/bin/sh\nexec sleep 600\n');
  chmodSync(codex, 0o755);
  const port = await freePort();
  const backend = await launch(dir, port, {
    env: serverEnvironment({ HOME: dir, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, { dataDir: dir, port, engines: { codex, claude: null }, searchPath: ['/usr/bin', '/bin'] }),
    stopTimeoutMs: 5000,
  });
  const token = await csrf(port);
  const command = (body: object) => http(port, '/api/agents/commands', {
    method: 'POST', body: JSON.stringify(body),
    headers: { origin: backend.url, 'content-type': 'application/json', 'x-mino-csrf': token },
  });
  const added = await command({ type: 'project.add', requestId: 'desktop-project-1', path: project });
  assert.equal(added.status, 200, added.body);
  const projectId = (JSON.parse(added.body) as { id: string }).id;
  const created = await command({ type: 'mission.create', requestId: 'desktop-mission-1', projectId, goal: 'Mission synthétique', model: null, effort: null });
  assert.equal(created.status, 200, created.body);

  const view = JSON.parse((await http(port, '/api/agents/view')).body) as { missions: { status: string }[] };
  assert.ok(view.missions.some(mission => mission.status === 'running' || mission.status === 'queued'), JSON.stringify(view.missions));
  const diagnostics = JSON.parse((await http(port, '/api/diagnostics')).body) as { activeWorkIds: string[] };
  assert.deepEqual(diagnostics.activeWorkIds, [], 'diagnostics alone does not see the mission');
  assert.equal(await backend.activeWork(), 1);

  await backend.stop();
  assert.deepEqual(census(dir), []);
});

test('a data folder with accents still finds and stops a leftover engine', async t => {
  const dir = tempDir(t, 'ezrabot-données-éèê-');
  killLeftovers(t, dir);
  const engine = spawn('sleep', ['600'], { env: { ...process.env, [MARKER]: dir }, detached: true, stdio: 'ignore' });
  engine.unref();
  const pid = engine.pid!;
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } });
  await until(() => census(dir).includes(pid), 3000);
  assert.deepEqual(census(dir), [pid], 'the census reads the UTF-8 marker');

  const backend = await launch(dir, await freePort());
  assert.deepEqual(census(dir), [backend.pid], 'the start stopped the leftover engine');
  await backend.stop();
  assert.deepEqual(census(dir), []);
});

test('the backend IPC keeps the Honcho key in its own slot: save, load and remove round-trip', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  const vault = createSecretVault(root, fakeSafeStorage());
  const HONCHO = 'hch-test-backend-0123456789';
  const out = join(serverDir, 'honcho-replies.json');
  const entry = join(serverDir, 'honcho-probe.cjs');
  writeFileSync(entry, `
const { writeFileSync } = require('node:fs');
let n = 0;
const ask = message => new Promise(done => {
  const id = 'honcho-' + (++n);
  const on = reply => { if (reply && reply.id === id) { process.off('message', on); done(reply); } };
  process.on('message', on);
  process.send({ ...message, id });
});
(async () => {
  const replies = [];
  replies.push(await ask({ type: 'vault:save', slot: 'honcho', key: ${JSON.stringify(HONCHO)} }));
  replies.push(await ask({ type: 'vault:load', slot: 'honcho' }));
  replies.push(await ask({ type: 'vault:load' }));
  replies.push(await ask({ type: 'vault:remove', slot: 'honcho' }));
  replies.push(await ask({ type: 'vault:load', slot: 'honcho' }));
  writeFileSync(${JSON.stringify(out)}, JSON.stringify(replies.map(({ id, ...rest }) => rest)));
  process.stdout.write(JSON.stringify({ event: 'ready', url: 'http://127.0.0.1:' + process.env.MINO_PORT }) + '\\n');
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
})();
`);
  const backend = await launch(serverDir, await freePort(), { vault: Promise.resolve(vault), serverEntry: entry });
  t.after(() => backend.stop());
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), [
    { type: 'vault:ack', ok: true, source: 'vault' },
    { type: 'vault:loaded', persistent: true, key: HONCHO },
    { type: 'vault:loaded', persistent: true, key: null },
    { type: 'vault:ack', ok: true },
    { type: 'vault:loaded', persistent: true, key: null },
  ]);
  assert.equal(vault.read('honcho'), null);
  assert.equal(vault.read(), null, 'the Composio slot was never touched');
});

test('a key file the keyring cannot open restores no provider, so the missing-engine notice still shows', async t => {
  const none = { codex: null, claude: null };
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  writeFileSync(vaultPath(root, 'openai'), randomBytes(64), { mode: 0o600 });
  writeFileSync(join(serverDir, 'providers.json'), '{ "local": "pas un réglage" }', { mode: 0o600 });
  const port = await freePort();
  const broken = await launch(serverDir, port, { vault: Promise.resolve(createSecretVault(root, fakeSafeStorage())) });
  assert.equal(shouldWarnMissingEngines(none, await broken.diagnostics()), true, 'an unreadable key and invalid settings count as nothing');
  await broken.stop();

  const locked = createSecretVault(root, fakeSafeStorage({ available: false }));
  const stillLocked = await launch(serverDir, port, { vault: Promise.resolve(locked) });
  assert.equal(shouldWarnMissingEngines(none, await stillLocked.diagnostics()), true, 'a locked keyring restores nothing');
  await stillLocked.stop();

  const vault = createSecretVault(root, fakeSafeStorage());
  vault.save('sk-test-openai-restored-0123456789', 'openai');
  const restored = await launch(serverDir, port, { vault: Promise.resolve(vault) });
  t.after(() => restored.stop());
  assert.equal(shouldWarnMissingEngines(none, await restored.diagnostics()), false, 'a restored provider answers without Codex or Claude');
});

test('vault requests sent before the keyring is ready wait for it, keep their order, and then succeed', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  const KEY = 'sk-test-early-vault-0123456789';
  const asked = join(serverDir, 'asked');
  const out = join(serverDir, 'early-replies.json');
  const entry = join(serverDir, 'early-probe.cjs');
  writeFileSync(entry, `
const { writeFileSync } = require('node:fs');
const replies = {};
process.on('message', reply => {
  replies[reply.id] = reply;
  if (Object.keys(replies).length < 2) return;
  writeFileSync(${JSON.stringify(out)}, JSON.stringify([replies.save, replies.load].map(({ id, ...rest }) => rest)));
  process.stdout.write(JSON.stringify({ event: 'ready', url: 'http://127.0.0.1:' + process.env.MINO_PORT }) + '\\n');
});
process.send({ type: 'vault:save', id: 'save', slot: 'openai', key: ${JSON.stringify(KEY)} });
process.send({ type: 'vault:load', id: 'load', slot: 'openai' });
writeFileSync(${JSON.stringify(asked)}, '');
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`);
  let calls = 0;
  const storage = fakeSafeStorage();
  const counted = { ...storage, isEncryptionAvailable: () => { calls++; return storage.isEncryptionAvailable(); } };
  let ready!: () => void;
  const vault = new Promise<SecretVault>(done => { ready = () => done(createSecretVault(root, counted)); });
  const starting = launch(serverDir, await freePort(), { vault, serverEntry: entry });

  await until(() => existsSync(asked), 10_000);
  await new Promise(r => setTimeout(r, 200));
  assert.equal(calls, 0, 'the keyring is not touched before it is ready');
  assert.equal(existsSync(out), false, 'no reply before the keyring is ready');
  ready();
  const backend = await starting;
  t.after(() => backend.stop());
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), [
    { type: 'vault:ack', ok: true, source: 'vault' },
    { type: 'vault:loaded', persistent: true, key: KEY },
  ]);
});

test('the server compiles through the private cache, and its engines do not inherit the setting', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  const cache = join(root, 'compile-cache');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  mkdirSync(cache, { mode: 0o700 });
  const out = join(serverDir, 'cache.json');
  const entry = join(serverDir, 'cache-probe.cjs');
  writeFileSync(entry, `
const { execFileSync } = require('node:child_process');
const engine = execFileSync('/bin/sh', ['-c', 'printf %s "$NODE_COMPILE_CACHE"'], { encoding: 'utf8' });
require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ dir: require('node:module').getCompileCacheDir(), engine }));
process.stdout.write(JSON.stringify({ event: 'ready', url: 'http://127.0.0.1:' + process.env.MINO_PORT }) + '\\n');
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`);
  const port = await freePort();
  const session = { HOME: root, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
  const backend = await launch(serverDir, port, {
    serverEntry: entry,
    env: serverEnvironment(session, { dataDir: serverDir, port, engines: { codex: null, claude: null }, searchPath: ['/usr/bin', '/bin'], compileCache: cache }),
  });
  await backend.stop();
  const seen = JSON.parse(readFileSync(out, 'utf8')) as { dir: string; engine: string };
  assert.ok(seen.dir.startsWith(`${cache}/`), seen.dir);
  assert.equal(seen.engine, '', 'an engine started by the server sees no NODE_COMPILE_CACHE');
});

test('a vault that resolves past the IPC grace window restarts the server cleanly and still restores the encrypted key', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  const storage = fakeSafeStorage();
  const vault = createSecretVault(root, storage);
  vault.save('sk-test-openai-late-vault-0123456789', 'openai');

  let release!: () => void;
  const delayed = new Promise<SecretVault>(done => { release = () => done(vault); });
  const timer = setTimeout(release, 350);
  t.after(() => clearTimeout(timer));

  const backend = await launch(serverDir, await freePort(), { vault: delayed, vaultGraceMs: 120 });
  t.after(() => backend.stop());
  const none = { codex: null, claude: null };
  assert.equal(shouldWarnMissingEngines(none, await backend.diagnostics()), false, 'the restored OpenAI key survives a late vault');
});

test('desktop requests share the vault channel: settings read and update, strict patches, logs opening, and server lines reach the hooks', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  const out = join(serverDir, 'desktop-replies.json');
  const entry = join(serverDir, 'desktop-probe.cjs');
  writeFileSync(entry, `
const { writeFileSync } = require('node:fs');
let n = 0;
const ask = message => new Promise(done => {
  const id = 'desktop-' + (++n);
  const on = reply => { if (reply && reply.id === id) { process.off('message', on); done(reply); } };
  process.on('message', on);
  process.send({ ...message, id });
});
(async () => {
  const replies = [];
  replies.push(await ask({ type: 'desktop:settings:get' }));
  replies.push(await ask({ type: 'desktop:settings:set', patch: { notifications: false, startAtLogin: undefined } }));
  replies.push(await ask({ type: 'desktop:settings:set', patch: { notifications: 'off' } }));
  replies.push(await ask({ type: 'desktop:settings:set', patch: { theme: true } }));
  replies.push(await ask({ type: 'desktop:settings:set', patch: { startAtLogin: true } }));
  replies.push(await ask({ type: 'desktop:logs:open' }));
  replies.push(await ask({ type: 'desktop:logs:open' }));
  replies.push(await ask({ type: 'vault:load', slot: 'openai' }));
  writeFileSync(${JSON.stringify(out)}, JSON.stringify(replies.map(({ id, ...rest }) => rest)));
  process.stderr.write('avertissement synthétique\\n');
  process.stdout.write(JSON.stringify({ event: 'channel', kind: 'telegram', state: 'error' }) + '\\n');
  process.stdout.write('texte libre\\n');
  process.stdout.write(JSON.stringify({ event: 'ready', url: 'http://127.0.0.1:' + process.env.MINO_PORT }) + '\\n');
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
})();
`);
  let settings = { keepInBackground: true, notifications: true, startAtLogin: false };
  const opened: boolean[] = [];
  const logs: string[] = [];
  const events: Record<string, unknown>[] = [];
  const backend = await launch(serverDir, await freePort(), {
    vault: Promise.resolve(createSecretVault(root, fakeSafeStorage())),
    serverEntry: entry,
    desktopControl: {
      getSettings: () => ({ settings, logsDir: join(root, 'logs') }),
      updateSettings: patch => {
        if (patch.startAtLogin) throw new Error('Démarrage à la connexion refusé.');
        settings = { ...settings, ...patch };
        return { settings, logsDir: join(root, 'logs') };
      },
      openLogs: async () => {
        opened.push(true);
        return opened.length === 1;
      },
    },
    onServerLog: line => logs.push(line),
    onServerEvent: event => events.push(event),
  });
  t.after(() => backend.stop());
  const logsDir = join(root, 'logs');
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), [
    { type: 'desktop:settings', ok: true, settings: { keepInBackground: true, notifications: true, startAtLogin: false }, logsDir },
    { type: 'desktop:settings', ok: true, settings: { keepInBackground: true, notifications: false, startAtLogin: false }, logsDir },
    { type: 'desktop:settings', ok: false, message: 'Le réglage notifications doit être vrai ou faux.' },
    { type: 'desktop:settings', ok: false, message: 'Réglage du bureau inconnu : theme.' },
    { type: 'desktop:settings', ok: false, message: 'Démarrage à la connexion refusé.' },
    { type: 'desktop:ack', ok: true },
    { type: 'desktop:ack', ok: false, message: 'Le dossier des journaux n’a pas pu être ouvert.' },
    { type: 'vault:loaded', persistent: true, key: null },
  ]);
  assert.deepEqual(settings, { keepInBackground: true, notifications: false, startAtLogin: false });
  await until(() => logs.length >= 4, 2000);
  assert.deepEqual([...logs].sort(), ['avertissement synthétique', JSON.stringify({ event: 'channel', kind: 'telegram', state: 'error' }), 'texte libre',
    JSON.stringify({ event: 'ready', url: backend.url })].sort());
  assert.deepEqual(events, [{ event: 'channel', kind: 'telegram', state: 'error' }, { event: 'ready', url: backend.url }]);
});

test('without desktop control, a desktop request is refused instead of left to time out', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  const out = join(serverDir, 'refused.json');
  const entry = join(serverDir, 'refused-probe.cjs');
  writeFileSync(entry, `
process.on('message', reply => {
  require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(reply));
  process.stdout.write(JSON.stringify({ event: 'ready', url: 'http://127.0.0.1:' + process.env.MINO_PORT }) + '\\n');
});
process.send({ type: 'desktop:logs:open', id: 'only' });
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`);
  const backend = await launch(serverDir, await freePort(), { vault: Promise.resolve(createSecretVault(root, fakeSafeStorage())), serverEntry: entry });
  t.after(() => backend.stop());
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), { type: 'desktop:ack', id: 'only', ok: false, message: 'L’application de bureau ne gère pas ces réglages.' });
});

test('a setting changed from the tray reaches the real server, whose new revision tells an open page to read it again', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  const view = { settings: { keepInBackground: true, notifications: true, startAtLogin: false }, logsDir: join(root, 'logs') };
  const backend = await launch(serverDir, await freePort(), {
    vault: Promise.resolve(createSecretVault(root, fakeSafeStorage())),
    desktopControl: { getSettings: () => view, updateSettings: () => view, openLogs: () => true },
  });
  t.after(() => backend.stop());
  const rev = async () => (JSON.parse((await http(backend.port, '/api/view')).body) as { rev: number }).rev;
  const before = await rev();
  await new Promise(done => setTimeout(done, 300));
  assert.equal(await rev(), before, 'nothing else moves the revision meanwhile');
  backend.notifyDesktopSettingsChanged();
  let after = before;
  for (const deadline = Date.now() + 5000; after === before && Date.now() < deadline; await new Promise(done => setTimeout(done, 50))) after = await rev();
  assert.ok(after > before, `the revision moved: ${before} → ${after}`);
});

test('without the private channel, a tray change has nowhere to go and changes nothing', async t => {
  const dir = tempDir(t);
  const backend = await launch(dir, await freePort());
  t.after(() => backend.stop());
  const before = (JSON.parse((await http(backend.port, '/api/view')).body) as { rev: number }).rev;
  assert.doesNotThrow(() => backend.notifyDesktopSettingsChanged());
  await new Promise(done => setTimeout(done, 200));
  assert.equal((JSON.parse((await http(backend.port, '/api/view')).body) as { rev: number }).rev, before);
});
