// The real helper/window-share.py against a fake ScreenCast portal, on a private session bus with a
// private PipeWire and two synthetic windows (scripts/private-desktop.mjs). Nothing touches the session
// of the person running the tests. Skipped when the tools are missing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { spawnShareHelper } from '../src/share-helper';
import { FIRST_FRAME_MS } from '../src/window-share';

type Call = { call: string; options?: Record<string, unknown> };
type Desktop = {
  env: NodeJS.ProcessEnv;
  nodes: { demo: number; private: number };
  calls(): Call[];
  census(): number[];
  portal(scenario: string): Promise<void>;
  stop(): Promise<void>;
};
type Tools = { missingTools(options: { pipewire: boolean }): string | null; startPrivateDesktop(options: { pipewire: boolean }): Promise<Desktop> };

const desktopDir = join(__dirname, '../..');
const helper = { file: '/usr/bin/python3', args: ['-I', join(desktopDir, 'helper/window-share.py')] };
let desktop: Desktop | null = null;
let skip: string | null = null;

before(async () => {
  const tools = await import(pathToFileURL(join(desktopDir, 'scripts/private-desktop.mjs')).href) as Tools;
  skip = tools.missingTools({ pipewire: true });
  if (!skip) desktop = await tools.startPrivateDesktop({ pipewire: true });
});
after(async () => {
  await desktop?.stop();
});

type Run = { events: string[]; frames: number; code: number | null; stoppedInMs: number | null; firstFrameMs: number | null };

/** Runs the helper on one scenario. `stopAfterMs` asks it to stop that long after its first event. */
async function share(scenario: string, stopAfterMs: number | null = null): Promise<Run> {
  if (!desktop) throw new Error('no private desktop');
  await desktop.portal(scenario);
  const events: string[] = [];
  let frames = 0;
  let stopAt: number | null = null;
  let startedAt = 0;
  let firstFrameMs: number | null = null;
  const outcome = await new Promise<{ code: number | null }>(resolve => {
    const running = spawnShareHelper(helper, desktop!.env, {
      onMessage: message => {
        if (message.event === 'frame') {
          frames++;
          firstFrameMs ??= Date.now() - startedAt;
        } else {
          events.push(message.event === 'ended' ? `ended:${message.reason}` : message.event);
        }
        if (message.event === 'started') startedAt = Date.now();
        if (events.length === 1 && stopAfterMs !== null) {
          setTimeout(() => {
            stopAt = Date.now();
            running.stop();
          }, stopAfterMs);
        }
      },
      onExit: resolve,
    });
  });
  return { events, frames, code: outcome.code, stoppedInMs: stopAt === null ? null : Date.now() - stopAt, firstFrameMs };
}

function calls(): string[] {
  return desktop!.calls().map(entry => entry.call);
}

test('one window is asked for, never restored, and its images arrive until stopped', async t => {
  if (skip) return t.skip(skip);
  const run = await share('window', 2500);
  assert.deepEqual(run.events, ['selecting', 'started', 'ended:stopped']);
  assert.ok(run.frames >= 4 && run.frames <= 14, `${run.frames} images in about 2 s, at 4 per second at most`);
  assert.ok(run.stoppedInMs !== null && run.stoppedInMs < 2000, `helper gone ${run.stoppedInMs} ms after the stop`);
  const { handle_token: token, ...options } = desktop!.calls().find(entry => entry.call === 'SelectSources')?.options ?? {};
  assert.equal(typeof token, 'string');
  assert.deepEqual(options, { types: 2, multiple: false, persist_mode: 0 });
  assert.ok(!desktop!.calls().some(entry => entry.options && 'restore_token' in entry.options), 'no restore token is ever sent');
  assert.deepEqual(calls(), ['AddIdleWatch', 'CreateSession', 'SelectSources', 'Start', 'OpenPipeWireRemote', 'Session.Close']);
  assert.deepEqual(desktop!.calls()[0]?.options, { interval: 300_000 }, 'GNOME reports five idle minutes');
});

test('a window that rarely changes gives its first image in time, then nothing is asked of it', async t => {
  if (skip) return t.skip(skip);
  const run = await share('static', 6000);
  assert.deepEqual(run.events, ['selecting', 'started', 'ended:stopped']);
  assert.ok(run.firstFrameMs !== null && run.firstFrameMs < FIRST_FRAME_MS, `first image ${run.firstFrameMs} ms after GNOME’s answer`);
  assert.ok(run.frames >= 1 && run.frames <= 5, `${run.frames} images in 6 s from a window that changes every 2 s`);
});

test('a screen, a source without type or two sources are refused before any image', async t => {
  if (skip) return t.skip(skip);
  for (const scenario of ['monitor', 'missing-type', 'two-windows']) {
    const run = await share(scenario);
    assert.deepEqual(run.events, ['selecting', 'ended:invalid-source'], scenario);
    assert.equal(run.frames, 0, scenario);
    assert.deepEqual(calls(), ['AddIdleWatch', 'CreateSession', 'SelectSources', 'Start', 'Session.Close'], `${scenario}: PipeWire is never opened`);
  }
});

test('stopping while the GNOME dialog is open closes the request and the session', async t => {
  if (skip) return t.skip(skip);
  const run = await share('hold', 300);
  assert.deepEqual(run.events, ['selecting', 'ended:stopped']);
  assert.ok(run.stoppedInMs !== null && run.stoppedInMs < 2000);
  assert.deepEqual(calls(), ['AddIdleWatch', 'CreateSession', 'SelectSources', 'Start', 'Request.Close', 'Session.Close']);
});

test('a cancelled dialog ends without images', async t => {
  if (skip) return t.skip(skip);
  const run = await share('cancel');
  assert.deepEqual(run.events, ['selecting', 'ended:cancelled']);
  assert.equal(run.frames, 0);
});

test('GNOME’s own stop, the portal leaving, GNOME Shell leaving alone, the lock and idleness end the sharing', async t => {
  if (skip) return t.skip(skip);
  const cases = [['gnome-stop', 'portal-closed'], ['portal-crash', 'portal-closed'], ['shell-quits', 'gnome-lost'], ['lock', 'locked'], ['idle', 'idle']];
  for (const [scenario, reason] of cases) {
    const run = await share(scenario!);
    assert.deepEqual(run.events, ['selecting', 'started', `ended:${reason}`], scenario);
    assert.ok(run.frames > 0, `${scenario}: images before the end`);
  }
});

test('without a window source, an answering GNOME Shell, GNOME’s idle monitor or a recent portal, nothing is asked', async t => {
  if (skip) return t.skip(skip);
  const cases = [
    ['no-window', 'no-window-source'], ['no-shell', 'no-independent-stop'], ['mute-shell', 'no-independent-stop'],
    ['no-idle', 'no-idle-monitor'], ['old', 'missing-portal'],
  ];
  for (const [scenario, reason] of cases) {
    const run = await share(scenario!);
    assert.deepEqual(run.events, [`ended:${reason}`], scenario);
    assert.deepEqual(calls(), [], `${scenario}: no session is created`);
  }
});

test('outside GNOME on Wayland the helper refuses on its own', async t => {
  if (skip) return t.skip(skip);
  await desktop!.portal('window');
  const events: string[] = [];
  await new Promise(resolve => {
    spawnShareHelper(helper, { ...desktop!.env, XDG_SESSION_TYPE: 'x11' }, {
      onMessage: message => events.push(message.event === 'ended' ? `ended:${message.reason}` : message.event),
      onExit: resolve,
    });
  });
  assert.deepEqual(events, ['ended:not-gnome-wayland']);
  assert.deepEqual(calls(), []);
});

test('the first-image deadline covers PipeWire setup and rapid updates preserve the last image', t => {
  if (skip) return t.skip(skip);
  execFileSync(helper.file, ['-I', join(desktopDir, 'test/window-share-stream.py')], { timeout: 8000 });
});
