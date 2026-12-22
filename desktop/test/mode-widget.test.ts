import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createModeWidget, fitOnScreen, parseReport, pressedAt, resized, widgetDrawing, widgetFace, WIDGET_MARGIN,
  type WidgetState, type WidgetWindowEvents,
} from '../src/mode-widget';
import type { DictationView } from '../src/dictation';
import type { StopKind } from '../src/driver-lease';
import type { QuestionView } from '../src/pilot-confirm';
import type { ShareKind } from '../src/window-share';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const CLOSED: DictationView = {
  listening: false, closing: false, busy: false, pending: false, draft: '', editable: true, sending: false, canDictate: true, canMute: false, canSend: false, canClear: false, notice: '',
  stopWords: 'off', voiceLost: '', idlePeriod: 0,
};
const session = (generation: number, face: Record<string, unknown> = {}) => ({
  generation, botName: 'Mino', botShape: 'sprout', botColor: '#8de343', threadTitle: 'Escapade à Québec', ...face,
});

/**
 * The widget with a fake window, a fake share and fake stops: every call it makes is written down. Each stop waits until
 * the test settles it, as the drivers' confirmations would; `settleAll` settles every stop asked so far.
 */
function harness(options: { shareAvailable?: boolean; readyMs?: number; defer?: (run: () => void) => void } = {}) {
  const shown: WidgetState[] = [];
  const left: number[] = [];
  const calls: string[] = [];
  const stops: { kind: StopKind; at: number | undefined; settle: () => void }[] = [];
  const logged: Record<string, unknown>[] = [];
  const windows: { face: unknown; events: WidgetWindowEvents; closed: boolean; revealed: number }[] = [];
  let shareKind: ShareKind = 'idle';
  let dictation = CLOSED;
  let question: QuestionView | null = null;
  const widget = createModeWidget({
    open: (face, events) => {
      const window = { face, events, closed: false, revealed: 0 };
      windows.push(window);
      return { show: state => shown.push(state), raise: () => calls.push('raise'), reveal: () => { window.revealed++; }, close: () => { window.closed = true; } };
    },
    share: { kind: () => shareKind, start: () => calls.push('share-start'), stop: reason => calls.push(`share-stop:${reason}`) },
    shareAvailable: () => options.shareAvailable ?? true,
    stop: (kind, at) => new Promise<void>(resolve => { stops.push({ kind, at, settle: resolve }); }),
    restore: () => calls.push('restore'),
    leave: generation => left.push(generation),
    openThread: () => calls.push('open-thread'),
    dictation: {
      view: () => dictation,
      dictate: () => calls.push('dictate'), send: shown => calls.push(`send:${shown}`), clear: () => calls.push('clear'), edit: text => calls.push(`edit:${text}`),
    },
    pilot: {
      kind: () => 'idle', session: () => null, stop: reason => calls.push(`pilot-stop:${reason}`),
      question: { view: () => question, shown: id => calls.push(`shown:${id}`), hidden: id => calls.push(`hidden:${id}`), decide: (id, confirm) => calls.push(`decide:${id}:${confirm}`) },
    },
    log: event => logged.push(event),
    readyMs: options.readyMs ?? 1000,
    defer: options.defer ?? (run => run()),
  });
  return {
    widget, shown, left, calls, logged, windows, stops,
    settleAll: async () => {
      for (const stop of stops) stop.settle();
      await sleep(0);
    },
    last: () => windows.at(-1)!,
    setShare: (kind: ShareKind) => { shareKind = kind; widget.toolsChanged(); },
    setQuestion: (view: QuestionView | null) => { question = view; widget.toolsChanged(); },
    setDictation: (patch: Partial<DictationView>) => { dictation = { ...CLOSED, ...patch }; widget.dictationChanged(); },
  };
}

test('the widget opens with the session’s Bot and thread, shows once its page listens, and closes with the mode', () => {
  const h = harness();
  h.widget.entered(session(3));
  assert.deepEqual(h.last().face, { botName: 'Mino', botShape: 'sprout', botColor: '#8de343', threadTitle: 'Escapade à Québec' });
  assert.equal(h.shown.length, 0, 'nothing shows before the page says its stop button listens');
  h.last().events.ready();
  assert.equal(h.shown.length, 1);
  assert.deepEqual(h.shown[0], {
    botName: 'Mino', botShape: 'sprout', botColor: '#8de343', threadTitle: 'Escapade à Québec',
    generation: 3, activity: 'idle', reply: '', share: 'idle', shareAvailable: true, view: 'bar', stopping: false, held: false, dictation: CLOSED,
    pilot: 'idle', stopShortcut: false, question: null,
  });
  h.widget.ended(2);
  assert.equal(h.last().closed, false, 'the end of another generation leaves it open');
  h.widget.ended(3);
  assert.equal(h.last().closed, true);
  assert.equal(h.widget.state(), null);
  assert.equal(h.widget.reveal(), false, 'with no mode, there is nothing to reveal');
});

test('the window opens after the mode answers the page, and never for a mode that already ended', () => {
  const queued: (() => void)[] = [];
  const flush = () => { for (const run of queued.splice(0)) run(); };
  const h = harness({ defer: run => queued.push(run) });
  h.widget.entered(session(5));
  assert.equal(h.windows.length, 0, 'no window is built while the page waits for its answer');
  assert.equal(h.widget.state()?.generation, 5, 'the tray and the menus see the mode at once');
  flush();
  assert.equal(h.windows.length, 1);

  h.widget.entered(session(6));
  assert.equal(h.windows[0]!.closed, true, 'a new mode closes the old widget');
  h.widget.ended(6);
  flush();
  assert.equal(h.windows.length, 1, 'a mode that ended before its window opened gets no window');
  assert.deepEqual(h.left, []);
  assert.equal(h.widget.state(), null);
});

test('the stop button, the person closing the window or a broken page end the mode', async () => {
  const h = harness({ readyMs: 30 });
  h.widget.entered(session(1));
  h.last().events.ready();
  h.last().events.command('stop');
  await h.settleAll();
  assert.deepEqual(h.left, [1]);

  h.widget.entered(session(2));
  h.last().events.closed();
  assert.deepEqual(h.left, [1, 2], 'Alt+F4 or the window’s close ends the mode, as the ticket asks');
  assert.deepEqual(h.stops.map(stop => stop.kind), ['quit', 'quit'], 'a closed widget still revokes every driver');

  h.widget.entered(session(3));
  h.last().events.failed();
  assert.deepEqual(h.left, [1, 2, 3], 'a renderer crash or a failed load ends the mode: no widget without its stop');

  h.widget.entered(session(4));
  await sleep(80);
  assert.deepEqual(h.left, [1, 2, 3, 4], 'a page that never says it listens ends the mode after its delay');
  assert.deepEqual(h.logged.filter(e => e.event === 'widget-ended').map(e => e.reason), ['stop', 'widget-closed', 'widget-failed', 'widget-failed']);
  assert.deepEqual(h.stops.map(stop => stop.kind), ['quit', 'quit', 'quit', 'quit']);
});

test('local commands act at once; a command before the page listens or from an older widget does nothing', () => {
  const h = harness();
  h.widget.entered(session(1));
  const old = h.last().events;
  old.command('stop');
  assert.deepEqual(h.left, [], 'before ready, no command counts');
  old.ready();
  h.widget.entered(session(2));
  old.command('stop');
  old.command('view:panel');
  assert.deepEqual(h.left, [], 'the replaced widget is not heard');
  h.last().events.ready();
  for (const command of ['view:panel', 'view:icon', 'view:bar'] as const) h.last().events.command(command);
  assert.deepEqual(h.shown.filter(s => s.generation === 2).map(s => s.view), ['bar', 'panel', 'icon', 'bar']);
  h.last().events.command('open-thread');
  assert.deepEqual(h.calls, ['open-thread']);
});

test('share commands work only when their button shows, and the share stop stays in every view', () => {
  const h = harness();
  h.widget.entered(session(1));
  h.last().events.ready();
  h.last().events.command('share-stop');
  assert.deepEqual(h.calls, [], 'nothing to stop while nothing is shared');
  h.last().events.command('share-start');
  assert.deepEqual(h.calls, ['share-start']);
  h.setShare('selecting');
  h.last().events.command('share-start');
  assert.deepEqual(h.calls, ['share-start'], 'no second start while GNOME asks');
  h.last().events.command('view:icon');
  const icon = widgetDrawing(h.widget.state()!);
  assert.deepEqual([icon.view, icon.shareStop, icon.shareStart], ['icon', true, false], 'the reduced view keeps the share stop');
  assert.equal(icon.details.find(d => d.label === 'Fenêtre')?.value, 'Choix dans GNOME…');
  h.last().events.command('share-stop');
  assert.deepEqual(h.calls, ['share-start', 'share-stop:user']);

  const unsupported = harness({ shareAvailable: false });
  unsupported.widget.entered(session(1));
  unsupported.last().events.ready();
  unsupported.last().events.command('share-start');
  assert.deepEqual(unsupported.calls, []);
  assert.equal(widgetDrawing(unsupported.widget.state()!).shareStart, false, 'without GNOME Wayland the share button is hidden');
});

test('only the open session’s report counts, and only delivered activities: listening and acting are refused', () => {
  const h = harness();
  h.widget.entered(session(5));
  h.last().events.ready();
  h.widget.report({ generation: 4, activity: 'thinking', reply: '' });
  h.widget.report({ generation: 5, activity: 'acting', reply: 'clic' });
  h.widget.report({ generation: 5, activity: 'listening', reply: '' });
  h.widget.report({ generation: 5, activity: 'thinking' });
  h.widget.report('thinking');
  assert.equal(h.shown.length, 1, 'a forged, stale or malformed report changes nothing');
  h.widget.report({ generation: 5, activity: 'thinking', reply: '' });
  h.widget.report({ generation: 5, activity: 'thinking', reply: '' });
  h.widget.report({ generation: 5, activity: 'replying', reply: 'x'.repeat(5000) });
  assert.deepEqual(h.shown.slice(1).map(s => [s.activity, s.reply.length]), [['thinking', 0], ['replying', 600]], 'the same report draws once; a reply is cut');
  assert.equal(widgetDrawing(h.widget.state()!).status, 'Répond…');
  assert.deepEqual(parseReport({ generation: 0, activity: 'idle', reply: '' }), null);
});

test('the face reaching the page is checked: a shape names a symbol, a colour stays a colour', () => {
  assert.deepEqual(widgetFace({ botName: 'Mino', botShape: '../x', botColor: 'red;}', threadTitle: 'Fil' }),
    { botName: 'Mino', botShape: 'sprout', botColor: '#8de343', threadTitle: 'Fil' });
  assert.equal(widgetFace({ botName: 1, botShape: 'sprout', botColor: '#000000', threadTitle: 'Fil' }), null);
  const h = harness();
  h.widget.entered(session(9, { threadTitle: null }));
  assert.deepEqual([h.windows.length, h.left], [0, [9]], 'a session without its face opens no widget and ends');
});

test('the widget stays reachable: kept on its screen, brought back from an unplugged one, anchored by its corner', () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1040 };
  const right = { x: 1920, y: 0, width: 1280, height: 1024 };
  const bar = { width: 320, height: 64 };
  assert.deepEqual(fitOnScreen({ x: 100, y: 100, ...bar }, [primary]), { x: 100, y: 100, ...bar }, 'a widget on screen stays put');
  assert.deepEqual(fitOnScreen({ x: 1800, y: 1000, ...bar }, [primary, right]), { x: 1600, y: 976, ...bar }, 'half out is pulled in');
  assert.deepEqual(fitOnScreen({ x: 2500, y: 500, ...bar }, [primary]), {
    x: 1920 - 320 - WIDGET_MARGIN, y: 1040 - 64 - WIDGET_MARGIN, ...bar,
  }, 'on a screen now unplugged, it comes back to the corner of the primary one');
  assert.deepEqual(fitOnScreen({ x: 2500, y: 500, ...bar }, [primary, right]), { x: 2500, y: 500, ...bar });
  assert.deepEqual(resized({ x: 1584, y: 960, ...bar }, { width: 344, height: 420 }, [primary]),
    { x: 1560, y: 604, width: 344, height: 420 }, 'the panel opens upward and leftward from the bar’s corner');
  const h = harness();
  h.widget.entered(session(1));
  h.last().events.ready();
  h.last().events.command('view:icon');
  assert.equal(h.widget.reveal(), true);
  assert.deepEqual([h.last().revealed, h.widget.state()?.view], [1, 'bar'], 'the tray or Ctrl+Alt+W brings the bar back');
});

test('a widget window that cannot open fails the widget and ends the mode, with no uncaught error', () => {
  const left: number[] = [];
  const logged: Record<string, unknown>[] = [];
  const widget = createModeWidget({
    open: () => { throw new Error('ENOENT: symbols.svg'); },
    share: { kind: () => 'idle', start: () => undefined, stop: () => undefined },
    shareAvailable: () => true,
    stop: () => Promise.resolve(),
    restore: () => undefined,
    leave: generation => left.push(generation),
    openThread: () => undefined,
    dictation: { view: () => CLOSED, dictate: () => undefined, send: () => undefined, clear: () => undefined, edit: () => undefined },
    pilot: { kind: () => 'idle', session: () => null, stop: () => undefined, question: { view: () => null, shown: () => undefined, hidden: () => undefined, decide: () => undefined } },
    log: event => logged.push(event),
    readyMs: 60_000,
    defer: run => run(),
  });
  assert.doesNotThrow(() => widget.entered(session(4)));
  assert.deepEqual(left, [4]);
  assert.ok(logged.some(event => event.event === 'widget-ended' && event.reason === 'widget-failed'));
});

test('the red stop shows « Arrêt demandé » at once and ends the mode only once every driver confirmed or expired', async () => {
  const h = harness();
  h.widget.entered(session(7));
  h.last().events.ready();
  h.last().events.command('stop', 1_700_000_000_000);
  assert.deepEqual(h.stops.map(stop => [stop.kind, stop.at]), [['quit', 1_700_000_000_000]], 'the press time reaches the stop');
  assert.equal(h.shown.at(-1)?.stopping, true);
  assert.equal(widgetDrawing(h.shown.at(-1)!).status, 'Arrêt demandé');
  assert.deepEqual(h.left, [], 'the mode waits for the drivers');
  await h.settleAll();
  assert.deepEqual(h.left, [7]);
  assert.ok(h.widget.quit() === true && h.stops.length === 2, 'the menu stop takes the same path while the widget is open');
});

test('interrupt shows only while the Bot works, stops the turn and gives the widget back; the hand stays with the Bot', async () => {
  const h = harness();
  h.widget.entered(session(8));
  h.last().events.ready();
  assert.equal(widgetDrawing(h.shown.at(-1)!).interrupt, false, 'nothing to interrupt while the Bot is idle');
  h.last().events.command('interrupt');
  assert.equal(h.stops.length, 0, 'a hidden button cannot act');
  h.widget.report({ generation: 8, activity: 'replying', reply: 'Je regarde…' });
  assert.equal(widgetDrawing(h.shown.at(-1)!).interrupt, true);
  h.last().events.command('interrupt');
  assert.deepEqual([h.stops.at(-1)?.kind, widgetDrawing(h.shown.at(-1)!).status, widgetDrawing(h.shown.at(-1)!).interrupt], ['interrupt', 'Arrêt demandé', false]);
  await h.settleAll();
  assert.deepEqual([h.shown.at(-1)?.stopping, h.shown.at(-1)?.held, h.left], [false, false, []]);
  assert.equal(widgetDrawing(h.shown.at(-1)!).status, 'Répond…', 'the activity comes back from the page');
});

test('take the hand back, then give it back: « Vous avez la main » until the person gives it back, never on its own', async () => {
  const h = harness();
  h.widget.entered(session(9));
  h.last().events.ready();
  h.last().events.command('restore');
  assert.deepEqual(h.calls, [], 'the hand was never taken: nothing to give back');
  h.last().events.command('takeover');
  assert.deepEqual([h.stops.at(-1)?.kind, widgetDrawing(h.shown.at(-1)!).status], ['takeover', 'Arrêt demandé']);
  h.last().events.command('takeover');
  assert.equal(h.stops.length, 1, 'a stop in progress hides the button');
  await h.settleAll();
  const held = widgetDrawing(h.shown.at(-1)!);
  assert.deepEqual([held.status, held.takeover, held.restore], ['Vous avez la main', false, true]);
  assert.ok(held.details.some(line => line.label === 'Agir' && line.value === 'Fermé : vous avez la main'));
  h.last().events.command('restore');
  assert.deepEqual(h.calls, ['restore']);
  const back = widgetDrawing(h.shown.at(-1)!);
  assert.deepEqual([back.status, back.takeover, back.restore], ['Prêt', true, false]);
});

test('a press time from the page counts only when it is recent and finite', () => {
  const now = 1_700_000_000_000;
  assert.equal(pressedAt(now - 5, now), now - 5);
  for (const raw of [now - 20_000, now + 5_000, Number.NaN, '1', null]) assert.equal(pressedAt(raw, now), undefined);
});

test('the dictation’s buttons act only when its state shows them, and « Dicter » opens the panel where the draft shows', () => {
  const h = harness();
  h.widget.entered(session(1));
  h.last().events.ready();
  h.last().events.draft('avant le premier état');
  for (const command of ['send-draft', 'clear-draft'] as const) h.last().events.command(command);
  assert.deepEqual([h.calls, h.stops.length], [['edit:avant le premier état'], 0], 'hidden buttons do nothing; the draft field is the keyboard');
  h.last().events.command('mute');
  assert.deepEqual(h.stops.map(stop => stop.kind), ['mute'], 'a mute is never refused: the press may race the microphone’s own close');
  h.last().events.command('dictate');
  assert.deepEqual([h.calls.at(-1), h.widget.state()?.view], ['dictate', 'panel']);
  h.setDictation({ listening: true, busy: true, canDictate: false, canMute: true, editable: false });
  h.last().events.command('dictate');
  assert.equal(h.calls.filter(call => call === 'dictate').length, 1, 'no second microphone while one listens');
  h.setDictation({ draft: 'Bonjour Pixel', canSend: true, canClear: true });
  h.last().events.command('send-draft', undefined, 'Bonjour Pixel');
  h.last().events.command('send-draft');
  h.last().events.command('clear-draft');
  assert.deepEqual(h.calls.slice(-3), ['send:Bonjour Pixel', 'send:null', 'clear'], '« Envoyer » hands main the draft the page showed, or nothing');
});

test('« Écoute… » shows only while main says the microphone is open; the page cannot claim it', () => {
  const h = harness();
  h.widget.entered(session(1));
  h.last().events.ready();
  h.widget.report({ generation: 1, activity: 'listening', reply: '' });
  assert.equal(widgetDrawing(h.widget.state()!).status, 'Prêt', 'a report of the page that claims listening is refused');
  h.setDictation({ listening: true, busy: true, canDictate: false, canMute: true, editable: false });
  const listening = widgetDrawing(h.widget.state()!);
  assert.deepEqual([listening.status, listening.activity, listening.draft.mute, listening.draft.editable], ['Écoute…', 'listening', true, false]);
  assert.ok(listening.details.some(line => line.label === 'Micro' && line.value.startsWith('Ouvert')));
  h.widget.report({ generation: 1, activity: 'replying', reply: 'Je note.' });
  assert.equal(widgetDrawing(h.widget.state()!).status, 'Écoute…', 'the open microphone is what the person must see first');
  h.setDictation({ closing: true, busy: true, editable: false });
  assert.ok(widgetDrawing(h.widget.state()!).details.some(line => line.label === 'Micro' && line.value === 'Fermeture du micro…'),
    'a closing the helper has not confirmed is not « Coupé »');
  h.setDictation({});
  assert.equal(widgetDrawing(h.widget.state()!).status, 'Répond…');
  assert.ok(widgetDrawing(h.widget.state()!).details.some(line => line.label === 'Micro' && line.value === 'Coupé'));
});

test('the widget’s mute is a `mute` of the stop contract: it carries the press time and shows no « Arrêt demandé »', () => {
  const h = harness();
  h.widget.entered(session(1));
  h.last().events.ready();
  h.setDictation({ listening: true, busy: true, canDictate: false, canMute: true, editable: false });
  h.last().events.command('mute', 1234);
  assert.deepEqual(h.stops.map(stop => [stop.kind, stop.at]), [['mute', 1234]]);
  assert.equal(h.widget.state()?.stopping, false);
});

const QUESTION: QuestionView = {
  id: 'q1', effect: 'send', summary: 'Envoyer le courriel à Léa', gesture: { kind: 'click', x: 10, y: 20, button: 'left', count: 1 }, shortcut: true, waits: false,
  stage: { kind: 'settling' },
};

test('a question of the pilot raises the widget once, shows what the Bot wants, and its answer goes back to the pilot', () => {
  const h = harness();
  h.widget.entered(session(1));
  h.last().events.decide('q1', true);
  assert.deepEqual(h.calls, [], 'a page that does not listen yet decides nothing');
  h.last().events.ready();
  h.setQuestion(QUESTION);
  assert.deepEqual(h.calls, ['raise']);
  const drawing = widgetDrawing(h.shown.at(-1)!);
  assert.equal(drawing.status, 'Attend votre accord');
  assert.deepEqual(drawing.question, {
    id: 'q1', title: 'Le Bot demande votre accord : Envoyer', summary: 'Envoyer le courriel à Léa', gesture: 'Clic gauche',
    hint: 'Ctrl+Alt+O confirme aussi. Sans réponse, le geste est refusé.', refuse: true, confirm: true, ready: false,
    announce: 'Le Bot demande votre accord : Envoyer. Envoyer le courriel à Léa. Clic gauche. Ctrl+Alt+O confirme aussi. Sans réponse, le geste est refusé.',
  });
  h.last().events.questionShown('q1');
  h.setQuestion({ ...QUESTION, stage: { kind: 'open' } });
  assert.equal(widgetDrawing(h.shown.at(-1)!).question?.ready, true);
  h.last().events.decide('q1', false);
  assert.deepEqual(h.calls, ['raise', 'shown:q1', 'decide:q1:false'], 'raised once per question');
  h.setQuestion({ ...QUESTION, stage: { kind: 'closed', verdict: 'approved', away: false } });
  assert.equal(widgetDrawing(h.shown.at(-1)!).status, 'En pause');
  const closed = widgetDrawing(h.shown.at(-1)!).question!;
  assert.deepEqual([closed.refuse, closed.confirm, closed.hint], [false, false, 'Confirmé. Lâchez la souris : le Bot continue quand elle est immobile.']);
  for (const [verdict, hint] of [
    ['approved', 'Confirmé. Ramenez la souris sur l’écran partagé et lâchez-la, sinon le Bot s’arrête.'],
    ['refused', 'Le geste est refusé. Ramenez la souris sur l’écran partagé et lâchez-la, sinon le Bot s’arrête.'],
  ] as const) {
    h.setQuestion({ ...QUESTION, stage: { kind: 'closed', verdict, away: true } });
    const drawn = widgetDrawing(h.shown.at(-1)!).question!;
    assert.deepEqual([drawn.hint, drawn.announce], [hint, hint], 'the mouse is on another screen: the widget and a screen reader say so');
  }
});

test('a keyboard gesture shows no « Confirmer », only the shortcut, and never the text it would type', () => {
  const h = harness();
  h.widget.entered(session(1));
  h.last().events.ready();
  h.setQuestion({ ...QUESTION, effect: 'password', summary: 'Saisir le mot de passe fictif', gesture: { kind: 'type', text: 'secret-fictif' }, stage: { kind: 'open' } });
  const drawing = widgetDrawing(h.shown.at(-1)!).question!;
  assert.deepEqual([drawing.refuse, drawing.confirm, drawing.gesture], [true, false, 'Saisie au clavier, 13 caractères']);
  assert.match(drawing.hint, /^Confirmez avec Ctrl\+Alt\+O/);
  assert.doesNotMatch(JSON.stringify(drawing), /secret-fictif/);
  h.setQuestion({ ...QUESTION, waits: true });
  assert.match(widgetDrawing(h.shown.at(-1)!).question!.hint, /relâchant O en premier/, 'the way out when GNOME said no release');
  h.setQuestion({ ...QUESTION, id: 'q2', gesture: { kind: 'keys', keys: ['ctrl', 'enter'] } });
  assert.equal(widgetDrawing(h.shown.at(-1)!).question!.gesture, 'Touches Ctrl + Entrée');
});

test('the question says that Enter follows the text, and its title fits a password that is shown or copied', () => {
  const h = harness();
  h.widget.entered(session(1));
  h.last().events.ready();
  const drawn = (text: string) => {
    h.setQuestion({ ...QUESTION, gesture: { kind: 'type', text }, stage: { kind: 'open' } });
    return widgetDrawing(h.shown.at(-1)!).question!;
  };
  assert.deepEqual(['oui', 'oui\n', '\n', 'un\ndeux\n', '\n\n'].map(text => drawn(text).gesture), [
    'Saisie au clavier, 3 caractères', 'Saisie au clavier, 3 caractères, puis Entrée', 'Touche Entrée', 'Saisie au clavier, 6 caractères, avec Entrée 2 fois',
    'Touche Entrée, 2 fois',
  ]);
  assert.match(drawn('oui\n').announce, /puis Entrée/, 'a screen reader hears it too');
  h.setQuestion({ ...QUESTION, effect: 'password', summary: 'Toucher à un mot de passe : clic', stage: { kind: 'open' } });
  assert.equal(widgetDrawing(h.shown.at(-1)!).question!.title, 'Le Bot demande votre accord : Toucher à un mot de passe');
});
