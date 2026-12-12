import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRestartPolicy, DEFAULT_DELAYS_MS } from '../src/restart-policy';

test('crashes back to back restart after 1, 3 and 10 seconds, then give up', () => {
  const policy = createRestartPolicy();
  assert.deepEqual(DEFAULT_DELAYS_MS, [1_000, 3_000, 10_000]);
  let now = 0;
  assert.deepEqual(policy.nextRestart(now += 5_000), { action: 'restart', attempt: 1, delayMs: 1_000 });
  assert.deepEqual(policy.nextRestart(now += 3_000), { action: 'restart', attempt: 2, delayMs: 3_000 });
  assert.deepEqual(policy.nextRestart(now += 3_000), { action: 'restart', attempt: 3, delayMs: 10_000 }, 'a failed start counts as a crash');
  assert.deepEqual(policy.nextRestart(now += 10_000), { action: 'give_up', attempts: 3 });
  assert.deepEqual(policy.nextRestart(now += 1), { action: 'give_up', attempts: 3 });
});

test('the window slides: a crash every 30 s never gives up, because the oldest one ages out', () => {
  const policy = createRestartPolicy();
  assert.deepEqual(policy.nextRestart(29_000), { action: 'restart', attempt: 1, delayMs: 1_000 });
  assert.deepEqual(policy.nextRestart(59_000), { action: 'restart', attempt: 2, delayMs: 3_000 });
  assert.deepEqual(policy.nextRestart(89_000), { action: 'restart', attempt: 2, delayMs: 3_000 }, 'the 29 s crash is 60 s old');
  assert.deepEqual(policy.nextRestart(119_000), { action: 'restart', attempt: 2, delayMs: 3_000 });
});

test('three restarts inside 60 s give up, until the oldest ones age out', () => {
  const policy = createRestartPolicy();
  policy.nextRestart(0);
  policy.nextRestart(20_000);
  assert.deepEqual(policy.nextRestart(40_000), { action: 'restart', attempt: 3, delayMs: 10_000 });
  assert.deepEqual(policy.nextRestart(50_000), { action: 'give_up', attempts: 3 });
  assert.deepEqual(policy.nextRestart(80_000), { action: 'restart', attempt: 2, delayMs: 3_000 }, 'the 0 s and 20 s restarts aged out');
});

test('a manual retry resets the count, and custom delays bound the attempts', () => {
  const policy = createRestartPolicy([5], 100);
  assert.deepEqual(policy.nextRestart(0), { action: 'restart', attempt: 1, delayMs: 5 });
  assert.deepEqual(policy.nextRestart(1), { action: 'give_up', attempts: 1 });
  policy.reset();
  assert.deepEqual(policy.nextRestart(2), { action: 'restart', attempt: 1, delayMs: 5 });
  assert.deepEqual(policy.nextRestart(102), { action: 'restart', attempt: 1, delayMs: 5 }, 'the attempt at 2 aged out of the 100 ms window');
});
