import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { countingDriver, crashServer } from './fixtures/gesture-crash.js';
import { mkdtempSync } from './fixtures/temp.js';

const child = fileURLToPath(new URL('./fixtures/gesture-crash.js', import.meta.url));
const lines = (file: string) => readFileSync(file, 'utf8').split('\n').filter(Boolean).length;

/** Read and write, so a database a killed process left recovers its log first. Only while no store holds it. */
function rows(path: string, sql: string) {
  const db = new DatabaseSync(path);
  try {
    return db.prepare(sql).all().map(row => ({ ...row }));
  } finally {
    db.close();
  }
}

/** Starts the child, waits until its gesture left the page, then kills it with no chance to write anything else. */
async function killAfterGesture(path: string, effects: string): Promise<void> {
  const run = spawn(process.execPath, [child, path, effects], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise<void>(resolve => run.once('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the child never sent its gesture')), 20_000);
    run.stdout.on('data', (chunk: Buffer) => {
      if (!chunk.toString().includes('sent')) return;
      clearTimeout(timer);
      resolve();
    });
    run.once('exit', code => reject(new Error(`the child stopped first (${code})`)));
  });
  run.kill('SIGKILL');
  await exited;
}

test('a server killed after a gesture left: on restart its receipt is unknown, the effect counts once, and nothing is sent again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-gesture-crash-'));
  const path = join(dir, 'mino.sqlite');
  const effects = join(dir, 'effects.txt');
  writeFileSync(effects, '');
  await killAfterGesture(path, effects);
  assert.equal(lines(effects), 1, 'the page counted one click');
  assert.deepEqual(rows(path, `SELECT state FROM gesture_receipts`), [{ state: 'sent' }], 'the receipt was written before the gesture left');

  const [work] = rows(path, `SELECT work_id AS id FROM gesture_receipts`) as { id: string }[];
  const server = crashServer(path, countingDriver(effects));
  try {
    server.store.recoverInterrupted();
    const retried = server.store.dispatch({ type: 'work.retry', requestId: randomUUID(), workId: work!.id }, { activeWorkIds: [], entry: 'pc' });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    const { call } = await server.turn('s1');
    const again = await call('browser_session_click', { sessionId: 's1', intent: 'envoyer le formulaire de test', selector: '#envoyer' });
    assert.equal(again.success, false, 'the retried work cannot click again in that session');
    assert.match(again.text, /^Geste refusé : un geste précédent de ce travail dans « s1 » n’a pas de réponse fiable\./);
    assert.equal(lines(effects), 1, 'no new gesture after the restart');
  } finally {
    await server.actions.close();
    server.store.close();
    await server.registry.closeAll();
  }
  assert.deepEqual(rows(path, `SELECT g.surface, g.action, g.state, g.reason, a.capability AS act, a.state AS actState
    FROM gesture_receipts g JOIN reservations a ON a.id = g.reservation_id`), [
    { surface: 'browser', action: 'click', state: 'unknown', reason: 'restart', act: 'browser.act', actState: 'unknown' },
  ], 'a departure without an end became unknown at restart, and keeps its debit');
});

test('a receipt stays while its work lives, and goes only with its Bot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-gesture-purge-'));
  const path = join(dir, 'mino.sqlite');
  const effects = join(dir, 'effects.txt');
  writeFileSync(effects, '');
  const server = crashServer(path, countingDriver(effects));
  try {
    server.store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Clique', attachments: [] }, { activeWorkIds: [], entry: 'pc' });
    const { claim, call } = await server.turn('s1');
    const reply = await call('browser_session_click', { sessionId: 's1', intent: 'envoyer le formulaire de test', selector: '#envoyer' });
    assert.equal(reply.success, true, reply.text);
    const cancelled = server.store.dispatch({ type: 'work.cancel', requestId: randomUUID(), workId: claim.workId }, { activeWorkIds: [] });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    const bot = server.store.view().bots.find(found => found.id === 'nova')!;
    const erased = server.store.dispatch({ type: 'bot.delete', requestId: randomUUID(), botId: 'nova', confirmName: bot.name, expected: bot.deletion }, { activeWorkIds: [] });
    assert.equal(erased.ok, true, JSON.stringify(erased));
  } finally {
    await server.actions.close();
    server.store.close();
    await server.registry.closeAll();
  }
  assert.deepEqual(rows(path, 'SELECT id FROM gesture_receipts'), [], 'erasing the Bot erased its receipt');
  assert.equal(lines(effects), 1);
});

test('SQLite refuses to delete a receipt outside an erasure, or to move it back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-gesture-kept-'));
  const path = join(dir, 'mino.sqlite');
  const effects = join(dir, 'effects.txt');
  writeFileSync(effects, '');
  const server = crashServer(path, countingDriver(effects));
  try {
    server.store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Clique', attachments: [] }, { activeWorkIds: [], entry: 'pc' });
    const { call } = await server.turn('s1');
    assert.equal((await call('browser_session_click', { sessionId: 's1', intent: 'envoyer le formulaire de test', selector: '#envoyer' })).success, true);
  } finally {
    await server.actions.close();
    server.store.close();
    await server.registry.closeAll();
  }
  assert.throws(() => rows(path, 'DELETE FROM gesture_receipts RETURNING id'), /erased only with its conversation/);
  assert.throws(() => rows(path, `UPDATE gesture_receipts SET state = 'sent', ended_at = NULL RETURNING id`), /only moves forward/);
  assert.throws(() => rows(path, `UPDATE gesture_receipts SET reason = 'https://example.com' RETURNING id`), /CHECK constraint failed|only moves forward/);
  assert.deepEqual(rows(path, 'SELECT state, reason FROM gesture_receipts'), [{ state: 'unverified', reason: 'no_change' }]);
});

test('a desktop receipt needs no browser read, while a browser receipt cannot leave without its read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mino-gesture-surface-'));
  const path = join(dir, 'mino.sqlite');
  const server = crashServer(path, countingDriver(join(dir, 'effects.txt')));
  let lost = '';
  try {
    server.store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Clique', attachments: [] }, { activeWorkIds: [], entry: 'pc' });
    const claim = server.store.claimNextJob()!;
    const permit = () => {
      const reserved = server.store.admission.reserve({
        capability: 'browser.act', source: { kind: 'human', id: claim.workId }, target: { kind: 'service', id: `geste_${randomUUID()}`, revision: 'r1' },
      });
      assert.ok(reserved.ok, JSON.stringify(reserved));
      return reserved.reservationId;
    };
    const ticket = { approvalId: 'ok_1', botId: claim.botId, threadId: claim.chatThreadId, workId: claim.workId, attemptId: claim.attemptId, action: 'click' };
    const desktop = server.store.gestures.depart({ ...ticket, surface: 'desktop', readId: null, reservationId: permit(), sessionId: 'gnome', instance: 'portail_1' });
    assert.ok(desktop.ok, JSON.stringify(desktop));
    assert.equal(server.store.gestures.end(desktop.receiptId, 'observed', 'screen_changed'), 'observed');
    lost = permit();
    assert.throws(() => server.store.gestures.depart({ ...ticket, surface: 'browser', readId: null as unknown as string, reservationId: lost, sessionId: 's1', instance: 'i1' }),
      /CHECK constraint failed/);
  } finally {
    await server.actions.close();
    server.store.close();
    await server.registry.closeAll();
  }
  assert.deepEqual(rows(path, `SELECT state FROM reservations WHERE id = '${lost}'`), [{ state: 'reserved' }], 'the refused receipt let nothing depart');
  assert.deepEqual(rows(path, 'SELECT surface, read_id AS read, session_id AS session, instance, state FROM gesture_receipts'), [
    { surface: 'desktop', read: null, session: 'gnome', instance: 'portail_1', state: 'observed' },
  ]);
});
