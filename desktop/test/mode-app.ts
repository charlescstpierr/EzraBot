/** The app's desktop mode for the tests, wired as main.ts does: the real stop point, pilot, widget and dictation, on a fake server, helper, window and microphone. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { serveModeWindow } from '../src/desktop-mode';
import { createDesktopPilot, type DesktopPilotDeps, type IndicatorEvents } from '../src/desktop-pilot';
import type { PilotStop } from '../src/pilot-stop';
import { BROWSER_DRIVER, type StopMessage } from '../src/desktop-stop';
import { createDriverLease, STOP_KINDS, type StopAuthority } from '../src/driver-lease';
import { createModeStops } from '../src/mode-stops';
import { widgetDrawing, type WidgetCommand, type WidgetState, type WidgetWindowEvents } from '../src/mode-widget';
import type { PilotCommand, PilotHelperCallbacks, PilotHelperMessage } from '../src/pilot-helper';
import { holdServerLink } from '../src/pilot-link';
import { fakeMic } from './dictation-audio';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export async function until(check: () => boolean, ms = 2_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1)) if (check()) return;
  assert.fail('the condition never held');
}
export const REF = (n: number) => String(n).padStart(43, 'r');

type Sent = { type: string; kind?: string; ref?: string; cause?: unknown; generation?: number; epoch?: number };

const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const STOP_FIELDS: Record<string, (value: unknown) => boolean> = {
  type: value => value === 'desktop:stop', kind: value => (STOP_KINDS as readonly unknown[]).includes(value), generation: isCount, epoch: isCount,
  granted: value => typeof value === 'boolean', ref: value => value === undefined || (typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)),
};
/** The strict schema of a server that knows no cause (server/src/desktop-stop.ts before #547): one field more, and it drops the whole stop. */
export const oldServerReads = (message: Record<string, unknown>) =>
  Object.keys(message).every(key => Object.hasOwn(STOP_FIELDS, key)) && Object.entries(STOP_FIELDS).every(([key, valid]) => valid(message[key]));

/**
 * The server's end of the private channel: it opens one mode per request, ends one when the test says so, and holds the
 * Chromium driver's lease as server/src/desktop-stop.ts does, with the schema of an old server. Each message goes back on a later
 * turn, like IPC.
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
      if (stop.type === 'desktop:stop' && oldServerReads(message)) setImmediate(() => toApp.emit('message', { type: 'desktop:stop:done', ...lease.revoke(stop), driver: BROWSER_DRIVER }));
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
function desktopPilot(authority: StopAuthority, { onChange, onQuestion }: Pick<DesktopPilotDeps, 'onChange' | 'onQuestion'>, shortcut: boolean) {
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
    onQuestion,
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
    says: (message: PilotHelperMessage) => helper?.onMessage(message),
    /** The helper made the last gesture it was sent. */
    done() {
      const last = seen.sent.at(-1);
      if (last?.op === 'gesture') helper?.onMessage({ event: 'done', id: last.id, outcome: 'done', reason: 'sent' });
    },
    /** The person said yes in GNOME and the first image came: the session's instance. */
    acting() {
      helper?.onMessage({ event: 'started', width: 1920, height: 1080, logicalWidth: 1280, logicalHeight: 720, shortcut });
      return pilot.session()!.instance;
    },
  };
}

/** Marks the sound judged as an order to stop: no test sound starts at this level. */
const LEAD = new Int16Array([32_767]);

/** The app's desktop mode as main.ts wires it, with a fake widget window and the window's lock and sleep. `shortcut`: GNOME gives Ctrl+Alt+B. */
export function app({ shortcut = true } = {}) {
  const server = fakeServer();
  const windows: { events: WidgetWindowEvents; closed: boolean; shown: WidgetState[] }[] = [];
  const mic = fakeMic();
  const logs: Record<string, unknown>[] = [];
  const returned: string[] = [];
  const dictated: string[] = [];
  /** What the engine says of each next segment; then « bonjour Pixel ». */
  const texts: string[] = [];
  /** The dictation's setting, the engine's presence, and the end of the engine that runs. */
  const voice = {
    setting: true, engine: true, engineExits: () => {},
    /** Replaces the engine's answers. `asked`: the sound is judged as an order to stop, not read for the draft. */
    hear: null as ((asked: boolean, pcm: Int16Array) => Promise<string>) | null,
  };
  /** A segment heard first as an order to stop is heard again, the same, for the draft. */
  let judged: string | null = null;
  const transcribe = (pcm: Int16Array) => {
    const asked = pcm[0] === LEAD[0];
    if (voice.hear) return voice.hear(asked, pcm);
    const text = (asked ? null : judged) ?? texts.shift() ?? 'bonjour Pixel';
    judged = asked ? text : null;
    return Promise.resolve(text);
  };
  const { mode, widget, stops, dictation } = createModeStops({
    log: event => logs.push(event),
    // An engine that answers at once: this file tests who closes the microphone, dictation.test.ts what is heard.
    dictation: {
      consent: () => voice.setting,
      engineCommand: () => (voice.engine ? { file: 'parakeet', modelDir: 'modele' } : null),
      startEngine: (_command, onExit) => {
        voice.engineExits = onExit;
        return { ready: Promise.resolve(), transcribe, close: () => {} };
      },
      stopLead: LEAD,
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
        kind: () => desk.pilot.kind(), session: () => desk.pilot.session(), stop: reason => { desk.seen.stops++; desk.pilot.stop(reason); },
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
  const desk = desktopPilot(stops.authority, {
    onChange: (...change) => { widget.toolsChanged(); pilotLink.changed(...change); }, onQuestion: () => widget.toolsChanged(),
  }, shortcut);
  const pilotLink = holdServerLink(() => desk.pilot, () => {});
  pilotLink.attach({ send: message => { server.sent.push(message as Sent); }, on: () => {}, off: () => {} });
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
    server, mode, widget, stops, power, windows, drawing, mic, logs, returned, dictated, texts, voice, dictation, desk,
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

export const SEND = { kind: 'click', x: 40, y: 50, button: 'left', count: 1 } as const;

/** The Bot acts and its question is on the widget, past the first second, during which no answer counts. */
export async function asking(a: ReturnType<typeof app>, enter = true) {
  if (enter) await a.enter();
  a.desk.consent();
  const instance = a.desk.acting();
  const answer = a.desk.pilot.confirm(instance, { id: 'q1', gesture: SEND, effect: 'send', summary: 'Envoyer le courriel fictif' });
  await until(() => a.drawing().question !== null);
  a.windows.at(-1)!.events.questionShown('q1');
  await until(() => a.drawing().question?.ready === true);
  return { instance, answer };
}
export const gesturesOf = (a: ReturnType<typeof app>) => a.desk.seen.sent.filter(command => command.op === 'gesture');

/** A press on a widget button, by a person: the page gives back the pilot's idle period it draws. */
export const press = (a: ReturnType<typeof app>, command: WidgetCommand, shown?: string) =>
  a.windows.at(-1)!.events.command(command, performance.timeOrigin + performance.now(), shown, a.drawing().draft.idlePeriod);
