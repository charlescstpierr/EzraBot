import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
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
