import assert from 'node:assert/strict';
import Module from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

type Listener = (event: { isTrusted: boolean }) => void;

/** Loads the preview preload against a fake Electron and a fake page: the stop button, the hint and the image. */
function load() {
  const used: string[] = [];
  const sent: string[] = [];
  const views = new Map<string, (event: unknown, view: unknown) => void>();
  const electron = new Proxy({
    ipcRenderer: { on: (channel: string, listener: (event: unknown, view: unknown) => void) => views.set(channel, listener), send: (channel: string) => sent.push(channel) },
  }, { get: (target, key: string) => { used.push(key); return (target as Record<string, unknown>)[key]; } });
  class FakeButton {
    click: Listener | null = null;
    focused = false;
    addEventListener(_type: string, listener: Listener) { this.click = listener; }
    focus() { this.focused = true; }
  }
  class FakeImage {
    src = '';
    hidden = true;
  }
  const stop = new FakeButton();
  const hint = { textContent: '', hidden: false };
  const image = new FakeImage();
  let ready: (() => void) | null = null;
  const document = {
    addEventListener: (_type: string, listener: () => void) => { ready = listener; },
    getElementById: (id: string) => ({ stop, hint, frame: image })[id] ?? null,
  };
  const globals = globalThis as Record<string, unknown>;
  const load = (Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown })._load;
  (Module as unknown as { _load: typeof load })._load = (request, ...rest) => request === 'electron' ? electron : load(request, ...rest);
  Object.assign(globals, { document, HTMLButtonElement: FakeButton, HTMLImageElement: FakeImage });
  try {
    require(join(__dirname, '../src/share-preview-preload.js'));
  } finally {
    (Module as unknown as { _load: typeof load })._load = load;
  }
  const restore = () => { for (const key of ['document', 'HTMLButtonElement', 'HTMLImageElement']) delete globals[key]; };
  return { used, sent, views, stop, hint, image, restore, ready: () => ready?.() };
}

test('the preview preload exposes nothing, draws the newest image and stops only on a real click', t => {
  const preload = load();
  t.after(preload.restore);
  assert.deepEqual(preload.used, ['ipcRenderer'], 'no contextBridge: the page gets no API');
  assert.deepEqual([...preload.views.keys()], ['share:view']);
  const view = preload.views.get('share:view')!;
  view({}, { kind: 'previewing' });
  preload.ready();
  assert.equal(preload.stop.focused, true, 'Arrêter has the keyboard focus');
  assert.match(preload.hint.textContent, /Fenêtre choisie/);
  view({}, { kind: 'frame', jpeg: '/9j/AA==' });
  assert.equal(preload.image.src, 'data:image/jpeg;base64,/9j/AA==');
  assert.equal(preload.image.hidden, false);
  assert.equal(preload.hint.hidden, true);
  preload.stop.click?.({ isTrusted: false });
  assert.deepEqual(preload.sent, [], 'a scripted click does nothing');
  preload.stop.click?.({ isTrusted: true });
  assert.deepEqual(preload.sent, ['share:stop']);
});
