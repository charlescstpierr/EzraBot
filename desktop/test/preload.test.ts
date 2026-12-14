import assert from 'node:assert/strict';
import Module from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

test('the preload exposes one frozen, read-only object and nothing else; the update button only listens on its channel', () => {
  const exposed: Record<string, unknown> = {};
  const used: string[] = [];
  const listened: string[] = [];
  const electron = new Proxy({
    contextBridge: { exposeInMainWorld: (name: string, value: unknown) => { exposed[name] = value; } },
    ipcRenderer: { on: (channel: string) => { listened.push(channel); } },
  }, { get: (target, key: string) => { used.push(key); return (target as Record<string, unknown>)[key]; } });
  const loaded: { type: string; once: unknown }[] = [];
  const document = { addEventListener: (type: string, _listener: unknown, options: { once?: boolean }) => loaded.push({ type, once: options.once }) };
  const load = (Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown })._load;
  (Module as unknown as { _load: typeof load })._load = (request, ...rest) => request === 'electron' ? electron : load(request, ...rest);
  const argv = process.argv;
  process.argv = [...argv, '--ezrabot-version=9.9.9'];
  (globalThis as { document?: unknown }).document = document;
  try {
    require(join(__dirname, '../src/preload.js'));
  } finally {
    (Module as unknown as { _load: typeof load })._load = load;
    process.argv = argv;
    delete (globalThis as { document?: unknown }).document;
  }
  assert.deepEqual(used, ['contextBridge', 'ipcRenderer']);
  assert.deepEqual(Object.keys(exposed), ['ezrabotDesktop']);
  const api = exposed.ezrabotDesktop as Record<string, unknown>;
  assert.deepEqual(api, { version: '9.9.9', platform: process.platform });
  assert.ok(Object.isFrozen(api));
  assert.ok(Object.values(api).every(value => typeof value === 'string'), 'no function crosses the bridge');
  assert.deepEqual(listened, ['desktop:update:view']);
  assert.deepEqual(loaded, [{ type: 'DOMContentLoaded', once: true }], 'the button waits for the page');
});
