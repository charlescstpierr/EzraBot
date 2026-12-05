import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** One case may not run longer than this. A case that hangs fails; it never blocks the suite. */
export const CASE_TIMEOUT_MS = 15_000;

/**
 * What one case receives. Every folder from `tempDir` and every `defer` callback is cleaned up after the case,
 * in reverse order, whether it passed, failed or timed out. Once the case is closed (timed out or finished),
 * `tempDir` throws and `defer` runs its cleanup at once, so a case that resumes late leaves nothing behind.
 */
function caseContext() {
  const cleanups = [];
  let closed = false;
  return {
    tempDir(prefix = 'case') {
      if (closed) throw new Error('Le cas est terminé : aucun dossier temporaire ne peut plus être créé.');
      const dir = mkdtempSync(join(tmpdir(), `ezrabot-eval-${prefix}-`));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      return dir;
    },
    defer(cleanup) {
      if (!closed) return void cleanups.push(cleanup);
      Promise.resolve().then(cleanup).catch(() => {});
    },
    close() {
      closed = true;
    },
    async cleanup() {
      closed = true;
      const errors = [];
      for (const cleanup of cleanups.splice(0).reverse()) {
        try {
          await cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw errors[0];
    },
  };
}

function withTimeout(promise, ms, id, onTimeout) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        onTimeout();
        reject(new Error(`Le cas ${id} dépasse ${ms} ms.`));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const message = error => (error instanceof Error ? error.message : String(error)).slice(0, 2000);

/**
 * Runs the cases one after the other. A case passes when `run` returns: what it returns is its evidence.
 * A thrown error, a timeout or a failed cleanup is a failure with its message.
 */
export async function runEvals(cases, options = {}) {
  const now = options.now ?? (() => new Date().toISOString());
  const timeoutMs = options.timeoutMs ?? CASE_TIMEOUT_MS;
  const startedAt = performance.now();
  const results = [];
  for (const evalCase of cases) {
    const context = caseContext();
    const begin = performance.now();
    let status = 'pass';
    let evidence = null;
    let error = null;
    try {
      evidence = (await withTimeout(Promise.resolve().then(() => evalCase.run(context)), timeoutMs, evalCase.id, () => context.close())) ?? null;
    } catch (thrown) {
      status = 'fail';
      error = message(thrown);
    } finally {
      try {
        await context.cleanup();
      } catch (thrown) {
        status = 'fail';
        error = `${error ? `${error} ; ` : ''}nettoyage : ${message(thrown)}`;
      }
    }
    const result = { id: evalCase.id, category: evalCase.category, title: evalCase.title, status, durationMs: Math.round((performance.now() - begin) * 10) / 10, ...(status === 'pass' ? { evidence } : { error }) };
    results.push(result);
    options.onResult?.(result);
  }
  const categories = {};
  for (const result of results) {
    const entry = (categories[result.category] ??= { total: 0, passed: 0, failed: 0 });
    entry.total += 1;
    entry[result.status === 'pass' ? 'passed' : 'failed'] += 1;
  }
  const passed = results.filter(result => result.status === 'pass').length;
  return {
    generatedAt: now(),
    node: process.version,
    total: results.length,
    passed,
    failed: results.length - passed,
    passRate: results.length ? Math.round((passed / results.length) * 10_000) / 100 : 0,
    durationMs: Math.round(performance.now() - startedAt),
    categories,
    results,
  };
}

/** True only when at least one case ran and every case passed. */
export const allPassed = report => report.total > 0 && report.failed === 0;

const pad = (text, width) => String(text).padEnd(width);

export function formatTable(report) {
  const lines = [];
  for (const result of report.results) {
    lines.push(`${result.status === 'pass' ? 'PASS' : 'FAIL'}  ${pad(result.id, 42)} ${pad(`${result.durationMs} ms`, 10)} ${result.title}`);
    if (result.status === 'fail') lines.push(`      → ${result.error}`);
  }
  lines.push('', `${pad('Catégorie', 14)} ${pad('Réussis', 8)} ${pad('Échecs', 7)} Total`);
  for (const [category, entry] of Object.entries(report.categories)) {
    lines.push(`${pad(category, 14)} ${pad(entry.passed, 8)} ${pad(entry.failed, 7)} ${entry.total}`);
  }
  lines.push('', `Total : ${report.passed}/${report.total} réussis (${report.passRate} %), ${report.failed} échec(s), ${report.durationMs} ms.`);
  return lines.join('\n');
}

const cell = text => String(text).replaceAll('|', '\\|').replace(/\s+/g, ' ');

export function toMarkdown(report) {
  const lines = [
    '# Bilan des évaluations EzraBot', '',
    `- Généré : ${report.generatedAt}`,
    `- Node : ${report.node}`,
    `- Résultat : ${report.passed}/${report.total} réussis (${report.passRate} %), ${report.failed} échec(s), ${report.durationMs} ms`, '',
    '| Catégorie | Réussis | Échecs | Total |', '| --- | --- | --- | --- |',
    ...Object.entries(report.categories).map(([category, entry]) => `| ${category} | ${entry.passed} | ${entry.failed} | ${entry.total} |`), '',
    '| Statut | Cas | Catégorie | Durée | Preuve ou erreur |', '| --- | --- | --- | --- | --- |',
    ...report.results.map(result => `| ${result.status === 'pass' ? 'PASS' : 'FAIL'} | ${cell(result.id)} — ${cell(result.title)} | ${result.category} | ${result.durationMs} ms | ${cell(result.status === 'pass' ? JSON.stringify(result.evidence) : result.error).slice(0, 400)} |`),
  ];
  return `${lines.join('\n')}\n`;
}
