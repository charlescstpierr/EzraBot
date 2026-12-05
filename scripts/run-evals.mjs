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

if (!existsSync(join(root, 'server/dist/src/store.js'))) fail('Le serveur compilé est absent. Lancez d’abord : npm run build');

const { CASES, CATEGORIES } = await import('../evals/index.mjs');
const { allPassed, formatTable, runEvals, toMarkdown } = await import('../evals/lib/harness.mjs');

if (args.category && !CATEGORIES.includes(args.category)) fail(`Catégorie inconnue : « ${args.category} ». Catégories : ${CATEGORIES.join(', ')}.`);
const cases = args.category ? CASES.filter(evalCase => evalCase.category === args.category) : CASES;

const report = await runEvals(cases);

if (args.out) {
  const out = resolve(args.out);
  const targets = out.endsWith('.json') ? { json: out } : out.endsWith('.md') ? { md: out } : { json: join(out, 'scorecard.json'), md: join(out, 'scorecard.md') };
  for (const path of Object.values(targets)) mkdirSync(dirname(path), { recursive: true });
  if (targets.json) writeFileSync(targets.json, `${JSON.stringify(report, null, 2)}\n`);
  if (targets.md) writeFileSync(targets.md, toMarkdown(report));
}

process.stdout.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatTable(report)}\n`);
process.exitCode = allPassed(report) ? 0 : 1;
