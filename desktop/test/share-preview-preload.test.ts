import assert from 'node:assert/strict';
import Module from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

type Listener = (event: { isTrusted: boolean }) => void;

/** Loads the preview preload against a fake Electron and a fake page: the stop button, the hint and the image. */
function load(options: { withButton?: boolean } = {}) {
  const used: string[] = [];
  const sent: [string, ...unknown[]][] = [];
  const views = new Map<string, (event: unknown, view: unknown) => void>();
  const electron = new Proxy({
    ipcRenderer: {
      on: (channel: string, listener: (event: unknown, view: unknown) => void) => views.set(channel, listener),
      send: (channel: string, ...args: unknown[]) => sent.push([channel, ...args]),
    },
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
    naturalWidth = 300;
    naturalHeight = 200;
    style = { props: {} as Record<string, string>, setProperty(name: string, value: string) { this.props[name] = value; } };
    removeAttribute(name: string) { if (name === 'src') this.src = ''; }
    decodes = true;
    decode() { return this.decodes ? Promise.resolve() : Promise.reject(new Error('EncodingError')); }
  }
  const stop = new FakeButton();
  const hint = { hidden: false };
  const hintTitle = { textContent: '' };
  const hintText = { textContent: '' };
  const image = new FakeImage();
  const frames: (() => void)[] = [];
  let ready: (() => void) | null = null;
  const document = {
    addEventListener: (_type: string, listener: () => void) => { ready = listener; },
    getElementById: (id: string) =>
      ({ stop: options.withButton === false ? null : stop, hint, 'hint-title': hintTitle, 'hint-text': hintText, frame: image })[id] ?? null,
  };
  const globals = globalThis as Record<string, unknown>;
  const load = (Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown })._load;
  (Module as unknown as { _load: typeof load })._load = (request, ...rest) => request === 'electron' ? electron : load(request, ...rest);
  Object.assign(globals, {
    document, HTMLButtonElement: FakeButton, HTMLImageElement: FakeImage, devicePixelRatio: 2, requestAnimationFrame: (cb: () => void) => frames.push(cb),
  });
  try {
    delete require.cache[require.resolve(join(__dirname, '../src/share-preview-preload.js'))];
    require(join(__dirname, '../src/share-preview-preload.js'));
  } finally {
    (Module as unknown as { _load: typeof load })._load = load;
  }
  const restore = () => { for (const key of ['document', 'HTMLButtonElement', 'HTMLImageElement', 'devicePixelRatio', 'requestAnimationFrame']) delete globals[key]; };
  /** Runs the pending decode, then one animation frame. */
  const nextFrame = async () => {
    await new Promise(resolve => setImmediate(resolve));
    for (const cb of frames.splice(0)) cb();
  };
  return { used, sent, views, stop, hint, hintTitle, hintText, image, restore, nextFrame, ready: () => ready?.() };
}

test('the preview preload exposes nothing and says it is ready only once Arrêter listens', t => {
  const preload = load();
  t.after(preload.restore);
  assert.deepEqual(preload.sent, [], 'nothing before the page is there');
  preload.ready();
  assert.deepEqual([...new Set(preload.used)], ['ipcRenderer'], 'no contextBridge: the page gets no API');
  assert.deepEqual(preload.sent, [['share:ready']]);
  assert.ok(preload.stop.click, 'the stop listener exists before readiness is sent');
  assert.equal(preload.stop.focused, true, 'Arrêter has the keyboard focus');
  preload.stop.click?.({ isTrusted: false });
  assert.deepEqual(preload.sent, [['share:ready']], 'a scripted click does nothing');
  preload.stop.click?.({ isTrusted: true });
  assert.deepEqual(preload.sent.at(-1), ['share:stop']);
});

test('without its Arrêter button the preview never says it is ready', t => {
  const preload = load({ withButton: false });
  t.after(preload.restore);
  preload.ready();
  assert.deepEqual(preload.sent, []);
});

test('an image is acknowledged only once decoded and painted; a broken one is reported', async t => {
  const preload = load();
  t.after(preload.restore);
  preload.ready();
  const view = preload.views.get('share:view')!;
  view({}, { kind: 'chosen' });
  assert.equal(preload.hintTitle.textContent, 'Fenêtre choisie');
  assert.match(preload.hintText.textContent, /aperçu apparaît/);
  view({}, { kind: 'frame', jpeg: '/9j/AA==' });
  assert.equal(preload.image.src, 'data:image/jpeg;base64,/9j/AA==');
  assert.equal(preload.image.hidden, true, 'not shown before decoding');
  await preload.nextFrame();
  assert.equal(preload.image.hidden, false);
  assert.equal(preload.hint.hidden, true);
  assert.deepEqual(preload.image.style.props, { '--ratio': '1.5', '--zoom-limit': '300px' }, 'keeps its shape and grows to at most twice its device pixels');
  assert.equal(preload.sent.length, 1, 'not acknowledged before the frame that draws it was painted');
  await preload.nextFrame();
  await preload.nextFrame();
  assert.deepEqual(preload.sent.at(-1), ['share:painted', true]);

  preload.image.decodes = false;
  view({}, { kind: 'frame', jpeg: '/9j/AA==' });
  await preload.nextFrame();
  assert.deepEqual(preload.sent.at(-1), ['share:painted', false]);
});
