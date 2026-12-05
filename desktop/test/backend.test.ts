import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { BackendError, census, MARKER } from '../src/backend';
import { serverEnvironment } from '../src/env';
import { freePort, http, launch, tempDir } from './support';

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
