import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, withDesktopCapability } from '../src/admission.js';
import { createDesktopPilotGateway, PILOT_MESSAGES } from '../src/desktop-pilot.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { createLiveHub } from '../src/live.js';
import { PILOT_BUSY } from '../src/pc-decisions.js';
import { createPcSessions } from '../src/pc-session.js';
import { openStore } from '../src/store.js';
import { createWorker } from '../src/worker.js';
import { mkdtempSync } from './fixtures/temp.js';
import { mascots } from './fixtures/tools-app.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CSRF = 'c'.repeat(64);
const STATUS = { state: 'unavailable', message: 'Moteur absent.' } as const;
const ENGINE = {
  status: () => STATUS, catalog: async () => STATUS, close: async () => {}, onUsage: () => () => {},
  run: async () => ({ kind: 'failed', code: 'engine_unavailable', message: 'Moteur absent.' }),
} as unknown as Engine;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const address = probe.address();
  await new Promise<void>(r => probe.close(() => r()));
  return typeof address === 'object' && address ? address.port : 0;
}

/** A PC server on synthetic data, and the desktop pilot's gateway on a channel double that records what goes to the desktop app. */
async function start(t: TestContext) {
  const port = await freePort();
  const path = join(mkdtempSync(join(tmpdir(), 'ezra-desktop-unlock-')), 'mino.sqlite');
  const store = openStore({ path, mascots, serviceTools: false, readTools: () => [], policy: withDesktopCapability(DEFAULT_POLICY) });
  const worker = createWorker({ store, engines: { chat: ENGINE, doc: ENGINE } });
  const live = createLiveHub({ rev: store.rev });
  const sessions = createPcSessions({ port });
  const sent: Record<string, unknown>[] = [];
  let listener: ((raw: unknown) => void) | null = null;
  const gateway = createDesktopPilotGateway({ store, turnOpen: claim => store.browserTurn(claim), channel: { send: m => sent.push(m), on: l => { listener = l; }, off: () => { listener = null; } } });
  const server: Server = createHttpServer({ store, worker, engine: ENGINE, port, root, csrfToken: CSRF, live, sessions, longPollMs: 10, desktopPilot: gateway });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  let open = true;
  const close = async () => {
    if (!open) return;
    open = false;
    gateway.close();
    live.close();
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    await worker.close();
    store.close();
  };
  t.after(close);
  const origin = `http://127.0.0.1:${port}`;
  const cookie = `${sessions.cookieName}=${sessions.open('desktop')}`;
  const call = async (route: string, init: { body?: unknown; headers?: Record<string, string> } = {}) => {
    const headers = { cookie, origin, 'x-mino-csrf': CSRF, 'content-type': 'application/json', ...init.headers };
    const reply = await fetch(`${origin}${route}`, init.body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(init.body) });
    return { status: reply.status, body: await reply.json() as Record<string, unknown> };
  };
  const gestures = () => sent.filter(m => m.type === PILOT_MESSAGES.gesture);
  return {
    store, gateway, call, close, gestures,
    rows: (sql: string) => {
      const db = new DatabaseSync(path);
      try {
        return db.prepare(sql).all().map(row => ({ ...row }));
      } finally {
        db.close();
      }
    },
    claim() {
      store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Clique sur Enregistrer', attachments: [] }, { activeWorkIds: [], entry: 'pc' });
      const claim = store.claimNextJob();
      if (!claim) throw new Error('no request to claim');
      return claim;
    },
    openSession: (instance = 'consentement-1') => listener?.({ type: PILOT_MESSAGES.state, kind: 'acting', instance }),
    endSession: () => listener?.({ type: PILOT_MESSAGES.state, kind: 'idle', instance: null }),
    answerLast: (outcome: string, reason: string) => listener?.({ type: PILOT_MESSAGES.result, id: gestures().at(-1)!.id, outcome, reason }),
  };
}

const flush = () => new Promise<void>(r => setImmediate(r));
const CLICK = { kind: 'click', x: 10, y: 20, button: 'left', count: 1 };

test('the PC unlocks a desktop gesture with no reliable answer: the receipt and its trace stay, and nothing is sent again', async t => {
  const app = await start(t);
  app.openSession();
  const claim = app.claim();
  const cut = app.gateway.gesture(claim, CLICK);
  await flush();
  app.answerLast('cut', 'stop');
  const ended = await cut;
  assert.equal(ended.state, 'unknown', 'a stop during the gesture leaves no reliable answer');
  const blocked = await app.gateway.gesture(claim, CLICK);
  assert.deepEqual([blocked.state, /débloquer les gestes sur le PC/.test(blocked.text)], ['not_sent', true], 'the work is locked on the desktop');
  assert.equal(app.gestures().length, 1);

  const listed = await app.call('/api/desktop/gestures');
  assert.equal(listed.status, 200);
  const receipts = listed.body.receipts as Record<string, unknown>[];
  assert.deepEqual(receipts.map(r => ({ ...r, sentAt: '', endedAt: '' })), [
    { id: ended.receiptId, workId: claim.workId, action: 'click', state: 'unknown', sentAt: '', endedAt: '', locked: true },
  ], 'the PC sees the locked gesture and its work, never its position');

  // The unlock is a decision of the person (#443): never while a pilot session may send input, so never by the Bot's own click.
  const body = { receiptId: ended.receiptId };
  const held = await app.call('/api/desktop/gestures/unlock', { body });
  assert.deepEqual([held.status, held.body.message], [409, PILOT_BUSY], 'no unlock while the Bot acts on the desktop');
  assert.equal(app.store.gestures.lock('desktop', 'gnome', claim.workId), 'unknown');
  app.endSession();

  // Only the PC page: its session header and its own origin.
  assert.equal((await app.call('/api/desktop/gestures/unlock', { body, headers: { 'x-mino-csrf': 'x' } })).status, 403);
  assert.equal((await app.call('/api/desktop/gestures/unlock', { body, headers: { origin: 'https://exemple.invalid' } })).status, 403);
  assert.equal((await app.call('/api/desktop/gestures', { headers: { 'x-mino-csrf': 'x' } })).status, 403);
  assert.equal((await app.call('/api/desktop/gestures/unlock', { body: { receiptId: 'rcp_inconnu' } })).status, 404);
  assert.equal(app.store.gestures.lock('desktop', 'gnome', claim.workId), 'unknown', 'a refused unlock changes nothing');

  const rev = app.store.rev;
  const unlocked = await app.call('/api/desktop/gestures/unlock', { body });
  assert.equal(unlocked.status, 200);
  assert.ok(app.store.rev > rev, 'the unlock gives a new revision, so every PC window reads the list again');
  const receipt = unlocked.body.receipt as Record<string, unknown>;
  assert.deepEqual({ ...receipt }, { ...receipts[0], locked: false }, 'the same receipt, with the same times and state, no longer locks');
  assert.deepEqual(unlocked.body.receipts, []);
  assert.equal((await app.call('/api/desktop/gestures/unlock', { body })).status, 404, 'an unlocked receipt has nothing left to unlock');
  await flush();
  assert.equal(app.gestures().length, 1, 'the unlock sends nothing to the desktop');

  // The work may act again, in a new session, with a new gesture and a new receipt.
  app.openSession('consentement-2');
  const next = app.gateway.gesture(claim, CLICK);
  await flush();
  assert.equal(app.gestures().length, 2);
  app.answerLast('done', 'sent');
  assert.equal((await next).state, 'unverified');

  await app.close();
  assert.deepEqual(app.rows(`SELECT g.action, g.state, g.reason, g.ended_at IS NOT NULL AS ended, g.cleared_at IS NOT NULL AS cleared, a.state AS act
    FROM gesture_receipts g JOIN reservations a ON a.id = g.reservation_id ORDER BY g.rowid`), [
    { action: 'click', state: 'unknown', reason: 'cut', ended: 1, cleared: 1, act: 'unknown' },
    { action: 'click', state: 'unverified', reason: 'sent', ended: 1, cleared: 0, act: 'settled' },
  ], 'the unlocked receipt keeps its trace and its right to act stays spent');
});
