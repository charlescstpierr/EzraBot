import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserAccess } from '../src/browser';
import { Controller, draftsScope, scope } from '../src/controller';

const session = { kind: 'cookie' as const, url: 'https://pc.example:4319', spaceId: 'space', deviceId: '9d6ec9ba-f35f-4b3b-b9f1-a0ae9e517004' };
function cache() {
  const values = new Map<string, string>();
  return { values, read: async (key: string) => values.get(key) ?? null,
    write: async (key: string, value: string) => { values.set(key, value); },
    remove: async (key: string) => { values.delete(key); } };
}
function response(state = 'active') {
  return new Response(JSON.stringify({ state, session, confirmCode: '271828', expiresAt: '2027-01-01T00:00:00Z' }));
}
test('browser bootstrap stores only public identity and retains scoped drafts while offline', async () => {
  const c = cache();
  const access = createBrowserAccess(c, session.url, async (_url, init) => {
    assert.equal(init?.credentials, 'same-origin');
    assert.equal(new Headers(init?.headers).get('X-Mino-Web'), '1');
    return response();
  });
  const raw = await access.readSecret();
  assert.deepEqual(JSON.parse(raw ?? '{}'), { session, claim: null });
  assert.ok(![...c.values.values()].some((v) => v.includes('token')));
  await c.write(scope(session), 'brouillon conservé');
  const offline = createBrowserAccess(c, session.url, async () => { throw Error('offline'); });
  assert.equal(await offline.readSecret(), raw);
  assert.equal(await c.read(scope(session)), 'brouillon conservé');
});
test('confirmed revocation erases public identity, the scoped cache and separate drafts before boot', async () => {
  const c = cache();
  const first = createBrowserAccess(c, session.url, async () => response());
  await first.readSecret();
  await c.write(scope(session), 'ancien historique');
  await c.write(draftsScope(session), JSON.stringify({ bot: { text: 'secret', mentions: [] } }));
  const revoked = createBrowserAccess(c, session.url, async () => new Response(JSON.stringify({ state: 'unpaired' })));
  assert.equal(await revoked.readSecret(), null);
  assert.equal(c.values.size, 0);
});
test('switching to another space erases the old scoped cache and separate drafts', async () => {
  const c = cache();
  const first = createBrowserAccess(c, session.url, async () => response());
  await first.readSecret();
  await c.write(scope(session), 'ancien historique');
  await c.write(draftsScope(session), JSON.stringify({ bot: { text: 'brouillon espace A', mentions: [] } }));
  const other = { ...session, spaceId: 'space-b' };
  const switched = createBrowserAccess(c, session.url, async () => new Response(JSON.stringify({ state: 'active', session: other, confirmCode: '271828', expiresAt: '2027-01-01T00:00:00Z' })));
  assert.ok(await switched.readSecret());
  assert.equal(c.values.has(scope(session)), false);
  assert.equal(c.values.has(draftsScope(session)), false);
});
test('foreign session metadata and native tokens cannot be saved as a browser credential', async () => {
  const c = cache();
  const access = createBrowserAccess(c, 'https://another.example', async () => response());
  await assert.rejects(() => access.readSecret(), /autre ordinateur/);
  await assert.rejects(() => access.writeSecret(JSON.stringify({ session: { ...session, token: 'a'.repeat(64) }, claim: null })));
  assert.equal(c.values.size, 0);
});
test('browser claim uses a JSON request and a refused admission stays visible', async () => {
  const c = cache();
  const access = createBrowserAccess(c, session.url, async (url, init) => {
    assert.equal(url, '/m/browser/claim');
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init?.body)), { deviceName: 'Mon iPhone' });
    return new Response(JSON.stringify({ code: 'browser_window_closed', message: 'Autorise Safari sur le PC.' }), { status: 403 });
  });
  await assert.rejects(() => access.claim('Mon iPhone'), /Autorise Safari/);
  assert.equal(c.values.size, 0);
});
test('a failed browser logout does not silently erase the local identity', async () => {
  const c = cache(); let offline = false;
  const access = createBrowserAccess(c, session.url, async (url) => {
    if (url === '/m/browser/logout' && offline) throw Error('offline');
    return response();
  });
  const before = await access.readSecret(); offline = true;
  await assert.rejects(() => access.forget(), /offline/);
  assert.ok([...c.values.values()].includes(before ?? ''));
});

type Access = ReturnType<typeof createBrowserAccess>;
const offlineTransport = async () => { throw Error('offline'); };
async function requestAccess(controller: Controller, access: Access) {
  await controller.recover();
  if (controller.connection.kind !== 'pairing' && controller.connection.kind !== 'online')
    await controller.connectBrowser(await access.claim('Téléphone fictif'));
}
async function disconnect(controller: Controller, access: Access) {
  await controller.recover();
  await access.forget();
  await controller.forget('Cet appareil est déconnecté.');
}
function webPhone(answers: Record<string, (() => Response)[]>) {
  const c = cache();
  const calls: string[] = [];
  const access = createBrowserAccess(c, session.url, async (url) => {
    calls.push(String(url));
    const answer = answers[String(url)]?.shift();
    if (!answer) throw Error('offline');
    return answer();
  });
  const controller = new Controller({ ...c, readSecret: access.readSecret, writeSecret: access.writeSecret }, offlineTransport);
  return { c, calls, access, controller };
}
const unavailable = () => new Response(JSON.stringify({ code: 'indisponible', message: 'Panne transitoire.' }), { status: 503 });
const unpaired = () => new Response(JSON.stringify({ state: 'unpaired' }));
const down = (): Response => { throw Error('offline'); };

test('after a failed session read at start, a request for access reads again first and claims once the read succeeds', async () => {
  const web = webPhone({ '/m/browser/session': [down, unpaired], '/m/browser/claim': [() => response('pending')] });
  await assert.rejects(web.controller.boot(), /PC injoignable/);
  await requestAccess(web.controller, web.access);
  assert.deepEqual(web.calls, ['/m/browser/session', '/m/browser/session', '/m/browser/claim']);
  assert.equal(web.controller.connection.kind, 'pairing');
});

test('after a failed session read at start, a request for access that finds the session already read sends no claim', async () => {
  const web = webPhone({ '/m/browser/session': [unavailable, () => response('pending')] });
  await assert.rejects(web.controller.boot(), /Panne transitoire/);
  await requestAccess(web.controller, web.access);
  assert.deepEqual(web.calls, ['/m/browser/session', '/m/browser/session']);
  assert.equal(web.controller.connection.kind, 'pairing');
});

test('while the session stays unreadable, neither a request for access nor a disconnection sends a POST', async () => {
  for (const failure of ['network', 'server'] as const) {
    const fail = failure === 'server' ? [unavailable, unavailable, unavailable] : [];
    const web = webPhone({ '/m/browser/session': fail });
    const message = failure === 'server' ? /Panne transitoire/ : /PC injoignable/;
    await assert.rejects(web.controller.boot(), message);
    await assert.rejects(requestAccess(web.controller, web.access), message);
    await assert.rejects(disconnect(web.controller, web.access), message);
    assert.deepEqual(web.calls, ['/m/browser/session', '/m/browser/session', '/m/browser/session'], failure);
    assert.equal(web.controller.connection.kind, 'unpaired', failure);
  }
});

test('after a failed session read at start, a disconnection reads again first, then signs out and erases the local data', async () => {
  const web = webPhone({ '/m/browser/session': [unavailable, () => response()], '/m/browser/logout': [() => new Response('{}')] });
  await web.c.write('mino-browser-identity-v1', JSON.stringify({ session, claim: null }));
  await web.c.write(scope(session), 'ancien historique');
  await web.c.write(draftsScope(session), JSON.stringify({ bot: { text: 'secret', mentions: [] } }));
  await assert.rejects(web.controller.boot(), /Panne transitoire/);
  await disconnect(web.controller, web.access);
  assert.deepEqual(web.calls, ['/m/browser/session', '/m/browser/session', '/m/browser/logout']);
  assert.equal(web.controller.connection.kind, 'revoked');
  assert.equal(web.c.values.size, 0);
});

test('two recoveries started together after a failed start read the session once and keep a draft typed meanwhile', async () => {
  const web = webPhone({ '/m/browser/session': [unavailable, () => response(), () => response()] });
  await assert.rejects(web.controller.boot(), /Panne transitoire/);
  const first = web.controller.recover();
  const second = web.controller.recover();
  await first;
  const typing = web.controller.setDraft('mino', { text: 'Saisie après la reprise', mentions: [] });
  await second;
  await typing;
  assert.deepEqual(web.calls, ['/m/browser/session', '/m/browser/session']);
  assert.equal(web.controller.local.drafts.mino?.text, 'Saisie après la reprise');
  assert.equal(JSON.parse(web.c.values.get(draftsScope(session)) ?? 'null')?.mino?.text, 'Saisie après la reprise');
});

test('a refused cache whose drafts removal was interrupted is refused again after a reload while the cookie stays active', async () => {
  const command = { type: 'message.say', requestId: 'request-0001', botId: 'mino', text: 'Bonjour', attachments: [] };
  for (const refusal of ['space', 'queue'] as const) {
    const c = cache();
    await c.write('mino-browser-identity-v1', JSON.stringify({ session, claim: null }));
    await c.write(scope(session), JSON.stringify(refusal === 'space'
      ? { drafts: {}, selected: 'mino', queue: [], snapshot: { spaceId: 'autre' }, lastSeen: 1 }
      : { drafts: {}, selected: 'mino', queue: [{ bytes: '{', command, state: 'queued' }], snapshot: { spaceId: 'space' }, lastSeen: 1 }));
    await c.write(draftsScope(session), JSON.stringify({ mino: { text: 'Brouillon refusé', mentions: [] } }));
    const remove = c.remove;
    c.remove = async (key) => {
      if (key === draftsScope(session)) {
        c.remove = remove;
        throw Error('EIO');
      }
      return remove(key);
    };
    const start = () => {
      const access = createBrowserAccess(c, session.url, async () => response());
      return new Controller({ ...c, readSecret: access.readSecret, writeSecret: access.writeSecret }, offlineTransport);
    };
    await assert.rejects(start().boot(), /EIO/, refusal);
    const reloaded = start();
    await reloaded.boot();
    assert.equal(reloaded.connection.kind, 'revoked', refusal);
    assert.deepEqual(reloaded.local.drafts, {}, refusal);
    assert.equal(c.values.size, 0, refusal);
  }
});

test('a browser sign-out cannot restart a send while it recovers the session', async () => {
  const c = cache();
  let reads = 0;
  let started!: () => void;
  let release!: () => void;
  const signingOut = new Promise<void>(resolve => { started = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const access = createBrowserAccess(c, session.url, async path => {
    if (path === '/m/browser/session') return ++reads === 1 ? unavailable() : response();
    assert.equal(path, '/m/browser/logout');
    started();
    await pending;
    return new Response('{}');
  });
  const calls: string[] = [];
  const phone = new Controller({ ...c, readSecret: access.readSecret, writeSecret: access.writeSecret }, async (_session, path) => {
    calls.push(path);
    throw Error('Unexpected request during browser sign-out');
  });
  await assert.rejects(phone.boot(), /Panne transitoire/);
  const done = disconnect(phone, access);
  await signingOut;
  const refresh = phone.refresh();
  await new Promise<void>(resolve => setImmediate(resolve));
  release();
  await Promise.all([done, refresh]);
  assert.deepEqual(calls, []);
  assert.equal(phone.connection.kind, 'revoked');
});

test('a readable browser identity can be revoked even when reading the conversation always fails', async () => {
  const c = cache();
  const calls: string[] = [];
  const access = createBrowserAccess(c, session.url, async path => {
    calls.push(String(path));
    return path === '/m/browser/session' ? response() : new Response('{}');
  });
  const phone = new Controller({
    ...c,
    readSecret: access.readSecret,
    writeSecret: access.writeSecret,
    read: async () => { throw Error('EIO'); },
  }, offlineTransport);
  await c.write(scope(session), 'cache');
  await c.write(draftsScope(session), '{}');
  await assert.rejects(phone.boot(), /données locales/);
  await disconnect(phone, access);
  assert.deepEqual(calls, ['/m/browser/session', '/m/browser/logout']);
  assert.equal(c.values.size, 0);
  assert.equal(phone.connection.kind, 'revoked');
});

test('a browser revocation or space switch cannot restore a prior identity offline when cleanup stops', async () => {
  for (const reply of [unpaired, () => Response.json({ state: 'active', session: { ...session, spaceId: 'other' }, confirmCode: '271828', expiresAt: '2027-01-01T00:00:00Z' })]) {
    for (const step of ['mino-browser-identity-v1', draftsScope(session), scope(session)]) {
      const c = cache();
      await c.write('mino-browser-identity-v1', JSON.stringify({ session, claim: null }));
      await c.write(scope(session), JSON.stringify({ drafts: {}, queue: [], snapshot: null }));
      await c.write(draftsScope(session), JSON.stringify({ mino: { text: 'Brouillon', mentions: [] } }));
      const failing = createBrowserAccess({
        ...c,
        remove: async key => {
          if (key === step) throw Error('EIO');
          await c.remove(key);
        },
      }, session.url, async () => reply());
      await assert.rejects(failing.readSecret(), /EIO/);
      const offline = createBrowserAccess(c, session.url, async () => down());
      const next = new Controller({ ...c, readSecret: offline.readSecret, writeSecret: offline.writeSecret }, offlineTransport);
      await next.boot().catch(error => assert.match(error.message, /PC injoignable/));
      assert.deepEqual(next.local.drafts, {}, step);
      assert.notEqual(next.connection.kind, 'pairing', step);
    }
  }
});
