import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { loadMascots } from '../../server/dist/src/domain.js';
import { openStore } from '../../server/dist/src/store.js';

export const SERVER_ROOT = fileURLToPath(new URL('../../server/', import.meta.url));
export const MASCOTS = loadMascots(join(SERVER_ROOT, 'assets/mascots.json'));
export const rid = () => randomUUID();

/**
 * A real store in a folder the case owns, on a clock the case moves by hand. It is closed after the case;
 * `reopen` closes it first so the database can be read or changed directly (the store holds an exclusive lock).
 */
export function openSpace(context, options = {}) {
  const dir = context.tempDir(options.prefix ?? 'store');
  const path = join(dir, 'mino.sqlite');
  const clock = { at: Date.parse(options.at ?? '2026-11-16T12:00:00Z') };
  const now = () => new Date(clock.at).toISOString();
  const open = () => openStore({ path, mascots: MASCOTS, now, ...(options.store ?? {}) });
  const space = {
    path, dir, now,
    store: open(),
    set(iso) { clock.at = Date.parse(iso); },
    close() {
      if (space.store) space.store.close();
      space.store = null;
    },
    reopen() {
      space.close();
      space.store = open();
      return space.store;
    },
  };
  context.defer(() => space.close());
  return space;
}

export async function listenLoopback(context, server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  context.defer(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return server.address().port;
}

export function ok(outcome) {
  assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.code}: ${outcome.message}`);
  return outcome.result;
}
export const refusalCode = outcome => (outcome.ok ? 'accepted' : outcome.code);

/** Rows read on a closed store's file. */
export function rows(path, sql, ...params) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map(row => ({ ...row }));
  } finally {
    db.close();
  }
}

/** A V3 trigger message, signed over its exact bytes the way the provider's documentation describes. */
export function signedEvent(owner, input = {}) {
  const id = input.id ?? `msg_${randomUUID()}`;
  const body = Buffer.from(JSON.stringify({
    id,
    type: input.type ?? 'composio.trigger.message',
    timestamp: '2026-11-14T10:30:00Z',
    metadata: {
      log_id: 'log_eval', trigger_slug: 'GITHUB_ISSUE_ADDED_EVENT', toolkit_slug: 'github', trigger_id: input.triggerId ?? 'ti_eval',
      connected_account_id: 'ca_eval', auth_config_id: 'ac_eval', user_id: input.userId ?? owner,
    },
    data: input.data ?? { title: 'Ticket synthétique', url: 'https://exemple.invalid/1' },
  }), 'utf8');
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', Buffer.from(input.secret ?? EVENT_SECRET, 'utf8')).update(`${id}.${timestamp}.`).update(body).digest('base64');
  const headers = {
    'webhook-id': [id], 'webhook-timestamp': [String(timestamp)], 'webhook-signature': [`v1,${signature}`],
    'x-composio-webhook-version': [input.version ?? 'V3'],
  };
  return { id, body, headers };
}

export const EVENT_TRANSPORT = 'eval-projet';
export const EVENT_SECRET = 'whsec_eval_synthetique_courant';

/** A store that receives events, with an active account and one active subscription on Nova. */
export function eventSpace(context, options = {}) {
  const space = openSpace(context, { prefix: 'events', ...options, store: { events: { transport: EVENT_TRANSPORT } } });
  space.store.tools.observeAccount({ id: 'ca_eval', toolkit: 'github', alias: 'Compte synthétique', status: 'ACTIVE' });
  const created = ok(space.store.dispatch({
    type: 'subscription.create', requestId: rid(), botId: 'nova', accountId: 'ca_eval', triggerId: 'ti_eval',
    triggerSlug: 'GITHUB_ISSUE_ADDED_EVENT', text: 'Résume ce ticket.', fields: ['title'], perDay: options.perDay ?? 50,
  }));
  const revision = space.store.view().events.subscriptions.find(sub => sub.id === created.subscriptionId).revision;
  ok(space.store.dispatch({ type: 'subscription.activate', requestId: rid(), subscriptionId: created.subscriptionId, expectedRevision: revision }));
  return Object.assign(space, { subscriptionId: created.subscriptionId });
}
