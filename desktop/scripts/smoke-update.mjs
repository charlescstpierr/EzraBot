// Real window check of the update button: the development build under Xvfb, synthetic data, a loopback
// GitHub (update-feed.mjs) serving small real .deb files signed with a throwaway Ed25519 key, the real
// dpkg-deb, and stand-ins for dpkg-query and xdg-open on PATH. Nothing is installed on this computer.
// Native dialogs are answered with real key presses (XTest). Captures and a video go to --out (default /tmp).
//
//   npm run build && xvfb-run -a node scripts/smoke-update.mjs [--out <folder>]
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { census, check, connect, freePort, hangingEngine, launch, mainEval, runningMission, sleep, timeLimit, waitGone, windowCookie } from './smoke-electron.mjs';
import { startFeed } from './update-feed.mjs';

const here = fileURLToPath(new URL('..', import.meta.url));
const ELECTRON = "process.mainModule.require('electron')";
const TARGET = '0.2.0';

function option(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : process.argv[index + 1];
}

/** dpkg-query reads the version from a file; xdg-open writes it there three seconds later, as Ubuntu's installer would. */
function fakeSystem(root) {
  const bin = join(root, 'fake-bin');
  mkdirSync(bin, { recursive: true });
  const state = join(root, 'dpkg-version');
  writeFileSync(state, '0.1.0');
  writeFileSync(join(bin, 'dpkg-query'), `#!/bin/sh\nprintf 'ii %s' "$(cat '${state}')"\n`);
  writeFileSync(join(bin, 'xdg-open'), `#!/bin/sh
echo "$1" >> '${state}.opened'
version=$(basename "$1" | sed -n 's/^ezrabot_\\(.*\\)_amd64\\.deb$/\\1/p')
( sleep 3; printf '%s' "$version" > '${state}' ) >/dev/null 2>&1 &
exit 0
`);
  for (const name of ['dpkg-query', 'xdg-open']) chmodSync(join(bin, name), 0o755);
  return { bin, state, opened: () => (existsSync(`${state}.opened`) ? readFileSync(`${state}.opened`, 'utf8').trim().split('\n') : []) };
}

/** A real .deb: `payload` bytes of noise under /opt/ezrabot, stored uncompressed so the download shows progress. */
function buildDeb(root, file, version, payload) {
  const stage = mkdtempSync(join(root, 'deb-'));
  mkdirSync(join(stage, 'DEBIAN'));
  mkdirSync(join(stage, 'opt/ezrabot'), { recursive: true });
  writeFileSync(join(stage, 'DEBIAN/control'),
    `Package: ezrabot\nVersion: ${version}\nArchitecture: amd64\nMaintainer: Test <test@example.invalid>\nDescription: synthetic test package\n`);
  writeFileSync(join(stage, 'opt/ezrabot/payload'), randomBytes(payload));
  mkdirSync(join(file, '..'), { recursive: true });
  execFileSync('dpkg-deb', ['--root-owner-group', '-Znone', '--build', stage, file], { stdio: 'ignore' });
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
x.XFlush.argtypes = [ctypes.c_void_p]
display = x.XOpenDisplay(None)
if not display: sys.exit('no display')
for name in sys.argv[1:]:
    code = x.XKeysymToKeycode(display, x.XStringToKeysym(name.encode()))
    t.XTestFakeKeyEvent(display, code, 1, 0)
    t.XTestFakeKeyEvent(display, code, 0, 0)
    x.XFlush(display)
    time.sleep(0.2)
`;

/** Key presses from the X server's test device, as from a keyboard: they reach a native dialog too. */
function pressKeys(...names) {
  const result = spawnSync('python3', ['-I', '-c', XTEST, ...names], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`XTest : ${result.stderr}`);
}

/** The button lives in a closed shadow root: only DevTools (pierce) reaches it, the page cannot. */
async function button(cdp) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const walk = (node, test) => {
    if (test(node)) return node;
    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
      const found = walk(child, test);
      if (found) return found;
    }
    return null;
  };
  const attr = (node, name) => {
    const index = node.attributes?.indexOf(name) ?? -1;
    return index === -1 ? null : node.attributes[index + 1];
  };
  const host = walk(root, node => attr(node, 'id') === 'ez-desktop-update');
  const shadow = host?.shadowRoots?.[0];
  if (!shadow) return null;
  const byClass = name => walk(shadow, node => attr(node, 'class') === name);
  const read = async (node, fn) => {
    const { object } = await cdp.send('DOM.resolveNode', { nodeId: node.nodeId });
    const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: fn, returnByValue: true });
    return result.value;
  };
  const centre = async node => {
    const { model } = await cdp.send('DOM.getBoxModel', { nodeId: node.nodeId });
    const [x1, y1, , , x3, y3] = model.border;
    return { x: (x1 + x3) / 2, y: (y1 + y3) / 2 };
  };
  const main = byClass('main');
  const cancel = byClass('cancel');
  const tip = byClass('tip');
  return {
    mode: shadow.shadowRootType,
    main, cancel,
    visible: await read(byClass('wrap'), 'function () { return !this.hidden; }'),
    label: await read(main, 'function () { return this.textContent; }'),
    disabled: await read(main, 'function () { return this.getAttribute("aria-disabled"); }'),
    cancelShown: await read(cancel, 'function () { return !this.hidden; }'),
    tip: await read(tip, 'function () { return { text: this.textContent, visibility: getComputedStyle(this).visibility }; }'),
    focused: await read(main, 'function () { return this.getRootNode().activeElement === this; }'),
    centre,
  };
}

/** Screencast frames piped at 25 fps into the ffmpeg Playwright ships, as Playwright's own recorder does. */
async function record(cdp, file) {
  const cache = join(homedir(), '.cache/ms-playwright');
  const dir = existsSync(cache) ? readdirSync(cache).find(name => name.startsWith('ffmpeg')) : null;
  if (!dir) return { stop: async () => null };
  const ffmpeg = spawn(join(cache, dir, 'ffmpeg-linux'), ['-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-r', '25', '-i', 'pipe:0',
    '-y', '-an', '-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', file], { stdio: ['pipe', 'ignore', 'inherit'] });
  ffmpeg.stdin.on('error', () => undefined);
  let last = null;
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    last = Buffer.from(data, 'base64');
    void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 85, everyNthFrame: 1 });
  const timer = setInterval(() => { if (last) ffmpeg.stdin.write(last); }, 40);
  return {
    async stop() {
      clearInterval(timer);
      await cdp.send('Page.stopScreencast').catch(() => undefined);
      ffmpeg.stdin.end();
      await new Promise(resolve => ffmpeg.once('exit', resolve));
      return file;
    },
  };
}

/** The whole Xvfb screen, native dialogs included. */
function screen(file) {
  return spawnSync('python3', ['-I', '-c', 'import sys; from PIL import ImageGrab; ImageGrab.grab().save(sys.argv[1])', file]).status === 0;
}

async function main() {
  const out = option('--out') ?? '/tmp';
  mkdirSync(out, { recursive: true });
  const shot = name => join(out, `ezrabot-update-${name}.png`);
  const require = createRequire(import.meta.url);
  const executable = require(join(here, 'node_modules/electron'));
  const root = mkdtempSync(join(tmpdir(), 'ezrabot-update-smoke-'));
  const dataDir = join(root, 'data');
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  check(Boolean(process.env.DISPLAY), `affichage Xvfb ${process.env.DISPLAY}`);

  // A throwaway release key and two signed packages named for 0.2.0: the real one, and one whose
  // control file says 0.0.9. The feed serves whichever was copied last to `deb`.
  const keys = generateKeyPairSync('ed25519');
  const publicKey = join(root, 'test-update.pub.pem');
  writeFileSync(publicKey, keys.publicKey.export({ type: 'spki', format: 'pem' }));
  const name = `ezrabot_${TARGET}_amd64.deb`;
  const deb = join(root, name);
  const variants = { good: join(root, 'good', name), older: join(root, 'older', name) };
  buildDeb(root, variants.good, TARGET, 3 * 1024 * 1024);
  buildDeb(root, variants.older, '0.0.9', 64 * 1024);
  const { signFile } = require(join(here, 'dist/test/update-support.js'));
  for (const file of Object.values(variants)) writeFileSync(`${file}.sig`, signFile(keys.privateKey, TARGET, readFileSync(file)));
  const serve = variant => {
    copyFileSync(variants[variant], deb);
    copyFileSync(`${variants[variant]}.sig`, `${deb}.sig`);
  };
  serve('good');
  const feed = await startFeed({ deb, mode: 'none' });
  const system = fakeSystem(root);
  const engine = hangingEngine(dataDir, executable);
  const env = {
    HOME: join(root, 'home'), PATH: `${system.bin}:${engine.bin}:/usr/bin:/bin`, LANG: 'fr_CA.UTF-8',
    DISPLAY: process.env.DISPLAY ?? '', XAUTHORITY: process.env.XAUTHORITY ?? '',
    EZRABOT_DESKTOP_DATA_DIR: dataDir, EZRABOT_DESKTOP_PORT: String(port), EZRABOT_DESKTOP_BACKGROUND: '0',
    EZRABOT_UPDATE_FEED: feed.origin, EZRABOT_UPDATE_PUBLIC_KEY_FILE: publicKey,
  };
  console.log(`# données synthétiques ${root}\n# flux ${feed.origin}\n# captures ${out}`);
  const start = async () => {
    const inspect = await freePort();
    const app = launch({ executable, appArgs: [`--inspect=${inspect}`, here], env, cdpPort: await freePort() });
    await app.waitFor('backend-ready');
    const { browser, page } = await connect(app.cdpPort, origin);
    await page.waitForFunction(() => document.querySelector('header .header-right') !== null, null, { timeout: 30_000 });
    return { app, inspect, browser, page, cdp: await page.context().newCDPSession(page) };
  };
  const eventAfter = async (app, name, after, test = () => true) => {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const found = app.events.slice(after).find(event => event.event === name && test(event));
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`pas de ${name}: ${JSON.stringify(app.events.filter(e => /update|restart/.test(e.event ?? '')))}`);
      await sleep(50);
    }
  };
  const stateEvent = (app, kind, after = 0) => eventAfter(app, 'update-state', after, event => event.kind === kind);

  // 1. Only decoys on the feed: a newer proof archive, a draft, a pre-release, no signature, arm64. No button.
  let run = await start();
  const checked = await run.app.waitFor('update-checked', 40_000);
  check(checked.available === null, 'archive de preuves, brouillon, préversion, sans signature et arm64 : aucune mise à jour proposée');
  const before = await button(run.cdp);
  check(before?.mode === 'closed' && before.visible === false, 'avant : l’en-tête n’a pas de bouton (racine fantôme fermée, vide)');
  const page = await run.page.evaluate(() => ({ shadow: document.getElementById('ez-desktop-update')?.shadowRoot, api: JSON.stringify(window.ezrabotDesktop), frozen: Object.isFrozen(window.ezrabotDesktop) }));
  check(page.shadow === null && page.frozen && /^\{"version":"[^"]+","platform":"linux","mode":\{\}\}$/.test(page.api), `la page ne voit ni le bouton ni d’API nouvelle (${page.api})`);
  await run.page.screenshot({ path: shot('avant') });
  await run.browser.close();
  await mainEval(run.inspect, `${ELECTRON}.app.quit()`);
  await Promise.race([run.app.exited, timeLimit(30_000)]);

  // 2. A stable release appears: the button, its tooltip on hover and on keyboard focus.
  feed.state.mode = 'release';
  feed.state.kbps = 512;
  run = await start();
  const video = await record(run.cdp, join(out, 'ezrabot-update-parcours.webm'));
  await stateEvent(run.app, 'available');
  await sleep(300);
  let ui = await button(run.cdp);
  check(ui.visible && ui.label === 'Mettre à jour' && ui.disabled === 'false' && !ui.cancelShown, `bouton « ${ui.label} » seul dans l’en-tête`);
  check(ui.tip.text.includes(`EzraBot ${TARGET}`), `la bulle nomme la version cible : « ${ui.tip.text} »`);
  await run.page.screenshot({ path: shot('apres') });
  // Phone layout: the button still fits beside « ··· ».
  const resize = (width, height) => mainEval(run.inspect, `${ELECTRON}.BrowserWindow.getAllWindows()[0].setContentSize(${width}, ${height})`);
  await resize(390, 760);
  await sleep(600);
  await run.page.screenshot({ path: shot('etroit') });
  await resize(1280, 860);
  await sleep(600);
  const centre = await ui.centre(ui.main);
  await run.page.mouse.move(centre.x, centre.y);
  await sleep(300);
  check((await button(run.cdp)).tip.visibility === 'visible', 'survol : la bulle s’affiche');
  await run.page.screenshot({ path: shot('survol') });
  await run.page.mouse.move(10, 400);

  const forged = run.app.events.length;
  await run.page.evaluate(() => {
    const slot = document.getElementById('ez-desktop-update');
    slot?.click();
    slot?.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    slot?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await sleep(800);
  check(!run.app.events.slice(forged).some(event => event.event === 'update-install'), 'un clic simulé par la page ne lance rien');

  await run.cdp.send('DOM.focus', { nodeId: (await button(run.cdp)).main.nodeId });
  await run.page.keyboard.press('Shift+Tab');
  await run.page.keyboard.press('Tab');
  await sleep(300);
  ui = await button(run.cdp);
  check(ui.focused && ui.tip.visibility === 'visible', 'clavier : Tab atteint le bouton et la bulle s’affiche');
  await run.page.screenshot({ path: shot('clavier') });

  // 3. An altered package: refused after download, before any installer. Enter is the keyboard activation.
  feed.state.mode = 'tamper';
  feed.state.kbps = 0;
  let mark = run.app.events.length;
  await run.page.keyboard.press('Enter');
  await stateEvent(run.app, 'error', mark);
  await sleep(300);
  ui = await button(run.cdp);
  check(ui.label === 'Réessayer' && /altéré/.test(ui.tip.text), `paquet altéré refusé : « ${ui.tip.text} »`);
  check(system.opened().length === 0, 'aucun installateur ouvert pour le paquet altéré');
  await run.page.mouse.move(centre.x, centre.y);
  await sleep(300);
  await run.page.screenshot({ path: shot('altere') });

  // 3b. A signed file named for 0.2.0 whose control file says 0.0.9: dpkg-deb reads it, it is refused.
  serve('older');
  feed.state.mode = 'release';
  mark = run.app.events.length;
  await run.page.mouse.click(centre.x, centre.y);
  await stateEvent(run.app, 'error', mark);
  await sleep(300);
  ui = await button(run.cdp);
  const control = run.app.events.slice(mark).find(event => event.event === 'update-control-refused');
  check(control?.control?.version === '0.0.9' && /n’est pas EzraBot 0\.2\.0 pour amd64/.test(ui.tip.text),
    `paquet signé 0.2.0 mais Version 0.0.9 refusé : « ${ui.tip.text} »`);
  check(system.opened().length === 0, 'aucun installateur ouvert pour ce paquet');
  serve('good');

  // 4. Retry, then cancel during the download: back to « Mettre à jour ».
  feed.state.mode = 'release';
  feed.state.kbps = 512;
  mark = run.app.events.length;
  await run.page.mouse.click(centre.x, centre.y);
  await stateEvent(run.app, 'downloading', mark);
  await sleep(2500);
  ui = await button(run.cdp);
  check(ui.cancelShown && /^Mise à jour \d+ %$/.test(ui.label) && ui.disabled === 'true', `progression au même endroit : « ${ui.label} »`);
  await run.page.screenshot({ path: shot('progression') });
  const cancelAt = await ui.centre(ui.cancel);
  await run.page.mouse.click(cancelAt.x, cancelAt.y);
  await stateEvent(run.app, 'available', mark);
  check(run.app.events.some(event => event.event === 'update-cancelled' && event.during === 'downloading'), 'Annuler arrête le téléchargement et rend le bouton');

  // 5. A double click: one download, one installer, then « Redémarrer » once dpkg shows the new version.
  feed.state.kbps = 2048;
  mark = run.app.events.length;
  await run.page.mouse.dblclick(centre.x, centre.y);
  await stateEvent(run.app, 'installer', mark);
  await sleep(300);
  ui = await button(run.cdp);
  check(!ui.cancelShown && ui.disabled === 'true', 'installateur ouvert : plus d’« Annuler », le bouton attend Ubuntu');
  await run.page.screenshot({ path: shot('installateur') });
  await stateEvent(run.app, 'restart', mark);
  await sleep(300);
  ui = await button(run.cdp);
  check(ui.label === 'Redémarrer' && !ui.cancelShown, `après installation : « ${ui.label} » (${ui.tip.text})`);
  check(run.app.events.slice(mark).filter(event => event.event === 'update-install').length === 1 && system.opened().length === 1,
    `double clic : une installation, un installateur (${system.opened().join(', ')})`);
  await run.page.screenshot({ path: shot('redemarrer') });

  // 6. A mission is running: « Redémarrer » asks, the safe answer is the default, nothing stops meanwhile.
  const cookie = await windowCookie(run.inspect, origin);
  await runningMission(origin, engine.project, cookie);
  mark = run.app.events.length;
  ui = await button(run.cdp);
  const restartAt = await ui.centre(ui.main);
  await run.page.mouse.click(restartAt.x, restartAt.y);
  const asked = await eventAfter(run.app, 'restart-asked', mark);
  check(asked.active >= 1, `mission en cours : la question s’ouvre (${asked.active} travail en cours)`);
  await sleep(1500);
  if (screen(shot('question'))) console.log(`# capture de l’écran avec la question : ${shot('question')}`);
  let missions = await (await fetch(`${origin}/api/agents/view`, { headers: { cookie } })).json();
  check(run.app.child.exitCode === null && missions.missions.some(mission => mission.status === 'running'), 'sans réponse, rien ne s’arrête : la mission tourne toujours');
  pressKeys('Return');
  await eventAfter(run.app, 'update-restart-deferred', mark);
  await sleep(500);
  ui = await button(run.cdp);
  missions = await (await fetch(`${origin}/api/agents/view`, { headers: { cookie } })).json();
  check(ui.label === 'Redémarrer' && missions.missions.some(mission => mission.status === 'running'),
    'Entrée choisit « Plus tard » : la mission tourne, le bouton Redémarrer reste');
  check(!run.app.events.slice(mark).some(event => event.event === 'update-restart'), 'aucun redémarrage sans accord');
  const file = await video.stop();
  if (file) console.log(`# vidéo ${file}`);
  run.app.child.kill('SIGTERM');
  await Promise.race([run.app.exited, timeLimit(30_000)]);
  check((await waitGone(dataDir)).length === 0, 'SIGTERM ferme sans question, comme avant');

  // 7. No work now: « Redémarrer » still asks, since work may start before the restart. Échap defers;
  // a second click and « Redémarrer maintenant » relaunch EzraBot. dpkg already shows 0.2.0: the button
  // offers the restart at once.
  run = await start();
  await stateEvent(run.app, 'restart');
  ui = await button(run.cdp);
  const relaunchAt = await ui.centre(ui.main);
  const firstPid = run.app.child.pid;
  mark = run.app.events.length;
  await run.page.mouse.click(relaunchAt.x, relaunchAt.y);
  const idle = await eventAfter(run.app, 'restart-asked', mark);
  check(idle.active === 0, 'aucun travail : la question s’ouvre quand même');
  await sleep(1000);
  if (screen(shot('question-sans-travail'))) console.log(`# capture de l’écran : ${shot('question-sans-travail')}`);
  pressKeys('Escape');
  await eventAfter(run.app, 'update-restart-deferred', mark);
  check(run.app.child.exitCode === null && !run.app.events.slice(mark).some(event => event.event === 'update-restart'), 'Échap : « Plus tard », EzraBot reste ouvert');
  mark = run.app.events.length;
  await run.page.mouse.click(relaunchAt.x, relaunchAt.y);
  await eventAfter(run.app, 'restart-asked', mark);
  await sleep(1000);
  pressKeys('Tab', 'Return');
  await run.app.waitFor('update-restart', 15_000);
  check(true, 'reprise : second clic, Tab puis Entrée sur « Redémarrer maintenant »');
  const exit = await Promise.race([run.app.exited, timeLimit(30_000).then(() => null)]);
  check(exit?.code === 0, `l’ancienne instance se ferme proprement (${JSON.stringify(exit)})`);
  const deadline = Date.now() + 30_000;
  let relaunched = [];
  while (Date.now() < deadline && relaunched.length === 0) {
    await sleep(500);
    const log = readFileSync(join(dataDir, 'logs', 'ezrabot.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    relaunched = log.filter(line => line.event === 'backend-ready').slice(-1).filter(line => !run.app.events.some(event => event.event === 'backend-ready' && event.pid === line.pid));
  }
  check(relaunched.length === 1, `EzraBot se relance seul (nouveau serveur ${relaunched[0]?.pid}, ancienne fenêtre ${firstPid})`);
  for (const pid of census(dataDir)) {
    try { process.kill(pid, 'SIGTERM'); } catch { continue; }
  }
  check((await waitGone(dataDir, 30_000)).length === 0, 'aucun processus restant');
  await feed.close();
  console.log('# smoke mise à jour OK');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
