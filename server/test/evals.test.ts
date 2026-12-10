import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const runner = join(repo, 'scripts/run-evals.mjs');
const MINIMUMS: Record<string, number> = { approval: 6, web: 6, admission: 5, context: 4, continuity: 5, skills: 5, events: 3, routines: 3, memory: 3, channels: 3 };

type Result = { id: string; category: string; status: 'pass' | 'fail'; evidence?: unknown; error?: string };
type Report = { total: number; passed: number; failed: number; passRate: number; categories: Record<string, { total: number; passed: number; failed: number }>; results: Result[] };
type Harness = {
  runEvals(cases: unknown[], options?: { timeoutMs?: number }): Promise<Report>;
  allPassed(report: Report): boolean;
  toMarkdown(report: Report): string;
};

/** The runner in its own process, with its own temporary folder so a leftover is visible. */
function run(...args: string[]) {
  const temp = mkdtempSync(join(tmpdir(), 'mino-evals-run-'));
  const child = spawnSync(process.execPath, [runner, ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, TMPDIR: temp }, timeout: 120_000 });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr, leftovers: readdirSync(temp) };
}

test('the whole suite passes against the compiled server, covers every category, writes both scorecards and leaves no temporary folder', () => {
  const out = mkdtempSync(join(tmpdir(), 'mino-evals-out-'));
  const result = run('--json', '--out', join(out, 'bilan'));
  assert.equal(result.status, 0, result.stderr || result.stdout.slice(-2000));
  const report = JSON.parse(result.stdout) as Report;
  assert(report.total >= 55, `${report.total} cases`);
  assert.deepEqual([report.failed, report.passRate], [0, 100], report.results.filter(r => r.status === 'fail').map(r => `${r.id}: ${r.error}`).join('\n'));
  for (const [category, minimum] of Object.entries(MINIMUMS)) assert((report.categories[category]?.passed ?? 0) >= minimum, category);
  assert.equal(new Set(report.results.map(r => r.id)).size, report.total, 'case ids are unique');
  assert.deepEqual(result.leftovers, []);

  const saved = JSON.parse(readFileSync(join(out, 'bilan', 'scorecard.json'), 'utf8')) as Report;
  assert.deepEqual([saved.total, saved.passed], [report.total, report.passed]);
  const markdown = readFileSync(join(out, 'bilan', 'scorecard.md'), 'utf8');
  assert.match(markdown, new RegExp(`${report.passed}/${report.total} réussis \\(100 %\\)`));
  assert.equal(markdown.match(/^\| PASS \|/gm)?.length, report.total);
});

test('a category filter runs only that category; an unknown category or option exits 2 before running anything', () => {
  const skills = run('--json', '--category', 'skills');
  assert.equal(skills.status, 0, skills.stderr);
  const report = JSON.parse(skills.stdout) as Report;
  assert.deepEqual(Object.keys(report.categories), ['skills']);
  assert(report.total >= 5);

  const unknown = run('--category', 'inexistante');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Catégorie inconnue/);
  assert.equal(unknown.stdout, '');
  const option = run('--verbose');
  assert.equal(option.status, 2);
  assert.match(option.stderr, /Usage/);
});

test('the harness reports a failure, a timeout and a failed cleanup with their messages, and cleans every case folder', async () => {
  const harness = await import(new URL('../../../evals/lib/harness.mjs', import.meta.url).href) as Harness;
  const folders: string[] = [];
  const keep = (context: { tempDir(prefix: string): string }) => {
    const dir = context.tempDir('harness');
    folders.push(dir);
    return dir;
  };
  const report = await harness.runEvals([
    { id: 'pass', category: 'a', title: 'passe', run: (context: { tempDir(prefix: string): string }) => ({ dir: keep(context) }) },
    { id: 'fail', category: 'a', title: 'échoue', run: (context: { tempDir(prefix: string): string }) => { keep(context); throw new Error('preuve absente'); } },
    { id: 'hang', category: 'b', title: 'bloque', run: (context: { tempDir(prefix: string): string }) => { keep(context); return new Promise(() => {}); } },
    { id: 'cleanup', category: 'b', title: 'nettoyage', run: (context: { defer(cleanup: () => void): void }) => { context.defer(() => { throw new Error('fermeture impossible'); }); } },
  ], { timeoutMs: 50 });
  assert.deepEqual(report.results.map(r => [r.id, r.status]), [['pass', 'pass'], ['fail', 'fail'], ['hang', 'fail'], ['cleanup', 'fail']]);
  assert.match(report.results[1]?.error ?? '', /preuve absente/);
  assert.match(report.results[2]?.error ?? '', /dépasse 50 ms/);
  assert.match(report.results[3]?.error ?? '', /nettoyage : fermeture impossible/);
  assert.deepEqual([report.total, report.passed, report.failed, report.passRate], [4, 1, 3, 25]);
  assert.deepEqual(report.categories, { a: { total: 2, passed: 1, failed: 1 }, b: { total: 2, passed: 0, failed: 2 } });
  assert.equal(harness.allPassed(report), false);
  assert.equal(harness.allPassed(await harness.runEvals([])), false, 'an empty run never counts as a pass');
  assert.deepEqual(folders.filter(dir => existsSync(dir)), [], 'every case folder is removed, passed, failed or timed out');
  assert.match(harness.toMarkdown(report), /\| FAIL \| fail — échoue \| a \|/);
});

test('regression: an empty --category or --out, or an --out that cannot be written, exits 2 with a French message', () => {
  for (const args of [['--category='], ['--out=']]) {
    const result = run(...args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /vide/);
    assert.equal(result.stdout, '');
  }
  const out = mkdtempSync(join(tmpdir(), 'mino-evals-out-'));
  const file = join(out, 'fichier');
  writeFileSync(file, 'pas un dossier');
  for (const target of [join(file, 'bilan.json'), join(file, 'bilan')]) {
    const result = run('--category', 'skills', '--out', target);
    assert.equal(result.status, 2, `${target}: ${result.stderr}`);
    assert.match(result.stderr, /Impossible d’écrire le bilan/);
    assert.doesNotMatch(result.stderr, /\n\s+at /, 'no stack trace');
    assert.deepEqual(result.leftovers, []);
  }
});

test('regression: a case that resumes after its timeout cannot create a folder that outlives the cleanup', async () => {
  const harness = await import(new URL('../../../evals/lib/harness.mjs', import.meta.url).href) as Harness;
  const prefix = `late-${process.pid}-${Date.now()}`;
  let late: Promise<string> | undefined;
  const report = await harness.runEvals([
    {
      id: 'late', category: 'a', title: 'reprend après le délai',
      run: (context: { tempDir(prefix: string): string }) => {
        late = new Promise(resolve => setTimeout(() => {
          try { resolve(`créé : ${context.tempDir(prefix)}`); } catch (error) { resolve(`refusé : ${(error as Error).message}`); }
        }, 100));
        return late.then(() => new Promise(() => {}));
      },
    },
  ], { timeoutMs: 30 });
  assert.equal(report.results[0]?.status, 'fail');
  const outcome = await late;
  assert.match(outcome ?? '', /^refusé : /);
  assert.deepEqual(readdirSync(tmpdir()).filter(name => name.startsWith(`ezrabot-eval-${prefix}-`)), [], 'no folder leaks after the timeout');
});
