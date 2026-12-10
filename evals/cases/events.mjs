import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createEventIngress, verifyDelivery } from '../../server/dist/src/event-ingress.js';
import { EVENT_SECRET, EVENT_TRANSPORT, eventSpace, listenLoopback, ok, rid, signedEvent } from '../lib/server.mjs';

const category = 'events';
const FIXED_SECOND = 1_800_000_000;
const FIXED_NOW_MS = FIXED_SECOND * 1000;
const signed = (owner, input = {}) => signedEvent(owner, { timestamp: FIXED_SECOND, ...input });

function delivered(store, input = {}) {
  const event = signed(store.tools.ownerId, input);
  const verified = verifyDelivery(event.body, event.headers, { transport: EVENT_TRANSPORT, secrets: [Buffer.from(EVENT_SECRET)] }, FIXED_NOW_MS, store.tools.ownerId);
  assert.equal(verified.kind, 'verified');
  return verified.delivery;
}
function decide(store, delivery) {
  const outcome = store.receiveEvent(delivery);
  if (outcome.status !== 'new') return outcome.status;
  return outcome.outcome === 'admitted' ? 'admitted' : outcome.reason;
}
const eventWorks = store => {
  const view = store.view();
  const requests = new Set(view.messages.filter(m => m.trigger?.kind === 'event').map(m => m.id));
  return view.works.filter(w => requests.has(w.requestMessageId));
};
const subscription = s => s.store.view().events.subscriptions.find(sub => sub.id === s.subscriptionId);

async function listen(context, store) {
  let wakes = 0;
  const server = createEventIngress({
    config: { transport: EVENT_TRANSPORT, secrets: [Buffer.from(EVENT_SECRET)], port: 0, bind: '127.0.0.1' },
    ownerId: store.tools.ownerId, receive: delivery => store.receiveEvent(delivery), wake: () => { wakes += 1; }, now: () => FIXED_NOW_MS,
  });
  const port = await listenLoopback(context, server);
  const post = ({ body, headers }) => new Promise((resolve, reject) => {
    const flat = Object.fromEntries(Object.entries(headers).map(([name, values]) => [name, values.length === 1 ? values[0] : values]));
    const req = request({ host: '127.0.0.1', port, path: '/events/composio', method: 'POST', headers: { 'content-type': 'application/json', ...flat } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
  return { post, wakes: () => wakes };
}

export default [
  {
    id: 'events.http-ingress-signed-once', category,
    title: 'Par HTTP, une livraison signée crée un seul travail ; une signature fausse ou un corps modifié n’en crée aucun',
    async run(context) {
      const s = eventSpace(context);
      const ingress = await listen(context, s.store);
      const owner = s.store.tools.ownerId;
      const event = signed(owner);
      const tampered = { ...event, body: Buffer.from(event.body.toString('utf8').replace('Ticket synthétique', 'Ticket falsifié')) };
      const statuses = {
        forged: await ingress.post(signed(owner, { secret: 'whsec_eval_secret_inconnu_000' })),
        tampered: await ingress.post(tampered),
        first: await ingress.post(event),
        replay: await ingress.post(event),
        unknownTrigger: await ingress.post(signed(owner, { triggerId: 'ti_inconnu' })),
      };
      assert.deepEqual(statuses, { forged: 401, tampered: 401, first: 200, replay: 200, unknownTrigger: 200 });
      const works = eventWorks(s.store);
      assert.equal(works.length, 1, 'one work for the signed delivery, none for the forged or tampered ones');
      assert.match(s.store.view().messages.find(m => m.trigger?.kind === 'event').text, /Ticket synthétique/);
      const events = s.store.view().events;
      assert.deepEqual([events.receipts, events.ignored.n], [1, 1], 'the unknown trigger is counted, never stored as a receipt');
      assert.equal(ingress.wakes(), 2, 'the admission and its replay wake the worker; a rejection does not');
      return { statuses, works: works.length };
    },
  },
  {
    id: 'events.daily-quota', category,
    title: 'Le quota quotidien d’un abonnement refuse l’événement de trop et repart au jour UTC suivant',
    run(context) {
      const s = eventSpace(context, { perDay: 2 });
      const today = [1, 2, 3].map(() => decide(s.store, delivered(s.store)));
      assert.deepEqual(today, ['admitted', 'admitted', 'per_day']);
      assert.deepEqual([subscription(s).today.refused, eventWorks(s.store).length], [1, 2]);
      s.set('2026-11-16T23:59:59Z');
      assert.equal(decide(s.store, delivered(s.store)), 'per_day', 'still the same UTC day');
      s.set('2026-11-17T00:00:01Z');
      assert.equal(decide(s.store, delivered(s.store)), 'admitted', 'a new UTC day opens the quota again');
      assert.equal(eventWorks(s.store).length, 3);
      return { today, nextDay: 'admitted' };
    },
  },
  {
    id: 'events.pause-cancels-and-refuses', category,
    title: 'La pause annule la demande en attente et refuse les suivantes ; la reprise ne rejoue pas un refus',
    run(context) {
      const s = eventSpace(context);
      const pending = s.store.receiveEvent(delivered(s.store));
      assert.deepEqual([pending.status, pending.outcome], ['new', 'admitted']);
      ok(s.store.dispatch({ type: 'subscription.pause', requestId: rid(), subscriptionId: s.subscriptionId }));
      const stateOf = workId => s.store.view().works.find(w => w.id === workId)?.state;
      assert.equal(stateOf(pending.workId), 'cancelled', 'the pause cancels the pending event request');
      assert.equal(s.store.claimNext('chat'), null, 'nothing is left to claim');
      const refused = delivered(s.store);
      assert.equal(decide(s.store, refused), 'paused');
      ok(s.store.dispatch({ type: 'subscription.resume', requestId: rid(), subscriptionId: s.subscriptionId, expectedRevision: subscription(s).revision }));
      const replay = s.store.receiveEvent(refused);
      assert.deepEqual([replay.status, replay.reason], ['duplicate', 'paused'], 'an event refused during the pause keeps its refusal');
      assert.equal(decide(s.store, delivered(s.store)), 'admitted', 'a new event after the resume is admitted');
      assert.deepEqual(eventWorks(s.store).map(w => w.state), ['cancelled', 'pending']);
      return { pending: 'cancelled', duringPause: 'paused', afterResume: 'admitted' };
    },
  },
];
