import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { backgroundAllowed, dataLayout, dataRoot, DEFAULT_PORT, desktopPort, ENGINES_NOTICE, findEngines, preparePrivateDir, serverEnvironment, shouldWarnMissingEngines, xdgConfigHome } from '../src/env';
import { tempDir } from './support';

test('the data folder is explicit and never follows MINO_DATA_DIR', () => {
  assert.equal(dataRoot({}, '/home/ana'), '/home/ana/.local/share/ezrabot');
  assert.equal(dataRoot({ XDG_DATA_HOME: '/data/ana' }, '/home/ana'), '/data/ana/ezrabot');
  assert.equal(dataRoot({ XDG_DATA_HOME: 'relative' }, '/home/ana'), '/home/ana/.local/share/ezrabot');
  assert.equal(dataRoot({ MINO_DATA_DIR: '/repo/server/data' }, '/home/ana'), '/home/ana/.local/share/ezrabot');
  assert.equal(dataRoot({ EZRABOT_DESKTOP_DATA_DIR: '/tmp/synthetic' }, '/home/ana'), '/tmp/synthetic');
  assert.throws(() => dataRoot({ EZRABOT_DESKTOP_DATA_DIR: 'synthetic' }, '/home/ana'), /chemin absolu/);
  assert.deepEqual(dataLayout('/d'), { root: '/d', server: '/d/server', profile: '/d/profile', compileCache: '/d/compile-cache', logs: '/d/logs' });
});

test('the tray is on unless EZRABOT_DESKTOP_BACKGROUND=0, and autostart follows XDG_CONFIG_HOME', () => {
  assert.equal(backgroundAllowed({}), true);
  assert.equal(backgroundAllowed({ EZRABOT_DESKTOP_BACKGROUND: '1' }), true);
  assert.equal(backgroundAllowed({ EZRABOT_DESKTOP_BACKGROUND: '0' }), false);
  assert.equal(xdgConfigHome({}, '/home/ana'), '/home/ana/.config');
  assert.equal(xdgConfigHome({ XDG_CONFIG_HOME: '/cfg/ana' }, '/home/ana'), '/cfg/ana');
  assert.equal(xdgConfigHome({ XDG_CONFIG_HOME: 'relative' }, '/home/ana'), '/home/ana/.config');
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
  assert.equal(shouldWarnMissingEngines({ codex: null, claude: null }, null), true);

  writeFileSync(join(bin, 'claude'), '#!/bin/sh\n');
  assert.equal(findEngines({ PATH: '/nonexistent' }, home).claude, null, 'a file that cannot run is not an engine');
  chmodSync(join(bin, 'claude'), 0o755);
  assert.deepEqual(findEngines({ PATH: '/nonexistent' }, home), { codex: null, claude: join(bin, 'claude') });
  assert.equal(shouldWarnMissingEngines({ codex: null, claude: join(bin, 'claude') }, null), false);
});

test('without Codex or Claude the notice points to Fournisseurs IA, and only a provider the server restored silences it', () => {
  const none = { codex: null, claude: null };
  assert.match(ENGINES_NOTICE, /Ni Codex ni Claude/);
  assert.match(ENGINES_NOTICE, /Préférences → Gouvernance → Fournisseurs IA/);
  assert.match(ENGINES_NOTICE, /OpenAI, Anthropic ou Gemini/);
  assert.match(ENGINES_NOTICE, /Ollama ou de vLLM/);
  const diagnostics = (configured: string[]) => ({
    providers: ['codex', 'claude', 'openai', 'anthropic', 'gemini', 'local'].map(engine => ({ engine, configured: engine === 'codex' || configured.includes(engine) })),
  });
  assert.equal(shouldWarnMissingEngines(none, diagnostics(['openai'])), false);
  assert.equal(shouldWarnMissingEngines(none, diagnostics(['local'])), false);
  assert.equal(shouldWarnMissingEngines(none, diagnostics([])), true, 'Codex alone is the default slot, not an installed engine');
  assert.equal(shouldWarnMissingEngines(none, null), true, 'a server that does not answer restored nothing known');
  assert.equal(shouldWarnMissingEngines(none, { providers: 'broken' }), true);
  assert.equal(shouldWarnMissingEngines({ codex: '/usr/bin/codex', claude: null }, diagnostics([])), false);
});

test('the server environment is an allowlist, and only the desktop chooses its compile cache folder', () => {
  const session = {
    HOME: '/home/ana', PATH: '/usr/bin', LANG: 'fr_CA.UTF-8', LC_TIME: 'fr_CA.UTF-8',
    MINO_PODMAN_BIN: '/opt/podman/bin/podman',
    COMPOSIO_API_KEY: 'secret', HONCHO_API_KEY: 'secret', MINO_BUDGETS: '{}', MINO_DATA_DIR: '/repo/server/data', MINO_DEVICE_URL: 'https://x',
    NODE_OPTIONS: '--require /tmp/evil.js', LD_PRELOAD: '/tmp/evil.so', OPENAI_API_KEY: 'secret',
  };
  const env = serverEnvironment(session, {
    dataDir: '/d/server', port: 4318, engines: { codex: null, claude: '/home/ana/.local/bin/claude' }, searchPath: ['/usr/bin', '/home/ana/.local/bin'],
  });
  assert.deepEqual(env, {
    HOME: '/home/ana', LANG: 'fr_CA.UTF-8', LC_TIME: 'fr_CA.UTF-8',
    MINO_PODMAN_BIN: '/opt/podman/bin/podman',
    PATH: '/usr/bin:/home/ana/.local/bin',
    ELECTRON_RUN_AS_NODE: '1',
    MINO_PORT: '4318',
    MINO_DATA_DIR: '/d/server',
    MINO_CLAUDE_BIN: '/home/ana/.local/bin/claude',
    MINO_CHAT_ENGINE: 'claude',
  });
  const cacheSession = { HOME: '/home/ana', NODE_COMPILE_CACHE: '/tmp/elsewhere' };
  const cacheLaunch = { dataDir: '/d/server', port: 4318, engines: { codex: null, claude: null }, searchPath: ['/usr/bin'] };
  assert.equal(serverEnvironment(cacheSession, cacheLaunch).NODE_COMPILE_CACHE, undefined, 'only the desktop chooses the compile cache folder, never the session');
  assert.equal(serverEnvironment(cacheSession, { ...cacheLaunch, compileCache: '/d/compile-cache' }).NODE_COMPILE_CACHE, '/d/compile-cache');
});

test('preparePrivateDir tightens pre-existing 0755 directories to 0700 and refuses symlinks', t => {
  const dir = tempDir(t);
  const root = join(dir, 'root');
  const cache = join(root, 'compile-cache');
  mkdirSync(cache, { recursive: true });
  chmodSync(root, 0o755);
  chmodSync(cache, 0o755);

  assert.equal(preparePrivateDir(root, cache), cache);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(statSync(cache).mode & 0o777, 0o700);

  const linkTarget = join(dir, 'elsewhere');
  mkdirSync(linkTarget);
  const linkedCache = join(root, 'linked-cache');
  symlinkSync(linkTarget, linkedCache);
  assert.equal(preparePrivateDir(root, linkedCache), undefined, 'symlink cache path is refused');

  const linkedRoot = join(dir, 'linked-root');
  symlinkSync(root, linkedRoot);
  assert.equal(preparePrivateDir(linkedRoot, join(linkedRoot, 'compile-cache')), undefined, 'symlink parent path is refused');
});
