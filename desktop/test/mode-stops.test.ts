import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { serveModeWindow } from '../src/desktop-mode';
import { createDesktopPilot, type IndicatorEvents } from '../src/desktop-pilot';
import type { PilotStop } from '../src/pilot-stop';
import { BROWSER_DRIVER, type StopMessage } from '../src/desktop-stop';
import { createDriverLease, type StopAuthority } from '../src/driver-lease';
import { NOTICES } from '../src/dictation';
import { createModeStops } from '../src/mode-stops';
import { WIDGET_COMMANDS, widgetDrawing, type WidgetState, type WidgetWindowEvents } from '../src/mode-widget';
import type { PilotCommand, PilotHelperCallbacks } from '../src/pilot-helper';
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

/**
 * « Agir sur mon bureau » on the app's stop point, as desktop-pilot-app.ts wires it, with a fake « Le Bot agit » window
 * and a fake helper. The helper exits on the turn after it is told to stop, so « Arrêt… » shows before « Fermé ».
 */
function desktopPilot(authority: StopAuthority, onChange: () => void) {
  const seen = { sent: [] as PilotCommand[], ended: [] as PilotStop[], indicators: 0, stops: 0, asking: [] as boolean[] };
  let helper: PilotHelperCallbacks | null = null;
  let indicator: IndicatorEvents | null = null;
  const pilot = createDesktopPilot({
    authority,
    unsupported: () => null,
    openIndicator: events => {
      seen.indicators++;
      indicator = events;
      return { acting: () => {}, asking: on => { seen.asking.push(on); }, close: () => {} };
    },
    spawnHelper: callbacks => {
      helper = callbacks;
      return {
        send: command => {
          seen.sent.push(command);
          // The helper pauses and watches again at once: pilot-portal.test.ts shows the real one.
          if (command.op === 'hold') setImmediate(() => callbacks.onMessage({ event: 'held', id: command.id, shortcut: true }));
          if (command.op === 'resume') setImmediate(() => callbacks.onMessage({ event: 'armed', id: command.id }));
          return true;
        },
        stop: () => { setImmediate(() => callbacks.onExit({ code: 0, protocol: false })); },
        kill: () => {},
      };
    },
    onChange,
    onEnded: reason => seen.ended.push(reason),
    onQuestion: onChange,
    keyboardHere: () => false,
    log: () => {},
  });
  return {
    pilot, seen,
    /** The menu's « Agir sur mon bureau… », up to GNOME's dialog. */
    consent() {
      pilot.start();
      indicator?.ready();
      helper?.onMessage({ event: 'consenting' });
    },
    /** The person said yes in GNOME and the first image came: the session's instance. */
    acting() {
      helper?.onMessage({ event: 'started', width: 1920, height: 1080, logicalWidth: 1280, logicalHeight: 720, shortcut: true });
      return pilot.session()!.instance;
    },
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
        return { show: state => window.shown.push(state), raise: () => {}, reveal: () => {}, close: () => { window.closed = true; } };
      },
      share: { kind: () => 'idle', start: () => {}, stop: () => {} },
      shareAvailable: () => true,
      // Every stop the widget asks of the pilot is counted, even one the pilot would ignore.
      pilot: {
        kind: () => desk.pilot.kind(), stop: reason => { desk.seen.stops++; desk.pilot.stop(reason); },
        question: {
          view: () => desk.pilot.question.view(), shown: id => desk.pilot.question.shown(id), hidden: id => desk.pilot.question.hidden(id), decide: (id, confirm) => desk.pilot.question.decide(id, confirm),
        },
      },
      openThread: () => {},
      defer: run => run(),
    },
    onEntered: () => {},
    onEnded: () => {},
  });
  mode.attach(server.link);
  const desk = desktopPilot(stops.authority, () => widget.toolsChanged());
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
    server, mode, widget, stops, power, windows, drawing, mic, logs, returned, dictated, texts, dictation, desk,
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

const CLICK = { kind: 'click', x: 10, y: 20, button: 'left', count: 1 } as const;
const agir = (a: ReturnType<typeof app>) => a.drawing().details.find(line => line.label === 'Agir')?.value;

test('the widget’s « Agir » line and activity follow the desktop pilot; « Arrêter le Bot » shows only while it waits for GNOME or acts', async () => {
  const a = app();
  await a.enter();
  assert.deepEqual([agir(a), a.drawing().status, a.drawing().stopPilot], ['Fermé', 'Prêt', false], 'idle: no session, no button');

  a.desk.consent();
  assert.deepEqual([agir(a), a.drawing().status, a.drawing().stopPilot], ['Accord GNOME demandé…', 'Prêt', true]);
  a.desk.acting();
  assert.deepEqual([agir(a), a.drawing().activity, a.drawing().status, a.drawing().stopPilot], ['Le Bot agit sur le bureau', 'acting', 'Agit…', true]);
  a.widget.report({ generation: 1, activity: 'replying', reply: 'Je clique sur Envoyer.' });
  assert.equal(a.drawing().status, 'Agit…', 'a reply of the thread does not hide that the Bot acts');

  a.windows.at(-1)!.events.command('stop-pilot');
  assert.deepEqual([agir(a), a.drawing().status, a.drawing().stopPilot], ['Arrêt…', 'Répond…', false], 'the stop shows in the same turn');
  await until(() => a.desk.pilot.kind() === 'idle');
  assert.deepEqual([agir(a), a.drawing().stopPilot], ['Fermé', false]);
  a.widget.report({ generation: 1, activity: 'acting', reply: '' });
  assert.equal(a.drawing().status, 'Répond…', 'the chat page cannot claim « Agit… »');
});

test('« Arrêter le Bot » in the widget ends the pilot’s session only: no command after it; the mode, the turn and the microphone go on', async () => {
  const a = app();
  await a.enter();
  a.desk.consent();
  const instance = a.desk.acting();
  const before = a.stops.authority.grant();
  const sent = a.server.sent.length;

  a.windows.at(-1)!.events.command('stop-pilot');
  assert.deepEqual(await a.desk.pilot.gesture(instance, CLICK), { outcome: 'refused', reason: 'no_session' });
  assert.deepEqual(await a.desk.pilot.frame(instance), { ok: false, reason: 'no_session' });
  await until(() => a.desk.pilot.kind() === 'idle');
  assert.deepEqual(await a.desk.pilot.gesture(instance, CLICK), { outcome: 'refused', reason: 'no_session' });
  assert.deepEqual(a.desk.seen.sent, [], 'no command reached the helper after the stop');
  assert.deepEqual(a.desk.seen.ended, ['user'], 'the same stop as its menu item and Ctrl+Alt+B: no message to the person');

  assert.deepEqual(a.stops.authority.grant(), before, 'no revocation: the other drivers and the task’s authorization are untouched');
  assert.equal(a.server.sent.slice(sent).filter(message => message.type === 'desktop:stop').length, 0, 'the turn goes on');
  assert.deepEqual([a.windows.at(-1)!.closed, a.drawing().stopping, a.drawing().status], [false, false, 'Prêt'], 'the mode stays open');
  assert.deepEqual([a.mic.mic.opens, a.mic.mic.closes], [0, 0], 'the microphone is untouched');
});

test('a forged « Arrêter le Bot » with no session does nothing, and no widget command opens a session', async () => {
  const a = app();
  await a.enter();
  a.windows.at(-1)!.events.command('stop-pilot');
  assert.equal(a.desk.seen.stops, 0, 'with no session the button is hidden: main refuses its command');

  a.desk.consent();
  a.desk.acting();
  a.desk.pilot.stop('user');
  await until(() => a.desk.pilot.kind() === 'idle');
  a.windows.at(-1)!.events.command('stop-pilot');
  assert.equal(a.desk.seen.stops, 0, 'nor after a session ended elsewhere');

  for (const command of WIDGET_COMMANDS) a.windows.at(-1)?.events.command(command);
  assert.deepEqual([a.desk.seen.indicators, a.desk.pilot.kind()], [1, 'idle'], 'only the menu opened a session');
});

test('after the red square, « Interrompre la réponse » or « Reprendre la main » while the Bot acts, no state from main shows « Arrêter le Bot » again', async () => {
  for (const command of ['stop', 'interrupt', 'takeover'] as const) {
    const a = app();
    await a.enter();
    a.desk.consent();
    a.desk.acting();
    a.widget.report({ generation: 1, activity: 'replying', reply: '' });
    const window = a.windows.at(-1)!;
    const from = window.shown.length;

    window.events.command(command);
    await until(() => window.closed || !a.drawing().stopping);
    const shown = window.shown.slice(from).map(state => widgetDrawing(state).stopPilot);
    assert.ok(shown.length > 0, `${command}: main answered`);
    assert.deepEqual(shown.filter(Boolean), [], `${command} ends the pilot’s session too: the page hid the button on the click, and main keeps it hidden`);
  }
});

test('the red square while the Bot acts stops the pilot through the stop contract, then ends the mode', async () => {
  const a = app();
  await a.enter();
  a.desk.consent();
  const instance = a.desk.acting();

  a.windows.at(-1)!.events.command('stop');
  assert.equal(a.desk.pilot.kind(), 'stopping', 'the revocation reached the desktop driver in the same turn');
  assert.deepEqual([agir(a), a.drawing().status], ['Arrêt…', 'Arrêt demandé']);
  assert.deepEqual(await a.desk.pilot.gesture(instance, CLICK), { outcome: 'refused', reason: 'no_session' });
  await until(() => a.windows.at(-1)!.closed && a.desk.pilot.kind() === 'idle');
  assert.deepEqual(a.desk.seen.sent, [], 'no command reached the helper after the stop');
  assert.deepEqual(a.desk.seen.ended, ['quit']);
  assert.deepEqual(a.server.quits().map(stop => stop.ref), [REF(1)], 'one quit, as for any other end of the mode');
  assert.equal(a.desk.seen.stops, 0, 'the authority stopped the pilot, not a second stop of the widget');
});

const SEND = { kind: 'click', x: 40, y: 50, button: 'left', count: 1 } as const;

/** The Bot acts and its question is on the widget, past the first second, during which no answer counts. */
async function asking(a: ReturnType<typeof app>) {
  await a.enter();
  a.desk.consent();
  const instance = a.desk.acting();
  const answer = a.desk.pilot.confirm(instance, { id: 'q1', gesture: SEND, effect: 'send', summary: 'Envoyer le courriel fictif' });
  await until(() => a.drawing().question !== null);
  a.windows.at(-1)!.events.questionShown('q1');
  await until(() => a.drawing().question?.ready === true);
  return { instance, answer };
}
const gesturesOf = (a: ReturnType<typeof app>) => a.desk.seen.sent.filter(command => command.op === 'gesture');

test('« Confirmer » in the widget lets the asked gesture leave once; the « Le Bot agit » window says that the mouse does not stop the Bot meanwhile', async () => {
  const a = app();
  const { instance, answer } = await asking(a);
  assert.equal(a.desk.seen.asking.at(-1), true);
  a.windows.at(-1)!.events.decide('q1', true);
  assert.equal((await answer).outcome, 'approved');
  assert.equal(a.desk.seen.asking.at(-1), false);
  assert.equal(a.drawing().question, null);
  assert.deepEqual(gesturesOf(a), [], 'the approval alone sends nothing: a fresh image comes first');
  void a.desk.pilot.gesture(instance, SEND, 'q1');
  assert.deepEqual(gesturesOf(a).map(command => 'gesture' in command && command.gesture), [SEND]);
  a.widget.quit();
});

test('every stop of the person answers the question with its reason and lets no gesture leave', async () => {
  const stops: [string, string, (a: ReturnType<typeof app>) => void][] = [
    ['the red square', 'quit', a => a.windows.at(-1)!.events.command('stop')],
    ['« Interrompre la réponse »', 'interrupt', a => { void a.stops.stop('interrupt'); }],
    ['« Reprendre la main »', 'takeover', a => a.windows.at(-1)!.events.command('takeover')],
    ['« Arrêter le Bot »', 'user', a => a.windows.at(-1)!.events.command('stop-pilot')],
    ['the widget closed', 'quit', a => a.windows.at(-1)!.events.closed()],
    ['the widget crashed', 'quit', a => a.windows.at(-1)!.events.failed()],
    ['the mode ended', 'quit', a => a.server.end('expired')],
    ['the screen locked', 'quit', a => a.power.emit('lock-screen')],
  ];
  for (const [label, reason, stop] of stops) {
    const a = app();
    const { instance, answer } = await asking(a);
    stop(a);
    a.windows.at(-1)!.events.decide('q1', true);
    assert.deepEqual(await answer, { outcome: 'refused', reason }, label);
    assert.equal((await a.desk.pilot.gesture(instance, SEND, 'q1')).outcome, 'refused', label);
    assert.deepEqual(gesturesOf(a), [], label);
    a.widget.quit();
  }
});

test('the voice never confirms: « confirmer » dictated during the question is only a draft', async () => {
  const a = app();
  const { answer } = await asking(a);
  a.texts.push('oui, confirmer');
  a.windows.at(-1)!.events.command('dictate', performance.timeOrigin + performance.now());
  a.mic.feed(sound([{ silence: 200 }, { word: 'bonjour' }, { word: 'Pixel' }, { silence: 200 }]).blocks);
  await until(() => a.drawing().draft.text === 'oui, confirmer');
  assert.equal(a.drawing().question?.ready, true, 'the question still waits');
  a.windows.at(-1)!.events.decide('q1', false);
  assert.deepEqual(await answer, { outcome: 'refused', reason: 'refused' });
  a.widget.quit();
});
