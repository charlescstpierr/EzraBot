import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRestartPolicy, DEFAULT_DELAYS_MS, HEALTHY_WINDOW_MS } from '../src/restart-policy';

test('crashes back to back restart after 1, 3 and 10 seconds, then give up', () => {
  const policy = createRestartPolicy();
  assert.deepEqual(DEFAULT_DELAYS_MS, [1_000, 3_000, 10_000]);
  let now = 0;
  policy.recordReady(now);
  assert.deepEqual(policy.nextRestart(now += 5_000), { action: 'restart', attempt: 1, delayMs: 1_000 });
  policy.recordReady(now += 1_000);
  assert.deepEqual(policy.nextRestart(now += 2_000), { action: 'restart', attempt: 2, delayMs: 3_000 });
  assert.deepEqual(policy.nextRestart(now += 3_000), { action: 'restart', attempt: 3, delayMs: 10_000 }, 'a failed start counts as a crash');
  assert.deepEqual(policy.nextRestart(now += 10_000), { action: 'give_up', attempts: 3 });
  assert.deepEqual(policy.nextRestart(now += 1), { action: 'give_up', attempts: 3 });
});

test('a server that stayed up for the healthy window starts the count again', () => {
  const policy = createRestartPolicy();
  policy.nextRestart(0);
  policy.nextRestart(0);
  policy.recordReady(1_000);
  assert.deepEqual(policy.nextRestart(1_000 + HEALTHY_WINDOW_MS - 1), { action: 'restart', attempt: 3, delayMs: 10_000 });
  policy.recordReady(20_000);
  assert.deepEqual(policy.nextRestart(20_000 + HEALTHY_WINDOW_MS), { action: 'restart', attempt: 1, delayMs: 1_000 });
});

test('a manual retry resets the count, and custom delays bound the attempts', () => {
  const policy = createRestartPolicy([5], 100);
  assert.deepEqual(policy.nextRestart(0), { action: 'restart', attempt: 1, delayMs: 5 });
  assert.deepEqual(policy.nextRestart(1), { action: 'give_up', attempts: 1 });
  policy.reset();
  assert.deepEqual(policy.nextRestart(2), { action: 'restart', attempt: 1, delayMs: 5 });
});
