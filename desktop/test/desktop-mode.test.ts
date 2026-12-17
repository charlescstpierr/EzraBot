import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { createDesktopMode, serveModeWindow, type ModeEnd, type ModeLink } from '../src/desktop-mode';

type Sent = { type: string; request: string; botId?: string; threadId?: string; ref?: string };
const REF = (n: number) => String(n).padStart(43, 'r');
const session = (generation: number, botId = 'pixel', threadId = 'pixel') => ({
  ref: REF(generation), generation, spaceId: 'espace', botId, threadId, botName: 'Pixel', expiresAt: '2026-12-16T12:00:00.000Z',
  rights: { observe: 'off', guide: 'off', act: 'off' },
});

/** A fake server end of the private channel. `answer` replies to each open; null leaves it unanswered. */
function fakeServer(answer: ((open: Sent) => Record<string, unknown> | null) | null = open => ({ ok: true, session: session(1, open.botId, open.threadId) })) {
  const emitter = new EventEmitter();
  const sent: Sent[] = [];
  let up = true;
  const link: ModeLink = {
    send: message => {
      if (!up) return false;
      sent.push(message);
      const reply = message.type === 'desktop:mode:open' && answer ? answer(message) : null;
      if (reply) queueMicrotask(() => emitter.emit('message', { type: 'desktop:mode:reply', request: message.request, ...reply }));
      return true;
    },
    on: (event, listener) => { emitter.on(event, listener); },
    off: (event, listener) => { emitter.off(event, listener); },
  };
  return {
    link, sent, emit: (message: unknown) => emitter.emit('message', message), listeners: () => emitter.listenerCount('message'),
    down: () => { up = false; },
  };
}

function mode(timeoutMs = 1000) {
  const ended: [number, ModeEnd][] = [];
  return { ended, mode: createDesktopMode({ onEnded: (generation, reason) => ended.push([generation, reason]), timeoutMs }) };
}

test('the app opens one mode at a time, ends it on leave or on the server word, and never answers a vault or settings id', async () => {
  const server = fakeServer();
  const m = mode();
  m.mode.attach(server.link);
  const first = await m.mode.enter('pixel', 'pixel');
  assert(first.ok);
  assert.deepEqual(first.session, session(1));
  assert.deepEqual(Object.keys(server.sent[0]!), ['type', 'request', 'botId', 'threadId'], 'a mode request names `request`, never `id`');

  server.emit({ type: 'desktop:mode:ended', generation: 9, reason: 'expired' });
  server.emit({ type: 'desktop:mode:ended', generation: 1, reason: 'inconnue' });
  assert.deepEqual(m.ended, [], 'another generation or an unknown reason ends nothing');
  server.emit({ type: 'desktop:mode:ended', generation: 1, reason: 'conversation' });
  assert.deepEqual(m.ended, [[1, 'conversation']]);

  await m.mode.enter('pixel', 'pixel');
  await m.mode.enter('pixel', 'pixel');
  assert.deepEqual(server.sent.filter(s => s.type === 'desktop:mode:leave').map(s => s.ref), [REF(1)], 'a new mode leaves the previous one first');
  m.mode.leave();
  assert.deepEqual(m.ended.slice(1), [[1, 'left'], [1, 'left']]);
  assert.equal(server.sent.at(-1)?.type, 'desktop:mode:leave');
});

test('a cancelled, late, mismatched or refused opening leaves no session behind', async () => {
  const silent = fakeServer(null);
  const m = mode(30);
  m.mode.attach(silent.link);
  const pending = m.mode.enter('pixel', 'pixel');
  m.mode.leave();
  assert.deepEqual(await pending, { ok: false, message: 'Ouverture du mode bureau annulée.' });
  silent.emit({ type: 'desktop:mode:reply', request: silent.sent[0]!.request, ok: true, session: session(4) });
  assert.deepEqual(silent.sent.at(-1), { type: 'desktop:mode:leave', request: silent.sent.at(-1)!.request, ref: REF(4) }, 'a reply after the cancel is ended at once');

  const timedOut = await m.mode.enter('pixel', 'pixel');
  assert.equal(timedOut.ok, false);
  const open = silent.sent.at(-1)!;
  silent.emit({ type: 'desktop:mode:reply', request: open.request, ok: true, session: session(5) });
  assert.equal(silent.sent.at(-1)?.ref, REF(5), 'a reply after the timeout is ended at once');
  assert.equal(silent.listeners(), 1, 'only the server listener stays');

  const other = fakeServer(() => ({ ok: true, session: session(6, 'pixel', 'th_autre') }));
  m.mode.attach(other.link);
  assert.deepEqual(await m.mode.enter('pixel', 'pixel'), { ok: false, message: 'Ouverture du mode bureau annulée.' });
  assert.equal(other.sent.at(-1)?.ref, REF(6), 'a session of another thread is left');

  const refused = fakeServer(() => ({ ok: false, message: 'Ce fil n’est plus ouvert pour ce Bot.' }));
  m.mode.attach(refused.link);
  assert.deepEqual(await m.mode.enter('pixel', 'th_x'), { ok: false, message: 'Ce fil n’est plus ouvert pour ce Bot.' });
  assert.deepEqual(m.ended, []);
});

test('a new server, no server or a lost channel ends the mode as `link`', async () => {
  const server = fakeServer();
  const m = mode();
  m.mode.attach(server.link);
  assert((await m.mode.enter('pixel', 'pixel')).ok);
  m.mode.attach(null);
  assert.deepEqual(m.ended, [[1, 'link']]);
  assert.equal(server.listeners(), 0, 'the old server is no longer heard');
  const none = await m.mode.enter('pixel', 'pixel');
  assert.equal(none.ok, false);
  assert.match(none.ok ? '' : none.message, /serveur d’EzraBot ne répond pas/);
  const lost = fakeServer();
  lost.down();
  m.mode.attach(lost.link);
  assert.equal((await m.mode.enter('pixel', 'pixel')).ok, false);
});

test('only the trusted main frame opens the mode; a lock, a sleep, a new or crashed page and a hidden or closed window end it', async () => {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const power = new EventEmitter();
  const contents = new EventEmitter();
  const window = Object.assign(new EventEmitter(), { webContents: contents }) as unknown as BrowserWindow;
  const server = fakeServer();
  const m = mode();
  m.mode.attach(server.link);
  let trusted = false;
  serveModeWindow(m.mode, {
    ipcMain: { handle: (channel: string, handler: never) => { handlers.set(channel, handler); } } as never,
    powerMonitor: power as never, window, trusted: () => trusted,
  });
  const enter = (...args: unknown[]) => handlers.get('desktop:mode:enter')!({} as IpcMainInvokeEvent, ...args) as Promise<{ ok: boolean }>;
  const refused = { ok: false, message: 'Le mode bureau s’ouvre seulement depuis le chat de cette fenêtre.' };
  assert.deepEqual(await enter('pixel', 'pixel'), refused, 'an untrusted sender is refused');
  trusted = true;
  assert.deepEqual(await enter('pixel', 7), refused);
  assert.equal(server.sent.length, 0, 'nothing reached the server');

  const ends: [string, () => void][] = [
    ['lock-screen', () => power.emit('lock-screen')], ['suspend', () => power.emit('suspend')],
    ['navigation', () => contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })],
    ['crash', () => contents.emit('render-process-gone')], ['hide', () => window.emit('hide')], ['closed', () => window.emit('closed')],
  ];
  for (const [name, end] of ends) {
    assert.equal((await enter('pixel', 'pixel')).ok, true, name);
    contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    assert.equal(m.ended.length, 0, `${name}: an anchor or a frame keeps the mode`);
    end();
    assert.deepEqual(m.ended.splice(0), [[1, 'left']], name);
  }
  trusted = false;
  assert((await m.mode.enter('pixel', 'pixel')).ok);
  await handlers.get('desktop:mode:leave')!({} as IpcMainInvokeEvent);
  assert.equal(m.ended.length, 0, 'an untrusted leave is ignored');
});
