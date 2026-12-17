// Real window check of window sharing: the development build under Xvfb, the real helper, the fake
// ScreenCast portal and a private PipeWire with two synthetic windows (private-desktop.mjs). Menus and
// dialogs are used with real X input (XTest). Nothing reaches the person's session or screen.
// Captures, a video and the latency figures go to --out (default /tmp).
//
//   npm run build && xvfb-run -a -s '-screen 0 1440x900x24' node scripts/smoke-share.mjs [--out <folder>] [--trials 100] [--executable /opt/ezrabot/ezrabot]
//   xvfb-run -a -s '-screen 0 1440x900x24' node scripts/smoke-share.mjs --before --app <folder of another build> --out <folder>
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, connect, freePort, launch, sleep, timeLimit, waitGone } from './smoke-electron.mjs';
import { census as runtimeCensus, missingTools, startPrivateDesktop } from './private-desktop.mjs';

const here = fileURLToPath(new URL('..', import.meta.url));
const ELECTRON = "process.mainModule.require('electron')";

function option(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : process.argv[index + 1];
}

/** Like smoke-electron's mainEval, but awaits a promise. */
async function mainEval(inspectPort, expression) {
  const [target] = await (await fetch(`http://127.0.0.1:${inspectPort}/json/list`)).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const reply = new Promise(resolve => { socket.onmessage = message => resolve(JSON.parse(message.data)); });
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
  const answer = await reply;
  socket.close();
  if (answer.result?.exceptionDetails) throw new Error(`évaluation refusée : ${JSON.stringify(answer.result.exceptionDetails)}`);
  return answer.result?.result?.value;
}

const XTEST = `
import ctypes, sys, time
x = ctypes.cdll.LoadLibrary('libX11.so.6')
t = ctypes.cdll.LoadLibrary('libXtst.so.6')
x.XOpenDisplay.restype = ctypes.c_void_p
x.XStringToKeysym.argtypes = [ctypes.c_char_p]
x.XStringToKeysym.restype = ctypes.c_ulong
x.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
t.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
t.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
t.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
x.XFlush.argtypes = [ctypes.c_void_p]
display = x.XOpenDisplay(None)
if not display: sys.exit('no display')
for step in sys.argv[1:]:
    if step.startswith('wait:'):
        time.sleep(float(step[5:]))
        continue
    if step.startswith('move:'):
        px, py = (int(v) for v in step[5:].split(','))
        t.XTestFakeMotionEvent(display, -1, px, py, 0)
    elif step in ('down', 'up'):
        t.XTestFakeButtonEvent(display, 1, int(step == 'down'), 0)
    else:
        codes = [x.XKeysymToKeycode(display, x.XStringToKeysym(name.encode())) for name in step.split('+')]
        for code in codes: t.XTestFakeKeyEvent(display, code, 1, 0)
        for code in reversed(codes): t.XTestFakeKeyEvent(display, code, 0, 0)
    x.XFlush(display)
print(round(time.time() * 1000))
`;

/**
 * Key presses and clicks from the X server's test device, the same path as a real keyboard and mouse: they
 * reach native menus and dialogs and give the page trusted events. Returns when the last one left, in ms.
 */
function input(...steps) {
  const result = spawnSync('/usr/bin/python3', ['-I', '-c', XTEST, ...steps], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`XTest : ${result.stderr}`);
  return Number(result.stdout.trim());
}

/** Like a hand on a mouse, the pointer moves onto the target before the click. */
const click = (x, y) => input(`move:${Math.round(x) - 40},${Math.round(y) + 20}`, 'wait:0.05', `move:${Math.round(x)},${Math.round(y)}`, 'wait:0.15', 'down', 'up');

/** The whole Xvfb screen, native menus and dialogs included. */
function screen(file) {
  execFileSync('gst-launch-1.0', ['-q', 'ximagesrc', 'num-buffers=1', 'use-damage=false', '!', 'videoconvert', '!', 'pngenc', '!', 'filesink', `location=${file}`]);
  return file;
}

function recordScreen(file) {
  const recorder = spawn('gst-launch-1.0', ['-q', '-e', 'ximagesrc', 'use-damage=false', '!', 'video/x-raw,framerate=10/1', '!', 'videoconvert',
    '!', 'vp8enc', 'deadline=1', 'cpu-used=8', '!', 'webmmux', '!', 'filesink', `location=${file}`], { stdio: 'ignore' });
  return async () => {
    recorder.kill('SIGINT');
    await new Promise(resolve => recorder.once('exit', resolve));
    return file;
  };
}

/** The Xvfb display of xvfb-run, never the person's own screen. */
function guardDisplay() {
  check(/\/xvfb-run\.[^/]+\/Xauthority$/.test(process.env.XAUTHORITY ?? ''), `affichage Xvfb de xvfb-run (${process.env.DISPLAY})`);
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const stats = values => ({ p50: percentile(values, 50), p95: percentile(values, 95), max: Math.max(...values) });

async function waitEvent(run, from, test, label, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const event = run.events.slice(from).find(test);
    if (event) return event;
    await sleep(10);
  }
  throw new Error(`pas de ${label} en ${ms} ms`);
}

const waitShare = (run, kind, from, ms = 15_000) => waitEvent(run, from, e => e.event === 'share-state' && e.kind === kind, `état ${kind}`, ms);
const waitEnded = (run, from, ms = 5000) => waitEvent(run, from, e => e.event === 'share-ended', 'fin de partage', ms).then(e => e.reason);
const at = event => Date.parse(event.at);

const previewWindow = `${ELECTRON}.BrowserWindow.getAllWindows().find(w => w.getTitle().startsWith('EzraBot — Partage'))`;
const mainWindow = `${ELECTRON}.BrowserWindow.getAllWindows().find(w => !w.getTitle().startsWith('EzraBot — Partage'))`;

/** Xvfb has no window manager to give a window the keyboard on a click: main does it, as GNOME would. */
const focusMain = inspect => mainEval(inspect, `${mainWindow}.focus()`);

/** Real clicks on « Partage » in the menu bar, then on its entry `item` (0 Partager, 1 Arrêter). */
async function clickMenu(inspect, item, shot) {
  await focusMain(inspect);
  const { bounds, content } = await mainEval(inspect, `({ bounds: ${mainWindow}.getBounds(), content: ${mainWindow}.getContentBounds() })`);
  click(bounds.x + 30, (bounds.y + content.y) / 2);
  await sleep(400);
  if (shot) screen(shot);
  return click(bounds.x + 120, content.y + 20 + item * 31);
}

/**
 * Real clicks on the menu until the sharing reacts within 1.5 s. A native menu cannot report the clicks it
 * received, so a try without effect is counted in `lost.menu` and repeated after Escape.
 */
async function useMenu({ inspect, run, item, lost, shot }) {
  const kind = item === 0 ? 'selecting' : 'stopping';
  for (let attempt = 0; attempt < 3; attempt++) {
    const from = run.events.length;
    if (attempt > 0) input('Escape');
    const clickedAt = await clickMenu(inspect, item, shot);
    if (await waitShare(run, kind, from, 1500).catch(() => null)) return clickedAt;
    lost.menu++;
  }
  throw new Error(`menu : trois essais sans effet (${kind})`);
}

/** Starts through the accelerator, a real key press: Ctrl+Alt+P. A press without effect within 1.5 s is counted in `lost.keys` and repeated. */
async function pressStart({ inspect, run, lost }) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const from = run.events.length;
    await focusMain(inspect);
    const pressedAt = input('Control_L+Alt_L+p');
    const reacted = await waitEvent(run, from, e => e.event === 'share-state' || e.event === 'share-ended', 'réaction', 1500).catch(() => null);
    if (reacted) return pressedAt;
    lost.keys++;
  }
  throw new Error('Ctrl+Alt+P : trois essais sans effet');
}

/** A real click on Arrêter in the preview. */
async function clickStop(inspect, browser) {
  const page = await previewPage(browser);
  const button = await page.evaluate(() => {
    const rect = document.getElementById('stop').getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
  const content = await mainEval(inspect, `${previewWindow}.getContentBounds()`);
  return click(content.x + button.x, content.y + button.y);
}

/**
 * Records, in main, each click Chromium hands to a page. Under Xvfb without a window manager, about one XTest
 * click in a hundred never reaches the preview page: no EzraBot code sees it.
 */
function recordPageClicks(inspect) {
  return mainEval(inspect, `(() => { globalThis.pageClicks = []; ${ELECTRON}.app.on('browser-window-created', (_event, window) => {
    window.webContents.on('input-event', (_input, input) => { if (input.type === 'mouseUp') globalThis.pageClicks.push(Date.now()); });
  }); return true; })()`);
}

/**
 * A real click on Arrêter, until the sharing is idle. A click that never reached the page is counted in `lost`
 * and repeated, as a person would; a click that reached it without stopping the sharing within 1 s fails.
 */
async function stopByClick({ inspect, browser, run, from, lost }) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = Date.now();
    const clickedAt = await clickStop(inspect, browser);
    const idle = await waitShare(run, 'idle', from, 1000).catch(() => null);
    if (idle) return { idle, clickedAt };
    if (await mainEval(inspect, `globalThis.pageClicks.some(t => t >= ${before})`)) {
      throw new Error(`le clic a atteint l’aperçu sans arrêter le partage ${JSON.stringify(run.events.slice(from))}`);
    }
    lost.count++;
  }
  throw new Error('Arrêter : trois clics de suite perdus avant Chromium');
}

/** Closes the end-of-sharing message, drawn at the top left of the screen without a window manager. */
function dismissDialog() {
  input('move:320,120', 'wait:0.2', 'Return');
}

const helperPids = desktop => desktop.census().filter(pid => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'latin1').includes('window-share.py');
  } catch {
    return false;
  }
});
const pipewireClients = desktop => JSON.parse(execFileSync('pw-dump', { env: desktop.env, encoding: 'utf8' })).filter(o => o.type?.endsWith('Client')).length;

async function helpersGoneWithin(desktop, since, ms) {
  while (helperPids(desktop).length && Date.now() - since < ms) await sleep(10);
  return helperPids(desktop).length === 0 ? Date.now() - since : null;
}

/** Captures the preview and counts the chosen window's green, the private window's purple and the still window's blue. */
async function previewColours(inspect, file) {
  return mainEval(inspect, `(async () => {
    const image = await ${previewWindow}.webContents.capturePage();
    process.mainModule.require('fs').writeFileSync(${JSON.stringify(file)}, image.toPNG());
    const bitmap = image.toBitmap();
    const { width, height } = image.getSize();
    let green = 0, purple = 0, blue = 0, samples = 0;
    // Only the image area, between the header (Arrêter) and the footer.
    for (let i = width * 70 * 4; i < width * (height - 50) * 4; i += 4 * 5) {
      const [b, g, r] = [bitmap[i], bitmap[i + 1], bitmap[i + 2]];
      samples++;
      if (g > 95 && r < 90 && b < 90) green++;
      if (r > 100 && b > 120 && g < 80) purple++;
      if (b > 150 && r < 70 && g > 70 && g < 140) blue++;
    }
    return { green, purple, blue, samples };
  })()`);
}

async function previewPage(browser) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith('data:'));
    if (page) return page;
    await sleep(100);
  }
  throw new Error('aperçu introuvable');
}

async function before(out, app) {
  guardDisplay();
  const dataDir = mkdtempSync(join(tmpdir(), 'ezrabot-share-before-'));
  const port = await freePort();
  const env = { HOME: join(dataDir, 'home'), PATH: '/usr/bin:/bin', LANG: 'fr_CA.UTF-8', DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY,
    EZRABOT_DESKTOP_DATA_DIR: dataDir, EZRABOT_DESKTOP_PORT: String(port) };
  const executable = createRequire(import.meta.url)(join(here, 'node_modules/electron'));
  const inspect = await freePort();
  const run = launch({ executable, appArgs: [`--inspect=${inspect}`, app], env, cdpPort: await freePort() });
  await run.waitFor('backend-ready');
  await sleep(2500);
  if (run.events.some(e => e.event === 'engines-missing')) dismissDialog();
  await sleep(500);
  screen(join(out, 'ezrabot-partage-avant.png'));
  const bounds = await mainEval(inspect, `${ELECTRON}.BrowserWindow.getAllWindows()[0].getBounds()`);
  click(bounds.x + 800, bounds.y + 400);
  input('Alt_L');
  await sleep(500);
  screen(join(out, 'ezrabot-partage-avant-alt.png'));
  run.child.kill('SIGTERM');
  await run.exited;
  check((await waitGone(dataDir)).length === 0, 'avant : aucun processus restant');
}

async function main() {
  const out = option('--out') ?? '/tmp';
  mkdirSync(out, { recursive: true });
  if (process.argv.includes('--before')) return before(out, option('--app') ?? here);
  guardDisplay();
  const missing = missingTools({ pipewire: true });
  if (missing) throw new Error(missing);
  const trials = Number(option('--trials') ?? 0);
  const desktop = await startPrivateDesktop({ pipewire: true });
  const dataDir = mkdtempSync(join(tmpdir(), 'ezrabot-share-smoke-'));
  const launched = [];
  try {
    await scenario({ desktop, dataDir, out, trials, launched });
  } finally {
    for (const run of launched) if (run.child.exitCode === null) run.child.kill('SIGKILL');
    await waitGone(dataDir, 5000);
    await desktop.stop();
  }
  check(runtimeCensus(desktop.env.XDG_RUNTIME_DIR).length === 0, 'bureau privé arrêté, aucun processus restant');
  console.log('# smoke-share OK');
}

async function scenario({ desktop, dataDir, out, trials, launched }) {
  const port = await freePort();
  const env = { ...desktop.env, LANG: 'fr_CA.UTF-8', DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY,
    EZRABOT_DESKTOP_DATA_DIR: dataDir, EZRABOT_DESKTOP_PORT: String(port) };
  // An unpacked .deb runs as packaged: its own helper under resources/app/helper.
  const packaged = option('--executable');
  const executable = packaged ?? createRequire(import.meta.url)(join(here, 'node_modules/electron'));
  const start = async extra => {
    const inspect = await freePort();
    const run = launch({ executable, appArgs: [`--inspect=${inspect}`, ...(packaged ? [] : [here])], env: { ...env, ...extra }, cdpPort: await freePort() });
    launched.push(run);
    await run.waitFor('backend-ready');
    return { run, inspect };
  };
  const shot = name => join(out, `ezrabot-partage-${name}.png`);
  const restingClients = pipewireClients(desktop);

  // 1. The application, its page refused any screen capture of its own.
  const { run, inspect } = await start({});
  await recordPageClicks(inspect);
  const lost = { count: 0, menu: 0, keys: 0 };
  const { browser, page } = await connect(run.cdpPort, `http://127.0.0.1:${port}`);
  await page.waitForFunction(() => (document.getElementById('root')?.children.length ?? 0) > 0, null, { timeout: 30_000 });
  await sleep(1500);
  const stopVideo = recordScreen(join(out, 'ezrabot-partage-parcours.webm'));
  const refused = await page.evaluate(() => navigator.mediaDevices.getDisplayMedia({ video: true }).then(() => 'granted', error => error.name));
  check(refused !== 'granted', `la page principale reste sans capture d’écran (${refused})`);
  check(helperPids(desktop).length === 0 && desktop.calls().length === 0, 'au repos : aucun auxiliaire, aucun appel au portail');

  // 2. « Partage » stays in the menu bar, without Alt and without the tray; real clicks open it and start.
  await desktop.portal('window');
  // Without a test engine, the « Moteur de réponse introuvable » dialog comes first: Ok closes it.
  if (run.events.some(e => e.event === 'engines-missing')) dismissDialog();
  await sleep(500);
  const bar = await mainEval(inspect, `({ visible: ${mainWindow}.isMenuBarVisible(), autoHide: ${mainWindow}.isMenuBarAutoHide() })`);
  check(bar.visible && !bar.autoHide, `la barre de menus est visible sans Alt (${JSON.stringify(bar)})`);
  screen(shot('menu-visible'));
  let from = run.events.length;
  const pressedMenu = await useMenu({ inspect, run, item: 0, lost, shot: shot('menu') });
  const drawn = await waitShare(run, 'previewing', from);
  const chosen = run.events.slice(from).find(e => e.event === 'share-step' && e.step === 'stream');
  const steps = run.events.slice(from).filter(e => e.event === 'share-step').map(e => e.step);
  check(steps.join(',') === 'helper,dialog,stream,live', `clic réel sur le menu : aperçu, auxiliaire, choix, image dessinée (${steps})`);
  check(at(chosen) < at(drawn), `« previewing » vient après la première image dessinée (réponse de GNOME ${at(chosen) - pressedMenu} ms, image ${at(drawn) - pressedMenu} ms)`);
  await sleep(1500);
  const colours = await previewColours(inspect, shot('apercu-fenetre'));
  check(colours.green > colours.samples * 0.15 && colours.purple === 0, `seule la fenêtre choisie apparaît (${JSON.stringify(colours)})`);
  screen(shot('apercu'));
  check(helperPids(desktop).length === 1, 'un seul auxiliaire pendant le partage');
  const preview = await previewPage(browser);
  const text = await preview.evaluate(() => document.body.innerText);
  check(text.includes('Aperçu local, aucun envoi') && text.includes('Arrêter le partage'), 'l’aperçu affiche « Aperçu local, aucun envoi » et Arrêter');
  const surface = await preview.evaluate(() => ({ desktop: typeof window.ezrabotDesktop, require: typeof window.require, process: typeof window.process }));
  check(Object.values(surface).every(value => value === 'undefined'), `l’aperçu n’expose rien à sa page (${JSON.stringify(surface)})`);
  const select = desktop.calls().find(c => c.call === 'SelectSources')?.options ?? {};
  check(select.types === 2 && select.multiple === false && select.persist_mode === 0, `portail : une fenêtre, sans restauration ${JSON.stringify(select)}`);
  await mainEval(inspect, `${previewWindow}.setSize(560, 420)`);
  await sleep(800);
  screen(shot('apercu-redimensionne'));

  // 3. Arrêter in the preview, a real click: everything stops within 2 s.
  from = run.events.length;
  const { clickedAt } = await stopByClick({ inspect, browser, run, from, lost });
  const gone = await helpersGoneWithin(desktop, clickedAt, 2000);
  check(gone !== null, `Arrêter (clic réel) : auxiliaire terminé en ${gone} ms`);
  check(desktop.calls().some(c => c.call === 'Session.Close'), 'Arrêter : la session du portail est fermée');
  await sleep(2000);
  check(pipewireClients(desktop) === restingClients, `PipeWire revenu au repos (${restingClients} clients) 2 s après l’arrêt`);
  screen(shot('apres-arret'));

  // 4. Stop during the GNOME dialog, a real click in the preview.
  await desktop.portal('hold');
  from = run.events.length;
  await pressStart({ inspect, run, lost });
  await waitEvent(run, from, e => e.event === 'share-step' && e.step === 'dialog', 'choix de GNOME', 10_000);
  await sleep(500);
  screen(shot('selection'));
  await stopByClick({ inspect, browser, run, from, lost });
  check(desktop.calls().some(c => c.call === 'Request.Close'), 'arrêt pendant la sélection : la demande du portail est fermée');

  // 5. GNOME stops the sharing on its own, then GNOME Shell leaves while the portal stays.
  for (const [scenario, expected] of [['gnome-stop', 'portal-closed'], ['shell-quits', 'gnome-lost']]) {
    await desktop.portal(scenario);
    from = run.events.length;
    await pressStart({ inspect, run, lost });
    await waitShare(run, 'previewing', from);
    const reason = await waitEnded(run, from);
    check(reason === expected && helperPids(desktop).length <= 1, `${scenario} : aperçu fermé (${reason})`);
    if (endedMessageShown(expected)) {
      await sleep(600);
      screen(shot(scenario));
      dismissDialog();
    }
  }

  // 6. A still window: its first image is enough, and the preview stays without a stream of new ones.
  await desktop.portal('static');
  from = run.events.length;
  await useMenu({ inspect, run, item: 0, lost });
  await waitShare(run, 'previewing', from);
  await sleep(5000);
  const still = await previewColours(inspect, shot('fenetre-immobile'));
  check(!run.events.slice(from).some(e => e.event === 'share-ended') && still.blue > still.samples * 0.15,
    `fenêtre immobile : aperçu gardé 5 s (${JSON.stringify(still)})`);

  // 7. Arrêter le partage from the menu, a real click; then closing the preview window.
  await useMenu({ inspect, run, item: 1, lost });
  await waitShare(run, 'idle', from, 2000);
  check(helperPids(desktop).length === 0, 'arrêt par le menu (clic réel) : auxiliaire terminé');
  await desktop.portal('window');
  from = run.events.length;
  await pressStart({ inspect, run, lost });
  await waitShare(run, 'previewing', from);
  // Xvfb draws no title bar: main closes the window as its close box would.
  await mainEval(inspect, `${previewWindow}.close()`);
  await waitShare(run, 'idle', from, 2000);
  check(helperPids(desktop).length === 0, 'fermeture de l’aperçu : auxiliaire terminé');

  // 8. A screen instead of a window: refused before any image, the person is told why.
  await desktop.portal('monitor');
  from = run.events.length;
  await pressStart({ inspect, run, lost });
  const refusal = await waitEnded(run, from);
  check(refusal === 'invalid-source', `un écran est refusé (${refusal})`);
  await sleep(800);
  screen(shot('refus-ecran'));
  dismissDialog();

  // 9. Latency after warm-up, the portal answering at once, real key press and real click:
  //    Ctrl+Alt+P → GNOME's answer → first image decoded and drawn; Arrêter → idle → helper gone.
  if (trials > 0) {
    await desktop.portal('window');
    const answer = [];
    const firstFrame = [];
    const stopped = [];
    const helperGone = [];
    const lostBefore = lost.count;
    const lostKeysBefore = lost.keys;
    for (let i = 0; i < trials + 5; i++) {
      from = run.events.length;
      const pressed = await pressStart({ inspect, run, lost });
      const live = await waitShare(run, 'previewing', from);
      const stream = run.events.slice(from).find(e => e.event === 'share-step' && e.step === 'stream');
      await sleep(150);
      const { idle, clickedAt } = await stopByClick({ inspect, browser, run, from, lost });
      const goneMs = await helpersGoneWithin(desktop, clickedAt, 2000);
      check(goneMs !== null, `essai ${i} : auxiliaire terminé`);
      if (i >= 5) {
        answer.push(at(stream) - pressed);
        firstFrame.push(at(live) - pressed);
        stopped.push(at(idle) - clickedAt);
        helperGone.push(goneMs);
      }
    }
    const summary = { trials, warmup: 5, lostClicks: lost.count - lostBefore, lostKeys: lost.keys - lostKeysBefore, pressToGnomeAnswer: stats(answer),
      pressToFirstFrameDrawn: stats(firstFrame), clickToIdle: stats(stopped), clickToHelperGone: stats(helperGone) };
    writeFileSync(join(out, 'ezrabot-partage-latences.json'), JSON.stringify({ ...summary, answer, firstFrame, stopped, helperGone }, null, 2));
    check(summary.clickToHelperGone.p95 < 2000, `latences (ms) ${JSON.stringify(summary)}`);
  }

  // 10. Quit while sharing: the helper and the portal session end with the application.
  await desktop.portal('window');
  from = run.events.length;
  await pressStart({ inspect, run, lost });
  await waitShare(run, 'previewing', from);
  await browser.close();
  run.child.kill('SIGTERM');
  const exit = await Promise.race([run.exited, timeLimit(20_000).then(() => null)]);
  check(exit?.code === 0, `quitter pendant le partage : sortie ${JSON.stringify(exit)}`);
  check(helperPids(desktop).length === 0 && desktop.calls().some(c => c.call === 'Session.Close'), 'quitter : auxiliaire et session terminés');
  check((await waitGone(dataDir)).length === 0, 'quitter : aucun processus restant');
  await stopVideo();

  // 11. A relaunch without tray (no AppIndicator) restarts nothing; real clicks on the menu bar share, Ctrl+Alt+A stops.
  await desktop.portal('window');
  const again = await start({ EZRABOT_DESKTOP_BACKGROUND: '0' });
  await sleep(3000);
  check(desktop.calls().length === 0 && helperPids(desktop).length === 0, 'relance : aucun partage ne reprend');
  if (again.run.events.some(e => e.event === 'engines-missing')) dismissDialog();
  from = again.run.events.length;
  await useMenu({ inspect: again.inspect, run: again.run, item: 0, lost });
  await waitShare(again.run, 'previewing', from);
  await sleep(800);
  screen(shot('sans-zone-de-notification'));
  await focusMain(again.inspect);
  input('Control_L+Alt_L+a');
  await waitShare(again.run, 'idle', from, 2000);
  check(true, 'sans icône de notification : partage par clic sur la barre de menus, arrêt par Ctrl+Alt+A');
  check(true, `clics XTest refaits : ${lost.count} sur Arrêter (jamais reçus par la page), ${lost.menu} sur le menu et ${lost.keys} sur Ctrl+Alt+P (sans effet)`);
  again.run.child.kill('SIGTERM');
  await again.run.exited;
  check((await waitGone(dataDir)).length === 0, 'aucun processus restant');
}

/** GNOME's own stop needs no message; the others leave one to close. */
const endedMessageShown = reason => reason !== 'portal-closed';

main().catch(error => {
  console.error(error);
  process.exit(1);
});
