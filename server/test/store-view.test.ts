import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { engineFailure, loadMascots, type EngineOutcome } from '../src/domain.js';
import { openStore } from '../src/store.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const tempPath = () => join(mkdtempSync(join(tmpdir(), 'mino-view-')), 'mino.sqlite');

test('the space id read at startup is the one of the view, and it stays the same after a restart', () => {
  const path = tempPath();
  let store = openStore({ path, mascots });
  const spaceId = store.spaceId;
  assert.equal(store.view().spaceId, spaceId);
  assert.equal(store.erasurePending(), false);
  assert.equal(store.view().erasure, 'complete');
  store.close();
  store = openStore({ path, mascots });
  const other = openStore({ path: ':memory:', mascots });
  try {
    assert.equal(store.spaceId, spaceId);
    assert.notEqual(other.spaceId, spaceId, 'another database has another space');
  } finally {
    store.close();
    other.close();
  }
});

test('the last fact of each work is its newest successful reply or its newest version, and nothing before either', () => {
  const clock = { at: Date.parse('2026-12-01T09:00:00.000Z') };
  const store = openStore({ path: tempPath(), mascots, now: () => new Date(clock.at).toISOString() });
  const later = () => { clock.at += 60_000; return new Date(clock.at).toISOString(); };
  const send = (botId: string, text: string) => {
    const outcome = store.dispatch({ type: 'message.send', requestId: randomUUID(), botId, text, attachments: [] });
    assert(outcome.ok && outcome.result.kind === 'message');
    return outcome.result.workId;
  };
  const finish = (outcome: EngineOutcome) => {
    const claim = store.claimNextJob();
    assert(claim);
    store.finishJob(claim, outcome);
  };
  const reply = (text: string, deliverable: { title: string; body: string } | null = null): EngineOutcome => ({
    kind: 'succeeded', reply: { reply: text, deliverable }, used: { model: 'gpt-test', effort: 'low', speed: 'standard' }, threadId: 't', turnId: 'u',
  });
  const work = (id: string) => {
    const found = store.view().works.find(w => w.id === id);
    assert(found);
    return found;
  };
  const replyOf = (id: string) => store.view().messages.filter(m => m.workId === id && m.role === 'assistant').at(-1);
  try {
    const chat = send('mino', 'Bonjour');
    const failed = send('nova', 'Échoue');
    const document = send('atlas', 'Rédige une note');
    later();
    finish(reply('Salut'));
    const chatReply = replyOf(chat);
    assert.deepEqual(work(chat).lastFact, { kind: 'reply', id: chatReply?.id, at: chatReply?.createdAt });

    later();
    finish(engineFailure('turn_failed'));
    assert.deepEqual(work(failed).lastFact, { kind: 'none' });
    assert.equal(work(failed).next.kind, 'retry');

    later();
    finish(reply('Voici la note.', { title: 'Note', body: 'Corps v1' }));
    const v1 = work(document).versions[0];
    assert(v1);
    assert.deepEqual(work(document).lastFact, { kind: 'version', id: v1.id, n: 1, at: v1.createdAt }, 'a version written with its reply wins');

    const edited = later();
    assert(store.dispatch({ type: 'version.edit', requestId: randomUUID(), workId: document, baseVersionId: v1.id, title: 'Note', body: 'Corps v2' }).ok);
    assert.deepEqual(work(document).lastFact, { kind: 'version', id: work(document).versions[1]?.id, n: 2, at: edited });

    later();
    assert(store.dispatch({ type: 'work.retry', requestId: randomUUID(), workId: failed }).ok);
    assert.deepEqual(work(failed).lastFact, { kind: 'none' }, 'a retry waiting for its call has no fact yet');
    assert.equal(work(failed).next.kind, 'wait');
    later();
    finish(reply('Cette fois oui'));
    const retried = replyOf(failed);
    assert.deepEqual(work(failed).lastFact, { kind: 'reply', id: retried?.id, at: retried?.createdAt });
    assert.equal(work(failed).next.kind, 'none');
    assert.deepEqual(work(chat).lastFact, { kind: 'reply', id: chatReply?.id, at: chatReply?.createdAt }, 'a later reply of another work changes nothing here');
  } finally {
    store.close();
  }
});

test('mentions, retry offers and deletion counts in the view follow each message, work and bot after a guest is deleted', () => {
  const store = openStore({ path: tempPath(), mascots });
  const send = (botId: string, text: string, mentions: { botId: string; tag: string }[] = []) => {
    const spans = mentions.map(({ botId: id, tag }) => ({ botId: id, start: text.indexOf(tag), end: text.indexOf(tag) + tag.length }));
    const outcome = store.dispatch({ type: 'message.send', requestId: randomUUID(), botId, text, attachments: [], ...(spans.length ? { mentions: spans } : {}) });
    assert(outcome.ok && outcome.result.kind === 'message');
    return outcome.result;
  };
  const fail = () => {
    const claim = store.claimNextJob();
    assert(claim);
    store.finishJob(claim, engineFailure('turn_failed'));
  };
  try {
    const both = send('mino', '@Nova et @Atlas, lisez ceci', [{ botId: 'nova', tag: '@Nova' }, { botId: 'atlas', tag: '@Atlas' }]);
    const plain = send('mino', 'Sans mention');
    const one = send('atlas', 'Pour @Nova seulement', [{ botId: 'nova', tag: '@Nova' }]);
    for (let i = 0; i < 4; i += 1) fail();
    const before = store.view();
    const mentionsOf = (view: typeof before, id: string) => view.messages.find(m => m.id === id)?.mentions;
    assert.deepEqual(mentionsOf(before, both.messageId), [{ botId: 'nova', start: 0, end: 5 }, { botId: 'atlas', start: 9, end: 15 }]);
    assert.deepEqual(mentionsOf(before, plain.messageId), []);
    assert.deepEqual(mentionsOf(before, one.messageId), [{ botId: 'nova', start: 5, end: 10 }]);
    const novaWorks = before.works.filter(w => w.botId === 'nova');
    assert.equal(novaWorks.length, 2);
    assert(before.works.every(w => w.state === 'failed' && w.next.kind === 'retry'));
    const nova = before.bots.find(b => b.id === 'nova');
    assert(nova);
    assert.equal(nova.deletion.keptMentions, 2);

    const deleted = store.dispatch({ type: 'bot.delete', requestId: randomUUID(), botId: 'nova', confirmName: nova.name, expected: nova.deletion });
    assert(deleted.ok, deleted.ok ? '' : deleted.message);
    const after = store.view();
    assert.deepEqual(mentionsOf(after, both.messageId), mentionsOf(before, both.messageId), 'a mention of a deleted guest stays on the message');
    assert.deepEqual(after.works.filter(w => w.botId === 'nova').map(w => w.next.kind), ['none', 'none'], 'a deleted guest offers no retry');
    assert.deepEqual(after.works.filter(w => w.botId !== 'nova').map(w => w.next.kind), ['retry', 'retry']);
    assert.deepEqual(after.retiredBotIds, ['nova']);
  } finally {
    store.close();
  }
});

test('each view gives its own copy of an attempt plan and usage, a new usage shows at once, and a corrupt plan fails every view', () => {
  const path = tempPath();
  let store = openStore({ path, mascots });
  const counts = (total: number) => ({ input: total, cachedInput: 0, cacheWriteInput: 0, output: 0, reasoningOutput: 0, total });
  const attemptOf = () => store.view().works[0]?.attempt;
  try {
    assert(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'mino', text: 'Bonjour', attachments: [] }).ok);
    const claim = store.claimNextJob();
    assert(claim);
    store.bindThread(claim, 'thread-a');
    store.bindTurn(claim, 'turn-a');
    store.observeUsage({ threadId: 'thread-a', turnId: 'turn-a', usage: { last: counts(100), total: counts(100), modelContextWindow: 1000 } });
    const first = attemptOf();
    assert(first?.plan && first.usage);
    assert.equal(first.usage.total.total, 100);
    const stored = first.plan.contextSize;
    first.plan.contextSize = stored === 'long' ? 'short' : 'long';
    first.usage.total.total = -1;
    const second = attemptOf();
    assert.equal(second?.plan?.contextSize, stored, 'changing one view leaves the next one as stored');
    assert.equal(second?.usage?.total.total, 100);

    store.observeUsage({ threadId: 'thread-a', turnId: 'turn-a', usage: { last: counts(200), total: counts(300), modelContextWindow: 1000 } });
    assert.deepEqual([attemptOf()?.usage?.total.total, attemptOf()?.usage?.last.total], [300, 200]);
    store.finishJob(claim, { kind: 'succeeded', reply: { reply: 'Salut', deliverable: null }, used: { model: 'gpt-test', effort: 'low', speed: 'standard' }, threadId: 'thread-a', turnId: 'turn-a' });
    const plan = attemptOf()?.plan;
    store.close();

    const db = new DatabaseSync(path);
    db.prepare('UPDATE attempts SET context_plan = ?').run(JSON.stringify({ ...plan, policyVersion: 'altéré' }));
    db.close();
    store = openStore({ path, mascots });
    assert.throws(() => store.view());
    assert.throws(() => store.view(), 'a refused text is never kept as valid');
  } finally {
    store.close();
  }
});

test('a failing view does not retain stale attempt JSON across repeated failures and recovers once repaired', () => {
  const path = tempPath();
  let store = openStore({ path, mascots });
  const counts = (total: number) => ({ input: total, cachedInput: 0, cacheWriteInput: 0, output: 0, reasoningOutput: 0, total });
  try {
    assert(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'mino', text: 'Un', attachments: [] }).ok);
    const firstClaim = store.claimNextJob();
    assert(firstClaim);
    store.bindThread(firstClaim, 'thread-1');
    store.bindTurn(firstClaim, 'turn-1');
    store.observeUsage({ threadId: 'thread-1', turnId: 'turn-1', usage: { last: counts(10), total: counts(10), modelContextWindow: 1000 } });
    store.finishJob(firstClaim, { kind: 'succeeded', reply: { reply: 'OK', deliverable: null }, used: { model: 'gpt-test', effort: 'low', speed: 'standard' }, threadId: 'thread-1', turnId: 'turn-1' });

    assert(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Deux', attachments: [] }).ok);
    const secondClaim = store.claimNextJob();
    assert(secondClaim);
    const validPlan = store.view().works.find(w => w.id === secondClaim.workId)?.attempt?.plan;
    assert(validPlan);
    store.close();

    const db = new DatabaseSync(path);
    db.prepare('UPDATE attempts SET context_plan = ? WHERE work_id = ?').run(JSON.stringify({ ...validPlan, policyVersion: 'altéré' }), secondClaim.workId);
    db.close();

    store = openStore({ path, mascots });
    for (let i = 1; i <= 25; i += 1) {
      store.observeUsage({ threadId: 'thread-1', turnId: 'turn-1', usage: { last: counts(i), total: counts(i * 10), modelContextWindow: 1000 } });
      assert.throws(() => store.view());
    }
    store.close();

    const repair = new DatabaseSync(path);
    repair.prepare('UPDATE attempts SET context_plan = ? WHERE work_id = ?').run(JSON.stringify(validPlan), secondClaim.workId);
    repair.close();

    store = openStore({ path, mascots });
    const recovered = store.view();
    const firstWork = recovered.works.find(w => w.id === firstClaim.workId);
    assert.equal(firstWork?.attempt?.usage?.total.total, 250);
  } finally {
    store.close();
  }
});

test('a command moves the revision once and tells views after its commit; a refusal or a replay moves nothing; the disk keeps the last one', () => {
  const path = tempPath();
  let store = openStore({ path, mascots });
  const seen: { rev: number; viewRev: number; memories: number }[] = [];
  const memoriesOf = () => store.view().bots.find(b => b.id === 'mino')?.memories.length ?? -1;
  store.onChange(() => seen.push({ rev: store.rev, viewRev: store.view().rev, memories: memoriesOf() }));
  const remember = (requestId: string, botId = 'mino') => store.dispatch({ type: 'memory.create', requestId, botId, text: 'Préfère les résumés courts.' });
  try {
    const start = store.rev;
    const first = randomUUID();
    assert(remember(first).ok);
    assert(remember(randomUUID()).ok);
    assert.deepEqual(seen, [{ rev: start + 1, viewRev: start + 1, memories: 1 }, { rev: start + 2, viewRev: start + 2, memories: 2 }]);

    const replay = remember(first);
    assert(replay.ok && replay.replayed);
    assert.equal(remember(randomUUID(), 'personne').ok, false);
    assert.equal(store.rev, start + 2, 'a replay and a refusal leave the revision');
    assert.equal(seen.length, 2);
    store.close();

    const db = new DatabaseSync(path, { readOnly: true });
    const stored = db.prepare(`SELECT value FROM meta WHERE key = 'view_revision'`).get();
    db.close();
    assert.equal(Number(stored?.value), start + 2, 'the disk holds the revision of the last committed command');
    store = openStore({ path, mascots });
    assert.equal(store.rev, start + 3, 'a restart moves past every revision a view may have seen');
  } finally {
    store.close();
  }
});
