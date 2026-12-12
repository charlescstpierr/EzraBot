import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import { createPolledDelivery, verifyDelivery, type VerifiedDelivery } from '../src/event-ingress.js';
import { POLL_FLOOR_MS, runEventPoller, type PollEvent, type PollSource } from '../src/event-poll.js';
import { RECEIPT_KEEP_DAYS } from '../src/events.js';
import type { CommandOf, DispatchOutcome } from '../src/protocol.js';
import { openStore, type Store } from '../src/store.js';
import { UNDO_V23 } from './fixtures/undo-v23.js';
import { distinct, eventBody, signHeaders } from './fixtures/signed-event.js';
import { mkdtempSync } from './fixtures/temp.js';

// Every provider here is synthetic: a scripted pull source and a webhook signed with a test secret.

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const HOOK = 'projet-essai';
const POLL = 'lecture-locale';
const SECRET = 'whsec_synthetique_courant_0001';
const ACCOUNT = 'ca_synthetique';
const rid = () => randomUUID();
const answered: EngineOutcome = { kind: 'succeeded', reply: { reply: 'Fait.', deliverable: null }, used: { model: 'fake', effort: 'low', speed: 'standard' }, threadId: 't', turnId: 'u' } as EngineOutcome;

type Create = Omit<CommandOf<'subscription.create'>, 'type' | 'requestId'>;
const BASE: Create = { botId: 'nova', accountId: ACCOUNT, triggerId: 'ti_poll', triggerSlug: 'RSS_NEW_ITEM', text: 'Résume cet article.', fields: ['title'], perDay: 20 };

function open(path: string, polled: readonly string[] = [POLL], extra: { chatCapacity?: number } = {}): Store {
  return openStore({ path, mascots, events: { transport: HOOK, polled }, ...extra });
}
const fresh = () => join(mkdtempSync(join(tmpdir(), 'mino-poll-')), 'mino.sqlite');

function ok(outcome: DispatchOutcome) {
  assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.code}: ${outcome.message}`);
  if (!outcome.ok || outcome.result.kind !== 'subscription') throw new Error('refused');
  return outcome.result;
}
/** An active subscription on `transport`. */
function subscribe(store: Store, transport: string, fields: Partial<Create> = {}): string {
  store.tools.observeAccount({ id: ACCOUNT, toolkit: 'github', alias: 'Compte travail', status: 'ACTIVE' });
  const created = ok(store.dispatch({ type: 'subscription.create', requestId: rid(), ...BASE, ...fields }, { activeWorkIds: [], transport }));
  ok(store.dispatch({ type: 'subscription.activate', requestId: rid(), subscriptionId: created.subscriptionId, expectedRevision: created.revision }));
  return created.subscriptionId;
}
const item = (id: string, data: Record<string, unknown> = { title: `Article ${id}` }) => ({ id, triggerId: 'ti_poll', triggerSlug: 'RSS_NEW_ITEM', accountId: ACCOUNT, data });

function rows(path: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all().map(row => ({ ...row }));
  } finally {
    db.close();
  }
}
const pollWorks = (path: string) => rows(path, `SELECT r.webhook_id, w.id FROM event_receipts r JOIN works w ON w.request_message_id = r.message_id WHERE r.transport = '${POLL}' ORDER BY r.webhook_id`);

/** Serves `pages` in order, records each cursor it was asked from, and stops the poller once they are all logged. */
async function poll(store: Store, pages: readonly (unknown | Error)[], options: { floorMs?: number; intervalMs?: number; maxBackoffMs?: number } = {}) {
  const asked: (string | null)[] = [];
  const logs: PollEvent[] = [];
  const controller = new AbortController();
  let wakes = 0;
  const queue = [...pages];
  const source: PollSource = {
    transport: POLL,
    async fetch(cursor) {
      asked.push(cursor);
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
  await runEventPoller({
    source, store, signal: controller.signal, wake: () => { wakes += 1; }, floorMs: options.floorMs ?? 1, intervalMs: options.intervalMs ?? 1,
    ...(options.maxBackoffMs ? { maxBackoffMs: options.maxBackoffMs } : {}),
    log: entry => { logs.push(entry); if (logs.length >= pages.length) controller.abort(); },
  });
  return { asked, logs, wakes };
}

test('v22 to v23: existing subscriptions read nothing, the cursor table is new, and the reads column only takes a canonical opt-in that moves the revision', () => {
  const path = fresh();
  let store = open(path);
  const subscriptionId = subscribe(store, HOOK);
  store.close();
  const raw = new DatabaseSync(path);
  raw.exec(`${UNDO_V23} PRAGMA user_version = 22;`);
  assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('event_subscriptions') WHERE name = 'reads'`).get()?.n, 0);
  raw.close();

  store = open(path);
  store.close();
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 28);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual({ ...db.prepare('SELECT reads, revision FROM event_subscriptions WHERE id = ?').get(subscriptionId) }, { reads: '[]', revision: 2 });
    assert.deepEqual(db.prepare('SELECT * FROM event_cursors').all(), []);
    assert.throws(() => db.prepare(`UPDATE event_subscriptions SET reads = '["web.search"]' WHERE id = ?`).run(subscriptionId), /moves forward/, 'an opt-in moves the revision');
    for (const reads of ['["mcp.read"]', '["web.search","browser.read"]', '["web.search","web.search"]', 'null']) {
      assert.throws(() => db.prepare('UPDATE event_subscriptions SET reads = ?, revision = revision + 1 WHERE id = ?').run(reads, subscriptionId), /CHECK/, reads);
    }
    db.prepare(`UPDATE event_subscriptions SET reads = '["browser.read","web.search"]', revision = revision + 1 WHERE id = ?`).run(subscriptionId);
  } finally {
    db.close();
  }
});

test('a polled page is decided and its cursor kept in one transaction; a restart asks from that cursor and a replayed page creates no second work', async () => {
  const path = fresh();
  let store = open(path);
  try {
    subscribe(store, POLL);
    const first = await poll(store, [{ items: [item('a1'), item('a2')], cursor: 'c1' }]);
    assert.deepEqual(first.asked, [null]);
    assert.deepEqual([first.logs[0]?.admitted, first.logs[0]?.advanced, first.wakes], [2, true, 1]);
    assert.equal(store.eventCursor(POLL), 'c1');
  } finally {
    store.close();
  }
  const works = pollWorks(path);
  assert.deepEqual(works.map(row => row.webhook_id), ['a1', 'a2']);

  store = open(path);
  try {
    const again = await poll(store, [{ items: [item('a2'), item('a1')], cursor: 'c2' }]);
    assert.deepEqual(again.asked, ['c1'], 'the restart asks from the committed cursor');
    assert.deepEqual([again.logs[0]?.admitted, again.wakes, store.eventCursor(POLL)], [0, 0, 'c2']);
  } finally {
    store.close();
  }
  // A crash that lost the cursor write would poll the previous cursor again: every item is a duplicate.
  const raw = new DatabaseSync(path);
  raw.prepare(`UPDATE event_cursors SET cursor = 'c1' WHERE transport = ?`).run(POLL);
  raw.close();
  store = open(path);
  try {
    const replay = await poll(store, [{ items: [item('a1', { title: 'Article a1' }), item('a2')], cursor: 'c2' }]);
    assert.deepEqual([replay.asked, replay.logs[0]?.admitted], [['c1'], 0]);
  } finally {
    store.close();
  }
  assert.deepEqual(pollWorks(path), works, 'zero duplicate work');
});

test('a page that fails halfway keeps nothing: no receipt, no work, the cursor stays', () => {
  const path = fresh();
  const store = open(path);
  try {
    subscribe(store, POLL);
    assert.equal(store.commitPolledEvents({ transport: POLL, cursor: 'c1', deliveries: [createPolledDelivery(POLL, item('b1'))!] }).advanced, true);
    const foreign = createPolledDelivery(HOOK, item('b3'));
    assert(foreign);
    assert.throws(() => store.commitPolledEvents({ transport: POLL, cursor: 'c2', deliveries: [createPolledDelivery(POLL, item('b2'))!, foreign] }));
    assert.equal(store.eventCursor(POLL), 'c1');
  } finally {
    store.close();
  }
  assert.deepEqual(pollWorks(path).map(row => row.webhook_id), ['b1']);
});

test('a full identity registry keeps the cursor, so the page is asked again after a longer wait', async () => {
  const path = fresh();
  let store = open(path);
  const subscriptionId = subscribe(store, POLL);
  store.close();
  const db = new DatabaseSync(path);
  db.exec('BEGIN');
  const insert = db.prepare(`INSERT INTO event_receipts(transport, webhook_id, subscription_id, revision, body_sha256, received_at, outcome, reason)
    VALUES (?, ?, ?, 2, 'aa', ?, 'refused', 'per_day')`);
  const recent = new Date(Date.now() - (RECEIPT_KEEP_DAYS - 1) * 86_400_000).toISOString();
  for (let i = 0; i < 10_000; i += 1) insert.run(POLL, `rempli_${i}`, subscriptionId, recent);
  db.exec('COMMIT');
  db.close();
  store = open(path);
  try {
    const full = await poll(store, [{ items: [item('neuf')], cursor: 'c1' }, { items: [item('neuf')], cursor: 'c1' }], { floorMs: 5, intervalMs: 5 });
    assert.deepEqual(full.asked, [null, null], 'the cursor did not move');
    assert.deepEqual(full.logs.map(entry => [entry.advanced, entry.waitMs]), [[false, 10], [false, 20]]);
    assert.equal(store.eventCursor(POLL), null);
  } finally {
    store.close();
  }
});

test('a webhook and a pull transport coexist: both requests hold and run; without the pull transport its request is source_moved', async () => {
  const path = fresh();
  let store = open(path, [POLL], { chatCapacity: 2 });
  let polledWork = '';
  try {
    subscribe(store, HOOK, { triggerId: 'ti_hook', triggerSlug: 'GITHUB_ISSUE_ADDED_EVENT' });
    subscribe(store, POLL, { botId: 'atlas' });
    const { id, body } = eventBody(store.tools.ownerId, { triggerId: 'ti_hook' });
    const verified = verifyDelivery(body, distinct(signHeaders(SECRET, id, body)), { transport: HOOK, secrets: [Buffer.from(SECRET)] }, Date.now(), store.tools.ownerId);
    assert(verified.kind === 'verified');
    const hooked = store.receiveEvent(verified.delivery);
    assert(hooked.status === 'new' && hooked.outcome === 'admitted');
    const polled = store.commitPolledEvents({ transport: POLL, cursor: 'c1', deliveries: [createPolledDelivery(POLL, item('p1'))!] }).outcomes[0];
    assert(polled?.status === 'new' && polled.outcome === 'admitted' && polled.workId);
    polledWork = polled.workId;
    for (let n = 0; n < 2; n += 1) {
      const claim = store.claimNext('chat');
      assert(claim, 'both event works are claimed');
      assert.equal(store.depart(claim).ok, true, 'no source_moved');
      store.finishJob(claim, answered);
    }
    assert.deepEqual(store.view().works.filter(work => work.id === hooked.workId || work.id === polledWork).map(work => work.state).sort(), ['done', 'done']);
    const pending = store.commitPolledEvents({ transport: POLL, cursor: 'c2', deliveries: [createPolledDelivery(POLL, item('p2'))!] }).outcomes[0];
    assert(pending?.status === 'new' && pending.outcome === 'admitted' && pending.workId);
    polledWork = pending.workId;
  } finally {
    store.close();
  }
  store = open(path, []);
  try {
    assert.equal(store.claimNext('chat'), null);
    assert.equal(store.view().works.find(work => work.id === polledWork)?.state, 'cancelled', 'a transport the server no longer receives moves its source');
  } finally {
    store.close();
  }
});

test('the poller keeps a 60 s floor, doubles its wait after failures up to a ceiling, and stops on abort, even mid-fetch', async () => {
  const store = open(fresh());
  try {
    const floored = await poll(store, [{ items: [], cursor: 'c1' }], { floorMs: POLL_FLOOR_MS, intervalMs: 5 });
    assert.equal(floored.logs[0]?.waitMs, POLL_FLOOR_MS);
    const failing = await poll(store, [new Error('réseau'), { items: 'x', cursor: 'c2' }, new Error('réseau')], { floorMs: 10, intervalMs: 10, maxBackoffMs: 30 });
    assert.deepEqual(failing.logs.map(entry => [entry.ok, entry.waitMs]), [[false, 20], [false, 30], [false, 30]]);
    const recovered = await poll(store, [new Error('réseau'), { items: [{ id: 'mal forme' }], cursor: 'c3' }], { floorMs: 10, intervalMs: 10 });
    assert.deepEqual(recovered.logs.map(entry => [entry.ok, entry.malformed ?? null, entry.waitMs]), [[false, null, 20], [true, 1, 10]], 'a malformed item is skipped and the cursor moves');
    assert.equal(store.eventCursor(POLL), 'c3');

    const controller = new AbortController();
    const source: PollSource = { transport: POLL, fetch: (_cursor, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('coupé')))) };
    const running = runEventPoller({ source, store, signal: controller.signal, wake: () => {}, floorMs: 1 });
    controller.abort();
    await running;
    assert.equal(store.eventCursor(POLL), 'c3');
  } finally {
    store.close();
  }
});

test('a polled item becomes a verified delivery only with valid identities and size; key order does not change its digest', () => {
  const first = createPolledDelivery(POLL, item('d1', { title: 'T', url: 'https://exemple.invalid/1' }));
  const reordered = createPolledDelivery(POLL, { data: { url: 'https://exemple.invalid/1', title: 'T' }, accountId: ACCOUNT, triggerSlug: 'RSS_NEW_ITEM', triggerId: 'ti_poll', id: 'd1' });
  assert(first && reordered);
  assert.deepEqual([first.transport, first.webhookId, first.triggerId, first.triggerSlug, first.accountId], [POLL, 'd1', 'ti_poll', 'RSS_NEW_ITEM', ACCOUNT]);
  assert.equal(first.bodySha256, reordered.bodySha256);
  assert.notEqual(createPolledDelivery(POLL, item('d1', { title: 'Autre' }))?.bodySha256, first.bodySha256);
  const refused: [string, unknown][] = [
    ['Majuscules', item('d2')],
    [POLL, { ...item('d2'), extra: true }],
    [POLL, { ...item('d2'), id: 'id avec espace' }],
    [POLL, { ...item('d2'), triggerSlug: 'minuscules' }],
    [POLL, { ...item('d2'), data: [] }],
    [POLL, item('d2', { title: 'x'.repeat(300_000) })],
    [POLL, null],
  ];
  for (const [transport, value] of refused) assert.equal(createPolledDelivery(transport, value), null, JSON.stringify(value).slice(0, 80));
  const typed: VerifiedDelivery = first;
  assert.equal(typed.data.title, 'T');
});

test('abort settles the poller while a source ignores its signal, and writes no cursor', async () => {
  const path = fresh();
  const store = open(path);
  try {
    subscribe(store, POLL);
    const controller = new AbortController();
    let asked = 0;
    let late: (value: unknown) => void = () => {};
    const source: PollSource = { transport: POLL, fetch: () => { asked += 1; return new Promise(resolve => { late = resolve; }); } };
    const running = runEventPoller({ source, store, signal: controller.signal, wake: () => {}, floorMs: 1 });
    while (asked === 0) await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    const settled = await Promise.race([running.then(() => 'settled'), new Promise(resolve => setTimeout(() => resolve('stuck'), 1_000))]);
    assert.equal(settled, 'settled');
    late({ cursor: 'tard', items: [item('a')] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(store.eventCursor(POLL), null);
  } finally {
    store.close();
  }
  assert.deepEqual(rows(path, `SELECT COUNT(*) AS n FROM event_receipts WHERE transport = '${POLL}'`), [{ n: 0 }]);
});

test('a source that aborts inside fetch and rejects later leaves no unhandled rejection and writes no cursor', async () => {
  const store = open(fresh());
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    subscribe(store, POLL);
    const controller = new AbortController();
    const source: PollSource = { transport: POLL, fetch: () => { controller.abort(); return new Promise((_resolve, reject) => setTimeout(() => reject(new Error('tard')), 5)); } };
    await runEventPoller({ source, store, signal: controller.signal, wake: () => {}, floorMs: 1 });
    await new Promise(resolve => setTimeout(resolve, 20));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    assert.equal(store.eventCursor(POLL), null);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    store.close();
  }
});
