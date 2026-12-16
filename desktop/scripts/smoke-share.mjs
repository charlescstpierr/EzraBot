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
    if step.startswith('click:'):
        px, py = (int(v) for v in step[6:].split(','))
        t.XTestFakeMotionEvent(display, -1, px, py, 0)
        x.XFlush(display); time.sleep(0.15)
        t.XTestFakeButtonEvent(display, 1, 1, 0); t.XTestFakeButtonEvent(display, 1, 0, 0)
    else:
        code = x.XKeysymToKeycode(display, x.XStringToKeysym(step.encode()))
        t.XTestFakeKeyEvent(display, code, 1, 0); t.XTestFakeKeyEvent(display, code, 0, 0)
    x.XFlush(display)
    time.sleep(0.35)
`;

/** Key presses and clicks from the X server's test device: they reach native menus and dialogs. */
function input(...steps) {
  const result = spawnSync('/usr/bin/python3', ['-I', '-c', XTEST, ...steps], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`XTest : ${result.stderr}`);
}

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

const menuClick = (inspect, index) => mainEval(inspect, `${ELECTRON}.Menu.getApplicationMenu().items[0].submenu.items[${index}].click()`);
const previewWindow = `${ELECTRON}.BrowserWindow.getAllWindows().find(w => w.getTitle().startsWith('EzraBot — Partage'))`;
const helperPids = desktop => desktop.census().filter(pid => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'latin1').includes('window-share.py');
  } catch {
    return false;
  }
});
const pipewireClients = desktop => JSON.parse(execFileSync('pw-dump', { env: desktop.env, encoding: 'utf8' })).filter(o => o.type?.endsWith('Client')).length;

/** Captures the preview and counts the chosen window's green and the private window's purple. */
async function previewColours(inspect, file) {
  return mainEval(inspect, `(async () => {
    const image = await ${previewWindow}.webContents.capturePage();
    process.mainModule.require('fs').writeFileSync(${JSON.stringify(file)}, image.toPNG());
    const bitmap = image.toBitmap();
    const { width, height } = image.getSize();
    let green = 0, purple = 0, samples = 0;
    // Only the image area, between the header (Arrêter) and the footer.
    for (let i = width * 70 * 4; i < width * (height - 50) * 4; i += 4 * 5) {
      const [b, g, r] = [bitmap[i], bitmap[i + 1], bitmap[i + 2]];
      samples++;
      if (g > 95 && r < 90 && b < 90) green++;
      if (r > 100 && b > 120 && g < 80) purple++;
    }
    return { green, purple, samples };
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
  if (run.events.some(e => e.event === 'engines-missing')) input('Return');
  await sleep(500);
  const bounds = await mainEval(inspect, `${ELECTRON}.BrowserWindow.getAllWindows()[0].getBounds()`);
  input(`click:${bounds.x + 800},${bounds.y + 400}`, 'Alt_L');
  await sleep(500);
  screen(join(out, 'ezrabot-partage-avant.png'));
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
  const { browser, page } = await connect(run.cdpPort, `http://127.0.0.1:${port}`);
  await page.waitForFunction(() => (document.getElementById('root')?.children.length ?? 0) > 0, null, { timeout: 30_000 });
  await sleep(1500);
  const stopVideo = recordScreen(join(out, 'ezrabot-partage-parcours.webm'));
  const refused = await page.evaluate(() => navigator.mediaDevices.getDisplayMedia({ video: true }).then(() => 'granted', error => error.name));
  check(refused !== 'granted', `la page principale reste sans capture d’écran (${refused})`);
  check(helperPids(desktop).length === 0 && desktop.calls().length === 0, 'au repos : aucun auxiliaire, aucun appel au portail');

  // 2. Alt shows the menu bar and its « Partage » menu, without the tray. Under Xvfb, Electron's menu bar
  //    does not open its menu from XTest, so the entry runs through its own click handler.
  await desktop.portal('window');
  // Without a test engine, the « Moteur de réponse introuvable » dialog comes first: Ok closes it.
  if (run.events.some(e => e.event === 'engines-missing')) input('Return');
  await sleep(500);
  const bounds = await mainEval(inspect, `${ELECTRON}.BrowserWindow.getAllWindows()[0].getBounds()`);
  // No window manager under Xvfb: a click in the empty conversation gives the window the keyboard.
  input(`click:${bounds.x + 800},${bounds.y + 400}`, 'Alt_L');
  await sleep(500);
  screen(shot('menu'));
  input('Escape');
  const mark = run.events.length;
  await menuClick(inspect, 0);
  await waitShare(run, 'previewing', mark);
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

  // 3. Arrêter in the preview, with a real click: everything stops within 2 s.
  const stopMark = run.events.length;
  const stoppedAt = Date.now();
  await preview.click('#stop');
  await waitShare(run, 'idle', stopMark, 2000);
  const helpersGone = await (async () => { while (helperPids(desktop).length && Date.now() - stoppedAt < 2000) await sleep(20); return helperPids(desktop).length === 0; })();
  check(helpersGone, `Arrêter : auxiliaire terminé en ${Date.now() - stoppedAt} ms`);
  check(desktop.calls().some(c => c.call === 'Session.Close'), 'Arrêter : la session du portail est fermée');
  await sleep(2000);
  check(pipewireClients(desktop) === restingClients, `PipeWire revenu au repos (${restingClients} clients) 2 s après l’arrêt`);
  screen(shot('apres-arret'));

  // 4. Stop during the GNOME dialog, from the preview.
  await desktop.portal('hold');
  let from = run.events.length;
  await menuClick(inspect, 0);
  await waitShare(run, 'selecting', from);
  await sleep(500);
  screen(shot('selection'));
  await (await previewPage(browser)).click('#stop');
  await waitShare(run, 'idle', from, 2000);
  check(desktop.calls().some(c => c.call === 'Request.Close'), 'arrêt pendant la sélection : la demande du portail est fermée');

  // 5. GNOME stops the sharing on its own: the preview closes without a question.
  await desktop.portal('gnome-stop');
  from = run.events.length;
  await menuClick(inspect, 0);
  await waitShare(run, 'previewing', from);
  const byGnome = await waitEnded(run, from);
  check(byGnome === 'portal-closed', `arrêt par GNOME : aperçu fermé (${byGnome})`);

  // 6. Arrêter le partage from the menu; closing the preview window also stops.
  for (const [how, act] of [['menu', () => menuClick(inspect, 1)], ['preview-closed', () => mainEval(inspect, `${previewWindow}.close()`)]]) {
    await desktop.portal('window');
    from = run.events.length;
    await menuClick(inspect, 0);
    await waitShare(run, 'previewing', from);
    await act();
    await waitShare(run, 'idle', from, 2000);
    check(helperPids(desktop).length === 0, `arrêt par ${how} : auxiliaire terminé`);
  }

  // 7. A screen instead of a window: refused before any image, the person is told why.
  await desktop.portal('monitor');
  from = run.events.length;
  await menuClick(inspect, 0);
  const refusal = await waitEnded(run, from);
  check(refusal === 'invalid-source', `un écran est refusé (${refusal})`);
  await sleep(800);
  screen(shot('refus-ecran'));
  input('Return');

  // 8. Latency, after warm-up, with the portal answering at once: start → first state, stop → helper gone.
  if (trials > 0) {
    await desktop.portal('window');
    const shown = [];
    const stopped = [];
    for (let i = 0; i < trials + 5; i++) {
      from = run.events.length;
      const t0 = Date.now();
      await menuClick(inspect, 0);
      await waitShare(run, 'previewing', from);
      const t1 = Date.now();
      await sleep(150);
      const t2 = Date.now();
      await menuClick(inspect, 1);
      await waitShare(run, 'idle', from, 2000);
      if (i >= 5) {
        shown.push(t1 - t0);
        stopped.push(Date.now() - t2);
      }
    }
    const summary = { trials, startToPreview: { p50: percentile(shown, 50), p95: percentile(shown, 95), max: Math.max(...shown) },
      stopToIdle: { p50: percentile(stopped, 50), p95: percentile(stopped, 95), max: Math.max(...stopped) } };
    writeFileSync(join(out, 'ezrabot-partage-latences.json'), JSON.stringify({ ...summary, shown, stopped }, null, 2));
    check(summary.stopToIdle.p95 < 2000, `latences (ms) ${JSON.stringify(summary)}`);
  }

  // 9. Quit while sharing: the helper and the portal session end with the application.
  await desktop.portal('window');
  from = run.events.length;
  await menuClick(inspect, 0);
  await waitShare(run, 'previewing', from);
  await browser.close();
  run.child.kill('SIGTERM');
  const exit = await Promise.race([run.exited, timeLimit(20_000).then(() => null)]);
  check(exit?.code === 0, `quitter pendant le partage : sortie ${JSON.stringify(exit)}`);
  check(helperPids(desktop).length === 0 && desktop.calls().some(c => c.call === 'Session.Close'), 'quitter : auxiliaire et session terminés');
  check((await waitGone(dataDir)).length === 0, 'quitter : aucun processus restant');
  await stopVideo();

  // 10. A relaunch without tray (no AppIndicator) restarts nothing; the window menu still shares.
  await desktop.portal('window');
  const again = await start({ EZRABOT_DESKTOP_BACKGROUND: '0' });
  await sleep(3000);
  check(desktop.calls().length === 0 && helperPids(desktop).length === 0, 'relance : aucun partage ne reprend');
  from = again.run.events.length;
  await menuClick(again.inspect, 0);
  await waitShare(again.run, 'previewing', from);
  await sleep(800);
  screen(shot('sans-zone-de-notification'));
  await menuClick(again.inspect, 1);
  await waitShare(again.run, 'idle', from, 2000);
  check(true, 'sans icône de notification : partage et arrêt par le menu de la fenêtre');
  again.run.child.kill('SIGTERM');
  await again.run.exited;
  check((await waitGone(dataDir)).length === 0, 'aucun processus restant');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
