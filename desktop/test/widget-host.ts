// Runs under Electron for widget-window.test.ts: opens the real widget window, acts on it as the scenario says
// and prints one JSON line with what main received and what the page shows.
import { app, BrowserWindow, Menu, type WebContents } from 'electron';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { WidgetCommand, WidgetState } from '../src/mode-widget';
import { openWidgetWindow } from '../src/widget-window';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const scenario = process.argv.at(-1);
const symbols = readFileSync(resolve(__dirname, '../../../server/assets/symbols.svg'), 'utf8');
const face = { botName: 'Mino', botShape: 'sprout', botColor: '#8de343', threadTitle: 'Escapade à Québec' };
const state = (patch: Partial<WidgetState> = {}): WidgetState => ({
  ...face, generation: 1, activity: 'thinking', reply: 'Vérifie d’abord l’heure du dernier retour.', share: 'idle', shareAvailable: true, view: 'bar',
  stopping: false, held: false, ...patch,
});

const seen = { ready: 0, failed: 0, closed: 0, commands: [] as WidgetCommand[], pressed: [] as (number | undefined)[], windows: 0, page: null as unknown, strangerHeard: -1 };

async function until(test: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!test() && Date.now() < deadline) await sleep(20);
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

async function key(contents: WebContents, keyCode: string, modifiers: ('control' | 'alt')[] = []): Promise<void> {
  contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  // Chromium activates a button on Entrée through its character, as a real keyboard sends it.
  if (keyCode.length === 1 || keyCode === 'Return') contents.sendInputEvent({ type: 'char', keyCode: keyCode === 'Return' ? '\r' : keyCode, modifiers });
  contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  await sleep(150);
}

/** A real left click in the middle of a button, as the mouse sends it. */
async function click(contents: WebContents, id: string): Promise<void> {
  const [x, y] = await read(contents, `(() => { const r = document.getElementById('${id}').getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`) as [number, number];
  contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
}

async function emulate(contents: WebContents, features: { name: string; value: string }[]): Promise<void> {
  if (!contents.debugger.isAttached()) contents.debugger.attach('1.3');
  await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features });
}

async function run(): Promise<void> {
  let stranger: BrowserWindow | null = null;
  if (scenario === 'stranger') {
    stranger = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false } });
    await stranger.loadURL('data:text/html,<p>autre');
  }
  const widget = openWidgetWindow({
    icon: join(__dirname, '../assets/ezrabot.png'), symbols, face,
    events: {
      ready: () => { seen.ready++; },
      command: (command, at) => { seen.commands.push(command); seen.pressed.push(at); },
      failed: () => { seen.failed++; },
      closed: () => { seen.closed++; },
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
    : scenario === 'held' ? { view: 'panel', held: true, activity: 'idle' } : {};
  widget.show(state(shown));
  await sleep(200);

  if (scenario === 'draw' || scenario === 'icon-sharing' || scenario === 'held') {
    seen.page = await read(contents, PAGE);
  } else if (scenario === 'stopping') {
    // Main does not answer here: what the person sees right after the click is the page's own doing.
    const before = await read(contents, PAGE);
    const sent = Date.now();
    await click(contents, 'stop');
    await until(() => seen.commands.length > 0, 2000);
    const after = await read(contents, `(() => ({ ...${PAGE}, stopping: document.getElementById('widget').dataset.stopping }))()`);
    seen.page = { before, after, sent };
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
  } else if (scenario === 'untrusted') {
    await read(contents, "document.getElementById('stop').click(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await sleep(200);
  } else if (scenario === 'stranger' && stranger) {
    await stranger.webContents.executeJavaScript(
      "const { ipcRenderer } = require('electron'); ipcRenderer.send('widget:command', 'stop'); ipcRenderer.send('widget:ready'); ipcRenderer.send('widget:size', 900, 900)");
    await sleep(200);
    seen.strangerHeard = seen.commands.length + seen.ready - 1;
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

  function report(): void {
    seen.windows = BrowserWindow.getAllWindows().filter(w => w !== stranger).length;
    process.stdout.write(`${JSON.stringify(seen)}\n`);
  }
}

app.on('window-all-closed', () => undefined);
void app.whenReady().then(run).finally(() => app.exit(0));
