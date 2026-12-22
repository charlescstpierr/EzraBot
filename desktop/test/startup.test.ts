import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { census } from '../src/backend';
import { freePort, runtime, tempDir } from './support';

const app = resolve(__dirname, '../..');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

type DesktopEvent = { event: string; [key: string]: unknown };

/** The real desktop application, without a display: Ozone headless, synthetic HOME and PATH. Killed with its server if a test fails. */
async function launchApp(t: { after(fn: () => void): void }, root: string, port: number, platform = 'headless', name = 'first launch') {
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const cdp = await freePort();
  const child = spawn(runtime, [app, '--no-sandbox', `--ozone-platform=${platform}`, `--remote-debugging-port=${cdp}`], {
    env: { HOME: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', EZRABOT_DESKTOP_DATA_DIR: root, EZRABOT_DESKTOP_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const events: DesktopEvent[] = [];
  const steps: Record<string, unknown>[] = [];
  createInterface({ input: child.stdout! }).on('line', line => {
    try {
      const entry = JSON.parse(line) as DesktopEvent & { source?: string };
      if (entry.source !== 'desktop') return;
      events.push(entry);
      const { event, code, signal, clean } = entry;
      steps.push({ event, code, signal, clean });
    } catch {
      // Chromium writes other lines.
    }
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done => child.once('exit', (code, signal) => done({ code, signal })));
  const hasExited = () => child.exitCode !== null || child.signalCode !== null;
  async function report(): Promise<string> {
    const deadline = Date.now() + 2_000;
    while (hasExited() && !child.stdout!.readableEnded && Date.now() < deadline) await sleep(20);
    return `${name}: ${JSON.stringify({ code: child.exitCode, signal: child.signalCode, steps })}`;
  }
  t.after(() => {
    child.kill('SIGKILL');
    for (const pid of census(join(root, 'server'))) {
      try { process.kill(pid, 'SIGKILL'); } catch { continue; }
    }
  });
  return {
    events, exited, report,
    kill(signal: NodeJS.Signals): void {
      if (child.kill(signal)) steps.push({ sent: signal });
    },
    async waitFor(event: string, ms = 30_000): Promise<DesktopEvent> {
      const deadline = Date.now() + ms;
      for (;;) {
        const found = events.find(entry => entry.event === event);
        if (found) return found;
        if (Date.now() > deadline || hasExited()) throw new Error(`no ${event} event: ${await report()}`);
        await sleep(20);
      }
    },
    /** Titles of the pages open in the window, read through the DevTools endpoint. */
    async titles(): Promise<string[]> {
      try {
        const pages = await (await fetch(`http://127.0.0.1:${cdp}/json/list`)).json() as { type: string; title: string }[];
        return pages.filter(page => page.type === 'page').map(page => page.title);
      } catch {
        return [];
      }
    },
  };
}

async function quit(desktop: Awaited<ReturnType<typeof launchApp>>, serverDir: string) {
  desktop.kill('SIGTERM');
  const exit = await Promise.race([desktop.exited, sleep(20_000).then(() => 'late' as const)]);
  if (exit === 'late') desktop.kill('SIGKILL');
  const deadline = Date.now() + 20_000;
  while (census(serverDir).length > 0 && Date.now() < deadline) await sleep(100);
  const left = census(serverDir);
  const report = await desktop.report();
  assert.deepEqual(left, [], `no server process is left; ${report}`);
  assert.notEqual(exit, 'late', `Electron exits on SIGTERM; ${report}`);
  return exit;
}

test('a server failure before the window opens is shown in the window once it opens', async t => {
  const root = tempDir(t);
  const port = await freePort();
  const holder = createServer();
  await new Promise<void>(done => holder.listen(port, '127.0.0.1', done));
  t.after(() => holder.close());

  const desktop = await launchApp(t, root, port);
  const failed = await desktop.waitFor('backend-failed');
  assert.equal(failed.code, 'port_busy');
  const deadline = Date.now() + 20_000;
  while (!(await desktop.titles()).includes('EzraBot — erreur') && Date.now() < deadline) await sleep(100);
  assert.deepEqual(await desktop.titles(), ['EzraBot — erreur']);
  assert.deepEqual(await quit(desktop, join(root, 'server')), { code: 0, signal: null }, await desktop.report());
});

test('a second launch on the same data starts no server and hands over to the first window; the server keeps its compile cache private', async t => {
  const root = tempDir(t);
  const port = await freePort();
  const first = await launchApp(t, root, port);
  const ready = await first.waitFor('backend-ready');

  const second = await launchApp(t, root, port, 'headless', 'second launch');
  assert.deepEqual(await second.exited, { code: 0, signal: null }, await second.report());
  assert.deepEqual(second.events.map(entry => entry.event), ['second-instance']);
  assert.deepEqual(census(join(root, 'server')), [ready.pid], 'only the first server runs');
  assert.deepEqual(await quit(first, join(root, 'server')), { code: 0, signal: null }, await first.report());
  const cache = join(root, 'compile-cache');
  assert.equal(statSync(cache).mode & 0o777, 0o700, 'the server leaves its compile cache in a private folder of the data folder');
  assert.ok(readdirSync(cache).length > 0, 'the server wrote its compile cache');
});

test('quitting while the server is still starting leaves no process behind', async t => {
  const root = tempDir(t);
  const serverDir = join(root, 'server');
  const desktop = await launchApp(t, root, await freePort());
  const deadline = Date.now() + 20_000;
  while (census(serverDir).length === 0 && Date.now() < deadline) await sleep(5);
  assert.equal(census(serverDir).length, 1, 'the server was started');
  assert.equal(desktop.events.some(entry => entry.event === 'backend-ready'), false, 'the server is not ready yet');
  await quit(desktop, serverDir);
});

test('Electron that cannot open its display after the server started leaves no server behind', async t => {
  const root = tempDir(t);
  const desktop = await launchApp(t, root, await freePort(), 'x11');
  assert.notEqual((await desktop.exited).code, 0, 'no display: Electron stops');
  const deadline = Date.now() + 20_000;
  while (census(join(root, 'server')).length > 0 && Date.now() < deadline) await sleep(100);
  assert.deepEqual(census(join(root, 'server')), []);
});
