// Runs under Electron for widget-window.test.ts: opens the real widget window, acts on it as the scenario says
// and prints one JSON line with what main received and what the page shows.
import { app, BrowserWindow, Menu, screen as electronScreen, type WebContents } from 'electron';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DictationView } from '../src/dictation';
import type { WidgetCommand, WidgetState } from '../src/mode-widget';
import type { QuestionView } from '../src/pilot-confirm';
import { openPilotIndicator } from '../src/pilot-indicator';
import { openWidgetWindow } from '../src/widget-window';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const scenario = process.argv.at(-1);
const symbols = readFileSync(resolve(__dirname, '../../../server/assets/symbols.svg'), 'utf8');
const face = { botName: 'Mino', botShape: 'sprout', botColor: '#8de343', threadTitle: 'Escapade à Québec' };
const state = (patch: Partial<WidgetState> = {}): WidgetState => ({
  ...face, generation: 1, activity: 'thinking', reply: 'Vérifie d’abord l’heure du dernier retour.', share: 'idle', shareAvailable: true, view: 'bar',
  stopping: false, held: false, dictation: dictation(), pilot: 'idle', stopShortcut: true, question: null, ...patch,
});
const question = (patch: Partial<QuestionView> = {}): QuestionView => ({
  id: 'q1', effect: 'send', summary: 'Envoyer le courriel « Souper de samedi » à Léa', shortcut: true, waits: false, stage: { kind: 'settling' },
  gesture: { kind: 'click', x: 40, y: 50, button: 'left', count: 1 }, ...patch,
});
const dictation = (patch: Partial<DictationView> = {}): DictationView => ({
  listening: false, closing: false, busy: false, pending: false, draft: '', editable: true, sending: false, canDictate: true, canMute: false, canSend: false, canClear: false, notice: '',
  stopWords: 'off', voiceLost: '', idlePeriod: 0,
  ...patch,
});

const seen = {
  ready: 0, failed: 0, closed: 0, drafts: [] as string[], commands: [] as WidgetCommand[], idlePeriods: [] as (number | null | undefined)[], pressed: [] as (number | undefined)[], shown: [] as (string | null)[],
  windows: 0, page: null as unknown, strangerHeard: -1, questions: [] as string[], hidden: [] as string[], decisions: [] as [string, boolean][],
};

async function until(test: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await test()) && Date.now() < deadline) await sleep(20);
}

const read = (contents: WebContents, expression: string) => contents.executeJavaScript(expression) as Promise<unknown>;

/** What the person sees and what a screen reader reads: every visible button's name, the texts, the live region. */
const PAGE = `(() => {
  const visible = el => el.offsetParent !== null;
  const inside = el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; };
  const buttons = [...document.querySelectorAll('button')].filter(visible);
  return {
    view: document.getElementById('widget').dataset.view,
    name: document.getElementById('name').textContent,
    status: document.getElementById('status').textContent,
    reply: document.getElementById('reply').textContent,
    live: document.getElementById('live').textContent,
    buttons: buttons.map(b => b.id),
    unnamed: buttons.filter(b => !(b.getAttribute('aria-label') || b.textContent.trim())).map(b => b.id),
    stopInside: visible(document.getElementById('stop')) && inside(document.getElementById('stop')),
    details: [...document.querySelectorAll('dt')].map(dt => dt.textContent + ' : ' + dt.nextElementSibling.textContent),
    focused: document.activeElement?.id ?? null,
  };
})()`;

/** The page, with the button that closes the microphone as it is named and drawn, and the notice. */
const MUTE_PAGE = `(() => ({ ...${PAGE}, mute: document.getElementById('mute').getAttribute('aria-label'),
  icons: [...document.querySelectorAll('#mute svg')].map(svg => getComputedStyle(svg).display !== 'none'),
  notice: document.getElementById('notice').textContent,
  overlaps: [...document.querySelectorAll('.toolbar button')].filter(b => b.offsetParent !== null).filter(b => {
    const one = b.getBoundingClientRect(), text = document.getElementById('activity').getBoundingClientRect();
    return one.width < 40 || (text.width > 0 && one.left < text.right && text.left < one.right && one.top < text.bottom && text.top < one.bottom);
  }).map(b => b.id) }))()`;

async function key(contents: WebContents, keyCode: string, modifiers: ('control' | 'alt')[] = []): Promise<void> {
  contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  // Chromium activates a button on Entrée through its character, as a real keyboard sends it.
  if (keyCode.length === 1 || keyCode === 'Return') contents.sendInputEvent({ type: 'char', keyCode: keyCode === 'Return' ? '\r' : keyCode, modifiers });
  contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  await sleep(150);
}

/** The parts of the question the person needs, and whether each is wholly in the window. */
const WHOLE = `['question-title', 'question-summary', 'question-gesture', 'question-hint', 'refuse', 'confirm', 'takeover'].every(id => {
  const { width, height, top, right, bottom } = document.getElementById(id).getBoundingClientRect();
  return width > 0 && height > 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
})`;

const middle = (contents: WebContents, id: string) => read(contents,
  `(() => { const r = document.getElementById('${id}').getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`,
) as Promise<[number, number]>;

/** A real left click in the middle of a button, as the mouse sends it. */
async function click(contents: WebContents, id: string): Promise<void> {
  const [x, y] = await middle(contents, id);
  contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
}

async function emulate(contents: WebContents, features: { name: string; value: string }[]): Promise<void> {
  if (!contents.debugger.isAttached()) contents.debugger.attach('1.3');
  await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features });
}

/** What « Le Bot agit » says while the Bot acts, while a question waits, then after it. */
async function indicatorTexts(): Promise<string[]> {
  let ready = false;
  const indicator = openPilotIndicator(join(__dirname, '../assets/ezrabot.png'), { ready: () => { ready = true; }, stop: () => undefined });
  await until(() => ready);
  const { webContents } = BrowserWindow.getAllWindows()[0]!;
  const texts: string[] = [];
  const note = async () => {
    await sleep(100);
    texts.push(String(await read(webContents, "document.querySelector('main').innerText")));
  };
  indicator.acting({ width: 800, height: 450, logicalWidth: 800, logicalHeight: 450, shortcut: true, instance: 'fictive' });
  await note();
  for (const on of [true, false]) {
    indicator.asking(on);
    await note();
  }
  return texts;
}

async function run(): Promise<void> {
  let stranger: BrowserWindow | null = null;
  if (scenario === 'indicator') {
    seen.page = await indicatorTexts();
    return report();
  }
  if (scenario === 'stranger') {
    stranger = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false } });
    await stranger.loadURL('data:text/html,<p>autre');
  }
  const widget = openWidgetWindow({
    icon: join(__dirname, '../assets/ezrabot.png'), symbols, face,
    events: {
      ready: () => { seen.ready++; },
      command: (command, at, shown, idlePeriod) => {
        seen.idlePeriods.push(idlePeriod);
        seen.commands.push(command);
        seen.pressed.push(at);
        seen.shown.push(shown ?? null);
      },
      failed: () => { seen.failed++; },
      closed: () => { seen.closed++; },
      draft: text => { seen.drafts.push(text); },
      questionShown: id => { seen.questions.push(id); },
      questionHidden: id => { seen.hidden.push(id); },
      decide: (id, confirm) => { seen.decisions.push([id, confirm]); },
    },
  });
  const window = BrowserWindow.getAllWindows().find(w => w !== stranger)!;
  const contents = window.webContents;
  if (scenario === 'person-closes-loading') {
    window.close();
    await until(() => window.isDestroyed());
    await sleep(100);
    return report();
  }
  if (scenario === 'reveal-early') {
    widget.reveal();
    const visibleBeforeReady = window.isVisible();
    await until(() => seen.ready > 0);
    seen.page = { visibleBeforeReady };
    return report();
  }
  await until(() => seen.ready > 0);
  const shown: Partial<WidgetState> = scenario === 'icon-sharing' ? { view: 'icon', share: 'previewing' }
    : scenario === 'long-title' ? { threadTitle: 'Préparer la réunion de lundi avec toute l’équipe' }
    : scenario === 'stopping' ? { activity: 'replying' }
    : scenario === 'held' ? { view: 'panel', held: true, activity: 'idle' }
    : scenario === 'pilot' ? { view: 'icon', activity: 'idle', pilot: 'acting' }
    : scenario === 'stop-words' ? { view: 'icon', activity: 'idle', pilot: 'acting', dictation: dictation({ stopWords: 'listening', canMute: true }) }
    : scenario === 'pilot-quit' ? { activity: 'idle', pilot: 'acting' }
    : scenario === 'listening' ? { view: 'panel', activity: 'idle', dictation: dictation({ listening: true, busy: true, editable: false, canDictate: false,
      canMute: true, canSend: true, draft: 'Bonjour Mino' }) }
    : scenario === 'draft' ? { view: 'panel', activity: 'idle', dictation: dictation({ draft: 'Bonjour Léa', canSend: true, canClear: true }) } : {};
  widget.show(state(shown));
  await sleep(200);

  if (scenario === 'draw' || scenario === 'icon-sharing' || scenario === 'held') {
    seen.page = await read(contents, PAGE);
  } else if (scenario === 'listening') {
    seen.page = await read(contents, `(() => ({ ...${PAGE}, readOnly: document.getElementById('draft').readOnly,
      value: document.getElementById('draft').value, sendDisabled: document.getElementById('send-draft').disabled,
      finish: document.getElementById('mute').getAttribute('aria-label') }))()`);
    await click(contents, 'send-draft');
    await until(() => seen.commands.length > 0, 2000);
  } else if (scenario === 'dicter') {
    const idle = (idlePeriod: number | null) => widget.show(state({ view: 'panel', activity: 'idle', dictation: dictation({ idlePeriod }) }));
    const press = async () => {
      const { length } = seen.commands;
      await click(contents, 'dictate');
      await until(() => seen.commands.length > length, 2000);
    };
    idle(null);
    await sleep(400);
    await press();
    idle(0);
    await press();
    idle(1);
    await press();
    // The page is busy: it hears of the click and of the next idle period at the same time, long after the click.
    idle(null);
    await sleep(100);
    const [x, y] = await middle(contents, 'dictate');
    void read(contents, '(() => { const end = performance.now() + 700; while (performance.now() < end); })()');
    await sleep(50);
    for (const type of ['mouseDown', 'mouseUp'] as const) contents.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
    idle(2);
    await until(() => seen.commands.length > 3, 2000);
    await sleep(400);
    await press();
  } else if (scenario === 'draft') {
    seen.page = await typeInDraft(contents, widget);
  } else if (scenario === 'stopping' || scenario === 'pilot-quit') {
    // Main does not answer here: what the person sees right after the click is the page's own doing.
    const before = await read(contents, PAGE);
    const sent = Date.now();
    await click(contents, 'stop');
    await until(() => seen.commands.length > 0, 2000);
    const after = await read(contents, `(() => ({ ...${PAGE}, stopping: document.getElementById('widget').dataset.stopping }))()`);
    seen.page = { before, after, sent };
  } else if (scenario === 'pilot') {
    // Main does not answer the click here: the button hides on the page's own doing.
    const icon = await read(contents, PAGE);
    widget.show(state({ view: 'panel', activity: 'idle', pilot: 'acting' }));
    await sleep(200);
    const panel = await read(contents, PAGE);
    await click(contents, 'stop-pilot');
    await until(() => seen.commands.length > 0, 2000);
    seen.page = { icon, panel, after: await read(contents, PAGE) };
  } else if (scenario === 'stop-words') {
    const icon = await read(contents, MUTE_PAGE);
    widget.show(state({ view: 'panel', activity: 'idle', pilot: 'acting', dictation: dictation({ stopWords: 'listening', canMute: true }) }));
    await sleep(200);
    const panel = await read(contents, MUTE_PAGE);
    await click(contents, 'mute');
    await until(() => seen.commands.length > 0, 2000);
    widget.show(state({ view: 'panel', activity: 'idle', pilot: 'acting', dictation: dictation({ stopWords: 'failed', voiceLost: 'Le micro ne marche plus.' }) }));
    await sleep(200);
    const failed = await read(contents, MUTE_PAGE);
    asking({ kind: 'open' }, { dictation: dictation({ stopWords: 'failed', voiceLost: 'Le micro ne marche plus.' }), stopShortcut: false });
    await sleep(200);
    seen.page = { icon, panel, failed, asked: await read(contents, `(() => ({ ...${PAGE}, hint: document.getElementById('question-hint').innerText, whole: ${WHOLE} }))()`) };
  } else if (scenario === 'long-title') {
    seen.page = await read(contents, `(() => {
      const activity = document.getElementById('activity');
      const copy = document.querySelector('.copy').getBoundingClientRect();
      const box = activity?.getBoundingClientRect();
      return {
        status: document.getElementById('status').textContent,
        activityWhole: !!activity && box.width > 0 && activity.scrollWidth <= activity.clientWidth && box.right <= copy.right + 0.5,
      };
    })()`);
  } else if (scenario === 'menu') {
    const clicks: string[] = [];
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'Partage', submenu: [{ label: 'Partager', accelerator: 'Ctrl+Alt+P', click: () => clicks.push('share-start') }] },
    ]));
    contents.focus();
    await key(contents, 'P', ['control', 'alt']);
    seen.page = { clicks };
  } else if (scenario === 'keys') {
    contents.focus();
    await key(contents, 'Tab');
    const first = await read(contents, 'document.activeElement.id');
    await key(contents, 'Return');
    const afterEnter = await read(contents, PAGE);
    await key(contents, 'Escape');
    const afterEscape = await read(contents, PAGE);
    await key(contents, 'Escape');
    seen.page = { first, afterEnter, afterEscape };
  } else if (scenario === 'question') {
    seen.page = await answerQuestion(contents, widget);
  } else if (scenario === 'question-keys') {
    seen.page = await questionByKeyboard(contents, widget);
  } else if (scenario === 'question-presses') {
    seen.page = await countPresses(contents);
  } else if (scenario === 'question-takeover') {
    asking({ kind: 'open' }, { view: 'icon' });
    await sleep(200);
    const page = await read(contents, PAGE);
    const whole = await read(contents, WHOLE);
    await click(contents, 'takeover');
    await until(() => seen.commands.length > 0, 2000);
    seen.page = { page, whole, after: await read(contents, PAGE) };
  } else if (scenario === 'question-zoomed') {
    seen.page = await questionZoomed(contents);
  } else if (scenario === 'question-room') {
    seen.page = await questionInLittleRoom(contents);
  } else if (scenario === 'untrusted') {
    widget.show(state({ pilot: 'acting', question: question({ stage: { kind: 'open' } }) }));
    await sleep(200);
    await read(contents, "document.getElementById('confirm').click(); document.getElementById('stop').click(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await sleep(200);
  } else if (scenario === 'stranger' && stranger) {
    await stranger.webContents.executeJavaScript(
      "const { ipcRenderer } = require('electron'); ipcRenderer.send('widget:command', 'stop'); ipcRenderer.send('widget:ready'); ipcRenderer.send('widget:size', 900, 900);"
      + " ipcRenderer.send('widget:question', 'q1'); ipcRenderer.send('widget:decision', 'q1', true)");
    await sleep(200);
    seen.strangerHeard = seen.commands.length + seen.ready - 1 + seen.questions.length + seen.decisions.length;
    seen.page = { width: window.getBounds().width };
  } else if (scenario === 'crash') {
    contents.forcefullyCrashRenderer();
    await until(() => seen.failed > 0);
  } else if (scenario === 'person-closes') {
    window.close();
    await until(() => window.isDestroyed());
    await sleep(100);
  } else if (scenario === 'main-closes') {
    widget.close();
    await sleep(300);
  } else if (scenario === 'motion') {
    const pulse = "getComputedStyle(document.getElementById('face'), '::after').animationName";
    const moving = await read(contents, pulse);
    await emulate(contents, [{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    seen.page = { moving, reduced: await read(contents, pulse) };
  } else if (scenario === 'contrast') {
    const colors = "[getComputedStyle(document.getElementById('status')).color, getComputedStyle(document.getElementById('name')).color]";
    const normal = await read(contents, colors) as string[];
    await emulate(contents, [{ name: 'prefers-contrast', value: 'more' }]);
    const more = await read(contents, colors) as string[];
    seen.page = { normalDiffers: normal[0] !== normal[1], moreSame: more[0] === more[1] };
  } else if (scenario === 'zoom') {
    const before = window.getBounds();
    contents.focus();
    await key(contents, '=', ['control']);
    await key(contents, '=', ['control']);
    await sleep(300);
    const after = window.getBounds();
    seen.page = { zoom: contents.getZoomFactor(), grew: after.width > before.width && after.height > before.height, ...(await read(contents, PAGE) as object) };
  }
  return report();

  function asking(stage: QuestionView['stage'], patch: Partial<WidgetState> = {}): void {
    widget.show(state({ view: 'panel', activity: 'acting', pilot: 'acting', question: question({ stage }), ...patch }));
  }

  /** The mouse on « Confirmer »: too early, begun too early, then for real, twice. */
  async function answerQuestion(contents: WebContents, widget: ReturnType<typeof openWidgetWindow>): Promise<unknown> {
    asking({ kind: 'settling' });
    await until(() => seen.questions.length > 0, 2000);
    const card = await read(contents, `(() => {
      const card = document.getElementById('question');
      const muted = getComputedStyle(document.getElementById('question-gesture')).color;
      return { ...${PAGE}, text: card.innerText, role: card.getAttribute('role'), label: document.getElementById(card.getAttribute('aria-labelledby')).textContent,
        disabled: [...card.querySelectorAll('button')].map(b => b.disabled), animation: getComputedStyle(card).animationName,
        muted: muted !== getComputedStyle(document.getElementById('question-summary')).color };
    })()`);
    await click(contents, 'confirm');
    await sleep(150);
    const [x, y] = await read(contents, "(() => { const r = document.getElementById('confirm').getBoundingClientRect(); return [Math.round(r.x + 20), Math.round(r.y + 20)]; })()") as [number, number];
    contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    // Input and messages reach the page by two ways: the press must be there before the buttons open.
    let pressed = false;
    for (let i = 0; i < 100 && !pressed; i++) pressed = await read(contents, "document.documentElement.matches(':active')") as boolean;
    asking({ kind: 'open' });
    await sleep(200);
    contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    await sleep(200);
    const early = seen.decisions.length;
    const focused = await read(contents, 'document.activeElement.id');
    await read(contents, `globalThis.refuseEvents = [];
      for (const type of ['pointerdown', 'pointerup']) document.getElementById('refuse').addEventListener(type, () => refuseEvents.push(type));`);
    const lastClickReachedRefuse = async () => (await read(contents, "refuseEvents.includes('pointerup')")) === true;
    await click(contents, 'confirm');
    await click(contents, 'confirm');
    await click(contents, 'refuse');
    await until(() => seen.decisions.length > 0 && lastClickReachedRefuse(), 2000);
    const refuseEvents = await read(contents, 'refuseEvents');
    asking({ kind: 'closed', verdict: 'approved', away: false });
    await sleep(200);
    const closed = await read(contents, PAGE);
    await emulate(contents, [{ name: 'prefers-contrast', value: 'more' }]);
    const contrast = await read(contents, "getComputedStyle(document.getElementById('question-gesture')).color === getComputedStyle(document.getElementById('question-summary')).color");
    widget.show(state({ view: 'panel', pilot: 'acting' }));
    await sleep(200);
    return { card, pressed, early, focused, refuseEvents, closed, contrast, after: await read(contents, PAGE) };
  }

  /**
   * Presses that began before the buttons open, on another question, or that the window lost, end while « Confirmer » is
   * open. Then whole ones: each key and a finger. Gives the answers main heard after each.
   */
  async function countPresses(contents: WebContents): Promise<Record<string, [string, boolean][]>> {
    const heard: Record<string, [string, boolean][]> = {};
    let count = 0;
    const ask = async (kind: 'settling' | 'open') => {
      widget.show(state({ view: 'panel', activity: 'acting', pilot: 'acting', question: question({ id: `q${count}`, stage: { kind } }) }));
      await sleep(150);
    };
    const attempt = async (name: string, act: () => Promise<unknown>) => {
      const before = seen.decisions.length;
      count++;
      await act();
      await sleep(200);
      heard[name] = seen.decisions.slice(before);
    };
    const mouse = async (type: 'mouseDown' | 'mouseUp', button: 'left' | 'right' = 'left') => {
      const [x, y] = await middle(contents, 'confirm');
      contents.sendInputEvent({ type, x, y, button, clickCount: 1 });
      await sleep(100);
    };
    const focusConfirm = () => read(contents, "document.getElementById('confirm').focus()");
    const enter = (modifiers: ('isautorepeat')[] = []) => {
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'Return', modifiers });
      contents.sendInputEvent({ type: 'char', keyCode: '\r', modifiers });
    };
    contents.debugger.attach('1.3');
    const touch = async (type: 'touchStart' | 'touchEnd' | 'touchCancel') => {
      const [x, y] = await middle(contents, 'confirm');
      await contents.debugger.sendCommand('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchStart' ? [{ x, y }] : [] });
      await sleep(100);
    };
    contents.focus();

    await attempt('mouse held since before, then a key', async () => {
      await ask('settling');
      await mouse('mouseDown');
      await ask('open');
      await key(contents, 'A');
      await mouse('mouseUp');
    });
    await attempt('mouse held since the question before', async () => {
      await ask('open');
      await mouse('mouseDown');
      count++;
      await ask('open');
      await mouse('mouseUp');
    });
    await attempt('Enter held since before, then a key', async () => {
      await ask('settling');
      await read(contents, "document.getElementById('draft').blur(); document.activeElement.blur()");
      enter();
      await ask('open');
      await key(contents, 'A');
      await focusConfirm();
      enter(['isautorepeat']);
      contents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    });
    await attempt('finger held since before, then a key', async () => {
      await ask('settling');
      await touch('touchStart');
      await ask('open');
      await key(contents, 'A');
      await touch('touchEnd');
    });
    await attempt('finger the system took away', async () => {
      await ask('open');
      await touch('touchStart');
      await touch('touchCancel');
    });
    await attempt('mouse held while the window lost the keyboard', async () => {
      await ask('open');
      await mouse('mouseDown');
      await read(contents, "window.dispatchEvent(new Event('blur')), 0");
      await mouse('mouseUp');
    });
    for (const code of ['Return', 'Space']) {
      await attempt(code, async () => {
        await ask('open');
        await focusConfirm();
        await key(contents, code);
      });
    }
    await attempt('finger', async () => {
      await ask('open');
      await touch('touchStart');
      await touch('touchEnd');
    });
    await attempt('mouse', async () => {
      await ask('open');
      await mouse('mouseDown');
      await mouse('mouseUp');
    });
    await attempt('Escape, still held once the question is closed', async () => {
      await ask('open');
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      await sleep(100);
      widget.show(state({ view: 'bar', pilot: 'acting', question: question({ id: `q${count}`, stage: { kind: 'closed', verdict: 'refused', away: false } }) }));
      await sleep(100);
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape', modifiers: ['isautorepeat'] });
      contents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    });
    return heard;
  }

  /** A summary as long as main allows, at each zoom, on the screen the test chose. */
  async function questionInLittleRoom(contents: WebContents): Promise<unknown> {
    const tries: unknown[] = [];
    const screen = electronScreen.getPrimaryDisplay().workArea;
    for (const zoom of [1, 1.25, 1.5, 2]) {
      const id = `zoom-${zoom}`;
      widget.show(state({ view: 'panel', activity: 'acting', pilot: 'acting' }));
      contents.setZoomFactor(zoom);
      await sleep(200);
      asking({ kind: 'open' }, { question: question({ id, stage: { kind: 'open' }, summary: 'Envoyer le bilan '.repeat(10).slice(0, 160) }) });
      await sleep(600);
      const { width, height } = window.getBounds();
      const summary = await read(contents, "(() => { const s = document.getElementById('question-summary'); return { seen: s.clientHeight, all: s.scrollHeight }; })()");
      tries.push({ zoom, shown: seen.questions.includes(id), inScreen: width <= screen.width && height <= screen.height, whole: await read(contents, WHOLE), summary });
    }
    return tries;
  }

  /** The person zooms in on an open question until it no longer fits, then back out. */
  async function questionZoomed(contents: WebContents): Promise<unknown> {
    asking({ kind: 'open' }, { question: question({ stage: { kind: 'open' }, summary: 'Envoyer le bilan '.repeat(10).slice(0, 159) }) });
    await until(() => seen.questions.length > 0, 2000);
    contents.focus();
    const before = { shown: seen.questions.length, hidden: seen.hidden.length };
    for (let i = 0; i < 4; i++) await key(contents, '=', ['control']);
    await sleep(500);
    const zoomed = { shown: seen.questions.length, hidden: seen.hidden.length, whole: await read(contents, WHOLE) };
    for (let i = 0; i < 4; i++) await key(contents, '-', ['control']);
    await sleep(500);
    return { before, zoomed, after: { lastShown: seen.questions.length > zoomed.shown, zoom: contents.getZoomFactor() } };
  }

  /** From the icon: the focus the person had stays theirs, Tab goes to « Refuser » first, and Échap refuses. */
  async function questionByKeyboard(contents: WebContents, widget: ReturnType<typeof openWidgetWindow>): Promise<unknown> {
    const focus = () => read(contents, 'document.activeElement.id');
    widget.show(state({ view: 'icon', activity: 'acting', pilot: 'acting' }));
    await sleep(200);
    contents.focus();
    await key(contents, 'Tab');
    asking({ kind: 'open' }, { view: 'icon' });
    await sleep(200);
    const kept = await focus();
    const page = await read(contents, PAGE);
    const order: unknown[] = [];
    for (let i = 0; i < 6 && order.at(-1) !== 'confirm'; i++) {
      await key(contents, 'Tab');
      order.push(await focus());
    }
    await key(contents, 'Escape');
    return { kept, page, order };
  }

  /** The person corrects the dictated name with the keyboard, while main echoes the draft; then Échap and Ctrl+Entrée. */
  async function typeInDraft(contents: WebContents, widget: ReturnType<typeof openWidgetWindow>): Promise<unknown> {
    const value = () => read(contents, "document.getElementById('draft').value");
    const clickDraft = async (): Promise<boolean> => {
      await until(async () => (await read(contents, `(() => { const field = document.getElementById('draft'), r = field.getBoundingClientRect();
        return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === field; })()`)) === true, 2000);
      await read(contents, "globalThis.draftClicked = false; document.getElementById('draft').addEventListener('click', () => { draftClicked = true; }, { once: true });");
      await click(contents, 'draft');
      let focused = false;
      await until(async () => (focused = (await read(contents, "draftClicked && document.getElementById('draft').matches(':focus')")) === true), 2000);
      return focused;
    };
    contents.focus();
    const clicked = [await clickDraft()];
    if (!clicked[0]) return { clicked };
    await key(contents, 'End', ['control']);
    for (let i = 0; i < 3; i++) await key(contents, 'Backspace');
    for (const char of 'Zoé') {
      contents.sendInputEvent({ type: 'char', keyCode: char });
      await sleep(40);
    }
    await sleep(150);
    const typed = await value();
    widget.show(state({ view: 'panel', activity: 'idle', dictation: dictation({ draft: 'Bonjour Zo', canSend: true, canClear: true }) }));
    await sleep(150);
    const afterEcho = await value();
    await key(contents, 'Escape');
    const afterEscape = await read(contents, PAGE);
    clicked.push(await clickDraft());
    if (clicked[1]) await key(contents, 'Return', ['control']);
    return { clicked, typed, afterEcho, afterEscape };
  }

  function report(): void {
    seen.windows = BrowserWindow.getAllWindows().filter(w => w !== stranger).length;
    process.stdout.write(`${JSON.stringify(seen)}\n`);
  }
}

app.on('window-all-closed', () => undefined);
void app.whenReady().then(run).finally(() => app.exit(0));
