import assert from 'node:assert/strict';
import Module from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

type ModeApi = {
  enter: (botId: unknown, threadId: unknown) => Promise<unknown>;
  leave: (target?: unknown) => Promise<unknown>;
  report: (state: unknown) => void;
  onEnded: (listener: (ended: unknown) => void) => () => void;
  onDictated: (listener: (send: unknown) => void) => () => void;
  dictatedResult: (raw: unknown) => void;
  onDraftReturned: (listener: (draft: unknown) => void) => () => void;
};

type FakeListener = (event: unknown) => void;
class FakeNode {
  className = '';
  type = '';
  disabled = false;
  title = '';
  isConnected = true;
  root: unknown;
  getRootNode() { return this.root; }
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  children: FakeNode[] = [];
  listeners = new Map<string, FakeListener[]>();
  shadow: { mode: string; adoptedStyleSheets: unknown[]; children: FakeNode[]; append(...nodes: FakeNode[]): void } | null = null;
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  append(...nodes: FakeNode[]) { this.children.push(...nodes); }
  addEventListener(type: string, listener: FakeListener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  dispatchEvent(event: { type: string; isTrusted?: boolean }) {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
    return true;
  }
  attachShadow(init: { mode: string }) {
    this.shadow = {
      mode: init.mode,
      adoptedStyleSheets: [],
      children: [],
      append: (...nodes: FakeNode[]) => { for (const node of nodes) node.root = this.shadow; this.shadow!.children.push(...nodes); },
    };
    return this.shadow;
  }
}

test('the preload exposes one frozen object and binds desktop mode opening strictly to a trusted click on its button', async () => {
  const exposed: Record<string, unknown> = {};
  const used: string[] = [];
  const listened: string[] = [];
  const invoked: unknown[][] = [];
  const sent: unknown[][] = [];
  const relays = new Map<string, (event: unknown, value: unknown) => void>();
  const electron = new Proxy({
    contextBridge: { exposeInMainWorld: (name: string, value: unknown) => { exposed[name] = value; } },
    ipcRenderer: {
      on: (channel: string, relay: (event: unknown, value: unknown) => void) => { listened.push(channel); relays.set(channel, relay); },
      off: (channel: string) => { relays.delete(channel); },
      invoke: async (...args: unknown[]) => { invoked.push(args); return { ok: true }; },
      send: (...args: unknown[]) => { sent.push(args); },
    },
  }, { get: (target, key: string) => { used.push(key); return (target as Record<string, unknown>)[key]; } });

  const modeSlot = new FakeNode();
  const domReady: (() => void)[] = [];
  const loaded: { type: string; once: unknown }[] = [];
  const document = {
    body: new FakeNode(),
    getElementById: (id: string) => (id === 'ez-desktop-mode' ? modeSlot : null),
    createElement: () => new FakeNode(),
    createElementNS: () => new FakeNode(),
    addEventListener: (type: string, listener: () => void, options: { once?: boolean }) => {
      loaded.push({ type, once: options.once });
      if (type === 'DOMContentLoaded') domReady.push(listener);
    },
  };
  const globals = globalThis as Record<string, unknown>;
  const saved = {
    document: globals.document,
    CSSStyleSheet: globals.CSSStyleSheet,
    MutationObserver: globals.MutationObserver,
    CustomEvent: globals.CustomEvent,
  };
  globals.document = document;
  globals.CSSStyleSheet = class { replaceSync() {} };
  globals.MutationObserver = class { observe() {} disconnect() {} };
  globals.CustomEvent = class { constructor(public type: string) {} };

  const load = (Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown })._load;
  (Module as unknown as { _load: typeof load })._load = (request, ...rest) => request === 'electron' ? electron : load(request, ...rest);
  const argv = process.argv;
  process.argv = [...argv, '--ezrabot-version=9.9.9'];
  try {
    delete require.cache[require.resolve(join(__dirname, '../src/preload.js'))];
    require(join(__dirname, '../src/preload.js'));
  } finally {
    (Module as unknown as { _load: typeof load })._load = load;
    process.argv = argv;
  }

  try {
    assert.deepEqual([...new Set(used)], ['contextBridge', 'ipcRenderer'], 'the preload touches no other Electron module');
    for (const run of domReady) run();
    assert.deepEqual(Object.keys(exposed), ['ezrabotDesktop']);
    const api = exposed.ezrabotDesktop as Record<string, unknown>;
    assert.deepEqual(Object.keys(api), ['version', 'platform', 'mode']);
    assert.deepEqual([api.version, api.platform], ['9.9.9', process.platform]);
    assert.ok(Object.isFrozen(api));
    const mode = api.mode as ModeApi;
    assert.ok(Object.isFrozen(mode));
    assert.deepEqual(Object.keys(mode), ['enter', 'leave', 'report', 'onEnded', 'onDictated', 'dictatedResult', 'onDraftReturned'],
      'only the seven desktop mode calls cross the bridge');
    assert.deepEqual(listened, ['desktop:mode:draft', 'desktop:mode:summon', 'desktop:update:view']);
    assert.deepEqual(loaded, [{ type: 'DOMContentLoaded', once: true }], 'the buttons wait for the page');

    // Clear startup update view invoke.
    invoked.length = 0;

    // Scripted call without clicking the real mode button is refused.
    assert.deepEqual(await mode.enter('pixel', 'pixel'), { ok: false, message: 'Ouvrez le mode bureau avec le bouton du chat.' });
    assert.deepEqual(invoked, []);

    assert.equal(modeSlot.shadow?.mode, 'closed');
    const button = modeSlot.shadow?.children[0];
    assert.ok(button, 'preload mounted the real mode button inside #ez-desktop-mode');
    assert.equal(button.attrs.get('aria-label'), 'Passer en mode bureau');

    let toggled = 0;
    let enterResult: Promise<unknown> | null = null;
    modeSlot.addEventListener('ez-desktop-mode-toggle', () => {
      toggled += 1;
      enterResult = mode.enter('pixel', 'th_2');
    });

    // Untrusted synthetic click does not arm enter.
    button.dispatchEvent({ type: 'click', isTrusted: false });
    assert.equal(toggled, 0);
    assert.deepEqual(invoked, []);

    button.root = modeSlot;
    button.dispatchEvent({ type: 'click', isTrusted: true });
    assert.equal(toggled, 0);
    assert.deepEqual(invoked, []);
    button.root = modeSlot.shadow;
    button.dispatchEvent({ type: 'click', isTrusted: true });
    assert.equal(toggled, 1);
    assert.deepEqual(await enterResult, { ok: true });
    assert.deepEqual(invoked, [['desktop:mode:enter', 'pixel', 'th_2']]);

    // A second call right after the click is refused.
    assert.deepEqual(await mode.enter('pixel', 'th_2'), { ok: false, message: 'Ouvrez le mode bureau avec le bouton du chat.' });

    // Non-string arguments are rejected even during a trusted click.
    invoked.length = 0;
    modeSlot.listeners.set('ez-desktop-mode-toggle', [() => {
      enterResult = mode.enter('pixel', { toString: () => 'th_2' });
    }]);
    button.dispatchEvent({ type: 'click', isTrusted: true });
    assert.deepEqual(await enterResult, { ok: false, message: 'Ouvrez le mode bureau avec le bouton du chat.' });
    assert.deepEqual(invoked, []);

    // Leave forwards validated targets and strips invalid fields.
    await mode.leave();
    await mode.leave({ generation: 2, botId: 'pixel', threadId: 'th_2', extra: 'ignored' });
    assert.deepEqual(invoked, [
      ['desktop:mode:leave', undefined],
      ['desktop:mode:leave', { generation: 2, botId: 'pixel', threadId: 'th_2' }],
    ]);

    // The page tells the widget what the thread does; the preload passes three checked fields only.
    mode.report({ generation: 2, activity: 'thinking', reply: 'r'.repeat(900), extra: 'x' });
    mode.report({ generation: '2', activity: 'thinking', reply: '' });
    mode.report(null);
    assert.deepEqual(sent, [['desktop:mode:report', { generation: 2, activity: 'thinking', reply: 'r'.repeat(600) }]]);

    // The tray or Ctrl+Alt+W, from main only, opens the mode on the thread shown, as the button would.
    invoked.length = 0;
    let summoned: Promise<unknown> | null = null;
    modeSlot.listeners.set('ez-desktop-mode-toggle', [() => { summoned = mode.enter('pixel', 'th_2'); }]);
    modeSlot.dataset.active = '1';
    relays.get('desktop:mode:summon')?.({ sender: 'main' }, undefined);
    assert.equal(summoned, null, 'an open mode is not toggled off by a summon');
    modeSlot.dataset.active = '0';
    relays.get('desktop:mode:summon')?.({ sender: 'main' }, undefined);
    assert.deepEqual(await summoned, { ok: true });
    assert.deepEqual(invoked, [['desktop:mode:enter', 'pixel', 'th_2']]);
    assert.deepEqual(await mode.enter('pixel', 'th_2'), { ok: false, message: 'Ouvrez le mode bureau avec le bouton du chat.' }, 'the summon arms one call only');

    const ended: unknown[] = [];
    const stop = mode.onEnded(value => ended.push(value));
    relays.get('desktop:mode:ended')?.({ sender: 'main' }, { generation: 2, reason: 'left' });
    stop();
    assert.equal(relays.has('desktop:mode:ended'), false, 'the listener stops');
    assert.deepEqual(ended, [{ generation: 2, reason: 'left' }], 'the page never sees the IPC event');

    // « Envoyer » in the widget: main hands the read draft over; the page answers with checked fields only.
    const dictated: unknown[] = [];
    const unlisten = mode.onDictated(value => dictated.push(value));
    relays.get('desktop:mode:dictated')?.({ sender: 'main' }, { generation: 2, requestId: 'r1', text: 'Bonjour Pixel' });
    unlisten();
    assert.equal(relays.has('desktop:mode:dictated'), false);
    assert.deepEqual(dictated, [{ generation: 2, requestId: 'r1', text: 'Bonjour Pixel' }]);
    sent.length = 0;
    mode.dictatedResult({ generation: 2, requestId: 'r1', outcome: 'accepted', message: 'm'.repeat(400), extra: 'x' });
    mode.dictatedResult({ generation: '2', requestId: 'r1', outcome: 'accepted', message: '' });
    assert.deepEqual(sent, [['desktop:mode:dictated:result', { generation: 2, requestId: 'r1', outcome: 'accepted', message: 'm'.repeat(300) }]]);

    // The draft of a mode that ended waits for the page, reaches the composer once, and main hears it was taken.
    sent.length = 0;
    const draft = { id: 'd1', botId: 'pixel', threadId: 'th_2', text: 'Bonjour Zoé', requestId: null };
    relays.get('desktop:mode:draft')?.({}, draft);
    relays.get('desktop:mode:draft')?.({}, draft);
    const kept: unknown[] = [];
    mode.onDraftReturned(value => kept.push(value));
    relays.get('desktop:mode:draft')?.({}, draft);
    assert.deepEqual(kept, [{ botId: 'pixel', threadId: 'th_2', text: 'Bonjour Zoé', requestId: null }], 'main sends it again until it hears; the page keeps it once');
    assert.deepEqual(sent, [['desktop:mode:draft:taken', 'd1']]);
    // A draft that was on its way under a requestId carries it: the page waits for that send before it keeps the text.
    relays.get('desktop:mode:draft')?.({}, { id: 'd2', botId: 'pixel', threadId: 'th_2', text: 'Note', requestId: 'r1' });
    relays.get('desktop:mode:draft')?.({}, { id: 'd3', botId: 'pixel', threadId: 'th_2', text: 'Note', requestId: 7 });
    assert.deepEqual(kept.slice(1), [{ botId: 'pixel', threadId: 'th_2', text: 'Note', requestId: 'r1' }]);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globals[k];
      else globals[k] = v;
    }
  }
});
