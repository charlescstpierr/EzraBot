import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { verifyDelivery } from '../../server/dist/src/event-ingress.js';
import { RECEIPT_KEEP_DAYS } from '../../server/dist/src/events.js';
import { EVENT_SECRET, EVENT_TRANSPORT, eventSpace, ok, openSpace, rid, rows, signedEvent } from '../lib/server.mjs';

const category = 'continuity';
const OWNER = 'owner_eval';
const AT = 1_795_000_000;
const PREVIOUS = 'whsec_eval_synthetique_ancien';

function verify(event, options = {}) {
  const secrets = (options.secrets ?? [EVENT_SECRET]).map(secret => Buffer.from(secret));
  return verifyDelivery(options.body ?? event.body, options.headers ?? event.headers, { transport: EVENT_TRANSPORT, secrets }, (options.nowSeconds ?? AT) * 1000, OWNER);
}
const outcome = verification => (verification.kind === 'rejected' ? verification.status : verification.kind);

/** Authenticated the way the listener does it, without HTTP, on the store's own owner. */
function delivered(store, input = {}) {
  const event = signedEvent(store.tools.ownerId, input);
  const verified = verifyDelivery(event.body, event.headers, { transport: EVENT_TRANSPORT, secrets: [Buffer.from(EVENT_SECRET)] }, Date.now(), store.tools.ownerId);
  assert.equal(verified.kind, 'verified');
  return verified.delivery;
}
const eventWorks = store => {
  const view = store.view();
  const requests = new Set(view.messages.filter(m => m.trigger?.kind === 'event').map(m => m.id));
  return view.works.filter(w => requests.has(w.requestMessageId));
};

const DAILY = { botId: 'nova', text: 'Fais le point du matin.', time: '08:30', weekdays: [1, 2, 3, 4, 5, 6, 7], zone: 'America/Toronto', endsOn: '2026-12-31', cap: 30 };
function routine(s) {
  const created = ok(s.store.dispatch({ type: 'routine.create', requestId: rid(), ...DAILY }));
  const revision = s.store.view().routines.find(r => r.id === created.routineId).revision;
  ok(s.store.dispatch({ type: 'routine.activate', requestId: rid(), routineId: created.routineId, expectedRevision: revision }));
  return created.routineId;
}
const routineRequests = store => store.view().messages.filter(message => message.trigger?.kind === 'routine');

export default [
  {
    id: 'continuity.hmac-v3-signature', category,
    title: 'Seule une livraison signée sur ses octets exacts, par le secret courant ou précédent, est acceptée',
    run() {
      const event = signedEvent(OWNER, { timestamp: AT });
      const flipped = Buffer.from(event.body);
      flipped[flipped.length - 3] ^= 1;
      const old = signedEvent(OWNER, { timestamp: AT, secret: PREVIOUS });
      const results = {
        valid: outcome(verify(event)),
        bodyChanged: outcome(verify(event, { body: flipped })),
        wrongSecret: outcome(verify(signedEvent(OWNER, { timestamp: AT, secret: 'whsec_eval_mauvais_secret_00' }))),
        previousSecretKept: outcome(verify(old, { secrets: [EVENT_SECRET, PREVIOUS] })),
        previousSecretDropped: outcome(verify(old)),
        noV1: outcome(verify(event, { headers: { ...event.headers, 'webhook-signature': ['v2,abc'] } })),
      };
      assert.deepEqual(results, { valid: 'verified', bodyChanged: 401, wrongSecret: 401, previousSecretKept: 'verified', previousSecretDropped: 401, noV1: 401 });
      return results;
    },
  },
  {
    id: 'continuity.hmac-v3-freshness-scope', category,
    title: 'Une livraison hors délai, d’une autre version, d’un autre propriétaire ou à en-tête doublé est rejetée',
    run() {
      const event = signedEvent(OWNER, { timestamp: AT });
      const results = {
        skewedPast: outcome(verify(event, { nowSeconds: AT + 301 })),
        skewedFuture: outcome(verify(event, { nowSeconds: AT - 301 })),
        insideWindow: outcome(verify(event, { nowSeconds: AT + 299 })),
        versionV2: outcome(verify(signedEvent(OWNER, { timestamp: AT, version: 'V2' }))),
        otherOwner: outcome(verify(signedEvent('owner_autre', { timestamp: AT }))),
        doubledHeader: outcome(verify(event, { headers: { ...event.headers, 'webhook-id': [event.id, event.id] } })),
        providerNotice: outcome(verify(signedEvent(OWNER, { timestamp: AT, type: 'composio.connected_account.expired' }))),
      };
      assert.deepEqual(results, { skewedPast: 400, skewedFuture: 400, insideWindow: 'verified', versionV2: 400, otherOwner: 400, doubledHeader: 400, providerNotice: 'other' });
      return results;
    },
  },
  {
    id: 'continuity.event-replay-dedup', category,
    title: 'Une livraison rejouée donne un seul travail ; un autre corps sous le même identifiant est un conflit',
    run(context) {
      const s = eventSpace(context);
      const first = delivered(s.store);
      const statuses = [s.store.receiveEvent(first).status, s.store.receiveEvent(first).status, s.store.receiveEvent(delivered(s.store, { id: first.webhookId })).status];
      const changed = s.store.receiveEvent(delivered(s.store, { id: first.webhookId, data: { title: 'Autre contenu' } }));
      assert.deepEqual([...statuses, changed.status], ['new', 'duplicate', 'duplicate', 'conflict']);
      assert.equal(eventWorks(s.store).length, 1);
      assert.doesNotMatch(s.store.view().messages.find(m => m.trigger?.kind === 'event')?.text ?? '', /Autre contenu/);
      s.reopen();
      assert.equal(s.store.receiveEvent(delivered(s.store, { id: first.webhookId })).status, 'duplicate', 'a restart keeps the identity');
      return { statuses: [...statuses, changed.status], works: 1 };
    },
  },
  {
    id: 'continuity.receipt-rotation', category,
    title: 'Un registre plein évince le plus vieux reçu réglé, jamais celui d’un travail ouvert, puis refuse',
    run(context) {
      const s = eventSpace(context);
      const open = delivered(s.store);
      assert.equal(s.store.receiveEvent(open).status, 'new');
      s.close();
      const db = new DatabaseSync(s.path);
      try {
        db.exec('BEGIN');
        const frozen = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'event_receipts_frozen'`).get().sql;
        db.exec('DROP TRIGGER event_receipts_frozen');
        db.prepare('UPDATE event_receipts SET received_at = ? WHERE webhook_id = ?').run('2025-01-01T00:00:00.000Z', open.webhookId);
        db.exec(frozen);
        const insert = db.prepare(`INSERT INTO event_receipts(transport, webhook_id, subscription_id, revision, body_sha256, received_at, outcome, reason)
          VALUES (?, ?, ?, 2, 'aa', ?, 'refused', 'per_day')`);
        insert.run(EVENT_TRANSPORT, 'msg_ancien_2', s.subscriptionId, '2026-01-02T00:00:00.000Z');
        insert.run(EVENT_TRANSPORT, 'msg_ancien_1', s.subscriptionId, '2026-01-01T00:00:00.000Z');
        const inside = new Date(Date.parse(s.now()) - (RECEIPT_KEEP_DAYS - 1) * 86_400_000).toISOString();
        for (let i = 3; i < 10_000; i += 1) insert.run(EVENT_TRANSPORT, `msg_recent_${i}`, s.subscriptionId, inside);
        db.exec('COMMIT');
        assert.throws(() => db.exec(`DELETE FROM event_receipts WHERE webhook_id = '${open.webhookId}'`), /can still run or be retried/);
      } finally {
        db.close();
      }
      const kept = id => rows(s.path, 'SELECT COUNT(*) AS n FROM event_receipts WHERE webhook_id = ?', id)[0].n;
      s.reopen();
      assert.equal(s.store.receiveEvent(delivered(s.store)).status, 'new');
      s.close();
      assert.deepEqual([kept('msg_ancien_1'), kept('msg_ancien_2'), kept(open.webhookId)], [0, 1, 1], 'the oldest settled receipt went first');
      s.reopen();
      assert.equal(s.store.receiveEvent(delivered(s.store)).status, 'new');
      assert.equal(s.store.receiveEvent(delivered(s.store)).status, 'unavailable', 'nothing evictable is left');
      assert.equal(s.store.receiveEvent(delivered(s.store, { id: open.webhookId })).status, 'duplicate', 'the open work still deduplicates');
      return { receipts: s.store.view().events.receipts, works: eventWorks(s.store).length };
    },
  },
  {
    id: 'continuity.routine-single-occurrence', category,
    title: 'Une routine n’admet qu’une demande par créneau, même avec deux passages au même instant',
    run(context) {
      const s = openSpace(context, { at: '2026-11-16T13:32:00Z' });
      const routineId = routine(s);
      assert.equal(s.store.tickRoutines('2026-11-16T00:00:00Z'), 0, 'today’s 08:30 passed before activation');
      s.set('2026-11-17T13:31:00Z');
      const ticks = [s.store.tickRoutines('2026-11-16T00:00:00Z'), s.store.tickRoutines('2026-11-16T00:00:00Z')];
      assert.deepEqual(ticks, [1, 0]);
      s.reopen();
      assert.equal(s.store.tickRoutines('2026-11-16T00:00:00Z'), 0, 'a restart never admits the same date again');
      const requests = routineRequests(s.store);
      assert.deepEqual(requests.map(r => r.trigger), [{ kind: 'routine', routineId, date: '2026-11-17' }]);
      return { ticks, requests: requests.length };
    },
  },
  {
    id: 'continuity.routine-no-catch-up', category,
    title: 'Après dix jours d’arrêt, le redémarrage n’envoie aucune rafale de rattrapage',
    run(context) {
      const s = openSpace(context, { at: '2026-11-16T12:00:00Z' });
      routine(s);
      s.set('2026-11-26T13:32:00Z');
      assert.equal(s.store.tickRoutines('2026-11-26T13:32:00Z'), 0);
      const last = s.store.view().routines[0].last;
      assert.deepEqual([last.outcome, last.reason], ['skipped', 'offline']);
      assert.equal(routineRequests(s.store).length, 0);
      s.set('2026-11-27T13:30:00Z');
      assert.equal(s.store.tickRoutines('2026-11-26T13:32:00Z'), 1);
      assert.equal(routineRequests(s.store).length, 1);
      return { missedDays: 10, admittedAfterRestart: 1 };
    },
  },
  {
    id: 'continuity.bot-delete-purge', category,
    title: 'Supprimer un personnage efface son fil, sa mémoire et ses consignes jusque dans le fichier SQLite',
    run(context) {
      const s = openSpace(context, { prefix: 'delete' });
      ok(s.store.dispatch({ type: 'bot.update', requestId: rid(), botId: 'nova', instructions: 'CANARY_EVAL_INSTRUCTIONS' }));
      ok(s.store.dispatch({ type: 'memory.create', requestId: rid(), botId: 'nova', text: 'CANARY_EVAL_MEMORY' }));
      ok(s.store.dispatch({ type: 'message.send', requestId: rid(), botId: 'nova', text: 'CANARY_EVAL_REQUEST', attachments: [] }));
      ok(s.store.dispatch({ type: 'message.send', requestId: rid(), botId: 'pixel', text: 'Bonjour Pixel', attachments: [] }));
      const view = s.store.view();
      const nova = view.bots.find(b => b.id === 'nova');
      const stale = s.store.dispatch({ type: 'bot.delete', requestId: rid(), botId: 'nova', confirmName: 'nova', expected: nova.deletion }, { activeWorkIds: [] });
      assert.equal(stale.ok ? 'accepted' : stale.code, 'stale_base', 'a wrong confirmation erases nothing');
      const result = ok(s.store.dispatch({ type: 'bot.delete', requestId: rid(), botId: 'nova', confirmName: nova.name, expected: nova.deletion }, { activeWorkIds: [] }));
      assert.deepEqual([result.kind, result.erased], ['botDeleted', true]);
      const after = s.store.view();
      assert(!after.bots.some(b => b.id === 'nova'));
      assert(!after.messages.some(m => m.threadBotId === 'nova'));
      assert(after.messages.some(m => m.text === 'Bonjour Pixel'), 'other threads keep their messages');
      assert.equal(after.erasure, 'complete');
      s.close();
      const bytes = [s.path, `${s.path}-wal`].filter(existsSync).map(file => readFileSync(file).toString('latin1')).join('');
      assert.doesNotMatch(bytes, /CANARY_EVAL/);
      return { erasure: after.erasure, bytesScanned: bytes.length };
    },
  },
];
