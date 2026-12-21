import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { serveModeWindow } from '../src/desktop-mode';
import { BROWSER_DRIVER, type StopMessage } from '../src/desktop-stop';
import { createDriverLease } from '../src/driver-lease';
import { NOTICES } from '../src/dictation';
import { createModeStops } from '../src/mode-stops';
import { widgetDrawing, type WidgetState, type WidgetWindowEvents } from '../src/mode-widget';
import { fakeMic, sound } from './dictation-audio';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 2_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1)) if (check()) return;
  assert.fail('the condition never held');
}
const REF = (n: number) => String(n).padStart(43, 'r');

type Sent = { type: string; kind?: string; ref?: string };

/**
 * The server's end of the private channel: it opens one mode per request, ends one when the test says so, and holds the
 * Chromium driver's lease as server/src/desktop-stop.ts does. Each message goes back on a later turn, like IPC.
 */
function fakeServer() {
  const toApp = new EventEmitter();
  const sent: Sent[] = [];
  const lease = createDriverLease(BROWSER_DRIVER);
  let generation = 0;
  const link = {
    connected: () => true,
    send(message: { type: string } & Record<string, unknown>) {
      sent.push(message);
      if (message.type === 'desktop:mode:open') {
        const session = {
          ref: REF(++generation), generation, spaceId: 'espace', botId: message.botId, threadId: message.threadId, botName: 'Nova', botShape: 'sprout',
          botColor: '#8de343', threadTitle: 'Fil principal', expiresAt: '2026-12-21T12:00:00.000Z', rights: { observe: 'off', guide: 'off', act: 'off' },
        };
        queueMicrotask(() => toApp.emit('message', { type: 'desktop:mode:reply', request: message.request, ok: true, session }));
      }
      const stop = message as unknown as StopMessage;
      if (stop.type === 'desktop:lease:answer') setImmediate(() => lease.answer(stop));
      if (stop.type === 'desktop:stop') setImmediate(() => toApp.emit('message', { type: 'desktop:stop:done', ...lease.revoke(stop), driver: BROWSER_DRIVER }));
      return true;
    },
    on: (_event: 'message', listener: (raw: unknown) => void) => { toApp.on('message', listener); },
    off: (_event: 'message', listener: (raw: unknown) => void) => { toApp.off('message', listener); },
  };
  return {
    link, sent, lease,
    /** The server ends the mode on its own: expiry, another mode, a closed thread. */
    end: (reason: string) => toApp.emit('message', { type: 'desktop:mode:ended', generation, reason }),
    /** One renewal of the Chromium lease, as a gesture asks for it, after the server applied what it already received. */
    async renew() {
      await new Promise(resolve => setImmediate(resolve));
      const answers = sent.filter(message => message.type === 'desktop:lease:answer').length;
      toApp.emit('message', { type: 'desktop:lease:challenge', driver: BROWSER_DRIVER, ...lease.challenge() });
      await until(() => sent.filter(message => message.type === 'desktop:lease:answer').length > answers);
      await new Promise(resolve => setImmediate(resolve));
      return lease.refusal(lease.generation());
    },
    quits: () => sent.filter(message => message.type === 'desktop:stop' && message.kind === 'quit'),
  };
}

/** The app's desktop mode as main.ts wires it, with a fake widget window and the window's lock and sleep. */
function app() {
  const server = fakeServer();
  const windows: { events: WidgetWindowEvents; closed: boolean; shown: WidgetState[] }[] = [];
  const mic = fakeMic();
  const logs: Record<string, unknown>[] = [];
  const returned: string[] = [];
  const dictated: string[] = [];
  /** What the engine says of each next segment; then « bonjour Pixel ». */
  const texts: string[] = [];
  const { mode, widget, stops, dictation } = createModeStops({
    log: event => logs.push(event),
    // An engine that answers at once: this file tests who closes the microphone, dictation.test.ts what is heard.
    dictation: {
      consent: () => true,
      engineCommand: () => ({ file: 'parakeet', modelDir: 'modele' }),
      startEngine: () => ({ ready: Promise.resolve(), transcribe: () => Promise.resolve(texts.shift() ?? 'bonjour Pixel'), close: () => {} }),
      startCapture: mic.start,
      send: send => { dictated.push(send.text); return true; },
      returnDraft: (_place, text) => returned.push(text),
    },
    widget: {
      open: (_face, events) => {
        const window = { events, closed: false, shown: [] as WidgetState[] };
        windows.push(window);
        return { show: state => window.shown.push(state), reveal: () => {}, close: () => { window.closed = true; } };
      },
      share: { kind: () => 'idle', start: () => {}, stop: () => {} },
      shareAvailable: () => true,
      openThread: () => {},
      defer: run => run(),
    },
    onEntered: () => {},
    onEnded: () => {},
  });
  mode.attach(server.link);
  const power = new EventEmitter();
  const contents = new EventEmitter();
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  serveModeWindow(mode, {
    ipcMain: {
      handle: (channel: string, handler: never) => { handlers.set(channel, handler); },
      on: (channel: string, handler: never) => { handlers.set(channel, handler); },
    } as never,
    powerMonitor: power as never, window: Object.assign(new EventEmitter(), { webContents: contents }) as unknown as BrowserWindow, trusted: () => true,
  });
  const drawing = () => widgetDrawing(windows.at(-1)!.shown.at(-1)!);
  return {
    server, mode, widget, stops, power, windows, drawing, mic, logs, returned, dictated, texts, dictation,
    /** The chat opens the mode; the widget's page says it listens. */
    async enter() {
      assert.equal((await mode.enter('nova', 'nova')).ok, true);
      windows.at(-1)!.events.ready();
    },
    /** « Reprendre la main » in the widget, until every driver confirmed. */
    async takeover() {
      windows.at(-1)!.events.command('takeover');
      await until(() => !drawing().stopping);
      assert.equal(drawing().status, 'Vous avez la main');
    },
    leaveFromChat: () => handlers.get('desktop:mode:leave')!({} as IpcMainInvokeEvent, { botId: 'nova', threadId: 'nova' }),
  };
}

test('after « Reprendre la main », every end of the desktop mode gives the hand back as a quit, once, and the next mode can act', async () => {
  const ends: [string, (a: ReturnType<typeof app>) => void][] = [
    ['lock-screen', a => a.power.emit('lock-screen')],
    ['suspend', a => a.power.emit('suspend')],
    ['chat', a => a.leaveFromChat()],
    ['expired', a => a.server.end('expired')],
    ['replaced', a => a.server.end('replaced')],
    ['link', a => { a.mode.attach(null); a.mode.attach(a.server.link); }],
  ];
  for (const [name, end] of ends) {
    const a = app();
    await a.enter();
    await a.takeover();
    const held = a.stops.authority.grant();
    assert.equal(held.granted, false, name);
    assert.equal(await a.server.renew(), 'held', `${name}: the Chromium driver is held while the person has the hand`);
    const ref = REF(1);

    end(a);
    assert.equal(a.windows.at(-1)!.closed, true, `${name}: the widget closed with its mode`);
    await until(() => a.stops.authority.pending().length === 0);
    const after = a.stops.authority.grant();
    assert.deepEqual([after.granted, after.epoch > held.epoch], [true, true], `${name}: the hand is back, under a new task authorization`);
    if (name !== 'link') {
      assert.deepEqual(a.server.quits().map(stop => stop.ref), [ref], `${name}: one quit, naming the mode whose turn it ends`);
    }
    const order = a.server.sent.map(message => message.type);
    if (order.includes('desktop:mode:leave')) {
      assert.ok(order.lastIndexOf('desktop:stop') < order.indexOf('desktop:mode:leave'), `${name}: the quit reaches the server while its mode still lives`);
    }

    await a.enter();
    assert.deepEqual([a.drawing().takeover, a.drawing().restore], [true, false], `${name}: the new widget shows « Reprendre la main »`);
    assert.equal(await a.server.renew(), null, `${name}: the Chromium driver may act again`);
  }
});

test('a lock while a driver holds a lease revokes it at once; a widget quit stays one quit', async () => {
  const a = app();
  await a.enter();
  const desktop = createDriverLease('desktop');
  a.stops.authority.attach('desktop', revocation => a.stops.authority.confirm(desktop.revoke(revocation)));
  assert.equal(desktop.answer(a.stops.authority.answer('desktop', desktop.challenge())), 'renewed');
  const bound = desktop.generation();
  assert.equal(await a.server.renew(), null);
  const chromium = a.server.lease.generation();

  a.power.emit('lock-screen');
  assert.equal(desktop.refusal(bound), 'stopped', 'the GNOME driver stops in the same turn');
  await until(() => a.server.lease.refusal(chromium) === 'stopped');
  assert.equal(a.server.quits().length, 1);

  await a.enter();
  a.windows.at(-1)!.events.command('stop');
  await until(() => a.windows.at(-1)!.closed);
  assert.equal(a.server.quits().length, 2, 'the red stop is one quit, and the end of its mode adds none');
});

test('a lock, sleep or mute while the person dictates closes the microphone first; the words said go back to the thread', async () => {
  for (const end of ['lock-screen', 'suspend', 'mute'] as const) {
    const a = app();
    await a.enter();
    a.windows.at(-1)!.events.command('dictate');
    assert.equal(a.drawing().status, 'Écoute…', end);
    a.mic.feed(sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Pixel' }]).blocks);
    const stops = a.server.sent.length;
    if (end === 'mute') a.windows.at(-1)!.events.command('mute', performance.timeOrigin + performance.now());
    else a.power.emit(end);
    assert.equal(a.mic.mic.closes, 1, `${end}: the microphone closes in the same turn`);
    assert.equal(a.dictation.view().listening, false, end);
    await until(() => a.logs.some(event => event.event === 'dictation-closed'));
    const closed = a.logs.find(event => event.event === 'dictation-closed')!;
    assert.equal(closed.reason, end === 'mute' ? 'mute' : 'quit', end);
    assert.equal(typeof closed.cutMs, 'number', `${end}: the delay to the helper’s confirmation is logged`);
    if (end === 'mute') {
      await until(() => !a.dictation.view().busy);
      assert.deepEqual([a.dictation.view().draft, a.drawing().stopping, a.windows.at(-1)!.closed], ['bonjour Pixel', false, false],
        'mute keeps the mode and the words said, with no « Arrêt demandé »');
      assert.equal(a.server.sent.slice(stops).filter(message => message.type === 'desktop:stop').length, 0, 'a mute reaches no driver');
    } else {
      await until(() => a.returned.length > 0);
      assert.deepEqual(a.returned, ['bonjour Pixel'], `${end}: the draft goes back to the thread, unsent`);
      assert.equal(a.mic.mic.stops, 1, `${end}: the capture helper ends with the mode`);
    }
  }
});

test('« Envoyer » in the widget sends only the final draft it showed: main refuses pending speech and newer text, then closes the microphone first', async () => {
  const a = app();
  await a.enter();
  const press = (command: 'dictate' | 'send-draft', shown?: string) => a.windows.at(-1)!.events.command(command, performance.timeOrigin + performance.now(), shown);
  a.texts.push('bonjour Pixel', 'note ceci');
  press('dictate');
  a.mic.feed(sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Pixel' }, { silence: 200 }]).blocks);
  await until(() => a.drawing().draft.send);
  const shown = a.drawing().draft.text;
  assert.deepEqual([shown, a.drawing().status], ['bonjour Pixel', 'Écoute…'], '« Envoyer » is ready while the microphone listens');
  // A new phrase reaches main after the widget drew its view.
  a.mic.feed(sound([{ word: 'note' }, { word: 'ceci' }]).blocks);
  press('send-draft', shown);
  assert.deepEqual([a.dictated, a.drawing().draft.notice, a.dictation.view().listening], [[], NOTICES.changed, true],
    'speech pending at receipt: main refuses it and says why, the microphone still listens');
  a.mic.feed(sound([{ silence: 200 }]).blocks);
  await until(() => a.drawing().draft.text === 'bonjour Pixel note ceci' && a.drawing().draft.send);
  press('send-draft', shown);
  assert.deepEqual([a.dictated, a.drawing().draft.notice, a.dictation.view().listening], [[], NOTICES.changed, true],
    'text arrived after that view: refused and shown again, the microphone still listens');
  press('send-draft', a.drawing().draft.text);
  assert.deepEqual(a.dictated, ['bonjour Pixel note ceci']);
  assert.deepEqual([a.mic.mic.closes, a.dictation.view().listening], [1, false], 'the microphone closed before the page got the draft');
});
