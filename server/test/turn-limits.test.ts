import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { turnClock } from '../src/turn-limits.js';

const after = (ms: number) => new Promise(done => setTimeout(done, ms));

test('the clock of a turn ends at its own limit plus the time spent waiting for the person, and a stopped clock never rings', async () => {
  const startedAt = performance.now();
  let waitingSince: number | null = null;
  let waited = 0;
  const limits = { rounds: 1, ms: 150, waitedMs: () => waited + (waitingSince === null ? 0 : performance.now() - waitingSince) };
  let rang = 0;
  turnClock(1, limits, () => { rang = performance.now() - startedAt; });
  let stopped = true;
  turnClock(20, undefined, () => { stopped = false; })();
  turnClock(20, { ...limits, ms: 20, waitedMs: () => 0 }, () => { stopped = false; })();
  await after(50);
  waitingSince = performance.now();
  await after(400);
  assert.equal(rang, 0, 'the person still answers: 150 ms are long gone');
  waited = performance.now() - waitingSince;
  waitingSince = null;
  await after(400);
  assert.ok(rang >= 150 + waited, `rang after ${rang} ms, ${waited} of them for the person`);
  assert.equal(stopped, true);
});
