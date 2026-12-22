// What counts as a change of the place a gesture aims at: helper/desktop-pilot.py on the fictitious screens of
// test/pilot-place.py, at GNOME's scales 1, 1.5 and 2. docs/desktop.md gives the measured numbers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

type Verdict = { case: string; scale: number; expected: boolean; leaves: boolean };
const desktopDir = join(__dirname, '../..');

test('a window moved by one pixel, covered, closed or with another text stops the gesture; a text cursor, the pointer’s tint and a small animation do not', async t => {
  const tools = await import(pathToFileURL(join(desktopDir, 'scripts/private-desktop.mjs')).href) as { missingTools(options: { pipewire: boolean }): string | null };
  const missing = tools.missingTools({ pipewire: false });
  if (missing) return t.skip(missing);
  const lines = execFileSync('/usr/bin/python3', ['-I', join(desktopDir, 'test/pilot-place.py')], { encoding: 'utf8' }).trim().split('\n');
  const verdicts = lines.map(line => JSON.parse(line) as Verdict);
  assert.ok(verdicts.some(v => v.expected) && verdicts.some(v => !v.expected));
  assert.deepEqual(verdicts.filter(v => v.leaves !== v.expected).map(v => `${v.case} (échelle ${v.scale})`), []);
});
