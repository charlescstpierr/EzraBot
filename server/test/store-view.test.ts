import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
