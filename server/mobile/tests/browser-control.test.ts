import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PHONE_KEYS, browserThreads, containRect, createBrowserControlClient, endsControl, pressPoint, startControl, touchToViewport,
  type BrowserControlClient, type ControlView,
} from '../src/browser-control';
import { PhoneBrowserGestureSchema } from '../src/generated/mobile-protocol';
import { RemoteError } from '../src/controller';

const VIEWPORT = { width: 1280, height: 800 } as const;
const session = { url: 'https://pc.example:4319', spaceId: 'space', deviceId: '9d6ec9ba-f35f-4b3b-b9f1-a0ae9e517004', token: 'a'.repeat(64) };
const storage = { readSecret: async () => JSON.stringify({ session, claim: null }) };
const scope = { botId: 'mino', threadId: 'mino' };
const tick = (ms = 5) => new Promise(done => setTimeout(done, ms));
async function until(check: () => boolean, ms = 1_000) {
  for (const end = Date.now() + ms; Date.now() < end; await tick()) if (check()) return;
  assert.fail('the condition never held');
}
const frame = (seq: number) => ({ seq, width: 640, height: 400, png: 'iVBORw0KGgo=' });

test('the picker lists open threads of their own Bot, including a second thread', () => {
  const first = { id: 'mino', botId: 'mino', title: 'Accueil', isDefault: true, createdAt: '', updatedAt: '', archivedAt: null };
  const next = { ...first, id: 'other', title: 'Café Boréal', isDefault: false };
  const bots = [{ id: 'mino', name: 'Mino', threads: [
    first, next, { ...next, id: 'closed', archivedAt: '2026-12-16' }, { ...next, id: 'third', botId: 'nova' },
    { ...next, id: 'room', room: true as const },
  ] }];
  assert.deepEqual(browserThreads(bots), [
    { botId: 'mino', threadId: 'mino', label: 'Mino' },
    { botId: 'mino', threadId: 'other', label: 'Mino · Café Boréal' },
  ]);
});

test('the server contract accepts every key the phone offers', () => {
  for (const { key } of PHONE_KEYS) PhoneBrowserGestureSchema.parse({ kind: 'key', key });
});

test('a touch maps to CSS pixels of the page through the letterbox, and a touch on a band sends nothing', () => {
  assert.deepEqual(containRect({ width: 400, height: 400 }, { width: 640, height: 400 }), { x: 0, y: 75, width: 400, height: 250 });
  const square = { width: 400, height: 400 };
  assert.deepEqual(touchToViewport({ x: 200, y: 200 }, square, { width: 640, height: 400 }, VIEWPORT), { x: 640, y: 400 });
  assert.deepEqual(touchToViewport({ x: 0, y: 75 }, square, { width: 640, height: 400 }, VIEWPORT), { x: 0, y: 0 });
  assert.deepEqual(touchToViewport({ x: 399.99, y: 324.99 }, square, { width: 640, height: 400 }, VIEWPORT), { x: 1279, y: 799 }, 'the last pixel stays inside the viewport');
  assert.equal(touchToViewport({ x: 200, y: 40 }, square, { width: 640, height: 400 }, VIEWPORT), null, 'the band above');
  assert.equal(touchToViewport({ x: 200, y: 330 }, square, { width: 640, height: 400 }, VIEWPORT), null, 'the band below');
});

test('a wide display maps a scaled image and ignores the side bands', () => {
  const wide = { width: 1000, height: 250 };
  assert.deepEqual(containRect(wide, { width: 640, height: 400 }), { x: 300, y: 0, width: 400, height: 250 });
  assert.deepEqual(touchToViewport({ x: 400, y: 125 }, wide, { width: 640, height: 400 }, VIEWPORT), { x: 320, y: 400 });
  assert.equal(touchToViewport({ x: 299, y: 125 }, wide, { width: 640, height: 400 }, VIEWPORT), null);
  assert.equal(touchToViewport({ x: 10, y: 10 }, { width: 0, height: 0 }, { width: 640, height: 400 }, VIEWPORT), null, 'no layout yet, no tap');
});

test('a press point reads the native touch, or the web click that React Native Web passes instead', () => {
  assert.deepEqual(pressPoint({ locationX: 12, locationY: 34, offsetX: 1, offsetY: 2 }), { x: 12, y: 34 }, 'native touch');
  assert.deepEqual(pressPoint({ offsetX: 56.5, offsetY: 78 }), { x: 56.5, y: 78 }, 'DOM click on mobile web');
  assert.equal(pressPoint({}), null, 'no point, no tap');
  assert.equal(pressPoint({ locationX: Number.NaN, locationY: 3 }), null);
});

test('the client posts each call with the paired session and reads only the expected reply', async () => {
  const calls: { path: string; body: unknown }[] = [];
  let next: unknown = { ok: true, state: 'list', authority: 'permanent', sessions: [{ sessionId: 's1', instance: 'i1', host: 'example.com', mode: 'observing', mine: false }] };
  const client = createBrowserControlClient(storage, async (used, path, body) => {
    assert.deepEqual(used, session);
    calls.push({ path, body: JSON.parse(body ?? 'null') });
    return next;
  });
  assert.deepEqual((await client.list(scope)).sessions.map(item => item.sessionId), ['s1']);
  next = { ok: true, state: 'released' };
  await client.release('c'.repeat(64));
  await assert.rejects(client.heartbeat('c'.repeat(64), 0), /réponse inattendue/, 'a reply of another kind is refused');
  next = { ok: true, state: 'list', authority: 'key', sessions: [], lease: 'x' };
  await assert.rejects(client.list(scope), 'an extra field is refused');
  assert.deepEqual(calls.map(call => call.path), ['/m/browser-sessions/list', '/m/browser-sessions/release', '/m/browser-sessions/heartbeat', '/m/browser-sessions/list']);
  assert.deepEqual(calls[0]?.body, scope);
  assert.equal(endsControl(new RemoteError(409, 'control_ended', 'fin')), true);
  assert.equal(endsControl(new RemoteError(401, 'device_unauthorized', 'retiré')), true);
  assert.equal(endsControl(new RemoteError(409, 'stale_input', 'déjà parti')), false);
  assert.equal(endsControl(new TypeError('Failed to fetch')), true, 'a lost answer ends the control');
});

function fakeClient(script: Partial<{ [K in keyof BrowserControlClient]: BrowserControlClient[K] }> = {}) {
  const calls: string[] = [];
  let frames = 1;
  const client: BrowserControlClient = {
    list: async () => ({ ok: true, state: 'list', authority: 'permanent', sessions: [] }),
    confirmOptions: async () => { throw new Error('not used'); },
    confirm: script.confirm ?? (async () => { throw new Error('not used'); }),
    acquire: script.acquire ?? (async () => ({ ok: true, state: 'control', controlId: 'c'.repeat(64), sessionId: 's1', viewport: VIEWPORT, frame: frame(1) })),
    heartbeat: script.heartbeat ?? (async (_id, after) => { calls.push(`heartbeat ${after}`); frames += 1; return { ok: true, state: 'control', controlId: 'c'.repeat(64), sessionId: 's1', viewport: VIEWPORT, frame: frame(frames) }; }),
    input: script.input ?? (async (_id, seq, gesture) => { calls.push(`input ${seq} ${gesture.kind}`); return { ok: true, state: 'sent', seq }; }),
    release: async id => { calls.push(`release ${id.slice(0, 1)}`); return { ok: true, state: 'released' }; },
  };
  return { client, calls };
}

test('a hold sends each gesture once with a growing number, polls newer frames, and gives the session back once on leaving', async () => {
  const { client, calls } = fakeClient();
  const views: ControlView[] = [];
  const control = startControl({ client, scope, session: { sessionId: 's1', instance: 'i1' }, onChange: view => views.push(view), heartbeatMs: 10 });
  await until(() => views.at(-1)?.kind === 'control');
  const busy = [control.send({ kind: 'tap', x: 640, y: 400 }, 'Toucher envoyé.'), control.send({ kind: 'key', key: 'Enter' }, 'Entrée')];
  assert.deepEqual(await Promise.all(busy), [true, false], 'a second gesture waits for the first answer instead of racing it');
  assert.equal(await control.send({ kind: 'text', text: 'bonjour' }, 'Texte envoyé.'), true);
  await until(() => calls.filter(call => call.startsWith('heartbeat')).length >= 2);
  const beats = calls.filter(call => call.startsWith('heartbeat'));
  assert.deepEqual(beats.slice(0, 2), ['heartbeat 1', 'heartbeat 2'], 'each heartbeat names the last frame shown');
  control.end('Vous avez rendu la main au Bot.');
  control.end('deux fois');
  control.stop();
  assert.deepEqual(calls.filter(call => !call.startsWith('heartbeat')), ['input 1 tap', 'input 2 text', 'release c']);
  assert.deepEqual([views.at(-1)?.kind, views.at(-1)?.status], ['ended', 'Vous avez rendu la main au Bot.']);
  assert.equal(await control.send({ kind: 'key', key: 'Tab' }, 'Tab'), false, 'nothing leaves after the end');
  const before = calls.length;
  await tick(40);
  assert.equal(calls.length, before, 'no heartbeat after the end');
});

test('a refusal ends the hold without a retry, a stale gesture only warns, and a lost heartbeat fails closed', async () => {
  let refuse: RemoteError = new RemoteError(409, 'stale_input', 'Ce geste est déjà parti.');
  const first = fakeClient({ input: async () => { throw refuse; } });
  const views: ControlView[] = [];
  const control = startControl({ client: first.client, scope, session: { sessionId: 's1', instance: 'i1' }, onChange: view => views.push(view), heartbeatMs: 1_000 });
  await until(() => views.at(-1)?.kind === 'control');
  assert.equal(await control.send({ kind: 'tap', x: 1, y: 1 }, 'ok'), false);
  assert.deepEqual([views.at(-1)?.kind, views.at(-1)?.status], ['control', 'Ce geste est déjà parti. Rien n’a été renvoyé.']);
  refuse = new RemoteError(409, 'control_ended', 'Le PC a repris la main ou l’a rendue au Bot.');
  assert.equal(await control.send({ kind: 'tap', x: 1, y: 1 }, 'ok'), false);
  assert.deepEqual([views.at(-1)?.kind, views.at(-1)?.status], ['ended', 'Le PC a repris la main ou l’a rendue au Bot.']);
  const last = views.at(-1);
  assert.ok(last?.kind === 'ended');
  assert.equal(last.frame, null, 'a revoked phone no longer displays the page');
  assert.deepEqual(first.calls, ['release c']);
  control.stop();

  const lost = fakeClient({ heartbeat: async () => { throw new TypeError('Failed to fetch'); } });
  const lostViews: ControlView[] = [];
  startControl({ client: lost.client, scope, session: { sessionId: 's1', instance: 'i1' }, onChange: view => lostViews.push(view), heartbeatMs: 5 });
  await until(() => lostViews.at(-1)?.kind === 'ended');
  assert.equal(lostViews.at(-1)?.status, 'Connexion perdue. Le PC libère la main après 10 secondes sans nouvelles.');
  assert.deepEqual(lost.calls, ['release c'], 'the phone still tries to give the session back');
});

test('a refused takeover shows why and releases nothing; an unmount during the takeover gives back the lease it gets', async () => {
  const refused = fakeClient({ acquire: async () => { throw new RemoteError(409, 'conflict', 'Une autre personne a déjà la main ou la demande.'); } });
  const views: ControlView[] = [];
  startControl({ client: refused.client, scope, session: { sessionId: 's1', instance: 'i1' }, onChange: view => views.push(view) });
  await until(() => views.at(-1)?.kind === 'ended');
  assert.equal(views.at(-1)?.status, 'Une autre personne a déjà la main ou la demande.');
  assert.deepEqual(refused.calls, []);

  type Granted = Awaited<ReturnType<BrowserControlClient['acquire']>>;
  let grant: (value: Granted) => void = () => {};
  const slow = fakeClient({ acquire: () => new Promise<Granted>(done => { grant = done; }) });
  const shown: ControlView[] = [];
  const control = startControl({ client: slow.client, scope, session: { sessionId: 's1', instance: 'i1' }, onChange: view => shown.push(view) });
  control.stop();
  grant({ ok: true, state: 'control', controlId: 'd'.repeat(64), sessionId: 's1', viewport: VIEWPORT, frame: null });
  await until(() => slow.calls.length > 0);
  assert.deepEqual(slow.calls, ['release d'], 'a lease that arrives after the unmount goes straight back');
  assert.deepEqual(shown, [], 'an unmounted sheet is never updated');
});

test('a stalled heartbeat removes the image and stops input even before the network times out', async () => {
  const stalled = fakeClient({ heartbeat: () => new Promise(() => {}) });
  const views: ControlView[] = [];
  const control = startControl({
    client: stalled.client, scope, session: { sessionId: 's1', instance: 'i1' },
    onChange: view => views.push(view), heartbeatMs: 5, heartbeatTimeoutMs: 30,
  });
  try {
    await until(() => views.at(-1)?.kind === 'ended');
    assert.match(views.at(-1)?.status ?? '', /Connexion perdue/);
    const last = views.at(-1);
    assert.ok(last?.kind === 'ended' && last.frame === null);
    assert.equal(await control.send({ kind: 'key', key: 'Enter' }, 'Envoyé'), false);
    assert.deepEqual(stalled.calls, ['release c']);
  } finally {
    control.stop();
  }
});
