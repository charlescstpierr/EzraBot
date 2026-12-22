import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { main } from './bench/cli.js';
import { loadProduct, mediaWrites, runPlan, fileModificationTimes, type RunOptions } from './bench/run.js';
import { compare, parseTrace, PROTOCOL, SCENARIOS, stats, type Trace } from './bench/trace.js';

const DIST = join(dirname(fileURLToPath(import.meta.url)), '..');
const { product, digest, root } = await loadProduct(DIST);
const folder = () => mkdtempSync(join(tmpdir(), 'mino-bench-'));

async function traceOf(options: Partial<RunOptions> = {}): Promise<{ text: string; trace: Trace }> {
  const dir = folder();
  const out = join(dir, 'trace.jsonl');
  await runPlan({
    product, digest, root, out, role: 'candidate', probe: 'off', driver: 'fake', image: null, scenarios: [...SCENARIOS], warmup: 1, trials: 4,
    timeoutMs: 1_000, inject: [], mediaWatchDirs: [dir], ...options,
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
  assert.equal(trace.header.clickPath, 'approval');
  assert.deepEqual(trace.trials.filter(t => t.scenario === 'chromium.click').map(t => t.boundaryCalls), [2, 2, 2, 2, 2]);
  assert.deepEqual(trace.footer.effects, { expected: 10, observed: 10 }, 'each click and each takeover click reached the page once');
  assert.equal(trace.footer.mediaWrites, 0);
  assert.ok(trace.trials.every(trial => trial.boundaryCalls !== undefined && trial.boundaryNs !== undefined), 'the probe times every trial');
  assert.deepEqual(trace.header.unavailable.map(({ feature }) => feature), ['gnome.selection', 'lease.expiry'], 'the base has no GNOME portal and no lot A');
  assert.doesNotMatch(text, /data:|https?:|clics=|\/home\//, 'no page, address, text or path in the trace');
});

type Bounds = { least: number; most: number };

async function observedCalibration(t: TestContext, slowReads: readonly number[]): Promise<{ calibration: Trace['header']['calibration']; floor: Bounds[]; delayed: Bounds[] }> {
  const baselineReadMs = 3;
  const arm = globalThis.setTimeout;
  const timers: { ms: number; start: bigint; fired?: bigint }[] = [];
  const spy = t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => {
    const timer: (typeof timers)[number] = { ms, start: process.hrtime.bigint() };
    timers.push(timer);
    return arm(function (this: NodeJS.Timeout) {
      timer.fired = process.hrtime.bigint();
      callback.apply(this, args);
    }, ms);
  });
  const readings: { durationNs: number; requests: typeof timers }[] = [];
  const clocks: bigint[][] = [];
  const observed: RunOptions['product'] = {
    ...product,
    createBrowserSessionRegistry: options => {
      const registry = product.createBrowserSessionRegistry(options);
      const clock: bigint[] = [];
      const series = clocks.push(clock);
      if (series > 2) return registry;
      const delayed = series === 2;
      return {
        ...registry,
        snapshot: async (...args) => {
          const read = clock.length / 2;
          const firstTimer = timers.length;
          const start = process.hrtime.bigint();
          clock.push(start);
          const result = await registry.snapshot(...args);
          if (delayed) readings.push({ durationNs: Number(process.hrtime.bigint() - start), requests: timers.slice(firstTimer) });
          await sleep(baselineReadMs);
          if (delayed && slowReads.includes(read)) await sleep(35);
          clock.push(process.hrtime.bigint());
          return result;
        },
        closeAll: () => {
          clock.push(process.hrtime.bigint());
          return registry.closeAll();
        },
      };
    },
  };
  const { trace } = await traceOf({ product: observed, scenarios: ['chromium.snapshot'], trials: 1 });
  spy.mock.restore();
  assert.equal(readings.length, 35, 'all delayed reads, including warm-up');
  for (const { durationNs, requests: [first, ...remaining] } of readings) {
    assert.ok(durationNs >= 20e6, 'the read waited 20 ms before any delay added by the test');
    assert(first);
    assert.equal(first.ms, 20, 'the driver requests exactly the known delay');
    let previous = first;
    for (const next of remaining) {
      assert(previous.fired);
      const elapsed = Number(previous.fired - first.start) / 1e6;
      assert.ok(next.ms > 0 && next.ms <= Math.ceil(20 - elapsed), 'only the unelapsed time can be scheduled again');
      previous = next;
    }
  }
  const [floor, delayed] = clocks.slice(0, 2).map(clock => {
    assert.equal(clock.length, 2 * 35 + 1, '5 warm-up reads and 30 measured reads, then the close');
    return Array.from({ length: 30 }, (_, at) => {
      const start = 2 * (at + 5);
      return { least: Number(clock[start + 1]! - clock[start]!), most: Number(clock[start + 2]! - clock[start - 1]!) };
    });
  });
  return { calibration: trace.header.calibration, floor: floor!, delayed: delayed! };
}

function assertRank(value: number, rank: number, bounds: readonly Bounds[], message: string) {
  const at = (side: keyof Bounds) => bounds.map(bound => bound[side]).sort((a, b) => a - b)[rank - 1]!;
  assert.ok(value >= at('least') && value <= at('most'), `${message}: ${value} ns is outside ${at('least')} to ${at('most')} ns`);
}

test('the calibration records the 95th percentile of its real delay errors, even when reads are slow', async t => {
  const lastWarmup = 4;
  const firstSample = 5;
  const lastSample = 34;
  for (const slowReads of [[lastWarmup, firstSample], [lastWarmup, firstSample, lastSample]]) {
    const { calibration, floor, delayed } = await observedCalibration(t, slowReads);
    t.diagnostic(`slow reads ${slowReads.join(', ')}: recorded p95 delay error ${(calibration.delayErrorP95Ns / 1e6).toFixed(3)} ms`);
    assert.equal(calibration.knownDelayMs, 20);
    assertRank(calibration.floorP50Ns, 15, floor, 'the median read without delay');
    const expected = calibration.floorP50Ns + 20e6;
    assertRank(calibration.delayErrorP95Ns, 29, delayed.map(({ least, most }) => ({
      least: Math.max(0, least - expected, expected - most),
      most: Math.max(Math.abs(least - expected), Math.abs(most - expected)),
    })), 'the 95th percentile of the delay errors');
  }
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
  assert.equal(clicks!.p95Ns, 1_000e6);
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
  const steadyTraceOf = async (options: Partial<RunOptions>) => {
    const { trace } = await traceOf(options);
    const trials = trace.trials.map(trial => trial.outcome !== 'ok' ? trial : {
      ...trial, ns: 1e6, ...(trial.boundaryNs === undefined ? {} : { boundaryNs: 1e6 }),
    });
    const text = [trace.header, ...trials, trace.footer].map(record => JSON.stringify(record)).join('\n');
    const copy = parseTrace(text);
    assert.ok(copy.ok, copy.ok ? '' : copy.problems.join('\n'));
    return { text, trace: copy.trace };
  };
  const extraEffect = (trace: Trace): Trace => ({ ...trace, footer: { ...trace.footer, effects: { ...trace.footer.effects, observed: trace.footer.effects.observed + 1 } } });
  const full = { warmup: PROTOCOL.warmup, trials: PROTOCOL.trials };
  const off = await steadyTraceOf({ ...full, probe: 'off' });
  const on = await steadyTraceOf({ ...full, probe: 'on' });
  assert.equal(compare('probe', off.trace, on.trace, 5).verdict, 'pass');
  assert.equal(compare('probe', on.trace, off.trace, 5).verdict, 'incompatible', 'the probe goes from off to on');

  const short = await steadyTraceOf({ probe: 'on' });
  const shortOff = await steadyTraceOf({ probe: 'off' });
  assert.equal(compare('probe', shortOff.trace, short.trace, 5).verdict, 'incomplete', 'a short plan is never a pass');
  const lateRead = { ...short.trace, trials: short.trace.trials.map((trial, at) => at === 1 ? { ...trial, ns: trial.ns + 6e6 } : trial) };
  assert.equal(compare('probe', shortOff.trace, lateRead, 5).verdict, 'fail', 'one late read out of four fails even a short plan');
  assert.equal(compare('probe', shortOff.trace, extraEffect(short.trace), 5).verdict, 'fail', 'an extra effect fails even a short plan');
  assert.equal(compare('probe', off.trace, short.trace, 5).verdict, 'incompatible', 'different plans');

  const base = await steadyTraceOf({ ...full, role: 'base' });
  const other = parseTrace(on.text.replace(/"cpuModel":"[^"]*"/, '"cpuModel":"Other CPU"'));
  assert.ok(other.ok);
  assert.equal(compare('probe', off.trace, other.trace, 5).verdict, 'incompatible', 'another machine');

  const slower = (trace: Trace, ns: number): Trace => ({ ...trace, trials: trace.trials.map(trial => ({ ...trial, ns: trial.ns + ns })) });
  assert.equal(compare('release', base.trace, off.trace, 5).verdict, 'pass');
  assert.equal(compare('release', base.trace, { ...base.trace, header: { ...base.trace.header, role: 'candidate' } }, 5).verdict, 'incompatible');
  const late = compare('release', base.trace, slower(off.trace, 6e6), 5);
  assert.equal(late.verdict, 'fail', 'a p95 6 ms slower than main fails a 5 ms budget');
  assert.equal(compare('release', base.trace, { ...off.trace, footer: { ...off.trace.footer, mediaWrites: 1 } }, 5).verdict, 'fail', 'one media write fails');

  for (const [mode, before, after] of [['probe', off.trace, on.trace], ['release', base.trace, off.trace]] as const) {
    assert.equal(compare(mode, before, slower(after, 5e6), 5).verdict, 'pass', `${mode}: the budget itself is accepted`);
    assert.equal(compare(mode, before, slower(after, 5e6 + 1), 5).verdict, 'fail', `${mode}: one nanosecond over the budget fails`);
    assert.equal(compare(mode, before, extraEffect(after), 5).verdict, 'fail', `${mode}: an extra effect fails`);
  }
});

test('the media scan counts an image written during a run, by name or by its first bytes', () => {
  const dir = folder();
  const before = fileModificationTimes([dir]);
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
  await assert.rejects(main(['replay', source, '--out', replay, '--trials', '3']), /rejeu/);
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
  assert.equal(trace.header.calibration.roundTripNs.length, 10);
  assert.match(trace.header.versions.chromium ?? '', /^\d+\.\d+/);
  assert.match(trace.header.versions.image ?? '', /^[0-9a-f]{64}$/);
});

test('an invalid plan is rejected before opening a session or writing a trace', async () => {
  for (const flags of [
    ['--inject', 'error:close:0@1'], ['--inject', 'error:bogus:0@1'], ['--inject', 'delay:click:0@0'],
    ['--trials', '0'], ['--scenarios', 'chromium.click,chromium.click'],
  ]) {
    const out = join(folder(), 'refused.jsonl');
    await assert.rejects(main(['run', '--driver', 'fake', '--role', 'base', '--probe', 'off', '--out', out, ...flags]));
    assert.throws(() => readFileSync(out), { code: 'ENOENT' });
  }
});

test('a successful trial needs a timely response and credible probe and effect counts', async () => {
  const { text, trace } = await traceOf({ probe: 'on' });
  const [header, first, ...rest] = lines(text);
  const edit = (patch: object) => [header, JSON.stringify({ ...JSON.parse(first!), ...patch }), ...rest].join('\n');
  refused(edit({ ns: trace.header.plan.timeoutMs * 1e6 }), /limite/);
  refused(text.replace('"driver":"fake"', '"driver":"chromium"'), /versions manquantes/);
  refused(edit({ boundaryCalls: 0, boundaryNs: 0 }), /sonde/);
  refused(edit({ boundaryNs: trace.trials[0]!.ns + 1 }), /sonde/);
  refused([header, rest[0], first, ...rest.slice(1)].join('\n'), /ordre/);
  refused(text.replace('"expected":10,"observed":10', '"expected":0,"observed":0'), /clics/);
});

test('fault injection never replaces the final observation or cleanup', async () => {
  const { trace } = await traceOf({ inject: [{ kind: 'error', op: 'snapshot', every: 1, ms: 0 }] });
  assert.equal(trace.footer.errors, 10);
  assert.deepEqual(trace.footer.effects, { expected: 10, observed: 10 });
});

test('two failed runs do not validate the probe and a different Podman version cannot be compared', async () => {
  const full = { ...PROTOCOL, scenarios: ['chromium.click'] as const };
  const inject = [{ kind: 'error', op: 'click', every: 1, ms: 0 }] as const;
  const off = (await traceOf({ ...full, inject, probe: 'off' })).trace;
  const on = (await traceOf({ ...full, inject, probe: 'on' })).trace;
  assert.equal(compare('probe', off, on, 5).verdict, 'fail');
  on.header.versions.podman = 'different';
  assert.equal(compare('probe', off, on, 5).verdict, 'incompatible');
});

test('a plan that rejects every click cannot certify a trace of successes', async () => {
  const { text } = await traceOf({ scenarios: ['chromium.click'] });
  refused(text.replace('"inject":[]', '"inject":[{"kind":"error","op":"click","every":1,"ms":0}]'), /injection/);
  const inject = [{ kind: 'error', op: 'click', every: 1, ms: 0 }] as const;
  const off = (await traceOf({ inject, probe: 'off' })).trace;
  const on = (await traceOf({ inject, probe: 'on' })).trace;
  assert.equal(compare('probe', off, on, 5).scenarios.find(row => row.scenario === 'chromium.click')?.pass, false);
});

test('the driver timeout on the release snapshot remains a timeout even if the lease was released', async () => {
  const inject = [{ kind: 'timeout', op: 'snapshot', every: 1, ms: 0 }] as const;
  for (const probe of ['off', 'on'] as const) {
    const { trace } = await traceOf({ probe, inject, scenarios: ['takeover.cycle'] });
    assert.equal(trace.footer.timeouts, 5);
    assert.equal(trace.footer.errors, 0);
    assert.equal(trace.footer.effects.observed, 5);
  }
});
