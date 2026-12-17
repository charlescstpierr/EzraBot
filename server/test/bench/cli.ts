import { readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadProduct, runPlan } from './run.js';
import { compare, comparisonMarkdown, parseTrace, PROTOCOL, SCENARIOS, stats, type Injection, type Scenario, type Trace } from './trace.js';

const USAGE = `Banc P0 (#282), sans appel de modèle ni donnée personnelle.

  run     --out FICHIER --role base|candidate --probe on|off [--product DIST] [--driver chromium|fake]
          [--scenarios a,b] [--warmup ${PROTOCOL.warmup}] [--trials ${PROTOCOL.trials}] [--timeout-ms 5000] [--inject delay:snapshot:40@10] [--watch DOSSIER]
  replay  TRACE --out FICHIER [--role …] [--probe …] [--product DIST] [--watch DOSSIER]
  check   TRACE…
  compare --mode probe|release BASE CANDIDAT [--max-p95-delta-ms 5] [--md FICHIER]

Le pilote chromium lit MINO_BROWSER_IMAGE. DIST est le dossier server/dist d’une copie construite (par défaut, celle-ci).`;

const HERE = dirname(fileURLToPath(import.meta.url));
const OWN_DIST = join(HERE, '..', '..');

function forbiddenStrings(): string[] {
  let user = '';
  try {
    user = userInfo().username;
  } catch {}
  return [hostname(), user, homedir()];
}

function read(path: string): Trace {
  const parsed = parseTrace(readFileSync(path, 'utf8'), forbiddenStrings());
  if (!parsed.ok) throw new Error(`${path} refusée :\n- ${parsed.problems.join('\n- ')}`);
  return parsed.trace;
}

function parseInjection(spec: string): Injection {
  const match = /^(delay|error|timeout):([a-z]+):(\d+)@(\d+)$/.exec(spec);
  if (!match) throw new Error(`injection illisible « ${spec} » : attendu genre:opération:ms@chaque`);
  const [, kind, op, ms, every] = match;
  return { kind: kind as Injection['kind'], op: op as Injection['op'], ms: Number(ms), every: Number(every) };
}

const number = (value: string | undefined, fallback: number) => {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`nombre entier attendu : ${value}`);
  return parsed;
};

const options = {
  out: { type: 'string' }, role: { type: 'string' }, probe: { type: 'string' }, product: { type: 'string' }, driver: { type: 'string' },
  scenarios: { type: 'string' }, warmup: { type: 'string' }, trials: { type: 'string' }, 'timeout-ms': { type: 'string' },
  inject: { type: 'string', multiple: true }, watch: { type: 'string', multiple: true }, mode: { type: 'string' },
  'max-p95-delta-ms': { type: 'string' }, md: { type: 'string' }, help: { type: 'boolean' },
} as const;

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  const [command, ...files] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return command ? 0 : 2;
  }
  if (command === 'check') {
    if (files.length === 0) throw new Error('aucune trace');
    for (const file of files) {
      const trace = read(file);
      console.log(JSON.stringify({ file, header: trace.header.run, stats: stats(trace) }));
    }
    return 0;
  }
  if (command === 'compare') {
    const mode = values.mode;
    if ((mode !== 'probe' && mode !== 'release') || files.length !== 2) throw new Error('compare --mode probe|release BASE CANDIDAT');
    const result = compare(mode, read(files[0]!), read(files[1]!), number(values['max-p95-delta-ms'], 5));
    const markdown = comparisonMarkdown(result);
    if (values.md) writeFileSync(values.md, markdown, { flag: 'wx' });
    console.log(markdown);
    console.log(JSON.stringify(result));
    return result.verdict === 'pass' ? 0 : 1;
  }
  if (command !== 'run' && command !== 'replay') throw new Error(`commande inconnue « ${command} »\n${USAGE}`);
  if (!values.out) throw new Error('--out manque');

  if (command === 'replay' && (files.length !== 1 || values.inject || values.scenarios || values.driver || values.warmup || values.trials || values['timeout-ms'])) {
    throw new Error('le rejeu doit conserver le plan et le pilote de la trace');
  }
  const replayed = command === 'replay' ? read(files[0] ?? '') : null;
  const plan = replayed?.header.plan;
  const role = values.role ?? replayed?.header.role ?? '';
  const probe = values.probe ?? replayed?.header.probe ?? '';
  const driver = values.driver ?? replayed?.header.driver ?? 'chromium';
  if (role !== 'base' && role !== 'candidate') throw new Error('--role base|candidate');
  if (probe !== 'on' && probe !== 'off') throw new Error('--probe on|off');
  if (driver !== 'chromium' && driver !== 'fake') throw new Error('--driver chromium|fake');
  const scenarios = (values.scenarios?.split(',') ?? plan?.scenarios ?? [...SCENARIOS]) as Scenario[];
  const unknown = scenarios.filter(name => !(SCENARIOS as readonly string[]).includes(name));
  if (unknown.length > 0) throw new Error(`scénario indisponible ou inconnu : ${unknown.join(', ')}`);
  const { product, digest, root } = await loadProduct(values.product ?? OWN_DIST);
  await runPlan({
    product, digest, root, out: values.out, role, probe, driver, image: process.env.MINO_BROWSER_IMAGE?.trim() || null, scenarios,
    warmup: number(values.warmup, plan?.warmup ?? PROTOCOL.warmup), trials: number(values.trials, plan?.trials ?? PROTOCOL.trials),
    timeoutMs: number(values['timeout-ms'], plan?.timeoutMs ?? 5_000), inject: values.inject?.map(parseInjection) ?? plan?.inject ?? [],
    mediaWatchDirs: values.watch ?? [],
  });
  const trace = read(values.out);
  console.log(JSON.stringify({ out: values.out, footer: trace.footer, stats: stats(trace) }));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, (error: Error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
