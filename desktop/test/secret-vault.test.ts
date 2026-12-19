import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSecretVault, SecretVaultError, VAULT_SLOTS, vaultPath, type SafeStoragePort, type VaultSlot } from '../src/secret-vault';
import { fakeSafeStorage, freePort, http, launch, tempDir, FAKE_SESSION } from './support';

const KEY = 'ak_synthetique_coffre_0123456789';

test('encrypted vault stores ciphertext with mode 0600, never plaintext, and removes cleanly', t => {
  const dir = tempDir(t);
  const vault = createSecretVault(dir, fakeSafeStorage());
  assert.equal(vault.available(), true);
  assert.equal(vault.read(), null);

  vault.save(`  ${KEY}\n`);
  const path = vaultPath(dir);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const raw = readFileSync(path);
  assert.equal(raw.includes(Buffer.from(KEY)), false, 'ciphertext on disk never contains the plaintext key');
  assert.equal(vault.read(), KEY);
  assert.deepEqual(readdirSync(dir), ['composio.key.enc']);

  vault.remove();
  assert.equal(vault.read(), null);
  vault.remove();
  assert.deepEqual(readdirSync(dir), []);
});

test('a permission failure during fchmod on the temp descriptor leaves the existing target untouched and cleans the temp file', t => {
  const dir = tempDir(t);
  const storage = fakeSafeStorage();
  const okVault = createSecretVault(dir, storage);
  okVault.save(KEY);
  const before = readFileSync(vaultPath(dir));

  const failingVault = createSecretVault(dir, storage, {
    fchmod() {
      const error = new Error('EPERM') as NodeJS.ErrnoException;
      error.code = 'EPERM';
      throw error;
    },
  });
  assert.throws(() => failingVault.save('ak_synthetique_remplacement_0002'), /EPERM/);
  assert.deepEqual(readFileSync(vaultPath(dir)), before, 'target file is untouched');
  assert.deepEqual(readdirSync(dir), ['composio.key.enc'], 'temp file is cleaned up');
});

test('unavailable OS keyring or Linux basic_text backend refuses to write anything to disk', t => {
  for (const options of [{ available: false }, { available: true, backend: 'basic_text' }, { available: true, backend: 'unknown' }]) {
    const dir = tempDir(t);
    const vault = createSecretVault(dir, fakeSafeStorage(options));
    assert.equal(vault.available(), false, JSON.stringify(options));
    assert.equal(vault.read(), null);
    assert.throws(() => vault.save(KEY), SecretVaultError);
    assert.deepEqual(readdirSync(dir), []);
  }
});

test('a symlink or directory at composio.key.enc is never followed, replaced or removed', t => {
  const dir = tempDir(t);
  const elsewhere = join(tempDir(t), 'cible');
  writeFileSync(elsewhere, 'intact');
  symlinkSync(elsewhere, vaultPath(dir));
  const vault = createSecretVault(dir, fakeSafeStorage());
  assert.equal(vault.read(), null);
  assert.throws(() => vault.save(KEY), SecretVaultError);
  assert.throws(() => vault.remove(), SecretVaultError);
  assert.equal(readFileSync(elsewhere, 'utf8'), 'intact');
  assert.deepEqual(readdirSync(dir), ['composio.key.enc']);

  const other = tempDir(t);
  mkdirSync(vaultPath(other));
  const otherVault = createSecretVault(other, fakeSafeStorage());
  assert.equal(otherVault.read(), null);
  assert.throws(() => otherVault.save(KEY), SecretVaultError);
  assert.throws(() => otherVault.remove(), SecretVaultError);
});

test('the real desktop backend loads a vaulted key over private IPC without writing any plaintext file in the server data dir', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  const vault = createSecretVault(root, fakeSafeStorage());
  vault.save(KEY);

  const port = await freePort();
  const backend = await launch(serverDir, port, { vault: Promise.resolve(vault) });
  t.after(() => backend.stop());
  const view = JSON.parse((await http(port, '/api/view')).body) as { tools: { status: { state: string; source?: string } } };
  assert.deepEqual(view.tools.status, { state: 'ready', source: 'vault' });
  assert.equal(readdirSync(serverDir).some(name => name.includes('composio')), false, 'no key file exists inside the server data dir');
  assert.equal(JSON.stringify(view).includes(KEY), false, 'the key never appears in /api/view');
});

test('removing a key while the OS keyring is unavailable deletes the stale encrypted file so it never reappears on restart', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  let unlocked = true;
  const storage = fakeSafeStorage();
  const toggleStorage: SafeStoragePort = {
    isEncryptionAvailable: () => unlocked,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: text => storage.encryptString(text),
    decryptString: buf => storage.decryptString(buf),
  };
  const vault = createSecretVault(root, toggleStorage);
  vault.save(KEY);
  assert.deepEqual(readdirSync(root).includes('composio.key.enc'), true);

  // Boot with keyring locked/unavailable, then remove the key through the HTTP route.
  unlocked = false;
  const port1 = await freePort();
  const first = await launch(serverDir, port1, { vault: Promise.resolve(vault) });
  try {
    const page = await http(port1, '/');
    const csrf = /name="mino-csrf" content="([0-9a-f]{64})"/.exec(page.body)?.[1];
    assert.ok(csrf);
    const removed = await http(port1, '/api/tools/provider-key/remove', {
      method: 'POST',
      headers: { origin: first.url, 'content-type': 'application/json', 'x-mino-csrf': csrf },
      body: '{}',
    });
    assert.equal(removed.status, 200, removed.body);
  } finally {
    await first.stop();
  }
  assert.deepEqual(readdirSync(root).includes('composio.key.enc'), false, 'stale encrypted file was deleted');

  // Unlock keyring and restart: the removed key must NOT reappear.
  unlocked = true;
  const port2 = await freePort();
  const second = await launch(serverDir, port2, { vault: Promise.resolve(vault) });
  t.after(() => second.stop());
  const view = JSON.parse((await http(port2, '/api/view')).body) as { tools: { status: { state: string } } };
  assert.equal(view.tools.status.state, 'missing_key');
});

test('a vault read error during IPC vault:load never crashes the desktop backend and falls back cleanly', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  const throwingVault = {
    available: () => true,
    read(): string | null { throw Object.assign(new Error('EIO'), { code: 'EIO' }); },
    save() {},
    remove() {},
  };
  const port = await freePort();
  const backend = await launch(serverDir, port, { vault: Promise.resolve(throwingVault) });
  t.after(() => backend.stop());
  const view = JSON.parse((await http(port, '/api/view')).body) as { tools: { status: { state: string; configurable?: boolean } } };
  assert.equal(view.tools.status.state, 'missing_key');
  assert.equal(view.tools.status.configurable, true);
});

test('named slots keep one encrypted file each, Composio keeps its historical file, and removing one leaves the others', t => {
  const dir = tempDir(t);
  const vault = createSecretVault(dir, fakeSafeStorage());
  const keys: Record<VaultSlot, string> = {
    composio: KEY, openai: 'sk-test-openai-0123456789', anthropic: 'sk-ant-test-0123456789', gemini: 'AIza-test-gemini-0123456789', local: 'vllm-test-local-0123456789',
    honcho: 'hch-test-honcho-0123456789', telegram: '123456789:AAH-test-telegram_0123456789', 'slack-app': 'xapp-1-A0TEST-0123456789-abcdef',
    'slack-bot': 'xoxb-0123456789-0123456789-test', brave: 'BSAtest-brave-0123456789', tavily: 'tvly-test-tavily-0123456789',
    xai: 'xai-test-grok-0123456789', compatible: 'sk-or-test-gateway-0123456789', decision: 'sk-or-test-decision-0123456789',
  };
  for (const slot of VAULT_SLOTS) vault.save(keys[slot], slot);
  assert.deepEqual(readdirSync(dir).sort(), [
    'anthropic.key.enc', 'brave.key.enc', 'compatible.key.enc', 'composio.key.enc', 'decision.key.enc', 'gemini.key.enc', 'honcho.key.enc', 'local.key.enc', 'openai.key.enc',
    'slack-app.key.enc', 'slack-bot.key.enc', 'tavily.key.enc', 'telegram.key.enc', 'xai.key.enc',
  ]);
  assert.equal(vaultPath(dir), join(dir, 'composio.key.enc'), 'no slot still means the Composio file');
  for (const slot of VAULT_SLOTS) {
    const path = vaultPath(dir, slot);
    assert.equal(statSync(path).mode & 0o777, 0o600, slot);
    assert.equal(readFileSync(path).includes(Buffer.from(keys[slot])), false, `${slot}: ciphertext only`);
    assert.equal(vault.read(slot), keys[slot]);
  }
  assert.equal(vault.read(), KEY, 'read() without a slot is the Composio key');

  vault.remove('openai');
  assert.equal(vault.read('openai'), null);
  assert.equal(vault.read('anthropic'), keys.anthropic);
  assert.equal(vault.read(), KEY);
  vault.remove('slack-bot');
  assert.equal(vault.read('slack-bot'), null);
  assert.equal(vault.read('slack-app'), keys['slack-app']);
  assert.equal(vault.read('telegram'), keys.telegram);
  vault.remove();
  assert.equal(vault.read(), null);
  assert.equal(vault.read('gemini'), keys.gemini);
});

test('the xai slot keeps either an API key or the strict xAI sign-in object up to 16 KiB, and no other slot takes the sign-in', t => {
  const dir = tempDir(t);
  const vault = createSecretVault(dir, fakeSafeStorage());
  const big = JSON.stringify({ accessToken: 'a'.repeat(8000), refreshToken: 'r'.repeat(8000), expiresAt: 1_900_000_000_000, clientId: 'client' });
  vault.save('xai-plain-api-key-0123456789', 'xai');
  assert.equal(vault.read('xai'), 'xai-plain-api-key-0123456789');
  vault.save(big, 'xai');
  assert.equal(vault.read('xai'), big, 'a sign-in larger than an API key atomically replaces the key in the same slot');
  for (const bad of [
    JSON.stringify({ accessToken: 'a', refreshToken: 'r', expiresAt: 1, clientId: 'c', extra: 'x'.repeat(260) }),
    JSON.stringify({ accessToken: 'has space', refreshToken: 'r', expiresAt: 1, clientId: 'c' }),
    JSON.stringify({ accessToken: 'a'.repeat(8001), refreshToken: 'r', expiresAt: 1, clientId: 'c' }),
    'a'.repeat(300),
  ]) assert.throws(() => vault.save(bad, 'xai'), RangeError, bad.slice(0, 60));
  assert.throws(() => vault.save(big, 'openai'), RangeError, 'another API key slot keeps the key pattern');
  assert.throws(() => vault.save('a'.repeat(300), 'compatible'), RangeError);
});

test('an unknown or path-like slot is refused: nothing is read, written or removed', t => {
  const parent = tempDir(t);
  const dir = join(parent, 'vault');
  mkdirSync(dir);
  writeFileSync(join(parent, 'victim.key.enc'), 'intact');
  const vault = createSecretVault(dir, fakeSafeStorage());
  for (const slot of ['../victim', 'composio.key', 'mistral', '', 'OPENAI', '/tmp/x', 'slack', 'slack_bot', 'Telegram', 'slack-bot/../x'] as unknown as VaultSlot[]) {
    assert.equal(vault.read(slot), null, String(slot));
    assert.throws(() => vault.save(KEY, slot), SecretVaultError, String(slot));
    assert.throws(() => vault.remove(slot), SecretVaultError, String(slot));
    assert.throws(() => vaultPath(dir, slot), SecretVaultError, String(slot));
  }
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(readFileSync(join(parent, 'victim.key.enc'), 'utf8'), 'intact');
});

test('the backend IPC serves named slots, defaults to Composio without one, and refuses an unknown slot', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  const vault = createSecretVault(root, fakeSafeStorage());
  vault.save(KEY);
  vault.save('sk-test-openai-0123456789', 'openai');
  const out = join(serverDir, 'ipc-replies.json');
  const entry = join(serverDir, 'ipc-probe.cjs');
  writeFileSync(entry, `
const { writeFileSync } = require('node:fs');
let n = 0;
const ask = message => new Promise(done => {
  const id = 'probe-' + (++n);
  const on = reply => { if (reply && reply.id === id) { process.off('message', on); done(reply); } };
  process.on('message', on);
  process.send({ ...message, id });
});
(async () => {
  const replies = [];
  replies.push(await ask({ type: 'vault:load' }));
  replies.push(await ask({ type: 'vault:load', slot: 'openai' }));
  replies.push(await ask({ type: 'vault:load', slot: '../composio' }));
  replies.push(await ask({ type: 'vault:save', slot: 'gemini', key: 'AIza-test-gemini-0123456789' }));
  replies.push(await ask({ type: 'vault:save', slot: 'evil', key: 'AIza-test-gemini-0123456789' }));
  replies.push(await ask({ type: 'vault:remove', slot: 'openai' }));
  replies.push(await ask({ type: 'vault:load', slot: 'openai' }));
  replies.push(await ask({ type: 'vault:remove', slot: 42 }));
  replies.push(await ask({ type: 'vault:save', slot: 'honcho', key: 'hch-test-honcho-0123456789' }));
  replies.push(await ask({ type: 'vault:load', slot: 'honcho' }));
  replies.push({ id: 'cipher-check', type: 'honcho:cipher', clear: require('node:fs').readFileSync(${JSON.stringify(vaultPath(root, 'honcho'))}).includes(Buffer.from('hch-test-honcho-0123456789')) });
  replies.push(await ask({ type: 'vault:remove', slot: 'honcho' }));
  replies.push(await ask({ type: 'vault:load', slot: 'honcho' }));
  replies.push(await ask({ type: 'vault:save', slot: 'telegram', key: '123456789:AAH-test-telegram_0123456789' }));
  replies.push(await ask({ type: 'vault:load', slot: 'telegram' }));
  replies.push(await ask({ type: 'vault:save', slot: 'slack', key: 'xoxb-0123456789-0123456789-test' }));
  writeFileSync(${JSON.stringify(out)}, JSON.stringify(replies.map(({ id, ...rest }) => rest)));
  ${FAKE_SESSION} process.stdout.write(JSON.stringify({ event: 'ready', url: 'http://127.0.0.1:' + process.env.MINO_PORT }) + '\\n');
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
})();
`);
  const backend = await launch(serverDir, await freePort(), { vault: Promise.resolve(vault), serverEntry: entry });
  t.after(() => backend.stop());
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), [
    { type: 'vault:loaded', persistent: true, key: KEY },
    { type: 'vault:loaded', persistent: true, key: 'sk-test-openai-0123456789' },
    { type: 'vault:loaded', persistent: false, key: null },
    { type: 'vault:ack', ok: true, source: 'vault' },
    { type: 'vault:ack', ok: false },
    { type: 'vault:ack', ok: true },
    { type: 'vault:loaded', persistent: true, key: null },
    { type: 'vault:ack', ok: false },
    { type: 'vault:ack', ok: true, source: 'vault' },
    { type: 'vault:loaded', persistent: true, key: 'hch-test-honcho-0123456789' },
    { type: 'honcho:cipher', clear: false },
    { type: 'vault:ack', ok: true },
    { type: 'vault:loaded', persistent: true, key: null },
    { type: 'vault:ack', ok: true, source: 'vault' },
    { type: 'vault:loaded', persistent: true, key: '123456789:AAH-test-telegram_0123456789' },
    { type: 'vault:ack', ok: false },
  ]);
  assert.equal(readFileSync(vaultPath(root, 'telegram')).includes(Buffer.from('123456789:AAH-test-telegram_0123456789')), false);
  assert.equal(existsSync(join(root, 'slack.key.enc')), false);
  assert.equal(vault.read('honcho'), null);
  assert.equal(existsSync(vaultPath(root, 'honcho')), false);
  assert.equal(vault.read('gemini'), 'AIza-test-gemini-0123456789');
  assert.equal(vault.read('openai'), null);
  assert.equal(vault.read(), KEY, 'the Composio key is untouched');
  assert.equal(existsSync(join(root, 'evil.key.enc')), false);
});

test('the real server restores a vaulted AI provider, saves and removes others over IPC, and never writes a key in clear', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  mkdirSync(serverDir, { recursive: true, mode: 0o700 });
  const vault = createSecretVault(root, fakeSafeStorage());
  const OPENAI = 'sk-test-openai-desktop-0123456789';
  const ANTHROPIC = 'sk-ant-test-desktop-0123456789';
  vault.save(OPENAI, 'openai');

  const port = await freePort();
  const backend = await launch(serverDir, port, { vault: Promise.resolve(vault) });
  t.after(() => backend.stop());
  const page = await http(port, '/');
  const csrf = /name="mino-csrf" content="([0-9a-f]{64})"/.exec(page.body)?.[1];
  assert.ok(csrf);
  const get = async (path: string) => JSON.parse((await http(port, path, { headers: { 'x-mino-csrf': csrf } })).body) as Record<string, unknown>;
  const post = (path: string, body: object) => http(port, path, {
    method: 'POST', body: JSON.stringify(body), headers: { origin: backend.url, 'content-type': 'application/json', 'x-mino-csrf': csrf },
  });
  type View = { vaultPersistent: boolean; providers: { provider: string; configured: boolean; source: string | null }[] };
  const sourceOf = (view: View, provider: string) => view.providers.find(entry => entry.provider === provider)?.source ?? null;

  const restored = await get('/api/providers/config') as unknown as View;
  assert.equal(restored.vaultPersistent, true);
  assert.equal(sourceOf(restored, 'openai'), 'vault', 'the key saved before the start is restored');
  const diagnostics = await get('/api/diagnostics') as { providers: { engine: string; configured: boolean }[] };
  assert.equal(diagnostics.providers.find(entry => entry.engine === 'openai')?.configured, true);

  const saved = await post('/api/providers/config', { provider: 'anthropic', apiKey: ANTHROPIC });
  assert.equal(saved.status, 200, saved.body);
  assert.equal(sourceOf(JSON.parse(saved.body) as View, 'anthropic'), 'vault');
  assert.equal(vault.read('anthropic'), ANTHROPIC);
  assert.equal(readFileSync(vaultPath(root, 'anthropic')).includes(Buffer.from(ANTHROPIC)), false);

  const local = await post('/api/providers/config', { provider: 'local', baseUrl: 'http://localhost:11434/v1' });
  assert.equal(local.status, 422, 'a host name is refused for the local server');

  const removed = await post('/api/providers/config/remove', { provider: 'openai' });
  assert.equal(removed.status, 200, removed.body);
  assert.equal(vault.read('openai'), null);
  assert.equal(existsSync(vaultPath(root, 'openai')), false);

  for (const name of readdirSync(serverDir)) {
    const path = join(serverDir, name);
    if (!statSync(path).isFile()) continue;
    const bytes = readFileSync(path);
    for (const key of [OPENAI, ANTHROPIC]) assert.equal(bytes.includes(Buffer.from(key)), false, `${name} holds no key in clear`);
  }
  for (const body of [restored, diagnostics, saved.body, removed.body]) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    for (const key of [OPENAI, ANTHROPIC]) assert.equal(text.includes(key), false);
  }
});
