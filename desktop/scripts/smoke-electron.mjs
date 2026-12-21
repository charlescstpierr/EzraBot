// Real window check: boots the Electron application and the compiled server on synthetic data under
// Xvfb, drives the renderer through the Chrome DevTools protocol, then proves nothing is left running.
//
//   xvfb-run -a node scripts/smoke-electron.mjs [--executable /opt/ezrabot/ezrabot] [--path /usr/bin:/bin]
//
// PATH defaults to /usr/bin:/bin and HOME to a temporary folder, so no real engine or login is used.
//
// Without --executable it runs the development build (node_modules electron + this folder).
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { chromium } from '@playwright/test';

const here = dirname(dirname(fileURLToPath(import.meta.url)));
const SCREENSHOT = '/tmp/ezrabot-desktop-smoke.png';
const ERROR_SCREENSHOT = '/tmp/ezrabot-desktop-error.png';
const NARROW_SCREENSHOT = '/tmp/ezrabot-desktop-narrow.png';

function option(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : process.argv[index + 1];
}

export function check(condition, message) {
  if (!condition) throw new Error(`ÉCHEC : ${message}`);
  console.log(`ok - ${message}`);
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** A time limit for Promise.race that does not keep the process alive once the race is won. */
export const timeLimit = ms => new Promise(resolve => setTimeout(resolve, ms).unref());

/**
 * Processes of this run: Electron and its helpers inherit EZRABOT_DESKTOP_DATA_DIR, the server tree
 * inherits the EZRABOT_DESKTOP_SERVER marker that backend.ts sets.
 */
export function census(dataDir) {
  const needles = [`\0EZRABOT_DESKTOP_DATA_DIR=${dataDir}\0`, `\0EZRABOT_DESKTOP_SERVER=${join(dataDir, 'server')}\0`];
  const found = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const environ = `\0${readFileSync(`/proc/${name}/environ`, 'latin1')}`;
      if (!needles.some(needle => environ.includes(needle))) continue;
      const stat = readFileSync(`/proc/${name}/stat`, 'latin1');
      if (stat[stat.lastIndexOf(')') + 2] !== 'Z') found.push(Number(name));
    } catch {
      continue;
    }
  }
  return found;
}

/** The unpacked chrome-sandbox is not setuid root and this host restricts user namespaces. */
export function sandboxArgs(executable) {
  try {
    const helper = statSync(join(dirname(executable), 'chrome-sandbox'));
    if (helper.uid === 0 && (helper.mode & 0o4000) !== 0) return [];
  } catch {
    // No helper: fall through.
  }
  return ['--no-sandbox'];
}

export function launch({ executable, appArgs, env, cdpPort }) {
  const args = [...appArgs, ...sandboxArgs(executable), '--ozone-platform=x11', `--remote-debugging-port=${cdpPort}`];
  const child = spawn(executable, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const events = [];
  const waiters = [];
  createInterface({ input: child.stdout }).on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.source !== 'desktop') return;
    events.push(event);
    for (const waiter of [...waiters]) if (waiter.name === event.event) waiter.resolve(event);
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000); });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  return {
    child, cdpPort, events, exited, stderr: () => stderr,
    /** The `count`-th event called `name`, waiting for it if needed. */
    async waitForNth(name, count, ms = 30_000) {
      const deadline = Date.now() + ms;
      for (;;) {
        const seen = events.filter(event => event.event === name);
        if (seen.length >= count) return seen[count - 1];
        if (Date.now() > deadline || child.exitCode !== null) throw new Error(`pas de ${count}e événement ${name} en ${ms} ms\n${stderr}`);
        await sleep(50);
      }
    },
    waitFor(name, ms = 30_000) {
      const seen = events.find(event => event.event === name);
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`pas d’événement ${name} en ${ms} ms\n${stderr}`)), ms);
        waiters.push({ name, resolve: event => { clearTimeout(timer); resolve(event); } });
        void exited.then(outcome => { clearTimeout(timer); reject(new Error(`Electron sorti (${JSON.stringify(outcome)}) avant ${name}\n${stderr}`)); });
      });
    },
  };
}

export async function connect(cdpPort, origin) {
  let browser;
  for (let attempt = 0; attempt < 100 && !browser; attempt++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    } catch {
      await sleep(200);
    }
  }
  if (!browser) throw new Error('DevTools injoignable');
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const page = browser.contexts().flatMap(context => context.pages()).find(p => origin === null || p.url().startsWith(origin));
    if (page) return { browser, page };
    await sleep(200);
  }
  throw new Error(`aucune page ${origin}`);
}

export async function waitGone(dataDir, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (census(dataDir).length > 0 && Date.now() < deadline) await sleep(100);
  return census(dataDir);
}

/** Runs an expression in the Electron main process through the Node inspector (`--inspect`) and returns its value. */
export async function mainEval(inspectPort, expression) {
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

const ELECTRON = "process.mainModule.require('electron')";
const closeWindow = inspectPort => mainEval(inspectPort, `${ELECTRON}.BrowserWindow.getAllWindows().forEach(w => w.close())`);
const windowVisible = inspectPort => mainEval(inspectPort, `${ELECTRON}.BrowserWindow.getAllWindows()[0]?.isVisible() ?? null`);

/** The session cookie of the window, read in the main process: without it the server answers no request. */
export async function windowCookie(inspectPort, origin) {
  const cookies = await mainEval(inspectPort, `${ELECTRON}.session.defaultSession.cookies.get({ url: ${JSON.stringify(origin)} })
    .then(list => list.filter(c => c.name.startsWith('mino_session_')).map(c => c.name + '=' + c.value))`);
  if (!cookies?.length) throw new Error('la fenêtre n’a pas de session');
  return cookies[0];
}

/** The JSON lines of the rotating log file. */
function logLines(dataDir) {
  return readFileSync(join(dataDir, 'logs', 'ezrabot.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

function serverPids(dataDir) {
  return census(dataDir).filter(pid => readFileSync(`/proc/${pid}/cmdline`, 'latin1').includes('server/dist/src/main.js'));
}

/**
 * A `codex` that runs the server's test stand-in in its `hang` scenario: a mission starts and stays
 * `running`, as with a real engine at work. It runs on the Electron runtime, so no external node.
 */
export function hangingEngine(dataDir, executable) {
  const fixture = join(here, '../server/dist/test/fixtures/fake-agent-server.js');
  if (!existsSync(fixture)) throw new Error(`banc d’essai absent : ${fixture} (lancez npm run build à la racine)`);
  const bin = join(dataDir, 'bin');
  mkdirSync(bin, { recursive: true });
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${quote(executable)} ${quote(fixture)} hang "$@"\n`);
  chmodSync(join(bin, 'codex'), 0o755);
  const project = join(dataDir, 'projet');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'README.md'), 'Projet synthétique.\n');
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Essai', '-c', 'user.email=essai@example.invalid', 'commit', '-qm', 'départ']]) {
    const run = spawnSync('git', ['-C', project, ...args], { stdio: 'ignore' });
    if (run.status !== 0) throw new Error(`git ${args.join(' ')} a échoué`);
  }
  return { bin, project };
}

/**
 * Starts a mission in the synthetic project, as the page would (same Origin, CSRF token of the page),
 * and waits until the server shows it `running`.
 */
export async function runningMission(origin, project, cookie) {
  const html = await (await fetch(`${origin}/`, { headers: { cookie } })).text();
  const token = /name="mino-csrf" content="([^"]+)"/.exec(html)?.[1];
  if (!token) throw new Error('jeton CSRF absent de la page');
  const post = async body => (await fetch(`${origin}/api/agents/commands`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin, cookie, 'x-mino-csrf': token }, body: JSON.stringify(body),
  })).json();
  const added = await post({ type: 'project.add', requestId: `smoke-project-${Date.now()}`, path: project });
  const projectId = added.view?.projects?.find(p => p.path === project)?.id ?? added.view?.projects?.[0]?.id;
  const created = await post({ type: 'mission.create', requestId: `smoke-mission-${Date.now()}`, projectId, goal: 'Mission synthétique longue', model: null, effort: null });
  if (!created.ok) throw new Error(`mission synthétique refusée : ${JSON.stringify(created.message ?? added.message)}`);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const view = await (await fetch(`${origin}/api/agents/view`, { headers: { cookie } })).json();
    if ((view.missions ?? []).some(mission => mission.status === 'running')) return;
    await sleep(200);
  }
  throw new Error('la mission synthétique n’est jamais passée à running');
}

export async function smoke({ executable, appArgs, path }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ezrabot-desktop-smoke-'));
  const home = join(dataDir, 'home');
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    HOME: home, PATH: path, LANG: 'fr_CA.UTF-8', DISPLAY: process.env.DISPLAY ?? '', XAUTHORITY: process.env.XAUTHORITY ?? '',
    EZRABOT_DESKTOP_DATA_DIR: dataDir, EZRABOT_DESKTOP_PORT: String(port),
  };
  console.log(`# exécutable ${executable}\n# données synthétiques ${dataDir}\n# PATH=${path}`);
  check(Boolean(process.env.DISPLAY), `affichage Xvfb ${process.env.DISPLAY}`);

  // 1. First launch: the window shows the React application served by the embedded server.
  const firstInspect = await freePort();
  const first = launch({ executable, appArgs: [`--inspect=${firstInspect}`, ...appArgs], env, cdpPort: await freePort() });
  const ready = await first.waitFor('backend-ready');
  check(ready.url === origin, `serveur prêt sur ${ready.url}`);
  const serverExe = readlinkSync(`/proc/${ready.pid}/exe`);
  check(serverExe === readlinkSync(`/proc/${first.child.pid}/exe`), `le serveur tourne sur le runtime Electron embarqué (${serverExe})`);
  check(!readFileSync(`/proc/${ready.pid}/cmdline`, 'latin1').includes('/node\0'), 'aucun node externe dans la commande du serveur');

  let { browser, page } = await connect(first.cdpPort, origin);
  await page.waitForFunction(() => (document.getElementById('root')?.children.length ?? 0) > 0, null, { timeout: 30_000 });
  await page.waitForTimeout(1500);
  console.log(`# moteurs : ${JSON.stringify(first.events.find(e => e.event === 'engines' || e.event === 'engines-missing'))}`);
  const rendered = await page.evaluate(() => ({ title: document.title, text: document.body.innerText.slice(0, 200), nodes: document.querySelectorAll('#root *').length }));
  check(rendered.nodes > 20, `l’application React est rendue dans la fenêtre (${rendered.nodes} éléments, titre « ${rendered.title} »)`);

  const surface = await page.evaluate(() => ({
    require: typeof window.require, process: typeof window.process, module: typeof window.module, buffer: typeof window.Buffer,
    desktop: JSON.stringify(window.ezrabotDesktop), frozen: Object.isFrozen(window.ezrabotDesktop),
    mode: Object.keys(window.ezrabotDesktop?.mode ?? {}).join(), modeFrozen: Object.isFrozen(window.ezrabotDesktop?.mode),
  }));
  check(surface.require === 'undefined' && surface.process === 'undefined' && surface.module === 'undefined' && surface.buffer === 'undefined',
    `aucune API Node dans le rendu (require=${surface.require}, process=${surface.process}, module=${surface.module}, Buffer=${surface.buffer})`);
  check(surface.frozen && /^\{"version":"[^"]+","platform":"linux","mode":\{\}\}$/.test(surface.desktop), `seul objet exposé : ezrabotDesktop ${surface.desktop}`);
  check(surface.modeFrozen && surface.mode === 'enter,leave,report,onEnded,onDictated,dictatedResult,onDraftReturned',
    `le mode bureau n’expose que sept appels figés, dont trois pour la dictée du widget (${surface.mode})`);

  for (const target of ['https://example.com/', 'file:///etc/passwd', 'http://localhost:1/', 'javascript:void(0)']) {
    await page.evaluate(url => { window.location.href = url; }, target).catch(() => undefined);
    await page.waitForTimeout(700);
    check(page.url().startsWith(origin), `navigation vers ${target} refusée, la fenêtre reste sur ${origin}`);
  }
  const popups = await page.evaluate(() => ['about:blank', 'file:///etc/passwd', 'http://127.0.0.1:1/'].map(url => window.open(url) === null));
  check(popups.every(Boolean), 'window.open ne crée aucune fenêtre (about:blank, file:, boucle locale)');
  check(browser.contexts().flatMap(c => c.pages()).length === 1, 'une seule page dans l’application');

  const sent = await page.evaluate(async () => {
    const token = document.querySelector('meta[name="mino-csrf"]').content;
    const view = await (await fetch('/api/view')).json();
    const reply = await fetch('/api/commands', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-mino-csrf': token },
      body: JSON.stringify({ type: 'message.say', requestId: 'smoke-desktop-1', botId: view.activeBotId, text: 'Conversation synthétique du bureau', attachments: [] }),
    });
    return reply.status;
  });
  check(sent === 200, 'une conversation synthétique est envoyée depuis la fenêtre');
  await page.waitForTimeout(800);
  await page.screenshot({ path: SCREENSHOT });
  check(statSync(SCREENSHOT).size > 5000, `capture ${SCREENSHOT}`);

  // A narrowed window switches to the phone layout, with its tabs at the foot.
  const resize = (width, height) => mainEval(firstInspect, `process.mainModule.require('electron').BrowserWindow.getAllWindows()[0].setSize(${width}, ${height})`);
  await resize(390, 760);
  await page.waitForTimeout(700);
  const narrow = await page.evaluate(() => ({ width: window.innerWidth, tabs: getComputedStyle(document.querySelector('.tab-bar')).display }));
  check(narrow.width <= 700 && narrow.tabs === 'flex', `fenêtre étroite (${narrow.width} px) : les onglets du bas apparaissent (${narrow.tabs})`);
  await page.screenshot({ path: NARROW_SCREENSHOT });
  await resize(600, 520);
  await page.waitForTimeout(700);
  const smallest = await page.evaluate(() => ({ height: window.innerHeight, tabs: getComputedStyle(document.querySelector('.tab-bar')).display }));
  check(smallest.tabs === 'flex', `plus petite fenêtre (600 × ${smallest.height} px de page) : les onglets restent (${smallest.tabs})`);
  await resize(1280, 860);
  await page.waitForTimeout(700);
  const wide = await page.evaluate(() => getComputedStyle(document.querySelector('.tab-bar')).display);
  check(wide === 'none', 'grande fenêtre : le menu latéral seul, sans onglets en bas');

  // 2. A second launch hands over to the running window and starts no second server.
  const second = launch({ executable, appArgs, env, cdpPort: await freePort() });
  const secondExit = await Promise.race([second.exited, timeLimit(15_000).then(() => null)]);
  check(secondExit?.code === 0 && second.events.some(e => e.event === 'second-instance'), 'le second lancement rend la main à la fenêtre existante');
  const servers = serverPids(dataDir);
  check(servers.length === 1 && servers[0] === ready.pid, `un seul serveur (${servers.join(', ')})`);

  // 3. Background mode: closing the window hides it in the tray and the server keeps running.
  //    The title bar X is a close request from the main process; a page's own window.close() bypasses it.
  check(!first.events.some(e => e.event === 'tray-failed'), 'la zone de notification est créée');
  await closeWindow(firstInspect);
  await first.waitFor('window-hidden', 10_000);
  check(await windowVisible(firstInspect) === false, 'fermer la fenêtre la cache sans quitter');
  await sleep(500);
  check(first.child.exitCode === null && serverPids(dataDir).join() === String(ready.pid), `le serveur tourne toujours en arrière-plan (${serverPids(dataDir).join(', ')})`);
  check((await fetch(`${origin}/api/view`, { headers: { cookie: await windowCookie(firstInspect, origin) } })).ok, 'le serveur répond pendant que la fenêtre est cachée');
  const outsider = await fetch(`${origin}/api/view`);
  check(outsider.status === 401 && !(await outsider.text()).includes('messages'), 'un appel local sans la session de la fenêtre reçoit 401, sans données');
  const restorer = launch({ executable, appArgs, env, cdpPort: await freePort() });
  const restorerExit = await Promise.race([restorer.exited, timeLimit(15_000).then(() => null)]);
  const shown = await first.waitForNth('window-shown', 2, 10_000);
  check(restorerExit?.code === 0 && shown.via === 'second-instance', 'un second lancement ramène la fenêtre cachée');
  check(await windowVisible(firstInspect) === true, 'la fenêtre est de nouveau visible');

  // 4. A server crash restarts the server automatically, once ready again the window shows the application.
  process.kill(ready.pid, 'SIGKILL');
  const restarting = await first.waitFor('backend-restarting', 10_000);
  check(restarting.attempt === 1 && restarting.delayMs === 1000, `panne du serveur : redémarrage automatique ${JSON.stringify(restarting)}`);
  const again = await first.waitForNth('backend-ready', 2, 30_000);
  check(again.pid !== ready.pid && serverPids(dataDir).join() === String(again.pid), `nouveau serveur ${again.pid} après la panne, aucun doublon`);
  await page.waitForURL(url => url.href.startsWith(origin), { timeout: 20_000 });
  await page.waitForFunction(() => document.querySelectorAll('#root *').length > 20);
  const signedIn = await page.evaluate(async () => (await fetch('/api/view')).ok);
  check(signedIn, 'la fenêtre recharge l’application et lit la conversation avec la nouvelle session');

  // 5. Quit (tray « Quitter EzraBot », same path as app.quit()) stops the server and every Electron process.
  await browser.close();
  await mainEval(firstInspect, `${ELECTRON}.app.quit()`);
  const firstExit = await Promise.race([first.exited, timeLimit(30_000).then(() => null)]);
  check(firstExit?.code === 0, `quitter : sortie ${JSON.stringify(firstExit)}`);
  check(first.events.some(e => e.event === 'backend-stopped' && e.clean === true), 'le serveur a confirmé son arrêt ordonné');
  let left = await waitGone(dataDir);
  check(left.length === 0, `aucun processus restant après fermeture (${left.join(', ') || 'aucun'})`);

  const logFile = join(dataDir, 'logs', 'ezrabot.log');
  check((statSync(logFile).mode & 0o777) === 0o600 && (statSync(dirname(logFile)).mode & 0o777) === 0o700, 'journal privé : fichier 0600, dossier 0700');
  const logged = logLines(dataDir);
  check(logged.some(line => line.source === 'desktop' && line.event === 'backend-ready'), 'le journal reçoit les événements du bureau');
  check(logged.some(line => line.event === 'ready' && line.url === origin && line.source !== 'desktop'), 'le journal reçoit les lignes du serveur');
  check(logged.some(line => line.source === 'desktop' && line.event === 'backend-stopped'), 'le journal reçoit les dernières lignes avant la sortie');

  // 6. Relaunch: the conversation is still there. An occupied port shows the error page, Retry recovers.
  //    Without background mode, closing the window quits as it did before the tray.
  const foreground = { ...env, EZRABOT_DESKTOP_BACKGROUND: '0' };
  const holder = createServer();
  await new Promise(resolve => holder.listen(port, '127.0.0.1', resolve));
  const third = launch({ executable, appArgs, env: foreground, cdpPort: await freePort() });
  const failed = await third.waitFor('backend-failed');
  check(failed.code === 'port_busy', 'port occupé : échec lisible signalé');
  ({ browser, page } = await connect(third.cdpPort, 'data:'));
  await page.waitForFunction(() => document.body.innerText.includes('Réessayer'), null, { timeout: 10_000 });
  const errorText = await page.evaluate(() => document.body.innerText);
  check(errorText.includes(`Le port ${port} est déjà utilisé`), 'page d’erreur en français avec la cause');
  await page.screenshot({ path: ERROR_SCREENSHOT });
  await new Promise(resolve => holder.close(resolve));
  await page.click('a[href="ezrabot:retry"]');
  await third.waitFor('backend-ready');
  const appPage = await (async () => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const found = browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith(origin));
      if (found) return found;
      await sleep(200);
    }
    return null;
  })();
  check(appPage !== null, 'Réessayer relance le serveur et charge l’application');
  const kept = await appPage.evaluate(async () => (await (await fetch('/api/view')).json()).messages.some(m => m.text === 'Conversation synthétique du bureau'));
  check(kept, 'la conversation synthétique a survécu à la fermeture et à la relance');
  await browser.close();

  // 7. SIGTERM (session logout, systemd) quits without asking and still stops everything.
  third.child.kill('SIGTERM');
  const thirdExit = await Promise.race([third.exited, timeLimit(30_000).then(() => null)]);
  check(thirdExit?.code === 0, `SIGTERM : sortie ${JSON.stringify(thirdExit)}`);
  left = await waitGone(dataDir);
  check(left.length === 0, `aucun processus restant après SIGTERM (${left.join(', ') || 'aucun'})`);

  const fourthInspect = await freePort();
  const fourth = launch({ executable, appArgs: [`--inspect=${fourthInspect}`, ...appArgs], env: foreground, cdpPort: await freePort() });
  await fourth.waitFor('backend-ready');
  await closeWindow(fourthInspect);
  const fourthExit = await Promise.race([fourth.exited, timeLimit(30_000).then(() => null)]);
  check(fourthExit?.code === 0 && !fourth.events.some(e => e.event === 'window-hidden'), `EZRABOT_DESKTOP_BACKGROUND=0 : fermer la fenêtre quitte (${JSON.stringify(fourthExit)})`);
  left = await waitGone(dataDir);
  check(left.length === 0, `EZRABOT_DESKTOP_BACKGROUND=0 : aucun processus restant (${left.join(', ') || 'aucun'})`);

  // 8. SIGTERM with a mission `running` quits at once without the close question, and also when the
  //    question is already open. Chromium's own SIGTERM handler went through the window close and hung there.
  //    In background mode the window close only hides it; Quitter from the tray (app.quit()) asks, window shown again.
  const engine = hangingEngine(dataDir, executable);
  const busyEnv = { ...env, PATH: `${engine.bin}:${path}` };
  for (const questionOpen of [false, true]) {
    const label = questionOpen ? 'question de fermeture ouverte' : 'sans question';
    const inspectPort = await freePort();
    const busy = launch({ executable, appArgs: [`--inspect=${inspectPort}`, ...appArgs], env: busyEnv, cdpPort: await freePort() });
    await busy.waitFor('backend-ready');
    await runningMission(origin, engine.project, await windowCookie(inspectPort, origin));
    if (questionOpen) {
      await closeWindow(inspectPort);
      await busy.waitFor('window-hidden', 10_000);
      check(!busy.events.some(e => e.event === 'close-asked'), 'fermer la fenêtre avec une mission running la cache sans question');
      await mainEval(inspectPort, `${ELECTRON}.app.quit()`);
      const asked = await busy.waitFor('close-asked', 10_000);
      check(asked.active >= 1, `quitter avec mission running : la question s’ouvre (${asked.active} travail en cours)`);
      check(await windowVisible(inspectPort) === true, 'quitter avec mission running : la fenêtre cachée revient pour la question');
    }
    const sentAt = Date.now();
    busy.child.kill('SIGTERM');
    const busyExit = await Promise.race([busy.exited, timeLimit(5_000).then(() => null)]);
    if (!busyExit) busy.child.kill('SIGKILL');
    check(busyExit?.code === 0, `SIGTERM, mission running, ${label} : sortie ${JSON.stringify(busyExit)} en ${Date.now() - sentAt} ms`);
    if (!questionOpen) check(!busy.events.some(e => e.event === 'close-asked'), `SIGTERM, ${label} : aucune question posée`);
    check(busy.events.some(e => e.event === 'backend-stopped'), `SIGTERM, ${label} : le serveur est arrêté`);
    left = await waitGone(dataDir, 5_000);
    check(left.length === 0, `SIGTERM, ${label} : aucun serveur ni moteur restant (${left.join(', ') || 'aucun'})`);
  }
  console.log('# smoke OK');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const require = createRequire(import.meta.url);
  const executable = option('--executable') ?? require(join(here, 'node_modules/electron'));
  const appArgs = option('--executable') ? [] : [here];
  smoke({ executable, appArgs, path: option('--path') ?? '/usr/bin:/bin' }).catch(error => {
    console.error(error);
    process.exit(1);
  });
}
