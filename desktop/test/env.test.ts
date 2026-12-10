import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { dataLayout, dataRoot, DEFAULT_PORT, desktopPort, enginesNotice, findEngines, savedProviderFiles, serverEnvironment } from '../src/env';
import { tempDir } from './support';

test('the data folder is explicit and never follows MINO_DATA_DIR', () => {
  assert.equal(dataRoot({}, '/home/ana'), '/home/ana/.local/share/ezrabot');
  assert.equal(dataRoot({ XDG_DATA_HOME: '/data/ana' }, '/home/ana'), '/data/ana/ezrabot');
  assert.equal(dataRoot({ XDG_DATA_HOME: 'relative' }, '/home/ana'), '/home/ana/.local/share/ezrabot');
  assert.equal(dataRoot({ MINO_DATA_DIR: '/repo/server/data' }, '/home/ana'), '/home/ana/.local/share/ezrabot');
  assert.equal(dataRoot({ EZRABOT_DESKTOP_DATA_DIR: '/tmp/synthetic' }, '/home/ana'), '/tmp/synthetic');
  assert.throws(() => dataRoot({ EZRABOT_DESKTOP_DATA_DIR: 'synthetic' }, '/home/ana'), /chemin absolu/);
  assert.deepEqual(dataLayout('/d'), { root: '/d', server: '/d/server', profile: '/d/profile' });
});

test('the port is stable by default and checked when set', () => {
  assert.equal(desktopPort({}), DEFAULT_PORT);
  assert.equal(desktopPort({ EZRABOT_DESKTOP_PORT: '5000' }), 5000);
  for (const bad of ['80', '70000', '50.5', 'abc', '-1']) assert.throws(() => desktopPort({ EZRABOT_DESKTOP_PORT: bad }), /EZRABOT_DESKTOP_PORT/);
});

test('engines are found in the user folders a menu launch leaves out of PATH', t => {
  const home = tempDir(t);
  const bin = join(home, '.local/bin');
  mkdirSync(bin, { recursive: true });
  assert.deepEqual(findEngines({ PATH: '/nonexistent' }, home), { codex: null, claude: null });
  assert.match(enginesNotice({ codex: null, claude: null }) ?? '', /Ni Codex ni Claude/);

  writeFileSync(join(bin, 'claude'), '#!/bin/sh\n');
  assert.equal(findEngines({ PATH: '/nonexistent' }, home).claude, null, 'a file that cannot run is not an engine');
  chmodSync(join(bin, 'claude'), 0o755);
  assert.deepEqual(findEngines({ PATH: '/nonexistent' }, home), { codex: null, claude: join(bin, 'claude') });
  assert.equal(enginesNotice({ codex: null, claude: join(bin, 'claude') }), null);
});

test('without Codex or Claude the notice points to Préférences → Fournisseurs IA, and a provider saved in the app silences it', () => {
  const none = { codex: null, claude: null };
  const notice = enginesNotice(none) ?? '';
  assert.match(notice, /Préférences → Gouvernance → Fournisseurs IA/);
  assert.match(notice, /OpenAI, Anthropic ou Gemini/);
  assert.match(notice, /Ollama ou de vLLM/);
  assert.equal(enginesNotice(none, true), null);
  const layout = dataLayout('/data/ezrabot');
  assert.deepEqual(savedProviderFiles(layout), [
    '/data/ezrabot/openai.key.enc', '/data/ezrabot/anthropic.key.enc', '/data/ezrabot/gemini.key.enc', '/data/ezrabot/local.key.enc',
    '/data/ezrabot/server/providers.json',
  ]);
});

test('the server environment is an allowlist', () => {
  const session = {
    HOME: '/home/ana', PATH: '/usr/bin', LANG: 'fr_CA.UTF-8', LC_TIME: 'fr_CA.UTF-8',
    COMPOSIO_API_KEY: 'secret', HONCHO_API_KEY: 'secret', MINO_BUDGETS: '{}', MINO_DATA_DIR: '/repo/server/data', MINO_DEVICE_URL: 'https://x',
    NODE_OPTIONS: '--require /tmp/evil.js', LD_PRELOAD: '/tmp/evil.so', OPENAI_API_KEY: 'secret',
  };
  const env = serverEnvironment(session, {
    dataDir: '/d/server', port: 4318, engines: { codex: null, claude: '/home/ana/.local/bin/claude' }, searchPath: ['/usr/bin', '/home/ana/.local/bin'],
  });
  assert.deepEqual(env, {
    HOME: '/home/ana', LANG: 'fr_CA.UTF-8', LC_TIME: 'fr_CA.UTF-8',
    PATH: '/usr/bin:/home/ana/.local/bin',
    ELECTRON_RUN_AS_NODE: '1',
    MINO_PORT: '4318',
    MINO_DATA_DIR: '/d/server',
    MINO_CLAUDE_BIN: '/home/ana/.local/bin/claude',
    MINO_CHAT_ENGINE: 'claude',
  });
});
