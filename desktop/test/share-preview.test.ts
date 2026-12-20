// The real preview window under Electron (Ozone headless, no display): readiness, sender checks, one image
// in flight, and every way the window can fail.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { runtime } from './support';

type Seen = {
  ready: number; painted: number; fits: boolean; cleared: boolean; stops: string[]; sends: number; sentAtOnce: number; windows: number;
  strangerHeard: { painted: number; stops: number } | null;
};

async function preview(scenario: string): Promise<Seen> {
  const child = spawn(runtime, [join(__dirname, 'preview-host.js'), '--no-sandbox', '--ozone-platform=headless', scenario], {
    env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  await new Promise(resolve => child.once('exit', resolve));
  const line = out.split('\n').find(l => l.startsWith('{"ready"'));
  assert.ok(line, `no result from the preview host: ${out}`);
  return JSON.parse(line) as Seen;
}

test('the preview says it is ready once, and images wait for the last one to be drawn', async () => {
  const seen = await preview('frames');
  assert.equal(seen.ready, 1);
  assert.equal(seen.sentAtOnce, 1, 'twenty images at once: one sent, the newest kept, the rest dropped');
  assert.equal(seen.sends, 2);
  assert.equal(seen.painted, 2, 'each image sent was decoded and painted');
  assert.deepEqual(seen.stops, []);
});

test('only the preview’s own page is heard: another window’s messages do nothing', async () => {
  const seen = await preview('stranger');
  assert.deepEqual(seen.strangerHeard, { painted: 0, stops: 0 }, 'an acknowledgement or a stop from elsewhere is ignored');
  assert.equal(seen.painted, 1, 'the preview’s own acknowledgement still counts');
  assert.deepEqual(seen.stops, []);
});

test('an image that cannot be decoded, a renderer crash or the person closing the window stop the sharing', async () => {
  assert.deepEqual((await preview('broken')).stops, ['preview-failed']);
  assert.equal((await preview('crash')).stops[0], 'preview-failed');
  assert.deepEqual((await preview('person-closes')).stops, ['preview-closed']);
  assert.deepEqual((await preview('person-closes-loading')).stops, ['preview-closed'], 'a load cut short by the closing is no failure');
  const closed = await preview('main-closes');
  assert.deepEqual([closed.stops, closed.windows], [[], 0], 'closing from main reports nothing back');
});

test('a portrait window leaves the stop button and the image visible without scrolling', async () => {
  const seen = await preview('portrait');
  assert.equal(seen.painted, 1);
  assert.equal(seen.fits, true);
});

test('a transparent frame clears the image even while the preceding frame is being drawn', async () => {
  const seen = await preview('clear');
  assert.equal(seen.painted, 2);
  assert.equal(seen.cleared, true);
  assert.deepEqual(seen.stops, []);
});
