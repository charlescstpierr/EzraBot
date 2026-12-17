import assert from 'node:assert/strict';
import Module from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

type ModeApi = {
  enter: (botId: unknown, threadId: unknown) => Promise<unknown>;
  leave: () => Promise<unknown>;
  onEnded: (listener: (ended: unknown) => void) => () => void;
};

test('the preload exposes one frozen object and nothing else; the update button only listens on its channel', async () => {
  const exposed: Record<string, unknown> = {};
  const used: string[] = [];
  const listened: string[] = [];
  const invoked: unknown[][] = [];
  const relays = new Map<string, (event: unknown, value: unknown) => void>();
  const electron = new Proxy({
    contextBridge: { exposeInMainWorld: (name: string, value: unknown) => { exposed[name] = value; } },
    ipcRenderer: {
      on: (channel: string, relay: (event: unknown, value: unknown) => void) => { listened.push(channel); relays.set(channel, relay); },
      off: (channel: string) => { relays.delete(channel); },
      invoke: async (...args: unknown[]) => { invoked.push(args); return { ok: true }; },
    },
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
  assert.deepEqual(Object.keys(api), ['version', 'platform', 'mode']);
  assert.deepEqual([api.version, api.platform], ['9.9.9', process.platform]);
  assert.ok(Object.isFrozen(api));
  const mode = api.mode as ModeApi;
  assert.ok(Object.isFrozen(mode));
  assert.deepEqual(Object.keys(mode), ['enter', 'leave', 'onEnded'], 'only the three desktop mode calls cross the bridge');
  assert.deepEqual(listened, ['desktop:update:view']);
  assert.deepEqual(loaded, [{ type: 'DOMContentLoaded', once: true }], 'the button waits for the page');

  // A page script alone cannot open the mode: main is asked only during a real gesture of the person.
  const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const gesture = (isActive: boolean) => Object.defineProperty(globalThis, 'navigator', { value: { userActivation: { isActive } }, configurable: true });
  try {
    gesture(false);
    assert.deepEqual(await mode.enter('pixel', 'pixel'), { ok: false, message: 'Ouvrez le mode bureau avec le bouton du chat.' });
    assert.deepEqual(invoked, []);
    gesture(true);
    await mode.enter('pixel', { toString: () => 'th_2' });
    await mode.leave();
    assert.deepEqual(invoked, [['desktop:mode:enter', 'pixel', 'th_2'], ['desktop:mode:leave']], 'arguments cross as plain strings');
  } finally {
    if (navigator) Object.defineProperty(globalThis, 'navigator', navigator);
  }
  const ended: unknown[] = [];
  const stop = mode.onEnded(value => ended.push(value));
  relays.get('desktop:mode:ended')?.({ sender: 'main' }, { generation: 2, reason: 'left' });
  stop();
  assert.equal(relays.has('desktop:mode:ended'), false, 'the listener stops');
  assert.deepEqual(ended, [{ generation: 2, reason: 'left' }], 'the page never sees the IPC event');
});
