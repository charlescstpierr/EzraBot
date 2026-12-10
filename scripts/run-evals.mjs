#!/usr/bin/env node
// Runs the EzraBot evaluation suite against the compiled server (`npm run build` first).
// Usage: node scripts/run-evals.mjs [--json] [--category <name>] [--out <file.json|file.md|folder>]
// Opt-in, real provider: node scripts/run-evals.mjs --live --provider <openai|anthropic|gemini|local> [--model <id>] [--max-usd <dollars>] [--json] [--out <…>]
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fail(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const USAGE = 'Usage : node scripts/run-evals.mjs [--json] [--category <nom>] [--out <fichier.json|fichier.md|dossier>]\n'
  + '        node scripts/run-evals.mjs --live --provider <openai|anthropic|gemini|local> [--model <id>] [--max-usd <dollars>] [--json] [--out <…>]';
const LIVE_ONLY = ['provider', 'model', 'max-usd'];

let args;
try {
  args = parseArgs({
    options: {
      json: { type: 'boolean', default: false }, category: { type: 'string' }, out: { type: 'string' },
      live: { type: 'boolean', default: false }, provider: { type: 'string' }, model: { type: 'string' }, 'max-usd': { type: 'string' },
    },
    strict: true,
  }).values;
} catch (error) {
  fail(`${error.message}\n${USAGE}`);
}

const EXAMPLES = { out: 'bilan', category: 'skills', provider: 'openai', model: 'gpt-5-mini', 'max-usd': '0.25' };
for (const option of ['category', 'out', ...LIVE_ONLY]) {
  if (args[option] !== undefined && !args[option].trim()) fail(`L’option --${option} est vide. Donnez une valeur, par exemple --${option} ${EXAMPLES[option]}.`);
}

let live = null;
if (!args.live) {
  const misplaced = LIVE_ONLY.find(option => args[option] !== undefined);
  if (misplaced) fail(`L’option --${misplaced} exige --live.\n${USAGE}`);
} else {
  const PROVIDERS = ['openai', 'anthropic', 'gemini', 'local'];
  if (args.category !== undefined) fail(`L’option --category ne s’applique pas à --live : les cas réels forment une seule série.\n${USAGE}`);
  if (args.provider === undefined) fail(`Le mode --live exige --provider <${PROVIDERS.join('|')}>.\n${USAGE}`);
  if (!PROVIDERS.includes(args.provider)) fail(`Fournisseur inconnu : « ${args.provider} ». Fournisseurs : ${PROVIDERS.join(', ')}.`);
  const maxUsd = args['max-usd'] === undefined ? null : Number(args['max-usd']);
  if (maxUsd !== null && !(Number.isFinite(maxUsd) && maxUsd > 0)) fail(`--max-usd doit être un montant positif en dollars, par exemple --max-usd 0.25. Reçu : « ${args['max-usd']} ».`);
  live = { provider: args.provider, model: args.model?.trim() ?? null, maxUsd };
}

if (!existsSync(join(root, 'server/dist/src/store.js'))) fail('Le serveur compilé est absent. Lancez d’abord : npm run build');

const { allPassed, formatTable, runEvals, toMarkdown } = await import('../evals/lib/harness.mjs');

let runLive = null;
let cases = [];
if (live) {
  const { DEFAULT_MAX_USD, MODEL_ID, formatLiveTable, liveProviderConfig, runLiveEvals, toLiveMarkdown } = await import('../evals/live.mjs');
  if (live.model !== null && !MODEL_ID.test(live.model)) fail(`Identifiant de modèle invalide : « ${live.model} ». Exemple : --model gpt-5-mini.`);
  // Every provider variable leaves the environment here: no key reaches a report, a log or a child process.
  const { config, error } = liveProviderConfig(process.env, live.provider);
  if (error) fail(error);
  const options = { provider: live.provider, config, model: live.model, maxUsd: live.maxUsd ?? DEFAULT_MAX_USD };
  runLive = { run: () => runLiveEvals(options), table: formatLiveTable, markdown: toLiveMarkdown };
} else {
  const { CASES, CATEGORIES } = await import('../evals/index.mjs');
  if (args.category && !CATEGORIES.includes(args.category)) fail(`Catégorie inconnue : « ${args.category} ». Catégories : ${CATEGORIES.join(', ')}.`);
  cases = args.category ? CASES.filter(evalCase => evalCase.category === args.category) : CASES;
}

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

const report = runLive ? await runLive.run() : await runEvals(cases);

if (targets) {
  const writes = [[targets.json, () => `${JSON.stringify(report, null, 2)}\n`], [targets.md, () => (runLive?.markdown ?? toMarkdown)(report)]];
  for (const [path, text] of writes) {
    if (!path) continue;
    try {
      writeFileSync(path, text());
    } catch (error) {
      cannotWrite(path, error);
    }
  }
}

process.stdout.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : `${(runLive?.table ?? formatTable)(report)}\n`);
process.exitCode = allPassed(report) ? 0 : 1;
