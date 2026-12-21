import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { DEFAULT_POLICY, DESKTOP_ACT, withDesktopCapability } from '../src/admission.js';
import type { AdmissionPolicy } from '../src/admission-protocol.js';
import { createDesktopPilotGateway, PILOT_MESSAGES } from '../src/desktop-pilot.js';
import { openStore, type Claim, type Store } from '../src/store.js';
import { mkdtempSync } from './fixtures/temp.js';
import { mascots } from './fixtures/tools-app.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 0xff, 0xd9]);
const TYPED = 'Montréal-secret-42';

/** A real store with one claimed PC request, and a gateway on a channel double that records what goes to the desktop app. */
function setup(t: TestContext, options: { policy?: AdmissionPolicy; answerMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ezra-desktop-pilot-'));
  const path = join(dir, 'mino.sqlite');
  const opened: Store = openStore({ path, mascots, serviceTools: false, readTools: () => [], policy: options.policy ?? withDesktopCapability(DEFAULT_POLICY) });
  let open = true;
  const store: Store = { ...opened, close: () => { if (open) opened.close(); open = false; } };
  t.after(() => store.close());
  const claimFor = (text: string): Claim => {
    store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text, attachments: [] }, { activeWorkIds: [], entry: 'pc' });
    const claim = store.claimNextJob();
    if (!claim) throw new Error('no request to claim');
    return claim;
  };
  const sent: Record<string, unknown>[] = [];
  let listener: ((raw: unknown) => void) | null = null;
  const logs: Record<string, unknown>[] = [];
  let receipts = 0;
  const gateway = createDesktopPilotGateway({
    store,
    channel: { send: message => sent.push(message), on: l => { listener = l; }, off: () => { listener = null; } },
    onReceipt: () => { receipts++; },
    log: event => logs.push(event),
    ...(options.answerMs === undefined ? {} : { answerMs: options.answerMs }),
  });
  const hear = (message: Record<string, unknown>) => listener?.(message);
  /** Closes the store first: it holds its database alone. */
  const rows = (sql: string) => {
    store.close();
    const db = new DatabaseSync(path);
    try {
      return db.prepare(sql).all().map(row => ({ ...row }));
    } finally {
      db.close();
    }
  };
  return {
    dir, store, gateway, sent, logs, hear, rows, claimFor,
    receipts: () => receipts,
    open: (instance = 'consentement-1') => hear({ type: PILOT_MESSAGES.state, kind: 'acting', instance, width: 1920, height: 1080 }),
    /** Answers the last gesture the gateway sent. */
    answer(outcome: string, reason: string) {
      const last = sent.filter(m => m.type === PILOT_MESSAGES.gesture).at(-1)!;
      hear({ type: PILOT_MESSAGES.result, id: last.id, outcome, reason });
    },
    /** Lets the gateway reach the line that waits for the answer. */
    flush: () => new Promise<void>(resolve => setImmediate(resolve)),
  };
}

const receiptsOf = (s: ReturnType<typeof setup>) => s.rows(`SELECT g.surface, g.action, g.state, g.reason, g.session_id AS session, g.instance, g.approval_id AS approval,
  g.read_id AS readId, a.capability AS act, a.state AS actState FROM gesture_receipts g JOIN reservations a ON a.id = g.reservation_id ORDER BY g.sent_at, g.rowid`);

test('a gesture leaves only with its right to act and its receipt written sent first; the answer ends the receipt', async t => {
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Tape Montréal');
  const pending = s.gateway.gesture(claim, { kind: 'type', text: TYPED });
  await s.flush();
  assert.deepEqual({ ...s.store.gestures.latest('desktop', 'gnome', 'consentement-1'), id: '', sentAt: '' },
    { id: '', surface: 'desktop', action: 'type', state: 'sent', sentAt: '', endedAt: null, locked: true }, 'the receipt exists before the desktop app answers');
  const gesture = s.sent.find(m => m.type === PILOT_MESSAGES.gesture)!;
  assert.deepEqual({ ...gesture, id: '' }, { type: PILOT_MESSAGES.gesture, id: '', instance: 'consentement-1', gesture: { kind: 'type', text: TYPED } });
  s.answer('done', 'sent');
  const reply = await pending;
  assert.equal(reply.ok, true);
  assert.equal(reply.state, 'unverified');
  assert.match(reply.text, /prochaine image/);
  assert.equal(s.store.gestures.latest('desktop', 'gnome', 'consentement-1')?.state, 'unverified');
  assert.equal(s.receipts(), 2, 'the PC hears of the receipt when it is written and when it ends');

  for (const [gesture, action] of [
    [{ kind: 'move', x: 1, y: 2 }, 'move'], [{ kind: 'click', x: 1, y: 2, button: 'left', count: 1 }, 'click'],
    [{ kind: 'click', x: 1, y: 2, button: 'left', count: 2 }, 'double_click'], [{ kind: 'click', x: 1, y: 2, button: 'right', count: 1 }, 'right_click'],
    [{ kind: 'scroll', x: 1, y: 2, dx: 0, dy: 3 }, 'scroll'], [{ kind: 'keys', keys: ['ctrl', 'z'] }, 'keys'],
  ] as const) {
    const next = s.gateway.gesture(claim, gesture);
    await s.flush();
    s.answer('done', 'sent');
    assert.equal((await next).state, 'unverified', action);
  }
  const all = receiptsOf(s);
  assert.deepEqual(all.map(r => r.action), ['type', 'move', 'click', 'double_click', 'right_click', 'scroll', 'keys'], 'one receipt per gesture');
  assert.deepEqual(all[0], { surface: 'desktop', action: 'type', state: 'unverified', reason: 'sent', session: 'gnome', instance: 'consentement-1',
    approval: 'consentement-1', readId: null, act: DESKTOP_ACT, actState: 'settled' });
});

test('nothing is reserved or sent without the right, without an open GNOME session, or for a malformed gesture', async t => {
  const bare = setup(t, { policy: DEFAULT_POLICY });
  bare.open();
  const refused = await bare.gateway.gesture(bare.claimFor('Clique'), { kind: 'move', x: 1, y: 1 });
  assert.deepEqual([refused.ok, refused.state], [false, 'not_sent']);
  assert.match(refused.text, /desktop\.act/);

  const s = setup(t);
  const claim = s.claimFor('Clique');
  assert.equal((await s.gateway.gesture(claim, { kind: 'move', x: 1, y: 1 })).state, 'not_sent', 'no session yet');
  s.open();
  s.hear({ type: PILOT_MESSAGES.state, kind: 'idle', instance: null });
  assert.match((await s.gateway.gesture(claim, { kind: 'move', x: 1, y: 1 })).text, /aucune session/);
  s.open();
  for (const gesture of [{ kind: 'shell', command: 'ls' }, { kind: 'type', text: 'a\tb' }, { kind: 'click', x: 1, y: 1, button: 'right', count: 2 }, { kind: 'move', x: -1, y: 0 }]) {
    assert.equal((await s.gateway.gesture(claim, gesture)).state, 'not_sent', JSON.stringify(gesture));
  }
  for (const store of [bare, s]) {
    assert.deepEqual(store.sent.filter(m => m.type === PILOT_MESSAGES.gesture), []);
    assert.deepEqual(store.rows('SELECT id FROM gesture_receipts'), []);
    assert.deepEqual(store.rows(`SELECT id FROM reservations WHERE capability = '${DESKTOP_ACT}'`), []);
  }
});

test('a cut, a refused, a lost or an unanswered gesture each end their receipt as such, and the unknown ones lock the work', async t => {
  for (const [label, act, state, reason] of [
    ['cut by a stop', (s: ReturnType<typeof setup>) => s.answer('cut', 'human'), 'unknown', 'cut'],
    ['helper died', (s: ReturnType<typeof setup>) => s.answer('unknown', 'helper_exit'), 'unknown', 'helper_exit'],
    ['link lost', (s: ReturnType<typeof setup>) => s.gateway.close(), 'unknown', 'link'],
    ['no answer', () => undefined, 'unknown', 'timeout'],
    ['refused by the pilot', (s: ReturnType<typeof setup>) => s.answer('refused', 'busy'), 'refused', 'busy'],
  ] as const) {
    const s = setup(t, { answerMs: 50 });
    s.open();
    const claim = s.claimFor('Tape');
    const pending = s.gateway.gesture(claim, { kind: 'type', text: TYPED });
    await s.flush();
    act(s);
    const reply = await pending;
    assert.deepEqual([reply.ok, reply.state], [false, state], label);
    if (state === 'unknown') {
      assert.match(reply.text, /Ne le relance pas/, label);
      const next = await s.gateway.gesture(claim, { kind: 'move', x: 1, y: 1 });
      assert.equal(next.state, 'not_sent', label);
      assert.match(next.text, label === 'link lost' ? /aucune session/ : /pas de réponse fiable/, label);
    }
    assert.deepEqual(receiptsOf(s).map(r => [r.state, r.reason]), [[state, reason]], label);
    assert.equal(s.sent.filter(m => m.type === PILOT_MESSAGES.gesture).length, 1, `${label}: never sent again`);
  }
});

test('a refused gesture leaves the work free to go on', async t => {
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Clique');
  const first = s.gateway.gesture(claim, { kind: 'move', x: 1, y: 1 });
  await s.flush();
  s.answer('refused', 'outside');
  assert.match((await first).text, /hors de l’écran/);
  const second = s.gateway.gesture(claim, { kind: 'move', x: 2, y: 2 });
  await s.flush();
  s.answer('done', 'sent');
  assert.equal((await second).state, 'unverified');
  assert.deepEqual(receiptsOf(s).map(r => r.state), ['refused', 'unverified']);
});

test('a gesture the pilot refuses under the stop contract tells the Bot why, in French', async t => {
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Clique');
  for (const [reason, text] of [['held', 'la personne a repris la main sur le PC.'], ['expired', 'le droit d’agir sur le PC a expiré.']]) {
    const gesture = s.gateway.gesture(claim, { kind: 'move', x: 1, y: 1 });
    await s.flush();
    s.answer('refused', reason!);
    assert.equal((await gesture).text, `Geste refusé : ${text} Rien n’a été fait.`);
  }
});

test('one gesture at a time per work, and a gesture from an ended turn never leaves', async t => {
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Clique');
  const first = s.gateway.gesture(claim, { kind: 'move', x: 1, y: 1 });
  await s.flush();
  const second = await s.gateway.gesture(claim, { kind: 'move', x: 2, y: 2 });
  assert.match(second.text, /pas encore terminé/);
  s.answer('done', 'sent');
  await first;
  const aborted = new AbortController();
  aborted.abort();
  assert.equal((await s.gateway.gesture(claim, { kind: 'move', x: 3, y: 3 }, aborted.signal)).state, 'not_sent');
  assert.equal(s.sent.filter(m => m.type === PILOT_MESSAGES.gesture).length, 1);
  assert.deepEqual(s.rows(`SELECT state FROM reservations WHERE capability = '${DESKTOP_ACT}' ORDER BY rowid`).map(r => r.state), ['settled', 'released'],
    'the refused one gave its reservation back');
});

test('a gesture names the GNOME session it was decided for: a new consent does not receive an old gesture', async t => {
  const s = setup(t);
  s.open('consentement-1');
  const claim = s.claimFor('Clique');
  const pending = s.gateway.gesture(claim, { kind: 'move', x: 1, y: 1 });
  await s.flush();
  s.open('consentement-2');
  s.answer('refused', 'no_session');
  assert.equal((await pending).state, 'refused');
  assert.equal(s.sent.find(m => m.type === PILOT_MESSAGES.gesture)!.instance, 'consentement-1');
});

test('the image of the screen comes back in memory with its scale, and only for an open session', async t => {
  const s = setup(t, { answerMs: 50 });
  assert.equal((await s.gateway.frame()).ok, false, 'no session');
  s.open();
  const pending = s.gateway.frame();
  const ask = s.sent.at(-1)!;
  assert.deepEqual({ ...ask, id: '' }, { type: PILOT_MESSAGES.frame, id: '', instance: 'consentement-1' });
  s.hear({ type: PILOT_MESSAGES.image, id: ask.id, ok: true, jpeg: JPEG.toString('base64'), width: 1920, height: 1080, logicalWidth: 1280, logicalHeight: 720, pointer: { x: 4, y: 5 }, ageMs: 30 });
  assert.deepEqual(await pending, { ok: true, jpeg: JPEG, width: 1920, height: 1080, logicalWidth: 1280, logicalHeight: 720, pointer: { x: 4, y: 5 }, ageMs: 30 });

  const notJpeg = s.gateway.frame();
  s.hear({ type: PILOT_MESSAGES.image, id: s.sent.at(-1)!.id, ok: true, jpeg: Buffer.from('PNG?').toString('base64'), width: 1, height: 1, logicalWidth: 1, logicalHeight: 1, pointer: null, ageMs: 0 });
  assert.equal((await notJpeg).ok, false);
  const refused = s.gateway.frame();
  s.hear({ type: PILOT_MESSAGES.image, id: s.sent.at(-1)!.id, ok: false, reason: 'no_frame' });
  assert.equal((await refused).ok, false);
  assert.equal((await s.gateway.frame()).ok, false, 'no answer in time');
  const cut = s.gateway.frame();
  s.gateway.close();
  assert.equal((await cut).ok, false, 'the link is gone');
  assert.deepEqual(s.rows('SELECT id FROM gesture_receipts'), [], 'reading the screen moves nothing and needs no receipt');
});

test('no typed text, key, place or image reaches the database files or the logs', async t => {
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Fais un geste');
  for (const gesture of [{ kind: 'type', text: TYPED }, { kind: 'keys', keys: ['ctrl', 'q'] }, { kind: 'click', x: 1234, y: 567, button: 'left', count: 1 }]) {
    const pending = s.gateway.gesture(claim, gesture);
    await s.flush();
    s.answer('done', 'sent');
    await pending;
  }
  const frame = s.gateway.frame();
  s.hear({ type: PILOT_MESSAGES.image, id: s.sent.at(-1)!.id, ok: true, jpeg: JPEG.toString('base64'), width: 1920, height: 1080, logicalWidth: 1920, logicalHeight: 1080, pointer: null, ageMs: 1 });
  await frame;
  s.store.close();
  const files = readdirSync(s.dir).map(name => readFileSync(join(s.dir, name)));
  for (const needle of [TYPED, 'Montr', JPEG.toString('base64')]) {
    assert.equal(files.some(bytes => bytes.includes(needle)), false, `${needle} in the database files`);
  }
  assert.doesNotMatch(JSON.stringify(s.logs), /Montr|1234|567|"q"|\/9j/);
  assert.deepEqual(s.logs.filter(l => l.event === 'desktop-gesture').map(l => l.action), ['type', 'keys', 'click']);
});
