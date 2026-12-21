import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { z } from 'zod';
import {
  DesktopBridgeError,
  createIpcDesktopBridge,
  createNoopDesktopBridge,
  isDesktopIpcReply,
  takeDesktopBridges,
  type DesktopIpcRequest,
} from '../src/desktop-bridge.js';
import {
  DesktopSettingsPatchSchema,
  DesktopSettingsSchema,
  DesktopSettingsReplySchema,
  IntegrationRemoveInputSchema,
  IntegrationSaveInputSchema,
  IntegrationsConfigReplySchema,
  type IntegrationsConfigView,
} from '../src/integrations-config-protocol.js';
import { createIpcKeyStore, type IpcChannel, type VaultIpcRequest } from '../src/provider-key.js';

const SETTINGS = { keepInBackground: true, notifications: false, startAtLogin: false, localDictation: false };

/** A parent process: answers each request with `answer`, after `delay` ms. Null sends nothing back. */
function fakeParent(answer: (request: VaultIpcRequest | DesktopIpcRequest) => object | null, delay = (_request: VaultIpcRequest | DesktopIpcRequest) => 0) {
  const emitter = new EventEmitter();
  const sent: (VaultIpcRequest | DesktopIpcRequest)[] = [];
  const channel: IpcChannel = {
    send(message) {
      sent.push(message);
      const reply = answer(message);
      if (reply) setTimeout(() => emitter.emit('message', reply), delay(message));
      return true;
    },
    on(event, listener) { emitter.on(event, listener); },
    off(event, listener) { emitter.off(event, listener); },
  };
  return { channel, sent, emitter };
}

test('outside the desktop app the bridge reports nothing to configure and refuses changes', async () => {
  const bridge = createNoopDesktopBridge();
  assert.equal(bridge.available, false);
  assert.deepEqual(await bridge.getSettings(), { available: false, settings: null, logsDir: null });
  await assert.rejects(bridge.updateSettings({ notifications: true }), DesktopBridgeError);
  await assert.rejects(bridge.openLogs(), DesktopBridgeError);
});

test('the IPC bridge reads, changes the desktop settings and opens the logs through the parent', async () => {
  let current = { ...SETTINGS };
  const { channel, sent } = fakeParent(request => {
    if (request.type === 'desktop:settings:get') return { type: 'desktop:settings', id: request.id, ok: true, settings: current, logsDir: '/home/u/.config/EzraBot/logs' };
    if (request.type === 'desktop:settings:set') {
      current = DesktopSettingsSchema.parse({ ...current, ...request.patch });
      return { type: 'desktop:settings', id: request.id, ok: true, settings: current, logsDir: '/home/u/.config/EzraBot/logs' };
    }
    return { type: 'desktop:ack', id: request.id, ok: true };
  });
  const bridge = createIpcDesktopBridge(channel);
  assert.equal(bridge.available, true);
  assert.deepEqual(await bridge.getSettings(), { available: true, settings: SETTINGS, logsDir: '/home/u/.config/EzraBot/logs' });
  const updated = await bridge.updateSettings({ startAtLogin: true });
  assert.equal(updated.settings?.startAtLogin, true);
  assert.equal(DesktopSettingsReplySchema.safeParse({ ok: true, ...updated }).success, true);
  await bridge.openLogs();
  assert.deepEqual(sent.map(request => request.type), ['desktop:settings:get', 'desktop:settings:set', 'desktop:logs:open']);
});

test('a setting changed from the tray reaches the server unasked, and only that message calls the listener', () => {
  const { channel, emitter } = fakeParent(() => null);
  const bridge = createIpcDesktopBridge(channel);
  let changes = 0;
  bridge.onSettingsChanged(() => { changes += 1; });
  emitter.emit('message', { type: 'vault:loaded', id: 'x', persistent: true, key: null });
  emitter.emit('message', { type: 'desktop:settings', id: 'y', ok: true, settings: SETTINGS });
  emitter.emit('message', null);
  assert.equal(changes, 0, 'replies to requests are not changes');
  emitter.emit('message', { type: 'desktop:settings:changed' });
  assert.equal(changes, 1);
  createNoopDesktopBridge().onSettingsChanged(() => { changes += 1; });
  assert.equal(changes, 1, 'outside the desktop app nothing ever calls it');
});

test('a refusal, a malformed reply, a silent parent or a closed channel each reject with a clear error', async () => {
  const refused = createIpcDesktopBridge(fakeParent(request => ({ type: 'desktop:ack', id: request.id, ok: false, message: 'Dossier introuvable.' })).channel);
  await assert.rejects(refused.openLogs(), { name: 'Error', message: 'Dossier introuvable.' });
  await assert.rejects(refused.getSettings(), DesktopBridgeError);

  const malformed = createIpcDesktopBridge(fakeParent(request => ({ type: 'desktop:settings', id: request.id, ok: true, settings: { ...SETTINGS, extra: 1 } })).channel);
  await assert.rejects(malformed.getSettings(), /Réglages du bureau invalides/);

  // An older desktop parent ignores desktop requests: the bridge times out instead of hanging.
  const silent = createIpcDesktopBridge(fakeParent(() => null).channel, 20);
  await assert.rejects(silent.getSettings(), /^Error: desktop:timeout$/);

  const closed: IpcChannel = { send: () => false, on() {}, off() {} };
  await assert.rejects(createIpcDesktopBridge(closed).openLogs(), /desktop:closed/);
});

test('vault and desktop messages share one channel without answering each other', async () => {
  // The desktop reply arrives first, then a stray desktop reply reuses the vault id: only the vault reply resolves the key load.
  const { channel, emitter } = fakeParent(
    request => {
      if (request.type === 'vault:load') {
        setTimeout(() => emitter.emit('message', { type: 'desktop:ack', id: request.id, ok: true }), 0);
        return { type: 'vault:loaded', id: request.id, persistent: true, key: 'ak_synthetique_0123456789' };
      }
      if (request.type === 'desktop:settings:get') {
        setTimeout(() => emitter.emit('message', { type: 'vault:ack', id: request.id, ok: true }), 0);
        return { type: 'desktop:settings', id: request.id, ok: true, settings: SETTINGS };
      }
      return null;
    },
    request => (request.type === 'vault:load' ? 15 : 5),
  );
  const keys = createIpcKeyStore(channel);
  const desktop = createIpcDesktopBridge(channel);
  const [key, view] = await Promise.all([keys.load(), desktop.getSettings()]);
  assert.equal(key, 'ak_synthetique_0123456789');
  assert.deepEqual(view, { available: true, settings: SETTINGS, logsDir: null });
  assert.equal(emitter.listenerCount('message'), 0, 'every listener is removed after its reply');
});

test('isDesktopIpcReply accepts desktop replies only', () => {
  assert.equal(isDesktopIpcReply({ type: 'desktop:settings', id: 'a', ok: true }), true);
  assert.equal(isDesktopIpcReply({ type: 'desktop:ack', id: 'a', ok: false, message: 'x' }), true);
  for (const value of [null, 'desktop:ack', { type: 'vault:ack', id: 'a', ok: true }, { type: 'vault:loaded', id: 'a', persistent: true, key: null },
    { type: 'desktop:ack', ok: true }, { type: 'desktop:ack', id: 1, ok: true }, { type: 'desktop:ack', id: 'a', ok: 'yes' }]) {
    assert.equal(isDesktopIpcReply(value), false, JSON.stringify(value));
  }
});

test('takeDesktopBridges consumes EZRABOT_SECRET_BRIDGE once for both the key store and the desktop bridge', async () => {
  const { channel } = fakeParent(request => request.type === 'vault:load'
    ? { type: 'vault:loaded', id: request.id, persistent: true, key: 'ak_synthetique_0123456789' }
    : { type: 'desktop:settings', id: request.id, ok: true, settings: SETTINGS });
  const env: NodeJS.ProcessEnv = { EZRABOT_SECRET_BRIDGE: '1', PATH: '/bin' };
  const bridged = takeDesktopBridges(env, channel);
  assert.deepEqual(env, { PATH: '/bin' });
  assert.equal(bridged.desktop.available, true);
  assert.equal((await bridged.desktop.getSettings()).settings?.keepInBackground, true);
  assert.equal(await bridged.keyStore.load(), 'ak_synthetique_0123456789');

  for (const [plain, given] of [[{ PATH: '/bin' }, channel], [{ EZRABOT_SECRET_BRIDGE: '1' }, undefined]] as const) {
    const alone = takeDesktopBridges({ ...plain }, given);
    assert.equal(alone.desktop.available, false);
    assert.equal(alone.keyStore.persistent, false);
    assert.equal(await alone.keyStore.load(), null);
  }
});

test('save inputs accept each section and reject unknown fields or the wrong provider fields', () => {
  const valid = [
    { section: 'telegram', token: '123456789:AAH-synthetique' },
    { section: 'slack', appToken: 'xapp-1-synthetique', botToken: 'xoxb-synthetique' },
    { section: 'slack', botUserId: 'U0123ABCD' },
    { section: 'honcho', baseUrl: 'https://api.honcho.dev', workspacePrefix: 'ezra_bot', apiKey: 'hch-synthetique', timeoutMs: 10_000 },
    { section: 'honcho', baseUrl: 'https://api.honcho.dev', workspacePrefix: 'ezra' },
    { section: 'webSearch', provider: 'searxng', baseUrl: 'http://127.0.0.1:8888', local: true },
    { section: 'webSearch', provider: 'brave', apiKey: 'BSAsynthetique' },
    { section: 'webSearch', provider: 'tavily' },
    { section: 'budget', budget: 'web', callsPerDay: 50 },
    { section: 'budget', budget: 'local', callsPerDay: 10, spendPerDayUsdMicros: null },
    { section: 'podman', browserImage: 'localhost/ezrabot-browser:1' },
    { section: 'mobile', url: 'https://ezra.local:8443', certPath: '/etc/ezra/cert.pem', keyPath: '/etc/ezra/key.pem', allowedOrigins: ['https://ezra.local:8443'] },
  ];
  for (const input of valid) assert.equal(IntegrationSaveInputSchema.safeParse(input).success, true, JSON.stringify(input));

  const invalid = [
    { section: 'telegram' },
    { section: 'telegram', token: 'x', extra: true },
    { section: 'slack' },
    { section: 'slack', appToken: 'xapp-1', signingSecret: 's' },
    { section: 'honcho', baseUrl: 'https://api.honcho.dev', workspacePrefix: 'avec espace' },
    { section: 'webSearch', provider: 'searxng', baseUrl: 'http://127.0.0.1:8888', apiKey: 'k' },
    { section: 'webSearch', provider: 'brave', baseUrl: 'http://127.0.0.1:8888' },
    { section: 'webSearch', provider: 'google', apiKey: 'k' },
    { section: 'webSearch', baseUrl: 'http://127.0.0.1:8888' },
    { section: 'webSearch', provider: 'tavily', timeoutMs: 0 },
    { section: 'budget', budget: 'Web', callsPerDay: 1 },
    { section: 'budget', budget: 'web', callsPerDay: -1 },
    { section: 'budget', budget: 'web', callsPerDay: 1.5 },
    { section: 'podman', sandboxImage: '' },
    // The page never names the binary the server runs.
    { section: 'podman', browserImage: 'localhost/ezrabot-browser:1', podmanBin: '/usr/bin/podman' },
    { section: 'mobile', url: 'https://ezra.local', certPath: '/c.pem' },
    { section: 'desktop', keepInBackground: true },
  ];
  for (const input of invalid) assert.equal(IntegrationSaveInputSchema.safeParse(input).success, false, JSON.stringify(input));
});

test('remove inputs name a section, and a budget reset names its budget', () => {
  for (const section of ['telegram', 'slack', 'honcho', 'webSearch', 'podman', 'mobile']) {
    assert.equal(IntegrationRemoveInputSchema.safeParse({ section }).success, true, section);
  }
  assert.equal(IntegrationRemoveInputSchema.safeParse({ section: 'budget', budget: 'web' }).success, true);
  for (const input of [{ section: 'budget' }, { section: 'telegram', token: 'x' }, { section: 'composio' }, {}]) {
    assert.equal(IntegrationRemoveInputSchema.safeParse(input).success, false, JSON.stringify(input));
  }
});

test('a desktop settings patch needs at least one known setting', () => {
  assert.equal(DesktopSettingsPatchSchema.safeParse({ notifications: true }).success, true);
  for (const patch of [{}, { notifications: 'yes' }, { keepInBackground: true, theme: 'dark' }]) {
    assert.equal(DesktopSettingsPatchSchema.safeParse(patch).success, false, JSON.stringify(patch));
  }
});

/** Every object key a schema can carry, at any depth. */
function keysOf(schema: z.ZodType): string[] {
  const def = schema.def as { type: string; shape?: Record<string, z.ZodType>; element?: z.ZodType; innerType?: z.ZodType };
  if (def.type === 'object' && def.shape) return Object.entries(def.shape).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
  if (def.type === 'array' && def.element) return keysOf(def.element);
  if ((def.type === 'nullable' || def.type === 'optional') && def.innerType) return keysOf(def.innerType);
  return [];
}

test('the integrations and desktop views can never carry a secret back', () => {
  for (const schema of [IntegrationsConfigReplySchema, DesktopSettingsReplySchema]) {
    const keys = keysOf(schema);
    assert.ok(keys.length > 5);
    for (const key of keys) assert.doesNotMatch(key, /token|secret|password|apikey|^key$/i, key);
  }

  const view: IntegrationsConfigView = {
    vaultPersistent: true,
    channels: { telegram: { configured: true, source: 'vault', persistent: true }, slack: { configured: false, source: null, persistent: false } },
    honcho: { configured: true, source: 'env', persistent: true, baseUrl: 'https://api.honcho.dev', workspacePrefix: 'ezra', timeoutMs: 10_000 },
    webSearch: { configured: true, source: 'settings', persistent: true, provider: 'searxng', baseUrl: 'http://127.0.0.1:8888', local: true },
    budgets: [{ budget: 'web', callsPerDay: 100, spendPerDayUsdMicros: null, source: 'default', editable: true, capabilities: ['web.search'] }],
    podman: { configured: false, source: null, podmanBin: 'podman', podmanAvailable: null },
    mobile: { configured: false, source: null, running: false, allowedOrigins: [], lastError: null },
  };
  assert.equal(IntegrationsConfigReplySchema.safeParse({ ok: true, ...view }).success, true);
  const leaks = [
    { ...view, channels: { ...view.channels, telegram: { ...view.channels.telegram, token: '123:abc' } } },
    { ...view, honcho: { ...view.honcho, apiKey: 'hch-synthetique' } },
    { ...view, webSearch: { ...view.webSearch, apiKey: 'BSAsynthetique' } },
    { ...view, apiKey: 'x' },
  ];
  for (const leak of leaks) assert.equal(IntegrationsConfigReplySchema.safeParse({ ok: true, ...leak }).success, false);
});
