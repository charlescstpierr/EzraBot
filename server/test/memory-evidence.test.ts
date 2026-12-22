import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startMemory } from './fixtures/memory-app.js';

const LATE_MS = 2200;

for (const method of ['initialize', 'thread/start', 'turn/start']) {
  test(`a fake engine that answers ${method} late delays a memory test and changes none of its proofs`, async () => {
    const app = await startMemory({ honcho: null, lateCall: `${method}:${LATE_MS}` });
    try {
      const sentAt = Date.now();
      const { work } = await app.ask('Demande envoyée à un moteur lent.');
      assert(Date.now() - sentAt >= LATE_MS, 'the call was really late');
      assert.equal(work.state, 'done', work.attempt?.error ?? '');
      assert.match(app.turn().input, /Demande envoyée à un moteur lent\./);
    } finally {
      await app.stop();
    }
  });
}

test('a request that ends without an answer fails the test that asked it, with the error of the engine', async () => {
  const app = await startMemory({ honcho: null, scenario: 'reject-turn' });
  try {
    const failure = await app.ask('Demande refusée par le moteur.').then(() => null, (error: unknown) => error);
    const [work] = (await app.view()).works;
    assert.equal(work?.state, 'failed');
    assert(work.attempt?.error);
    assert(failure instanceof Error, 'the failed work is not returned as an answer');
    assert(failure.message.includes(work.attempt.error), failure.message);
  } finally {
    await app.stop();
  }
});
