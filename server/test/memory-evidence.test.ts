import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { startMemory } from './fixtures/memory-app.js';

const LATE_MS = 2200;

for (const method of ['initialize', 'thread/start', 'turn/start']) {
  test(`a fake engine that answers ${method} late delays a memory test and changes none of its proofs`, async () => {
    const app = await startMemory({ honcho: null, scenario: `late-reply:${method}:${LATE_MS}` });
    try {
      const sentAt = performance.now();
      const { work } = await app.ask('Demande envoyée à un moteur lent.');
      assert(performance.now() - sentAt >= LATE_MS, 'the call was really late');
      assert.equal(work.state, 'done', work.attempt?.error ?? '');
      assert.match(app.turn(work.id).input, /Demande envoyée à un moteur lent\./);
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
    assert.throws(() => app.turn(work.id), /no confirmed turn/);
  } finally {
    await app.stop();
  }
});

test('a proof is read for one turn only: a turn that never reached the engine has none, even after another turn left its own', async () => {
  const app = await startMemory({ honcho: null });
  /** A request whose engine thread opened, and whose turn never left. */
  const lost = (text: string): string => {
    const { workId } = app.send(text);
    const claim = app.store.claimNext('chat');
    assert(claim);
    assert.equal(claim.workId, workId);
    app.store.bindThread(claim, `fil-${randomUUID()}`);
    return workId;
  };
  try {
    const first = lost('Demande jamais reçue.');
    assert.throws(() => app.turn(first), /received no turn/);
    assert.equal(app.store.dispatch({ type: 'work.cancel', requestId: randomUUID(), workId: first }).ok, true);

    const { work } = await app.ask('Demande bien reçue.');
    const unsent = app.send('Demande encore en attente.').workId;
    assert.throws(() => app.turn(unsent), /opened no engine thread/);
    assert.equal(app.store.dispatch({ type: 'work.cancel', requestId: randomUUID(), workId: unsent }).ok, true);
    const second = lost('Demande perdue après la première.');
    assert.throws(() => app.turn(second), /belongs to another attempt/);
    assert.match(app.turn(work.id).input, /Demande bien reçue\./, 'the trace still proves its own turn');
    const proof = join(app.dir, 'turn.json');
    const recorded = JSON.parse(readFileSync(proof, 'utf8'));
    writeFileSync(proof, JSON.stringify({ ...recorded, turnId: 'another-turn-on-the-same-thread' }));
    assert.throws(() => app.turn(work.id), /another turn/);
  } finally {
    await app.stop();
  }
});

test('a memory check sees the instructions and all text fragments, and refuses an incomplete sample', async () => {
  const app = await startMemory({ honcho: null });
  try {
    const { work } = await app.ask('Demande de contrôle.');
    const file = join(app.dir, 'turn.json');
    const sample = JSON.parse(readFileSync(file, 'utf8'));
    const thread = { ...sample.thread, baseInstructions: 'Consigne' };
    const turn = { ...sample.turn, input: ['Question', 'Suite'].map(text => ({ type: 'text', text })) };
    writeFileSync(file, JSON.stringify({ ...sample, thread, turn }));
    assert.equal(app.turn(work.id).prompt, 'Consigne\nQuestion\nSuite');
    writeFileSync(file, JSON.stringify({ ...sample, thread: { ...thread, baseInstructions: ' ' } }));
    assert.throws(() => app.turn(work.id), /empty base instructions/);
    for (const input of [[], [{ type: 'text', text: ' ' }], [{ type: 'unexpected', text: 'Partie inconnue' }]]) {
      writeFileSync(file, JSON.stringify({ ...sample, turn: { ...sample.turn, input } }));
      assert.throws(() => app.turn(work.id), /empty input/);
    }
  } finally {
    await app.stop();
  }
});
