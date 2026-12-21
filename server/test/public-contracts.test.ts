import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { diff } from 'node:util';
import { COPIED_SOURCES, readIssues, readerOf } from './fixtures/client-reads.js';
import { SNAPSHOT_PATH, buildSnapshot, serialize } from './public-contracts.js';
import { regexPaths, uncoveredRoutePaths } from './route-coverage.js';

const CONTEXT = 3;

/**
 * The key path of a line of the pretty-printed snapshot: the keys that enclose it, found by indentation. A line at the top
 * level has its own key as path.
 */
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
  if (!keys.length) keys.push(/^ *"([^"]+)":/.exec(lines[index] ?? '')?.[1] ?? '(racine)');
  return keys.join(' › ');
}

/**
 * Changed lines with a little context, in the style of `diff -u`. Each changed key path gets its own `@@ path @@` header.
 * `util.diff` marks lines of its first argument 1. Sections whose changed lines are the same, as when one change reaches
 * every caller of many routes, are shown once: the first in full, then the header of each other one.
 */
function unifiedDiff(expected: string, actual: string): string {
  const ops = diff(expected.split('\n'), actual.split('\n'));
  const lines = ops.map(([, line]) => line);
  const changed = ops.flatMap(([op], index) => op === 0 ? [] : [index]);
  const near = (index: number) => Array.from({ length: 2 * CONTEXT + 1 }, (_, k) => index - CONTEXT + k).filter(at => at >= 0);
  const shown = new Set(changed.flatMap(near));
  const sections: string[][] = [];
  let header = '';
  ops.forEach(([op, line], index) => {
    if (!shown.has(index)) return;
    const next = changed.find(at => at >= index);
    const path = next === undefined ? header : keyPath(lines, next);
    if (!shown.has(index - 1) || (op !== 0 && path !== header)) {
      header = path;
      sections.push([`@@ ${header} @@`]);
    }
    sections.at(-1)!.push(`${op === 0 ? ' ' : op === 1 ? '-' : '+'} ${line}`);
  });
  const grouped = new Map<string, { section: string[]; others: string[] }>();
  sections.forEach((section, index) => {
    const changes = section.filter(line => /^[-+] /.test(line)).join('\n') || `contexte ${index}`;
    const known = grouped.get(changes);
    if (known) known.others.push(section[0]!);
    else grouped.set(changes, { section, others: [] });
  });
  return [...grouped.values()].flatMap(({ section, others }) => [...section, ...others.map(other => `  même changement : ${other}`)]).join('\n');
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

test('the diff of the snapshot shows a change on its first lines', () => {
  assert.equal(unifiedDiff('a\nb\nc\nd\ne\nf', 'A\nb\nC\nd\ne\nf'), '@@ (racine) @@\n- a\n+ A\n  b\n- c\n+ C\n  d\n  e\n  f');
});

test('the diff of the snapshot shows a change that follows a first line of context', () => {
  assert.equal(unifiedDiff('a\nb\nc\nd\ne', 'a\nB\nc\nd\ne'), '@@ (racine) @@\n  a\n- b\n+ B\n  c\n  d\n  e');
});

test('every route path written in server/src is a probed route', () => {
  const uncovered = uncoveredRoutePaths();
  if (!uncovered.length) return;
  throw new Error([
    'Ces chemins de server/src ne sont pas dans la table des routes sondées :',
    ...uncovered.map(line => `  ${line}`),
    'Ajouter la route à PC_ROUTES, PHONE_ROUTES ou EVENT_ROUTES de test/public-routes.ts,',
    'ou expliquer dans NOT_ROUTES de test/route-coverage.ts pourquoi ce n’est pas une route.',
  ].join('\n'));
});

/** Eleven optional groups give 2 048 strings, more than the guard lists. */
const ELEVEN_OPTIONAL = 'abcdefghijk'.split('').map(letter => `(${letter})?`).join('');

test('the route guard skips a regex unrelated to routes, even with eleven optional groups', () => {
  assert.deepEqual(regexPaths(`^${ELEVEN_OPTIONAL}$`), []);
  assert.deepEqual(regexPaths(`^\\/apix${ELEVEN_OPTIONAL}$`), []);
  assert.deepEqual(regexPaths(`^\\/m\\/(view|commands)$`), ['/m/view', '/m/commands']);
});

test('the route guard fails on a route regex with more paths than it lists', () => {
  assert.throws(() => regexPaths(`^\\/api\\/${ELEVEN_OPTIONAL}$`), /trop ramifiée/);
});

test('the client read check refuses a tools answer without ok: true, even when its result is invalid', () => {
  const reader = readerOf('POST', '/api/tools/commands')!;
  assert.deepEqual(readIssues(reader, { result: 'pas un résultat' }), ['ok: la réponse n’a pas ok: true']);
  assert.deepEqual(readIssues(reader, { ok: false, result: 'pas un résultat' }), ['ok: la réponse n’a pas ok: true']);
});

test('the browser can read an absent session but cannot claim one', () => {
  const absent = { state: 'unpaired' };
  assert.deepEqual(readIssues(readerOf('GET', '/m/browser/session')!, absent), []);
  assert.ok(readIssues(readerOf('POST', '/m/browser/claim')!, absent).length > 0);
});

test('the QR, browser session and claim readers report malformed PC addresses without throwing', () => {
  const session = { kind: 'cookie', url: 'https://pc.example', spaceId: 'space', deviceId: '9d6ec9ba-f35f-4b3b-b9f1-a0ae9e517004' };
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const grant = { version: 1, spaceId: session.spaceId, pairingId: session.deviceId, secret: 'a'.repeat(64), expiresAt };
  const qr = readerOf('POST', '/api/devices/pairings')!;
  for (const url of [session.url, 'xyz', 'http://pc.example', 'https://pc.example/path',
    'https://pc.example?q=1', 'https://pc.example#id', 'https://nom@pc.example', 'https://:code@pc.example']) {
    const valid = url === session.url;
    assert.equal(readIssues(qr, { ...grant, url }).length === 0, valid, url);
    for (const state of ['active', 'pending']) {
      const body = { state, session: { ...session, url }, confirmCode: '271828', expiresAt };
      for (const reader of [readerOf('GET', '/m/browser/session')!, readerOf('POST', '/m/browser/claim')!]) {
        assert.equal(readIssues(reader, body).length === 0, valid, `${state} ${url}`);
      }
    }
  }
});

test('each client definition that client-reads.ts copies keeps the text it was copied from', () => {
  for (const { copy, file, start, end, sha256 } of COPIED_SOURCES) {
    // A checkout with Windows line ends keeps the same text.
    const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const at = source.indexOf(start);
    assert.ok(at >= 0 && source.indexOf(start, at + 1) < 0, `${file} : « ${start.trim()} » doit apparaître une seule fois.`);
    const close = source.indexOf(end, at);
    assert.ok(close >= 0, `${file} : la fin de « ${start.trim()} » est introuvable.`);
    const actual = createHash('sha256').update(source.slice(at, close + end.length)).digest('hex');
    const fix = `Recopiez-la dans ${copy} (server/test/fixtures/client-reads.ts), puis mettez son empreinte à ${actual}.`;
    assert.equal(actual, sha256, `${file} : la définition « ${start.trim()} » a changé. ${fix}`);
  }
});
