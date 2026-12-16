import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { main } from './bench/cli.js';
import { loadProduct, mediaWrites, runPlan, scanFiles, type RunOptions } from './bench/run.js';
import { compare, parseTrace, PROTOCOL, SCENARIOS, stats, type Trace } from './bench/trace.js';

// The P0 bench (#282) over a driver with no container, then over real Chromium when MINO_BROWSER_IMAGE names an image.
const DIST = join(dirname(fileURLToPath(import.meta.url)), '..');
const { product, digest, root } = await loadProduct(DIST);
const folder = () => mkdtempSync(join(tmpdir(), 'mino-bench-'));

async function traceOf(options: Partial<RunOptions> = {}): Promise<{ text: string; trace: Trace }> {
  const dir = folder();
  const out = join(dir, 'trace.jsonl');
  await runPlan({
    product, digest, root, out, role: 'candidate', probe: 'off', driver: 'fake', image: null, scenarios: [...SCENARIOS], warmup: 1, trials: 4,
    timeoutMs: 1_000, inject: [], watch: [dir], ...options,
  });
  const text = readFileSync(out, 'utf8');
  const parsed = parseTrace(text);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  return { text, trace: parsed.trace };
}

const refused = (text: string, problem: RegExp) => {
  const parsed = parseTrace(text);
  assert.equal(parsed.ok, false, 'the trace is refused');
  assert.match(parsed.ok ? '' : parsed.problems.join('\n'), problem);
};
const lines = (text: string) => text.trimEnd().split('\n');

test('a complete run gives a content-free trace: closed fields, every trial, its footer and the effects it saw', async () => {
  const { text, trace } = await traceOf({ probe: 'on' });
  assert.equal(trace.trials.length, SCENARIOS.length * 5);
  assert.deepEqual(trace.footer.effects, { expected: 10, observed: 10 }, 'each click and each takeover click reached the page once');
  assert.equal(trace.footer.mediaWrites, 0);
  assert.ok(trace.trials.every(trial => trial.boundaryCalls !== undefined && trial.boundaryNs !== undefined), 'the probe times every trial');
  assert.deepEqual(trace.header.unavailable.map(({ feature }) => feature), ['gnome.selection', 'lease.expiry'], 'the base has no GNOME portal and no lot A');
  assert.ok(trace.header.calibration.errorNs < 20e6, 'the known delay is measured within its own size');
  assert.doesNotMatch(text, /data:|https?:|clics=|\/home\//, 'no page, address, text or path in the trace');
});

test('a duplicated, mixed, incomplete or malformed trace is refused', async () => {
  const { text } = await traceOf();
  const { text: other } = await traceOf();
  const [header, first, ...rest] = lines(text);
  const trial = JSON.parse(first!) as Record<string, unknown>;
  const edit = (patch: Record<string, unknown>) => [header, JSON.stringify({ ...trial, ...patch }), ...rest].join('\n');

  refused([header, first, first, ...rest].join('\n'), /doublon/);
  refused(`${text}${other}`, /mélangée/);
  refused(edit({ run: JSON.parse(lines(other)[1]!).run }), /mélangée/);
  refused(edit({ boundaryCalls: 1, boundaryNs: 10 }), /mélangée : sonde off/);
  refused(lines(text).slice(0, -1).join('\n'), /incomplète : le pied manque/);
  refused(lines(text).slice(1).join('\n'), /incomplète : l’en-tête manque/);
  const footer = JSON.parse(rest.at(-1)!) as { trials: number; ok: number; timeouts: number };
  const missing = [header, ...rest.slice(0, -1), JSON.stringify({ ...footer, trials: footer.trials - 1, ok: footer.ok - 1 })];
  refused(missing.join('\n'), /incomplète : 14 essais sur 15/);
  refused(`${header}\n{"type":"trial",\n${rest.join('\n')}`, /JSON invalide/);
  refused(edit({ text: 'clics=1' }), /unrecognized_keys/);
  refused(edit({ ns: -1 }), /ns too_small/);
  refused(edit({ outcome: 'maybe' }), /outcome invalid_value/);
  refused(edit({ index: 99 }), /hors plan/);
  const early = [header, JSON.stringify({ ...trial, outcome: 'timeout' }), ...rest.slice(0, -1), JSON.stringify({ ...footer, ok: footer.ok - 1, timeouts: footer.timeouts + 1 })];
  refused(early.join('\n'), /délai dépassé plus court que la limite/);
  refused(text.replace(/"release":"[^"]*"/, '"release":"/home/someone"'), /machine.release invalid_format/);
  const leak = parseTrace(text, [JSON.parse(header!).machine.cpuModel]);
  assert.equal(leak.ok, false, 'a trace that holds a personal value is refused');
});

test('known delays and errors land in the trace, and timeouts stay in the denominator', async () => {
  const delayed = await traceOf({ scenarios: ['chromium.snapshot'], inject: [{ kind: 'delay', op: 'snapshot', ms: 30, every: 1 }] });
  assert.ok(delayed.trace.trials.every(trial => trial.outcome === 'ok' && trial.ns >= 30e6), 'every snapshot waited the injected 30 ms');

  const failing = await traceOf({ scenarios: ['chromium.click'], trials: 6, inject: [{ kind: 'error', op: 'click', ms: 0, every: 2 }] });
  const [clicks] = stats(failing.trace);
  assert.equal(clicks!.errors, 3);
  assert.equal(clicks!.successRate, 0.5);
  assert.deepEqual(failing.trace.footer.effects, { expected: 4, observed: 4 }, 'a refused click never reached the page');

  const slow = await traceOf({ scenarios: ['chromium.snapshot'], warmup: 0, trials: 6, timeoutMs: 80, inject: [{ kind: 'delay', op: 'snapshot', ms: 200, every: 3 }] });
  const [reads] = stats(slow.trace);
  assert.equal(reads!.n, 6, 'a timeout is a trial');
  assert.equal(reads!.timeouts, 2);
  assert.ok(reads!.p95Ns >= 80e6, 'the p95 counts the timeouts at their limit at least');
  assert.equal(slow.trace.footer.timeouts, 2);
});

test('compare refuses runs it cannot pair, fails a slower or riskier candidate, and passes only the full protocol', async () => {
  const full = { warmup: PROTOCOL.warmup, trials: PROTOCOL.trials };
  const off = await traceOf({ ...full, probe: 'off' });
  const on = await traceOf({ ...full, probe: 'on' });
  assert.equal(compare('probe', off.trace, on.trace, 5).verdict, 'pass');
  assert.equal(compare('probe', on.trace, off.trace, 5).verdict, 'incompatible', 'the probe goes from off to on');

  const short = await traceOf({ probe: 'on' });
  const shortOff = await traceOf({ probe: 'off' });
  assert.equal(compare('probe', shortOff.trace, short.trace, 5).verdict, 'incomplete', 'a short plan is never a pass');
  assert.equal(compare('probe', off.trace, short.trace, 5).verdict, 'incompatible', 'different plans');

  const base = await traceOf({ ...full, role: 'base' });
  const other = parseTrace(on.text.replace(/"cpuModel":"[^"]*"/, '"cpuModel":"Other CPU"'));
  assert.ok(other.ok);
  assert.equal(compare('probe', off.trace, other.trace, 5).verdict, 'incompatible', 'another machine');

  const slower = (trace: Trace, ns: number): Trace => ({ ...trace, trials: trace.trials.map(trial => ({ ...trial, ns: trial.ns + ns })) });
  assert.equal(compare('release', base.trace, off.trace, 5).verdict, 'pass');
  const late = compare('release', base.trace, slower(off.trace, 6e6), 5);
  assert.equal(late.verdict, 'fail', 'a p95 6 ms slower than main fails a 5 ms budget');
  assert.equal(compare('release', base.trace, { ...off.trace, footer: { ...off.trace.footer, mediaWrites: 1 } }, 5).verdict, 'fail', 'one media write fails');
});

test('the media scan counts an image written during a run, by name or by its first bytes', () => {
  const dir = folder();
  const before = scanFiles([dir]);
  writeFileSync(join(dir, 'frame.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]));
  writeFileSync(join(dir, 'trace.jsonl'), '{}\n');
  assert.equal(mediaWrites(before, [dir]), 1);
});

test('the CLI checks, replays the same plan and refuses an existing trace', async () => {
  const { text } = await traceOf({ inject: [{ kind: 'delay', op: 'click', ms: 1, every: 2 }] });
  const dir = folder();
  const source = join(dir, 'source.jsonl');
  writeFileSync(source, text);
  assert.equal(await main(['check', source]), 0);
  const replay = join(dir, 'replay.jsonl');
  assert.equal(await main(['replay', source, '--out', replay, '--watch', dir]), 0);
  const again = parseTrace(readFileSync(replay, 'utf8'));
  assert.ok(again.ok);
  assert.deepEqual(again.trace.header.plan, JSON.parse(lines(text)[0]!).plan, 'the replay runs the recorded plan');
  assert.notEqual(again.trace.header.run, JSON.parse(lines(text)[0]!).run);
  await assert.rejects(main(['replay', source, '--out', replay]), /existe déjà/);
  await assert.rejects(main(['run', '--out', join(dir, 'x.jsonl'), '--role', 'base', '--probe', 'on', '--driver', 'fake', '--inject', 'hang:click']), /injection illisible/);
  await assert.rejects(main(['run', '--out', join(dir, 'y.jsonl'), '--role', 'base', '--probe', 'on', '--scenarios', 'gnome.selection']), /indisponible ou inconnu/);
});

const IMAGE = process.env.MINO_BROWSER_IMAGE?.trim() ?? '';
const podman = (...args: string[]) => spawnSync('podman', args, { encoding: 'utf8' });
const skip = !IMAGE ? 'MINO_BROWSER_IMAGE n’est pas défini : le banc sur un vrai Chromium n’est pas vérifié.'
  : podman('info', '--format', '{{.Host.Security.Rootless}}').stdout.trim() !== 'true' ? 'Podman rootless est absent.'
  : podman('image', 'exists', IMAGE).status !== 0 ? `L’image ${IMAGE} est absente.`
  : false;

test('real Chromium: each scenario reaches the synthetic page, the clicks are seen, no container and no media file remain', { skip }, async () => {
  const { trace } = await traceOf({ driver: 'chromium', image: IMAGE, probe: 'on', warmup: 1, trials: 3, timeoutMs: 10_000 });
  assert.equal(trace.footer.ok, trace.footer.trials, JSON.stringify(stats(trace)));
  assert.deepEqual(trace.footer.effects, { expected: 8, observed: 8 });
  assert.equal(trace.footer.containersLeft, 0);
  assert.equal(trace.footer.mediaWrites, 0);
  assert.match(trace.header.versions.chromium ?? '', /^\d+\.\d+/);
  assert.match(trace.header.versions.image ?? '', /^[0-9a-f]{64}$/);
});
