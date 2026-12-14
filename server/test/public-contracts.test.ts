import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { diff } from 'node:util';
import { SNAPSHOT_PATH, buildSnapshot, serialize } from './public-contracts.js';
import { uncoveredRouteLiterals } from './public-routes.js';

const CONTEXT = 3;

/** The keys that enclose a line of the pretty-printed snapshot, found by indentation. */
function keyPath(lines: readonly string[], index: number): string {
  const keys: string[] = [];
  let indent = /^ */.exec(lines[index] ?? '')![0].length;
  for (let i = index - 1; i >= 0 && indent > 0; i--) {
    const line = lines[i]!;
    const own = /^ */.exec(line)![0].length;
    if (own >= indent) continue;
    indent = own;
    const key = /^ *"([^"]+)": [[{]$/.exec(line)?.[1];
    if (key) keys.unshift(key);
  }
  return keys.join(' › ');
}

/** Changed lines with a little context, in the style of `diff -u`. `util.diff` marks lines of its first argument 1. */
function unifiedDiff(expected: string, actual: string): string {
  const ops = diff(expected.split('\n'), actual.split('\n'));
  const lines = ops.map(([, line]) => line);
  const changed = ops.flatMap(([op], index) => op === 0 ? [] : [index]);
  const shown = new Set(changed.flatMap(index => Array.from({ length: 2 * CONTEXT + 1 }, (_, k) => index - CONTEXT + k)));
  const out: string[] = [];
  ops.forEach(([op, line], index) => {
    if (!shown.has(index)) return;
    if (!shown.has(index - 1)) out.push(`@@ ${keyPath(lines, changed.find(at => at >= index) ?? index)} @@`);
    out.push(`${op === 0 ? ' ' : op === 1 ? '-' : '+'} ${line}`);
  });
  return out.join('\n');
}

test('public contracts match public-contracts.snapshot.json', async () => {
  const expected = readFileSync(SNAPSHOT_PATH, 'utf8');
  const actual = serialize(await buildSnapshot());
  if (actual === expected) return;
  throw new Error([
    'Un contrat public a changé (« - » instantané, « + » code) :',
    unifiedDiff(expected, actual),
    'Si ce changement est voulu : npm run contracts:update --prefix server, puis commiter test/public-contracts.snapshot.json.',
  ].join('\n'));
});

test('every route-shaped literal of server/src is a probed route', () => {
  const uncovered = uncoveredRouteLiterals();
  if (!uncovered.length) return;
  throw new Error([
    'Ces chemins de server/src ne sont pas dans la table des routes sondées :',
    ...uncovered.map(line => `  ${line}`),
    'Ajouter la route à PC_ROUTES, PHONE_ROUTES ou EVENT_ROUTES de test/public-routes.ts, ou expliquer dans NOT_ROUTES pourquoi ce n’est pas une route.',
  ].join('\n'));
});
