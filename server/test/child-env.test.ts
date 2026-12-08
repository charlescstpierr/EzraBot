import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAgentEngine } from '../src/agent-engine.js';
import { ApiProviderConfigError, childEnv, takeApiProviderConfig, takeProviderKey } from '../src/child-env.js';
import { createCodexEngine } from '../src/engine.js';

const SYNTHETIC_KEY = 'synthetic-test-key-not-a-secret';

test('a child environment keeps ordinary variables and drops every Composio and Honcho variable', () => {
  const env = childEnv({
    PATH: '/bin', HOME: '/home/x', COMPOSIO_API_KEY: SYNTHETIC_KEY, COMPOSIO_BASE_URL: 'https://example.invalid', composio_user_api_key: 'x',
    HONCHO_API_KEY: SYNTHETIC_KEY, HONCHO_BASE_URL: 'https://example.invalid', honcho_workspace_prefix: 'x',
  });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/home/x' });
});

test('a child environment drops every direct API key, base URL, secret bridge, IPC and keyring variable', () => {
  const env = childEnv({
    PATH: '/bin', OPENAI_API_KEY: SYNTHETIC_KEY, ANTHROPIC_API_KEY: SYNTHETIC_KEY, GEMINI_API_KEY: SYNTHETIC_KEY, gemini_api_key: 'x',
    MINO_OPENAI_BASE_URL: 'http://127.0.0.1:1', MINO_ANTHROPIC_BASE_URL: 'http://127.0.0.1:2', MINO_GEMINI_BASE_URL: 'http://127.0.0.1:3',
    EZRABOT_SECRET_BRIDGE: '1', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    GNOME_KEYRING_CONTROL: '/run/user/1000/keyring', NODE_CHANNEL_FD: '4', NODE_CHANNEL_SERIALIZATION_MODE: 'json',
  });
  assert.deepEqual(env, { PATH: '/bin' });
});

test('a spawned child process never sees the Telegram or Slack tokens', () => {
  const names = ['EZRABOT_TELEGRAM_TOKEN', 'EZRABOT_SLACK_APP_TOKEN', 'EZRABOT_SLACK_BOT_TOKEN'];
  const saved = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = SYNTHETIC_KEY;
  try {
    const seen = execFileSync(process.execPath, ['-e', `process.stdout.write(JSON.stringify(${JSON.stringify(names)}.map(n => process.env[n])))`],
      { env: childEnv(process.env), encoding: 'utf8' });
    assert.deepEqual(JSON.parse(seen), [null, null, null], 'JSON writes each undefined variable as null');
    assert.equal(childEnv(process.env).PATH, process.env.PATH);
  } finally {
    names.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; });
  }
});

test('the direct API keys and base URLs are read once, checked, and removed from the server environment', () => {
  const env: NodeJS.ProcessEnv = {
    PATH: '/bin', OPENAI_API_KEY: ` ${SYNTHETIC_KEY}\n`, ANTHROPIC_API_KEY: SYNTHETIC_KEY, MINO_ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080/v1/', GEMINI_API_KEY: '  ',
  };
  assert.deepEqual(takeApiProviderConfig(env), {
    openai: { apiKey: SYNTHETIC_KEY, baseUrl: 'https://api.openai.com/v1' },
    anthropic: { apiKey: SYNTHETIC_KEY, baseUrl: 'http://127.0.0.1:8080/v1' },
  });
  assert.deepEqual(env, { PATH: '/bin' });
  assert.deepEqual(takeApiProviderConfig(env), {});
  assert.deepEqual(takeApiProviderConfig({ OPENAI_API_KEY: SYNTHETIC_KEY, MINO_OPENAI_BASE_URL: 'https://proxy.example.com/v1//' }),
    { openai: { apiKey: SYNTHETIC_KEY, baseUrl: 'https://proxy.example.com/v1' } }, 'trailing slashes are dropped');
  for (const bad of [
    { GEMINI_API_KEY: SYNTHETIC_KEY, MINO_GEMINI_BASE_URL: 'http://proxy.example.com/v1beta' },
    { GEMINI_API_KEY: SYNTHETIC_KEY, MINO_GEMINI_BASE_URL: 'https://user:pass@proxy.example.com' },
    { GEMINI_API_KEY: SYNTHETIC_KEY, MINO_GEMINI_BASE_URL: 'https://proxy.example.com/?key=x' },
    { GEMINI_API_KEY: SYNTHETIC_KEY, MINO_GEMINI_BASE_URL: 'https://proxy.example.com/v1beta?' },
    { GEMINI_API_KEY: SYNTHETIC_KEY, MINO_GEMINI_BASE_URL: 'https://proxy.example.com/v1beta#' },
    { GEMINI_API_KEY: SYNTHETIC_KEY, MINO_GEMINI_BASE_URL: 'https://proxy.example.com/v1beta#part' },
    { ANTHROPIC_API_KEY: SYNTHETIC_KEY, MINO_ANTHROPIC_BASE_URL: 'https://user@proxy.example.com/v1' },
    { MINO_OPENAI_BASE_URL: 'https://proxy.example.com' },
    { OPENAI_API_KEY: 'clé avec espace' },
  ]) {
    const given: NodeJS.ProcessEnv = { ...bad };
    assert.throws(() => takeApiProviderConfig(given), ApiProviderConfigError, JSON.stringify(bad));
    assert.deepEqual(given, {}, 'a refused value is removed too');
  }
});

test('the provider key is read once, trimmed, and removed from the server environment', () => {
  const env: NodeJS.ProcessEnv = { COMPOSIO_API_KEY: `  ${SYNTHETIC_KEY}\n`, PATH: '/bin' };
  assert.equal(takeProviderKey(env), SYNTHETIC_KEY);
  assert.deepEqual(env, { PATH: '/bin' });
  assert.equal(takeProviderKey(env), null);
  assert.equal(takeProviderKey({ COMPOSIO_API_KEY: '   ' }), null);
});

test('neither the chat engine child nor the mission executor child inherits a Composio, Honcho or direct API variable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-child-env-'));
  const saved = { ...process.env };
  process.env.COMPOSIO_API_KEY = SYNTHETIC_KEY;
  process.env.COMPOSIO_BASE_URL = 'https://example.invalid';
  process.env.HONCHO_API_KEY = SYNTHETIC_KEY;
  process.env.HONCHO_BASE_URL = 'https://example.invalid';
  process.env.OPENAI_API_KEY = SYNTHETIC_KEY;
  process.env.ANTHROPIC_API_KEY = SYNTHETIC_KEY;
  process.env.GEMINI_API_KEY = SYNTHETIC_KEY;
  process.env.MINO_OPENAI_BASE_URL = 'http://127.0.0.1:9';
  try {
    process.env.MINO_TEST_ENV_PROBE = join(dir, 'chat.json');
    const chat = createCodexEngine({ command: process.execPath, args: [fileURLToPath(new URL('./fixtures/fake-app-server.js', import.meta.url)), 'reply'], workDir: dir, clientVersion: 'test', requestTimeoutMs: 2000 });
    try {
      assert.equal((await chat.catalog()).state, 'ready');
    } finally {
      await chat.close();
    }
    process.env.MINO_TEST_ENV_PROBE = join(dir, 'mission.json');
    const mission = createAgentEngine({ command: process.execPath, args: [fileURLToPath(new URL('./fixtures/fake-agent-server.js', import.meta.url)), 'edit'], tmpDir: join(dir, 'agent-tmp'), clientVersion: 'test', requestTimeoutMs: 2000 });
    try {
      assert.equal((await mission.catalog()).ok, true);
    } finally {
      await mission.close();
    }
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'chat.json'), 'utf8')), []);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'mission.json'), 'utf8')), []);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
});
