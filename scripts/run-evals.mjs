#!/usr/bin/env node
// Runs the EzraBot evaluation suite against the compiled server (`npm run build` first).
// Usage: node scripts/run-evals.mjs [--json] [--category <name>] [--out <file.json|file.md|folder>]
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fail(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

let args;
try {
  args = parseArgs({ options: { json: { type: 'boolean', default: false }, category: { type: 'string' }, out: { type: 'string' } }, strict: true }).values;
} catch (error) {
  fail(`${error.message}\nUsage : node scripts/run-evals.mjs [--json] [--category <nom>] [--out <fichier.json|fichier.md|dossier>]`);
}

for (const option of ['category', 'out']) {
  if (args[option] !== undefined && !args[option].trim()) fail(`L’option --${option} est vide. Donnez une valeur, par exemple --${option} ${option === 'out' ? 'bilan' : 'skills'}.`);
}

if (!existsSync(join(root, 'server/dist/src/store.js'))) fail('Le serveur compilé est absent. Lancez d’abord : npm run build');

const { CASES, CATEGORIES } = await import('../evals/index.mjs');
const { allPassed, formatTable, runEvals, toMarkdown } = await import('../evals/lib/harness.mjs');

if (args.category && !CATEGORIES.includes(args.category)) fail(`Catégorie inconnue : « ${args.category} ». Catégories : ${CATEGORIES.join(', ')}.`);
const cases = args.category ? CASES.filter(evalCase => evalCase.category === args.category) : CASES;

/** Exit 2, never 1: 1 means a case failed. */
const cannotWrite = (path, error) => fail(`Impossible d’écrire le bilan dans « ${path} » : ${error?.code ?? error?.message ?? error}.`);

let targets = null;
if (args.out) {
  const out = resolve(args.out);
  targets = out.endsWith('.json') ? { json: out } : out.endsWith('.md') ? { md: out } : { json: join(out, 'scorecard.json'), md: join(out, 'scorecard.md') };
  // Before any case runs, so a bad path fails fast.
  for (const path of Object.values(targets)) {
    try {
      mkdirSync(dirname(path), { recursive: true });
    } catch (error) {
      cannotWrite(path, error);
    }
  }
}

const report = await runEvals(cases);

if (targets) {
  const writes = [[targets.json, () => `${JSON.stringify(report, null, 2)}\n`], [targets.md, () => toMarkdown(report)]];
  for (const [path, text] of writes) {
    if (!path) continue;
    try {
      writeFileSync(path, text());
    } catch (error) {
      cannotWrite(path, error);
    }
  }
}

process.stdout.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatTable(report)}\n`);
process.exitCode = allPassed(report) ? 0 : 1;
