// What counts as a change of the place a gesture aims at: helper/desktop-pilot.py on the fictitious screens of
// test/pilot-place.py, at GNOME's scales 1, 1.5 and 2. docs/desktop.md gives the measured numbers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

type Verdict = { case: string; scale: number; expected: boolean; leaves: boolean };
const desktopDir = join(__dirname, '../..');

/** What test/pilot-place.py prints, or why it cannot run here. */
async function measured<T>(...args: string[]): Promise<T[] | string> {
  const tools = await import(pathToFileURL(join(desktopDir, 'scripts/private-desktop.mjs')).href) as { missingTools(options: { pipewire: boolean }): string | null };
  const missing = tools.missingTools({ pipewire: false });
  if (missing) return missing;
  const lines = execFileSync('/usr/bin/python3', ['-I', join(desktopDir, 'test/pilot-place.py'), ...args], { encoding: 'utf8' });
  return lines.trim().split('\n').map(line => JSON.parse(line) as T);
}

test('nothing readable may change in the target or the zone, one digit or a text cursor included; around them, a small animation may', async t => {
  const verdicts = await measured<Verdict>();
  if (typeof verdicts === 'string') return t.skip(verdicts);
  assert.ok(verdicts.some(v => v.expected) && verdicts.some(v => !v.expected));
  assert.deepEqual(verdicts.filter(v => v.leaves !== v.expected).map(v => `${v.case} (échelle ${v.scale})`), []);
});

test('a stop that comes during the comparison of a whole 4K screen does not wait for its end, and nothing leaves', async t => {
  const result = await measured<{ p50: number; said: unknown[] }>('stop', '20');
  if (typeof result === 'string') return t.skip(result);
  assert.deepEqual(result[0]!.said, [['done', 'refused', 'stopped'], ['ended', null, 'stopped']]);
  assert.ok(result[0]!.p50 < 50, `${result[0]!.p50} ms: the whole comparison takes about 70 ms, and more on a busy PC`);
});

test('a gesture is refused in time on a screen that plays a video, and once its image gets too old during the comparison', async t => {
  const results = await measured<{ case: string; outcome: string; reason: string; inputs: number; ms: number }>('limits');
  if (typeof results === 'string') return t.skip(results);
  for (const { outcome, reason, inputs } of results) assert.deepEqual({ outcome, reason, inputs }, { outcome: 'refused', reason: 'changed', inputs: 0 });
  assert.ok(results[0]!.ms < 2_000, `${results[0]!.ms} ms: the comparisons end after 1.3 s`);
});

test('the Bot sees an image of at most 1456 x 768 pixels, never enlarged; its place is compared with the whole image', async t => {
  type Size = [width: number, height: number];
  const results = await measured<{ screen: Size; event: Size; shown: Size; compared: Size }>('frames');
  if (typeof results === 'string') return t.skip(results);
  assert.deepEqual(results.map(({ screen, shown }) => [screen.join('x'), shown.join('x')]), [
    ['800x450', '800x450'], ['1920x1080', '1365x768'], ['2880x1620', '1365x768'], ['3840x2160', '1365x768'],
    ['2560x1600', '1229x768'], ['3440x1440', '1456x609'], ['1080x1920', '768x1365'],
  ]);
  for (const { screen, event, compared } of results) assert.deepEqual([event, compared], [screen, screen]);
});
