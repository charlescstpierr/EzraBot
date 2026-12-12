import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  VAULT_SLOTS,
  createIpcKeyStore,
  createSessionKeyStore,
  isValidProviderKey,
  takeKeyStore,
  type IpcChannel,
  type VaultIpcReply,
  type VaultIpcRequest,
} from '../src/provider-key.js';

// Every key here is synthetic.
const KEY = 'ak_synthetique_0123456789';

function fakeChannel(handler: (request: VaultIpcRequest) => VaultIpcReply | null): IpcChannel {
  const emitter = new EventEmitter();
  return {
    send(message) {
      if (message.type !== 'vault:load' && message.type !== 'vault:save' && message.type !== 'vault:remove') return true;
      const reply = handler(message);
      if (reply) queueMicrotask(() => emitter.emit('message', reply));
      return true;
    },
    on(event, listener) { emitter.on(event, listener); },
    off(event, listener) { emitter.off(event, listener); },
  };
}

test('session key store validates keys and never persists anything', async () => {
  const store = createSessionKeyStore();
  assert.equal(store.persistent, false);
  assert.equal(await store.load(), null);
  assert.equal(await store.save(`  ${KEY}\n`), 'session');
  await store.remove();
  for (const bad of ['', 'court', 'ak synthetique avec espace', 'ak_synthetique\u0000nul', 'ak_synthétique_accent', 'a'.repeat(257)]) {
    assert.equal(isValidProviderKey(bad), false, JSON.stringify(bad));
    await assert.rejects(store.save(bad), RangeError, JSON.stringify(bad));
  }
});

test('IPC key store loads, saves and removes through the parent vault channel when available', async () => {
  let stored: string | null = KEY;
  const channel = fakeChannel(request => {
    if (request.type === 'vault:load') return { type: 'vault:loaded', id: request.id, persistent: true, key: stored };
    if (request.type === 'vault:save') {
      stored = request.key;
      return { type: 'vault:ack', id: request.id, ok: true, source: 'vault' };
    }
    stored = null;
    return { type: 'vault:ack', id: request.id, ok: true };
  });
  const store = createIpcKeyStore(channel);
  assert.equal(await store.load(), KEY);
  assert.equal(store.persistent, true);
  assert.equal(await store.save('  ak_synthetique_remplacee\n'), 'vault');
  assert.equal(stored, 'ak_synthetique_remplacee');
  await store.remove();
  assert.equal(stored, null);
});

test('IPC key store still forwards save and remove when the OS keyring was unavailable at boot so stale files are cleared', async () => {
  const seen: string[] = [];
  const channel = fakeChannel(request => {
    seen.push(request.type);
    if (request.type === 'vault:load') return { type: 'vault:loaded', id: request.id, persistent: false, key: null };
    if (request.type === 'vault:save') return { type: 'vault:ack', id: request.id, ok: true, source: 'session' };
    return { type: 'vault:ack', id: request.id, ok: true };
  });
  const store = createIpcKeyStore(channel);
  assert.equal(await store.load(), null);
  assert.equal(store.persistent, false);
  assert.equal(await store.save(KEY), 'session');
  assert.equal(store.persistent, false);
  await store.remove();
  assert.deepEqual(seen, ['vault:load', 'vault:save', 'vault:remove'], 'both save and remove reach the parent vault to clear any stale encrypted file');
});

test('takeKeyStore consumes EZRABOT_SECRET_BRIDGE once and chooses IPC or session store', async () => {
  const channel = fakeChannel(request => ({ type: 'vault:loaded', id: request.id, persistent: true, key: KEY }));
  const env: NodeJS.ProcessEnv = { EZRABOT_SECRET_BRIDGE: '1', PATH: '/bin' };
  const bridged = takeKeyStore(env, channel);
  assert.deepEqual(env, { PATH: '/bin' }, 'the marker is stripped from process.env');
  assert.equal(await bridged.load(), KEY);
  assert.equal(bridged.persistent, true);

  const session = takeKeyStore({ PATH: '/bin' }, channel);
  assert.equal(await session.load(), null);
  assert.equal(session.persistent, false);
});

test('the server and the desktop vault name the same slots', () => {
  const desktop = readFileSync(new URL('../../../desktop/src/secret-vault.ts', import.meta.url), 'utf8');
  const declared = /export const VAULT_SLOTS = \[([^\]]*)\] as const;/.exec(desktop)?.[1];
  assert.ok(declared, 'desktop/src/secret-vault.ts declares VAULT_SLOTS');
  assert.deepEqual(declared.split(',').map(slot => slot.trim().replace(/^'|'$/g, '')), [...VAULT_SLOTS]);
});

test('channel and search tokens pass the key pattern and travel in their own slot, Composio without one', async () => {
  // Synthetic tokens shaped like the real ones.
  const tokens = {
    telegram: '123456789:AAH-synthetique_Telegram0123456789',
    'slack-app': 'xapp-1-A0SYNTH-0123456789-abcdef0123456789',
    'slack-bot': 'xoxb-0123456789-0123456789-synthetique',
    brave: 'BSAsynthetique0123456789abcdef',
    tavily: 'tvly-synthetique-0123456789',
    honcho: 'hch-test-honcho-0123456789',
  } as const;
  for (const [slot, token] of Object.entries(tokens)) assert.equal(isValidProviderKey(token), true, slot);

  const vault = new Map<string, string>();
  const sent: (string | undefined)[] = [];
  const channel = fakeChannel(request => {
    sent.push(request.slot);
    const slot = request.slot ?? 'composio';
    if (request.type === 'vault:save') {
      vault.set(slot, request.key);
      return { type: 'vault:ack', id: request.id, ok: true, source: 'vault' };
    }
    if (request.type === 'vault:load') return { type: 'vault:loaded', id: request.id, persistent: true, key: vault.get(slot) ?? null };
    vault.delete(slot);
    return { type: 'vault:ack', id: request.id, ok: true };
  });
  const store = createIpcKeyStore(channel);
  for (const [slot, token] of Object.entries(tokens) as [keyof typeof tokens, string][]) {
    assert.equal(await store.save(token, slot), 'vault');
    assert.equal(await store.load(slot), token);
  }
  await store.save(KEY);
  await store.remove('slack-bot');
  assert.equal(await store.load('slack-bot'), null);
  assert.equal(await store.load('slack-app'), tokens['slack-app']);
  assert.equal(await store.load(), KEY);
  assert.equal(sent.filter(slot => slot === undefined).length, 2, 'the Composio key never names a slot');
  assert.equal(sent.includes('composio'), false);
});
