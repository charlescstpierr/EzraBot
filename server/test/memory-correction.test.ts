import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { startFakeHoncho } from './fixtures/fake-honcho.js';
import { startMemory } from './fixtures/memory-app.js';

// A preference proposed under a request of the person is written only while that request is still a source of the project.

type App = Awaited<ReturnType<typeof startMemory>>;
const LABEL = 'Projet synthétique';
const PREFERENCE = 'Pour les comparaisons, présente un tableau.';

async function asked(app: App, text: string, botId = 'nova'): Promise<string> {
  const response = await app.post('/api/commands', { type: 'message.send', requestId: randomUUID(), botId, text, attachments: [] });
  const body = (await response.json()) as { result: { messageId: string } };
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.result.messageId;
}

async function withApp(run: (app: App) => Promise<void>) {
  const honcho = await startFakeHoncho();
  const app = await startMemory({ honcho });
  try {
    await run(app);
  } finally {
    await app.stop();
    await honcho.close();
  }
}

test('a proposed declaration is written once, replays its first receipt, and the next turn recalls it', () => withApp(async app => {
  await app.enable();
  const messageId = await asked(app, PREFERENCE);
  const command = { type: 'memory.declare', requestId: randomUUID(), botId: 'nova', text: PREFERENCE, sourceMessageId: messageId };
  const [first, second] = await Promise.all([app.post('/api/memory/commands', command), app.post('/api/memory/commands', command)]);
  assert.deepEqual([first.status, second.status], [200, 200], 'a double click sends the same request twice');
  const replays = await Promise.all([first.json(), second.json()]) as { replayed: boolean }[];
  assert.deepEqual(replays.map(r => r.replayed).sort(), [false, true]);
  await app.synced();
  const declarations = app.scopeOf(await app.view()).declarations;
  assert.deepEqual(declarations.map(d => [d.text, d.revision]), [[PREFERENCE, 1]], 'one declaration only');

  const changed = await app.memory({ ...command, text: 'Un autre texte.' });
  assert.deepEqual([changed.status, changed.body.code], [409, 'request_conflict'], 'the same identity never writes another text');

  await app.ask('Compare deux trains de nuit synthétiques.');
  assert.match(app.turn().input, /Pour les comparaisons, présente un tableau\./, 'the confirmed preference is recalled by the next turn');
}));

test('a replacement shows its base: a concurrent correction makes the stale one write nothing', () => withApp(async app => {
  await app.enable();
  await app.accepted({ type: 'memory.declare', text: 'Préfère les réponses longues.' });
  const messageId = await asked(app, 'Non, je préfère les réponses courtes.');
  const [declared] = app.scopeOf(await app.view()).declarations;
  assert(declared);
  const replace = { type: 'memory.correct', declarationId: declared.declarationId, baseRevision: declared.revision, sourceMessageId: messageId };
  await app.accepted({ ...replace, text: 'Je préfère les réponses courtes.' });
  const stale = await app.memory({ ...replace, text: 'Je préfère les réponses en trois points.' });
  assert.deepEqual([stale.status, stale.body.code], [409, 'stale_base']);
  assert.deepEqual(app.scopeOf(await app.view()).declarations.map(d => [d.text, d.revision]), [['Je préfère les réponses courtes.', 2]]);
}));

test('another character’s request, an excluded request, a forget and a new empty workspace write nothing', () => withApp(async app => {
  await app.enable();
  await app.enable('atlas', 'Projet Atlas');
  const own = await asked(app, PREFERENCE);
  const other = await asked(app, 'Je préfère les listes à puces.', 'atlas');
  const declare = (sourceMessageId: string, botId = 'nova') => app.memory({ type: 'memory.declare', botId, text: PREFERENCE, sourceMessageId });
  const refused = async (sourceMessageId: string, code: string, botId = 'nova') => {
    const sent = await declare(sourceMessageId, botId);
    assert.deepEqual([sent.status, sent.body.code], [409, code]);
  };
  await refused(other, 'stale_base');
  await refused(own, 'stale_base', 'atlas');

  const excluded = await asked(app, 'Je préfère les réponses détaillées.');
  await app.accepted({ type: 'memory.exclude', target: { kind: 'message', messageId: excluded } });
  await refused(excluded, 'stale_base');

  await app.accepted({ type: 'memory.forget', confirmLabel: LABEL });
  await refused(own, 'invalid_transition');
  await app.until(v => app.scopeOf(v).state === 'withdrawal_unverified', 'the withdrawal requests ended');
  await app.accepted({ type: 'memory.reset', confirmLabel: LABEL, acknowledged: true });
  await app.until(v => app.scopeOf(v).state === 'active', 'the new workspace is confirmed');
  await refused(own, 'stale_base');

  const view = await app.view();
  assert.deepEqual(app.scopeOf(view).declarations, [], 'nothing older reaches the new workspace');
  assert.deepEqual(app.scopeOf(view, 'atlas').declarations, [], 'the other character received nothing');
  assert.deepEqual(view.bots.find(b => b.id === 'nova')?.memories, [], 'a Honcho proposal never falls back to local memory');
}));
