import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDesktopMode, type ModeEnd } from '../src/desktop-mode';
import { createSecretVault } from '../src/secret-vault';
import { fakeSafeStorage, freePort, http, launch, tempDir } from './support';

async function until(condition: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
}

test('the real server opens the mode on its private channel, takes the message of the desktop window, and forgets the mode on restart', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  const port = await freePort();
  const start = () => launch(serverDir, port, { vault: Promise.resolve(createSecretVault(root, fakeSafeStorage())) });
  const ended: [number, ModeEnd][] = [];
  const mode = createDesktopMode({ onEnded: (generation, reason) => ended.push([generation, reason]) });
  let backend = await start();
  t.after(() => backend.stop());
  mode.attach(backend.mode);

  const token = async () => /name="mino-csrf" content="([0-9a-f]{64})"/.exec((await http(port, '/')).body)?.[1] ?? '';
  let csrf = await token();
  const command = (body: Record<string, unknown>) => http(port, '/api/commands', {
    method: 'POST', headers: { origin: backend.url, 'content-type': 'application/json', 'x-mino-csrf': csrf }, body: JSON.stringify({ requestId: randomUUID(), ...body }),
  });
  const created = JSON.parse((await command({ type: 'thread.create', botId: 'pixel' })).body) as { result: { threadId: string } };
  const threadId = created.result.threadId;

  const opened = await mode.enter('pixel', threadId);
  assert(opened.ok, opened.ok ? '' : opened.message);
  assert.deepEqual([opened.session.botName, opened.session.threadId, opened.session.rights], ['Pixel', threadId, { observe: 'off', guide: 'off', act: 'off' }]);
  const say = (text: string, ref: string) => http(port, '/api/commands', {
    method: 'POST',
    headers: { origin: backend.url, 'content-type': 'application/json', 'x-mino-csrf': csrf, 'x-mino-desktop-mode': ref },
    body: JSON.stringify({ requestId: randomUUID(), type: 'message.say', botId: 'pixel', threadId, text, attachments: [], desktopMode: true }),
  });
  const sent = await say('Bonjour depuis le mode bureau', opened.session.ref);
  assert.equal(sent.status, 200, sent.body);
  const view = JSON.parse((await http(port, '/api/view')).body) as { messages: { text: string; threadId?: string }[] };
  assert.deepEqual(view.messages.filter(m => m.threadId === threadId).map(m => m.text), ['Bonjour depuis le mode bureau']);

  // Archiving the thread ends the mode on the server, which tells the app.
  assert.equal((await command({ type: 'thread.archive', threadId, archived: true })).status, 200);
  await until(() => ended.length > 0, 5000);
  assert.deepEqual(ended, [[opened.session.generation, 'conversation']]);
  assert.equal((await say('Encore', opened.session.ref)).status, 409);
  assert.equal((await command({ type: 'thread.archive', threadId, archived: false })).status, 200);

  const again = await mode.enter('pixel', threadId);
  assert(again.ok);
  mode.attach(null);
  await backend.stop();
  backend = await start();
  mode.attach(backend.mode);
  csrf = await token();
  const afterRestart = await say('Après redémarrage', again.session.ref);
  assert.deepEqual([afterRestart.status, (JSON.parse(afterRestart.body) as { code: string }).code], [409, 'invalid_transition'], 'no mode comes back after a restart');
});

test('a backend started without a vault explicitly exposes a null desktop mode link', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  const port = await freePort();
  const backend = await launch(serverDir, port, {});
  t.after(() => backend.stop());
  assert.equal(backend.mode, null);
  const mode = createDesktopMode({ onEnded: () => {}, timeoutMs: 200 });
  mode.attach(backend.mode);
  const outcome = await mode.enter('pixel', 'pixel');
  assert.equal(outcome.ok, false);
});
