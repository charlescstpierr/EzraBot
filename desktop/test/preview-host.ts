// Runs under Electron for share-preview.test.ts: opens the real preview window, acts on it as the scenario
// says and prints one JSON line with what main received.
import { app, BrowserWindow, nativeImage } from 'electron';
import { join } from 'node:path';
import { openSharePreview } from '../src/share-preview';
import type { PreviewStop, SharePreview } from '../src/window-share';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const scenario = process.argv.at(-1);
const JPEG = nativeImage.createFromBitmap(Buffer.alloc(64 * 48 * 4, 0x80), { width: 64, height: 48 }).toJPEG(80);
/** Passes the helper's framing check (FFD8 … FFD9) but decodes to nothing. */
const BROKEN = Buffer.from([0xff, 0xd8, 0x00, 0x01, 0x02, 0x03, 0xff, 0xd9]);

const seen = { ready: 0, painted: 0, fits: false, cleared: false, stops: [] as PreviewStop[], sends: 0, sentAtOnce: 0, strangerHeard: null as { painted: number; stops: number } | null };

async function until(test: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!test() && Date.now() < deadline) await sleep(20);
}

/** Another window of the same application, with full Node access, sends every preview message. */
async function openStranger(): Promise<() => Promise<void>> {
  const stranger = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false } });
  await stranger.loadURL('data:text/html,<p>autre');
  return async () => {
    await stranger.webContents.executeJavaScript(
      "for (const c of ['share:ready', 'share:painted', 'share:stop']) require('electron').ipcRenderer.send(c, true)");
    await sleep(50);
  };
}

async function run(): Promise<void> {
  const stranger = scenario === 'stranger' ? await openStranger() : null;
  const preview: SharePreview = openSharePreview(join(__dirname, '../assets/ezrabot.png'), {
    ready: () => { seen.ready++; },
    painted: () => { seen.painted++; },
    stop: reason => { seen.stops.push(reason); },
  });
  const window = BrowserWindow.getAllWindows().find(w => w.getTitle().startsWith('EzraBot — Partage'))!;
  const send = window.webContents.send.bind(window.webContents);
  window.webContents.send = (channel: string, ...args: unknown[]) => {
    if (channel === 'share:view' && (args[0] as { kind: string }).kind === 'frame') seen.sends++;
    send(channel, ...args);
  };
  if (scenario === 'person-closes-loading') {
    // The person closes the window before its page has loaded: the load is cut short, which is no failure.
    window.close();
  } else {
    await until(() => seen.ready > 0);
  }
  if (stranger) {
    // The preview's renderer is held busy: whatever main hears meanwhile comes from the stranger.
    void window.webContents.executeJavaScript('const t = Date.now(); while (Date.now() - t < 800) {}');
    await sleep(50);
    preview.frame(JPEG);
    await stranger();
    seen.strangerHeard = { painted: seen.painted, stops: seen.stops.length };
    await until(() => seen.painted > 0);
  }
  if (scenario === 'portrait') {
    preview.chosen();
    preview.frame(nativeImage.createFromBitmap(Buffer.alloc(800 * 1200 * 4, 0x80), { width: 800, height: 1200 }).toJPEG(80));
    await until(() => seen.painted > 0);
    seen.fits = await window.webContents.executeJavaScript(`
      document.documentElement.scrollHeight <= innerHeight &&
      document.querySelector('#frame').getBoundingClientRect().bottom <= innerHeight &&
      document.querySelector('#stop').getBoundingClientRect().top >= 0`) as boolean;
  } else if (scenario === 'clear') {
    preview.chosen();
    preview.frame(JPEG);
    await until(() => seen.painted === 1);
    preview.frame(JPEG);
    preview.chosen();
    await until(() => seen.painted === 2);
    seen.cleared = await window.webContents.executeJavaScript(`
      document.querySelector('#frame').hidden && !document.querySelector('#frame').hasAttribute('src') &&
      !document.querySelector('#hint').hidden && document.activeElement.id === 'stop'`) as boolean;
  } else if (scenario === 'frames') {
    preview.chosen();
    for (let i = 0; i < 20; i++) preview.frame(JPEG);
    seen.sentAtOnce = seen.sends;
    await until(() => seen.painted >= 2, 5000);
    await sleep(500);
  } else if (scenario === 'broken') {
    preview.chosen();
    preview.frame(BROKEN);
    await until(() => seen.stops.length > 0);
  } else if (scenario === 'crash') {
    window.webContents.forcefullyCrashRenderer();
    await until(() => seen.stops.length > 0);
  } else if (scenario === 'person-closes') {
    window.close();
  }
  if (scenario === 'person-closes' || scenario === 'person-closes-loading') {
    // Every event of the closing has landed once the window is gone.
    await until(() => window.isDestroyed());
    await sleep(100);
  } else if (scenario === 'main-closes') {
    preview.close();
    await sleep(300);
  }
  process.stdout.write(`${JSON.stringify({ ...seen, windows: BrowserWindow.getAllWindows().length })}\n`);
}

app.on('window-all-closed', () => undefined);
void app.whenReady().then(run).finally(() => app.exit(0));
