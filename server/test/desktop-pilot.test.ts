import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { DEFAULT_POLICY, DESKTOP_ACT, withDesktopCapability } from '../src/admission.js';
import type { AdmissionPolicy } from '../src/admission-protocol.js';
import { createDesktopPilotGateway, PILOT_MESSAGES, type DesktopConfirmation } from '../src/desktop-pilot.js';
import { openStore, type Claim, type Store } from '../src/store.js';
import { mkdtempSync } from './fixtures/temp.js';
import { mascots } from './fixtures/tools-app.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 0xff, 0xd9]);
const IMAGE = 'image-fictive-01';
const TYPED = 'Montréal-secret-42';

/** A real store with one claimed PC request, and a gateway on a channel double that records what goes to the desktop app. */
function setup(t: TestContext, options: { policy?: AdmissionPolicy; answerMs?: number; confirmMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ezra-desktop-pilot-'));
  const path = join(dir, 'mino.sqlite');
  const opened: Store = openStore({ path, mascots, serviceTools: false, readTools: () => [], chatCapacity: 2, policy: options.policy ?? withDesktopCapability(DEFAULT_POLICY) });
  let open = true;
  const store: Store = { ...opened, close: () => { if (open) opened.close(); open = false; } };
  t.after(() => store.close());
  const claimFor = (text: string, botId = 'nova'): Claim => {
    store.dispatch({ type: 'message.send', requestId: randomUUID(), botId, text, attachments: [] }, { activeWorkIds: [], entry: 'pc' });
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
    // desktop-app.test.ts proves which turns the server lets through; here any running turn of the PC may act.
    turnOpen: claim => store.browserTurn(claim) && store.holds(claim.attemptId),
    channel: { send: message => sent.push(message), on: l => { listener = l; }, off: () => { listener = null; } },
    onReceipt: () => { receipts++; },
    log: event => logs.push(event),
    ...(options.answerMs === undefined ? {} : { answerMs: options.answerMs }),
    ...(options.confirmMs === undefined ? {} : { confirmMs: options.confirmMs }),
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
    /** The person's answer to the last question, as the desktop app gives it. */
    say(answer: Record<string, unknown>) {
      const last = sent.filter(m => m.type === PILOT_MESSAGES.confirm).at(-1)!;
      hear({ type: PILOT_MESSAGES.answer, id: last.id, ...answer });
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
    ['cut by a stop', (s: ReturnType<typeof setup>) => s.answer('cut', 'stopped'), 'unknown', 'cut'],
    ['cut by the person’s mouse', (s: ReturnType<typeof setup>) => s.answer('cut', 'human'), 'unknown', 'human'],
    ['cut by the person’s shortcut', (s: ReturnType<typeof setup>) => s.answer('cut', 'shortcut'), 'unknown', 'shortcut'],
    ['refused by the person’s shortcut', (s: ReturnType<typeof setup>) => s.answer('refused', 'shortcut'), 'refused', 'shortcut'],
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

test('a server that sees many GNOME sessions stop keeps nothing of them', t => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const s = setup(t);
  const sessions = (count: number) => {
    for (let n = 0; n < count; n++) {
      s.open(`consentement-${randomUUID()}`);
      s.hear({ type: PILOT_MESSAGES.state, kind: 'stopping', instance: null, cause: 'shortcut' });
    }
    s.logs.length = 0;
    gc();
    return process.memoryUsage().heapUsed;
  };
  const before = sessions(1_000);
  const grown = sessions(50_000) - before;
  assert.ok(grown < 1_000_000, `${grown} bytes for 50 000 sessions`);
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

test('a gesture names the image it was decided from; a screen that changed since sends nothing, tells the Bot to look again and leaves the work free', async t => {
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Clique');
  const gesture = { kind: 'click', x: 1, y: 2, button: 'left', count: 1, seen: { image: IMAGE, zone: { x: 0, y: 0, width: 300, height: 200 } } };
  const first = s.gateway.gesture(claim, gesture);
  assert.deepEqual(s.sent.at(-1)!.gesture, gesture);
  s.answer('refused', 'changed');
  assert.deepEqual({ ...await first, receiptId: '' }, { ok: false, receiptId: '', state: 'refused', reason: 'changed',
    text: 'Geste refusé : l’écran n’est plus celui de l’image qui a servi à choisir ce geste. Regarde une nouvelle image, puis choisis de nouveau. Rien n’a été fait.' });
  const keys = { kind: 'keys', keys: ['enter'], seen: { image: IMAGE } };
  const second = s.gateway.gesture(claim, keys);
  assert.deepEqual(s.sent.at(-1)!.gesture, keys);
  s.answer('done', 'sent');
  assert.equal((await second).state, 'unverified');
  for (const seen of [{}, { image: 'court' }, { image: IMAGE, zone: { x: 0, y: 0, width: 0, height: 1 } }, { image: IMAGE, extra: 1 }]) {
    assert.equal((await s.gateway.gesture(claim, { ...gesture, seen })).state, 'not_sent', JSON.stringify(seen));
  }
  assert.deepEqual(receiptsOf(s).map(r => [r.state, r.reason]), [['refused', 'changed'], ['unverified', 'sent']]);
});

test('an approved gesture keeps the image the person’s question was about; a screen that changed since spends the approval', async t => {
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Envoie');
  const gesture = { ...SEND, seen: { image: IMAGE } };
  const asking = s.gateway.confirm(claim, { ...ASK, gesture });
  assert.deepEqual(s.sent.at(-1)!.gesture, gesture);
  s.say(YES);
  const answer = await asking;
  assert.ok(answer.ok);
  const leaving = s.gateway.approved(claim, answer.approval);
  assert.deepEqual(gestures(s).at(-1)!.gesture, gesture);
  s.answer('refused', 'changed');
  assert.equal((await leaving).state, 'refused');
  assert.match((await s.gateway.approved(claim, answer.approval)).text, /ne vaut pas, ou ne vaut plus/);
  assert.equal(gestures(s).length, 1);
});

test('an approval ends with its GNOME session: the server forgets the gesture at once, even if the same session name came back', async t => {
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Envoie');
  const asking = s.gateway.confirm(claim, { ...ASK, gesture: { ...SEND, seen: { image: IMAGE } } });
  s.say(YES);
  const answer = await asking;
  assert.ok(answer.ok);
  s.hear({ type: PILOT_MESSAGES.state, kind: 'idle', instance: null });
  s.open();
  const reply = await Promise.race([s.gateway.approved(claim, answer.approval), s.flush().then(() => null)]);
  assert.equal(reply?.state, 'not_sent');
  assert.equal(gestures(s).length, 0);
});

test('a gesture the pilot refuses under the stop contract tells the Bot why, in French', async t => {
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Clique');
  for (const [reason, text] of [['held', 'la personne a repris la main sur le PC.'], ['expired', 'le droit d’agir sur le PC a expiré.'],
    ['reserved', 'ces touches confirment un geste ou arrêtent le Bot. Seule la personne les presse.']]) {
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
  assert.deepEqual(s.rows(`SELECT state FROM reservations WHERE capability = '${DESKTOP_ACT}' ORDER BY rowid`).map(r => r.state), ['settled'],
    'the refused ones took no right to act');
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
  s.hear({ type: PILOT_MESSAGES.image, id: ask.id, ok: true, image: IMAGE, jpeg: JPEG.toString('base64'), width: 1920, height: 1080, logicalWidth: 1280, logicalHeight: 720, pointer: { x: 4, y: 5 }, ageMs: 30 });
  assert.deepEqual(await pending, { ok: true, image: IMAGE, jpeg: JPEG, width: 1920, height: 1080, logicalWidth: 1280, logicalHeight: 720, pointer: { x: 4, y: 5 }, ageMs: 30 });

  const notJpeg = s.gateway.frame();
  s.hear({ type: PILOT_MESSAGES.image, id: s.sent.at(-1)!.id, ok: true, image: IMAGE, jpeg: Buffer.from('PNG?').toString('base64'), width: 1, height: 1, logicalWidth: 1, logicalHeight: 1, pointer: null, ageMs: 0 });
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
  s.hear({ type: PILOT_MESSAGES.image, id: s.sent.at(-1)!.id, ok: true, image: IMAGE, jpeg: JPEG.toString('base64'), width: 1920, height: 1080, logicalWidth: 1920, logicalHeight: 1080, pointer: null, ageMs: 1 });
  await frame;
  s.store.close();
  const files = readdirSync(s.dir).map(name => readFileSync(join(s.dir, name)));
  for (const needle of [TYPED, 'Montr', JPEG.toString('base64')]) {
    assert.equal(files.some(bytes => bytes.includes(needle)), false, `${needle} in the database files`);
  }
  assert.doesNotMatch(JSON.stringify(s.logs), /Montr|1234|567|"q"|\/9j/);
  assert.deepEqual(s.logs.filter(l => l.event === 'desktop-gesture').map(l => l.action), ['type', 'keys', 'click']);
});

const SUMMARY = 'Envoyer le courriel fictif à Léa';
const SEND = { kind: 'click', x: 1234, y: 567, button: 'left', count: 1 } as const;
const ASK = { gesture: SEND, effect: 'send', summary: SUMMARY } as const;
const YES = { outcome: 'approved', expiresInMs: 15_000 };
type Setup = ReturnType<typeof setup>;
const gestures = (s: Setup) => s.sent.filter(m => m.type === PILOT_MESSAGES.gesture);
const reasonOf = (answer: DesktopConfirmation) => (answer.ok ? 'approved' : answer.reason);

async function approve(s: Setup, claim: Claim): Promise<string> {
  const pending = s.gateway.confirm(claim, ASK);
  s.say(YES);
  const answer = await pending;
  if (!answer.ok) throw new Error(answer.reason);
  return answer.approval;
}

test('the person’s yes sends nothing by itself; then the approved gesture leaves once, exactly as asked, with the question in its receipt', async t => {
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Envoie le courriel');
  const pending = s.gateway.confirm(claim, ASK);
  const asked = s.sent.at(-1)!;
  assert.deepEqual({ ...asked, id: '' }, { type: PILOT_MESSAGES.confirm, id: '', instance: 'consentement-1', ...ASK });
  s.say(YES);
  const answer = await pending;
  assert.deepEqual(answer, { ok: true, approval: asked.id, expiresInMs: 15_000, text: 'La personne a confirmé ce geste. Il part une seule fois, dans les 15 secondes.' });
  assert.deepEqual(gestures(s), []);
  const frame = s.gateway.frame();
  assert.equal(s.sent.at(-1)!.type, PILOT_MESSAGES.frame, 'a fresh image comes between the approval and the gesture');
  s.hear({ type: PILOT_MESSAGES.image, id: s.sent.at(-1)!.id, ok: true, image: IMAGE, jpeg: JPEG.toString('base64'), width: 1920, height: 1080, logicalWidth: 1920, logicalHeight: 1080, pointer: null, ageMs: 1 });
  assert.equal((await frame).ok, true);
  const approval = String(asked.id);
  const leaving = s.gateway.approved(claim, approval);
  assert.equal((await s.gateway.approved(claim, approval)).state, 'not_sent', 'a second use, even before the first one ended');
  s.answer('done', 'sent');
  assert.equal((await leaving).state, 'unverified');
  assert.equal((await s.gateway.approved(claim, approval)).state, 'not_sent', 'a second use');
  assert.deepEqual(gestures(s).map(m => ({ ...m, id: '' })), [{ type: PILOT_MESSAGES.gesture, id: '', instance: 'consentement-1', gesture: SEND, approval }]);
  assert.deepEqual(receiptsOf(s).map(r => [r.action, r.instance, r.approval, r.actState]), [['click', 'consentement-1', approval, 'settled']]);
});

test('while the question waits, no gesture and no image leaves for any work, and nothing is reserved', async t => {
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Envoie le courriel');
  const other = s.claimFor('Clique', 'mino');
  const pending = s.gateway.confirm(claim, ASK);
  for (const caller of [claim, other]) {
    const refused = await s.gateway.gesture(caller, { kind: 'move', x: 1, y: 1 });
    assert.equal(refused.state, 'not_sent');
    assert.match(refused.text, /attend la réponse de la personne/);
    assert.equal((await s.gateway.approved(caller, String(s.sent.at(-1)!.id))).state, 'not_sent');
    assert.equal(reasonOf(await s.gateway.confirm(caller, ASK)), 'confirming');
  }
  assert.equal((await s.gateway.frame()).ok, false);
  s.say({ outcome: 'refused', reason: 'refused' });
  assert.deepEqual(await pending, { ok: false, reason: 'refused', text: 'Geste non confirmé : la personne a refusé ce geste. Ne le redemande pas. Rien n’a été fait.' });
  assert.deepEqual(s.sent.map(m => m.type), [PILOT_MESSAGES.confirm]);
  assert.deepEqual(s.rows('SELECT id FROM gesture_receipts'), []);
  assert.deepEqual(s.rows(`SELECT id FROM reservations WHERE capability = '${DESKTOP_ACT}'`), []);
});

test('the question is asked only with the right, an open session, no gesture in flight, a live turn and a plain summary', async t => {
  const bare = setup(t, { policy: DEFAULT_POLICY });
  bare.open();
  assert.equal(reasonOf(await bare.gateway.confirm(bare.claimFor('Envoie'), ASK)), 'no_right');
  const s = setup(t);
  const claim = s.claimFor('Envoie');
  const other = s.claimFor('Clique', 'mino');
  assert.equal(reasonOf(await s.gateway.confirm(claim, ASK)), 'no_session');
  s.open();
  for (const wrong of [{ effect: 'mine' }, { summary: ' ' }, { summary: 'a'.repeat(161) }, { summary: 'deux\nlignes' }, { summary: 'Annuler\u202e reyovnE' },
    { summary: '\u2800\u2800' }, { summary: `${'\u2800'.repeat(159)}X` }, { summary: ' Envoyer' }, { summary: 'Envoyer  à Léa' }, { summary: '\u3164' }, { summary: '…!' }, { summary: 'Envoyer\u3164 à Léa' }, { summary: 'Envoyer\ud800' }, { gesture: { kind: 'shell' } }, { approved: true }]) {
    assert.equal(reasonOf(await s.gateway.confirm(claim, { ...ASK, ...wrong })), 'invalid', JSON.stringify(wrong));
  }
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(reasonOf(await s.gateway.confirm(claim, ASK, aborted.signal)), 'turn_over');
  assert.equal(s.sent.length, 0);
  const moving = s.gateway.gesture(other, { kind: 'move', x: 1, y: 1 });
  assert.equal(reasonOf(await s.gateway.confirm(claim, ASK)), 'busy', 'the gesture of another work is in flight');
  s.answer('unknown', 'helper_exit');
  await moving;
  assert.equal(reasonOf(await s.gateway.confirm(other, ASK)), 'locked_work', 'that work waits for the person to check the screen');
  assert.equal(s.sent.filter(m => m.type === PILOT_MESSAGES.confirm).length, 0);
});

test('the last word: while the app compares the screen, each condition lost keeps the gesture back, and the receipt says why', async t => {
  const word = (s: ReturnType<typeof setup>) => {
    const { id } = s.sent.filter(m => m.type === PILOT_MESSAGES.gesture).at(-1)!;
    const before = s.sent.length;
    s.hear({ type: PILOT_MESSAGES.ready, id });
    const said = s.sent.slice(before);
    assert.deepEqual(said.map(m => [m.type, m.id]), [[PILOT_MESSAGES.leave, id]], 'one answer, in the same step');
    return said[0]!.refusal;
  };
  for (const [name, lose, refusal] of [
    ['nothing lost', () => {}, null],
    ['the turn cancelled', (_s, stop) => stop.abort(), 'turn_over'],
    ['the mode closed, or the turn ended', s => { s.store.holds = () => false; }, 'turn_over'],
    ['desktop.act withdrawn', s => { s.store.admission.policy = () => DEFAULT_POLICY; }, 'no_right'],
    ['another GNOME session', s => s.open('consentement-2'), 'no_session'],
  ] as [string, (s: ReturnType<typeof setup>, stop: AbortController) => void, string | null][]) {
    const s = setup(t);
    s.open();
    const stop = new AbortController();
    const pending = s.gateway.gesture(s.claimFor('Clique'), { kind: 'click', x: 1, y: 1, button: 'left', count: 1, seen: { image: IMAGE } }, stop.signal);
    lose(s, stop);
    assert.equal(word(s), refusal, name);
    assert.equal(word(s), 'turn_over', `${name}: one word per gesture`);
    s.answer(refusal === null ? 'done' : 'refused', refusal ?? 'sent');
    const reply = await pending;
    assert.deepEqual([reply.state, reply.reason], refusal === null ? ['unverified', 'sent'] : ['refused', refusal], name);
    if (refusal !== null) assert.match(reply.text, /^Geste refusé : .*Rien n’a été fait\.$/, name);
    assert.deepEqual(receiptsOf(s).map(r => [r.state, r.reason]), [[reply.state, reply.reason]], `${name}: the receipt`);
  }
});

test('a gesture this server no longer waits for never leaves, and a word that did not come in time is told as such', async t => {
  const s = setup(t, { answerMs: 20 });
  s.open();
  const claim = s.claimFor('Clique');
  assert.equal((await s.gateway.gesture(claim, { kind: 'move', x: 1, y: 1 })).state, 'unknown');
  const { id } = s.sent.at(-1)!;
  s.hear({ type: PILOT_MESSAGES.ready, id });
  assert.deepEqual(s.sent.at(-1), { type: PILOT_MESSAGES.leave, id, refusal: 'turn_over' });
  const late = setup(t);
  late.open();
  const pending = late.gateway.gesture(late.claimFor('Clique'), { kind: 'move', x: 1, y: 1 });
  late.answer('refused', 'no_word');
  assert.match((await pending).text, /dernière vérification.*Rien n’a été fait/);
});

test('every end without a yes gives its reason and frees the pilot: the app’s refusal, no answer, a lost link, a cancelled turn', async t => {
  for (const [reason, end, text] of [
    ['silence', (s: Setup) => s.say({ outcome: 'refused', reason: 'silence' }), /pas répondu à temps/],
    ['not_shown', (s: Setup) => s.say({ outcome: 'refused', reason: 'not_shown' }), /widget/],
    ['human', (s: Setup) => s.say({ outcome: 'refused', reason: 'human' }), /repris la souris/],
    ['server_lost', (s: Setup) => s.say({ outcome: 'refused', reason: 'server_lost' }), /s’est arrêté/],
    ['timeout', () => undefined, /n’a pas répondu/],
    ['link', (s: Setup) => s.gateway.close(), /ne répond plus/],
  ] as const) {
    const s = setup(t, { confirmMs: 50 });
    s.open();
    const claim = s.claimFor('Envoie');
    const pending = s.gateway.confirm(claim, ASK);
    const id = String(s.sent.at(-1)!.id);
    end(s);
    const answer = await pending;
    assert.equal(reasonOf(answer), reason);
    assert.match(answer.text, text);
    assert.equal(s.sent.some(m => m.type === PILOT_MESSAGES.withdraw && m.id === id), reason === 'timeout', 'an app that did not answer hears that no one waits');
    s.hear({ type: PILOT_MESSAGES.answer, id, ...YES });
    assert.equal((await s.gateway.approved(claim, id)).state, 'not_sent', `${reason}: a late yes is no approval`);
    assert.deepEqual(gestures(s), []);
    if (reason === 'link') continue;
    const next = s.gateway.gesture(claim, { kind: 'move', x: 1, y: 1 });
    s.answer('done', 'sent');
    assert.equal((await next).state, 'unverified', `${reason}: an ordinary gesture may leave again`);
  }
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Envoie');
  const turn = new AbortController();
  const pending = s.gateway.confirm(claim, ASK, turn.signal);
  turn.abort();
  assert.deepEqual(s.sent.at(-1), { type: PILOT_MESSAGES.withdraw, id: s.sent[0]!.id });
  assert.equal((await s.gateway.gesture(claim, { kind: 'move', x: 1, y: 1 })).state, 'not_sent', 'the app’s pause is not over yet');
  s.say(YES);
  assert.equal(reasonOf(await pending), 'turn_over', 'a yes that crosses the end of the turn is no approval');
});

test('an approval belongs to its turn and its GNOME session, for a short time, and any other gesture ends it', async t => {
  const clock = { now: performance.now() };
  t.mock.method(performance, 'now', () => clock.now);
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Envoie');
  const other = s.claimFor('Clique', 'mino');
  const none = async (label: string, approval: string) => {
    assert.match((await s.gateway.approved(claim, approval)).text, /ne vaut pas, ou ne vaut plus/, label);
  };
  let approval = await approve(s, claim);
  assert.equal((await s.gateway.approved(other, approval)).state, 'not_sent', 'another turn');
  await none('another approval', randomUUID());
  clock.now += 15_000;
  await none('too late', approval);
  approval = await approve(s, claim);
  s.open('consentement-2');
  await none('a new GNOME session', approval);
  approval = await approve(s, claim);
  const moving = s.gateway.gesture(other, { kind: 'move', x: 1, y: 1 });
  s.answer('done', 'sent');
  await moving;
  await none('the screen changed since the yes', approval);
  assert.deepEqual(gestures(s).map(m => (m.gesture as { kind: string }).kind), ['move']);
  approval = await approve(s, claim);
  const leaving = s.gateway.approved(claim, approval);
  s.answer('refused', 'focus');
  assert.match((await leaving).text, /a le clavier/, 'the app’s own refusal ends the receipt');
});

test('the first try with the right approval spends it, whatever refuses the gesture, and the app hears that no one will use it', async t => {
  const aborted = new AbortController();
  aborted.abort();
  for (const [label, refuse] of [
    ['a cancelled call', (s: Setup, claim: Claim, approval: string) => s.gateway.approved(claim, approval, aborted.signal)],
    ['a work that waits for the person', async (s: Setup, claim: Claim, approval: string) => {
      const { lock } = s.store.gestures;
      s.store.gestures.lock = () => 'unknown';
      const reply = await s.gateway.approved(claim, approval);
      s.store.gestures.lock = lock;
      return reply;
    }],
  ] as const) {
    const s = setup(t);
    s.open();
    const claim = s.claimFor('Envoie');
    const approval = await approve(s, claim);
    assert.equal((await refuse(s, claim, approval)).state, 'not_sent', label);
    const again = s.gateway.approved(claim, approval);
    if (gestures(s).length > 0) s.answer('done', 'sent');
    assert.match((await again).text, /ne vaut pas, ou ne vaut plus/, `${label}: a second try`);
    assert.ok(s.sent.some(m => m.type === PILOT_MESSAGES.withdraw && m.id === approval), `${label}: the app drops it too`);
    assert.deepEqual(gestures(s), [], label);
  }
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Envoie');
  const approval = await approve(s, claim);
  assert.equal((await s.gateway.approved(s.claimFor('Clique', 'mino'), approval)).state, 'not_sent');
  assert.equal((await s.gateway.approved(claim, randomUUID())).state, 'not_sent');
  const leaving = s.gateway.approved(claim, approval);
  s.answer('done', 'sent');
  assert.equal((await leaving).state, 'unverified', 'another turn, or another id, does not spend it');
});

test('a yes that comes once the turn is over is withdrawn from the app', async t => {
  const s = setup(t);
  s.open();
  const pending = s.gateway.confirm(s.claimFor('Envoie'), ASK);
  s.store.holds = () => false;
  s.say(YES);
  assert.equal(reasonOf(await pending), 'turn_over');
  assert.deepEqual(s.sent.at(-1), { type: PILOT_MESSAGES.withdraw, id: s.sent[0]!.id });
});

test('neither the summary nor the gesture’s place reaches the database files or the logs', async t => {
  const s = setup(t);
  s.open();
  const claim = s.claimFor('Fais un geste');
  const leaving = s.gateway.approved(claim, await approve(s, claim));
  s.answer('done', 'sent');
  await leaving;
  s.store.close();
  const files = readdirSync(s.dir).map(name => readFileSync(join(s.dir, name)));
  assert.equal(files.some(bytes => bytes.includes('courriel fictif')), false);
  assert.deepEqual(s.logs.filter(l => l.event === 'desktop-confirm'), [{ event: 'desktop-confirm', effect: 'send', action: 'click', reason: 'approved' }]);
  assert.doesNotMatch(JSON.stringify(s.logs), /courriel|Léa|1234|567/);
});
