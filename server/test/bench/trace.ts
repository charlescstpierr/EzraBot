import { z } from 'zod';

export const SCHEMA = 'ezra-bench/2';
// #266
export const PROTOCOL = { warmup: 5, trials: 100 } as const;

export const SCENARIOS = ['chromium.snapshot', 'chromium.click', 'takeover.cycle'] as const;
const UNAVAILABLE_FEATURES = ['gnome.selection', 'lease.expiry'] as const;
const BOUNDARY_OPS = ['click', 'input', 'snapshot'] as const;

const MAX_NS = 1e12;
const id = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const ns = z.number().int().min(0).max(MAX_NS);
const count = z.number().int().min(0).max(1e9);
const safeLabel = z.string().regex(/^[A-Za-z0-9 ()._+,-]{1,96}$/);
const hex = (length: number) => z.string().regex(new RegExp(`^[0-9a-f]{${length}}$`));

const Injection = z.object({
  kind: z.enum(['delay', 'error', 'timeout']),
  op: z.enum(BOUNDARY_OPS),
  ms: z.number().int().min(0).max(600_000),
  every: z.number().int().min(1).max(1_000_000),
}).strict();

export const Plan = z.object({
  scenarios: z.array(z.enum(SCENARIOS)).min(1),
  warmup: z.number().int().min(0).max(1_000),
  trials: z.number().int().min(1).max(100_000),
  timeoutMs: z.number().int().min(1).max(600_000),
  inject: z.array(Injection).max(16),
}).strict().refine(plan => new Set(plan.scenarios).size === plan.scenarios.length, 'scénario répété');

const Header = z.object({
  type: z.literal('header'),
  schema: z.literal(SCHEMA),
  run: id,
  clockId: id,
  clickPath: z.enum(['direct', 'approval']).default('direct'),
  pid: count,
  role: z.enum(['base', 'candidate']),
  probe: z.enum(['on', 'off']),
  driver: z.enum(['chromium', 'fake']),
  product: z.object({ sha: hex(40).nullable(), dirty: z.boolean(), digest: hex(64) }).strict(),
  machine: z.object({ os: safeLabel, release: safeLabel, arch: safeLabel, cpuModel: safeLabel, cpus: count, memGiB: count, load1: z.number().min(0).max(10_000) }).strict(),
  versions: z.object({ node: safeLabel, podman: safeLabel.nullable(), chromium: safeLabel.nullable(), image: hex(64).nullable() }).strict(),
  plan: Plan,
  calibration: z.object({ roundTripNs: z.array(ns).length(10), resolutionNs: ns, markNs: ns, floorP50Ns: ns, floorP95Ns: ns, knownDelayMs: z.number().int().min(1).max(1_000), delayErrorP95Ns: ns }).strict(),
  unavailable: z.array(z.object({ feature: z.enum(UNAVAILABLE_FEATURES), reason: z.enum(['portal-absent', 'not-built-yet']) }).strict()),
}).strict();

const Trial = z.object({
  type: z.literal('trial'),
  run: id,
  scenario: z.enum(SCENARIOS),
  phase: z.enum(['warmup', 'measure']),
  index: count,
  outcome: z.enum(['ok', 'error', 'timeout', 'driver-timeout']),
  clicked: z.boolean(),
  ns,
  boundaryCalls: count.optional(),
  boundaryNs: ns.optional(),
}).strict();

const Footer = z.object({
  type: z.literal('footer'),
  run: id,
  trials: count,
  ok: count,
  errors: count,
  timeouts: count,
  mediaWrites: count,
  containersLeft: count,
  effects: z.object({ expected: count, observed: count }).strict(),
}).strict();

export type Injection = z.infer<typeof Injection>;
export type Header = z.infer<typeof Header>;
export type Trial = z.infer<typeof Trial>;
export type Footer = z.infer<typeof Footer>;
export type Scenario = (typeof SCENARIOS)[number];
export type Trace = { header: Header; trials: Trial[]; footer: Footer };
type Parsed = { ok: true; trace: Trace } | { ok: false; problems: string[] };

const Line = z.discriminatedUnion('type', [Header, Trial, Footer]);

export function parseTrace(text: string, forbiddenStrings: readonly string[] = []): Parsed {
  const problems: string[] = [];
  for (const secret of forbiddenStrings) if (secret.length >= 3 && text.includes(secret)) problems.push('donnée personnelle dans la trace');
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const records = lines.flatMap((line, at) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      problems.push(`ligne ${at + 1} : JSON invalide`);
      return [];
    }
    const parsed = Line.safeParse(value);
    if (!parsed.success) {
      problems.push(`ligne ${at + 1} : ${parsed.error.issues.map(issue => `${issue.path.join('.') || 'ligne'} ${issue.code}`).join(', ')}`);
      return [];
    }
    return [parsed.data];
  });
  if (problems.length > 0) return { ok: false, problems };

  const headers = records.filter(record => record.type === 'header');
  const footers = records.filter(record => record.type === 'footer');
  const trials = records.filter(record => record.type === 'trial');
  if (headers.length > 1 || footers.length > 1) return { ok: false, problems: ['trace mélangée : une seule exécution par fichier'] };
  const [header] = headers;
  const [footer] = footers;
  if (!header || records[0] !== header) return { ok: false, problems: ['trace incomplète : l’en-tête manque en tête'] };
  if (!footer || records.at(-1) !== footer) return { ok: false, problems: ['trace incomplète : le pied manque à la fin'] };
  if (records.some(record => record.run !== header.run)) return { ok: false, problems: ['trace mélangée : une ligne vient d’une autre exécution'] };

  if (header.driver === 'chromium' && (!header.versions.chromium || !header.versions.podman || !header.versions.image)) {
    problems.push('versions manquantes pour Chromium');
  }
  const { plan } = header;
  const perScenario = plan.warmup + plan.trials;
  const seen = new Set<string>();
  const calls = { click: 0, input: 0, snapshot: 0 };
  const operations = {
    'chromium.click': ['click'], 'chromium.snapshot': ['snapshot'], 'takeover.cycle': ['input', 'snapshot'],
  } as const;
  for (const [position, trial] of trials.entries()) {
    const key = `${trial.scenario}/${trial.phase}/${trial.index}`;
    for (const op of operations[trial.scenario]) {
      const index = ++calls[op];
      if (trial.outcome === 'ok' && plan.inject.some(f => f.op === op && f.kind !== 'delay' && index % f.every === 0)) {
        problems.push(`injection incompatible avec la réussite : ${key}`);
      }
    }
    if (seen.has(key)) problems.push(`doublon : ${key}`);
    seen.add(key);
    if (!plan.scenarios.includes(trial.scenario)) problems.push(`hors plan : ${key}`);
    const limit = trial.phase === 'warmup' ? plan.warmup : plan.trials;
    if (trial.index >= limit) problems.push(`hors plan : ${key}`);
    const offset = position % perScenario;
    const warm = offset < plan.warmup;
    if (trial.scenario !== plan.scenarios[Math.floor(position / perScenario)] || (trial.phase === 'warmup') !== warm
      || trial.index !== (warm ? offset : offset - plan.warmup)) problems.push(`ordre incorrect : ${key}`);
    if (trial.boundaryNs !== undefined && (trial.boundaryNs > trial.ns ||
      (trial.outcome === 'ok' && trial.boundaryCalls !== (trial.scenario === 'takeover.cycle' || (trial.scenario === 'chromium.click' && header.clickPath === 'approval') ? 2 : 1)))) problems.push(`sonde incohérente : ${key}`);
    if (trial.outcome !== 'timeout' && trial.ns >= plan.timeoutMs * 1e6) problems.push(`limite dépassée : ${key}`);
    const probed = trial.boundaryCalls !== undefined && trial.boundaryNs !== undefined;
    const bare = trial.boundaryCalls === undefined && trial.boundaryNs === undefined;
    if (header.probe === 'on' ? !probed : !bare) problems.push(`trace mélangée : sonde ${header.probe} et ${key}`);
    if (trial.outcome === 'timeout' && trial.ns < plan.timeoutMs * 1e6) problems.push(`délai dépassé plus court que la limite : ${key}`);
  }
  const expected = plan.scenarios.length * (plan.warmup + plan.trials);
  if (seen.size < expected) problems.push(`trace incomplète : ${seen.size} essais sur ${expected}`);
  if (footer.effects.expected !== trials.filter(trial => trial.clicked).length ||
    trials.some(trial => trial.scenario === 'chromium.snapshot' ? trial.clicked : trial.outcome === 'ok' && !trial.clicked)) {
    problems.push('le nombre de clics attendus contredit les essais');
  }
  const tally = (outcome: Trial['outcome']) => trials.filter(trial => trial.outcome === outcome).length;
  if (footer.trials !== trials.length || footer.ok !== tally('ok') || footer.errors !== tally('error') || footer.timeouts !== tally('timeout') + tally('driver-timeout')) {
    problems.push('le pied ne compte pas les mêmes essais que la trace');
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, trace: { header, trials, footer } };
}

export function nearestRankPercentile(values: readonly number[], p: number): number {
  if (values.length === 0) throw new Error('aucune valeur');
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

type ScenarioStats = {
  scenario: Scenario; n: number; ok: number; errors: number; timeouts: number; successRate: number; p50Ns: number; p95Ns: number;
  boundaryP95Ns: number | null;
};

export function stats(trace: Trace): ScenarioStats[] {
  return trace.header.plan.scenarios.map(scenario => {
    const measured = trace.trials.filter(trial => trial.scenario === scenario && trial.phase === 'measure');
    const allDurations = measured.map(trial => trial.outcome === 'ok' ? trial.ns : Math.max(trial.ns, trace.header.plan.timeoutMs * 1e6));
    const tally = (outcome: Trial['outcome']) => measured.filter(trial => trial.outcome === outcome).length;
    const boundary = measured.flatMap(trial => trial.boundaryNs === undefined ? [] : [trial.boundaryNs]);
    return {
      scenario, n: measured.length, ok: tally('ok'), errors: tally('error'), timeouts: tally('timeout') + tally('driver-timeout'), successRate: tally('ok') / measured.length,
      p50Ns: nearestRankPercentile(allDurations, 0.5), p95Ns: nearestRankPercentile(allDurations, 0.95), boundaryP95Ns: boundary.length > 0 ? nearestRankPercentile(boundary, 0.95) : null,
    };
  });
}

type CompareMode = 'probe' | 'release';
type Verdict = 'pass' | 'fail' | 'incomplete' | 'incompatible';
type ScenarioDelta = { scenario: Scenario; base: ScenarioStats; candidate: ScenarioStats; p95DeltaNs: number; pass: boolean };
type Comparison = { mode: CompareMode; verdict: Verdict; maxP95DeltaMs: number; reasons: string[]; scenarios: ScenarioDelta[] };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function compare(mode: CompareMode, base: Trace, candidate: Trace, maxP95DeltaMs: number): Comparison {
  const reasons: string[] = [];
  const [a, b] = [base.header, candidate.header];
  const { load1: _a, ...machineA } = a.machine;
  const { load1: _b, ...machineB } = b.machine;
  if (!same(machineA, machineB)) reasons.push('machines différentes');
  if (!same(a.plan, b.plan)) reasons.push('plans différents');
  if (a.run === b.run || a.clockId === b.clockId) reasons.push('même exécution');
  if (a.driver !== b.driver || !same(a.versions, b.versions)) {
    reasons.push('pilote, Chromium, image, Podman ou Node différents');
  }
  if (a.driver === 'chromium' && (a.product.dirty || b.product.dirty || !a.product.sha || !b.product.sha)) reasons.push('révision absente ou modifiée');
  if (mode === 'probe' && (a.probe !== 'off' || b.probe !== 'on' || a.product.digest !== b.product.digest)) reasons.push('sonde : il faut le même produit, éteinte puis allumée');
  if (mode === 'release' && (a.role !== 'base' || b.role !== 'candidate' || a.probe !== b.probe)) reasons.push('livraison : il faut la base puis la branche, même sonde');
  if (reasons.length > 0) return { mode, verdict: 'incompatible', maxP95DeltaMs, reasons, scenarios: [] };

  const limitNs = maxP95DeltaMs * 1e6;
  const before = stats(base);
  const after = stats(candidate);
  const scenarios = before.map((left, at) => {
    const right = after[at]!;
    const p95DeltaNs = right.p95Ns - left.p95Ns;
    return { scenario: left.scenario, base: left, candidate: right, p95DeltaNs, pass: p95DeltaNs <= limitNs && left.ok === left.n && right.ok === right.n && a.plan.inject.length === 0 };
  });
  for (const [name, trace] of [['base', base], ['candidate', candidate]] as const) {
    const { footer } = trace;
    if (footer.ok !== footer.trials) reasons.push(`${name} : ${footer.errors} échecs, ${footer.timeouts} délais dépassés`);
    if (footer.mediaWrites !== 0) reasons.push(`${name} : ${footer.mediaWrites} écritures de média`);
    if (footer.containersLeft !== 0) reasons.push(`${name} : ${footer.containersLeft} conteneurs restants`);
    if (footer.effects.expected !== footer.effects.observed) reasons.push(`${name} : ${footer.effects.observed} effets constatés pour ${footer.effects.expected} attendus`);
  }
  if (a.plan.inject.length) reasons.push('les injections servent uniquement au diagnostic');
  for (const delta of scenarios) {
    if (delta.p95DeltaNs > limitNs) reasons.push(`${delta.scenario} : p95 +${(delta.p95DeltaNs / 1e6).toFixed(2)} ms`);
  }
  const failed = reasons.length > 0;
  const short = a.plan.warmup < PROTOCOL.warmup || a.plan.trials < PROTOCOL.trials;
  if (short) reasons.push(`plan plus court que le protocole (${PROTOCOL.warmup} + ${PROTOCOL.trials})`);
  return { mode, verdict: failed ? 'fail' : short ? 'incomplete' : 'pass', maxP95DeltaMs, reasons, scenarios };
}

export function comparisonMarkdown(result: Comparison): string {
  const ms = (value: number) => (value / 1e6).toFixed(2);
  const rows = result.scenarios.map(({ scenario, base, candidate, p95DeltaNs, pass }) =>
    `| ${scenario} | ${base.n} | ${ms(base.p50Ns)} | ${ms(base.p95Ns)} | ${(base.successRate * 100).toFixed(0)} % | ${ms(candidate.p50Ns)} | ${ms(candidate.p95Ns)} | ${(candidate.successRate * 100).toFixed(0)} % | ${ms(p95DeltaNs)} | ${pass ? 'oui' : 'non'} |`);
  return [
    `Comparaison ${result.mode} : **${result.verdict}** (écart p95 admis ${result.maxP95DeltaMs} ms)`,
    '',
    '| Scénario | n | base p50 ms | base p95 ms | base réussite | cand. p50 ms | cand. p95 ms | cand. réussite | Δ p95 ms | Admis |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    ...result.reasons.map(reason => `- ${reason}`),
    '',
  ].join('\n');
}
