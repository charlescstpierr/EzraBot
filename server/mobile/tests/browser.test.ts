import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserAccess } from '../src/browser';
import { Controller, RemoteError, draftsScope, scope } from '../src/controller';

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
  await controller.requestBrowserAccess(() => access.claim('Téléphone fictif'));
}
async function disconnect(controller: Controller, access: Access) {
  await controller.disconnectBrowser(access.forget);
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
    await assert.rejects(start().boot(), /données locales/, refusal);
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

const identityKey = 'mino-browser-identity-v1';
const storageMessage = 'Accès aux données locales impossible. Relancez l’application.';
const otherSession = { ...session, spaceId: 'space-b', deviceId: 'ac000790-c15a-4a57-b926-05a33d476089' };
const switched = () => Response.json({ state: 'active', session: otherSession, confirmCode: '271828', expiresAt: '2027-01-01T00:00:00Z' });
const cachedView = { schemaVersion: 1, rev: 1, spaceId: session.spaceId, erasure: 'complete', purged: { botIds: [], workIds: [] }, bots: [], messages: [], works: [], tasks: [], carnet: [], engine: { state: 'starting' } };
function pairedDisk() {
  const c = cache();
  c.values.set(identityKey, JSON.stringify({ session, claim: null }));
  c.values.set(scope(session), JSON.stringify({ drafts: {}, selected: 'mino', queue: [], snapshot: cachedView, lastSeen: 1 }));
  c.values.set(draftsScope(session), JSON.stringify({ mino: { text: 'Brouillon fictif', mentions: [] } }));
  return c;
}
const oldKeys = (c: ReturnType<typeof cache>) => [...c.values.keys()].filter(key => key.startsWith(scope(session)));
function phoneOn(c: ReturnType<typeof cache>, fetcher: (path: string) => Response | Promise<Response>, transport: ConstructorParameters<typeof Controller>[1] = offlineTransport) {
  const access = createBrowserAccess(c, session.url, async path => fetcher(String(path)));
  return { access, phone: new Controller({ ...c, readSecret: access.readSecret, writeSecret: access.writeSecret }, transport) };
}

test('a revocation or a space switch whose cleanup fails once is ended by the next recovery and the next start, without the old drafts', async () => {
  for (const reply of [unpaired, switched]) {
    for (const failed of [draftsScope(session), scope(session), 'instruction and drafts']) {
      const label = `${reply.name} ${failed}`;
      const c = pairedDisk();
      const { remove, write } = c;
      let failOnce = true;
      let failInstruction = failed === 'instruction and drafts';
      const failedKey = failInstruction ? draftsScope(session) : failed;
      c.remove = async key => {
        if (key === failedKey && failOnce) { failOnce = false; throw Error('EIO'); }
        await remove(key);
      };
      c.write = async (key, value) => {
        if (key === identityKey && value.includes('"erase"') && failInstruction) { failInstruction = false; throw Error('QuotaExceededError'); }
        await write(key, value);
      };
      const { phone } = phoneOn(c, reply);
      await assert.rejects(phone.boot(), { message: storageMessage }, label);
      await phone.recover();
      assert.deepEqual(oldKeys(c), [], label);
      assert.deepEqual(phone.local.drafts, {}, label);
      const next = phoneOn(c, reply).phone;
      await next.boot();
      assert.deepEqual(oldKeys(c), [], label);
      assert.deepEqual(next.local.drafts, {}, label);
    }
  }
});

test('a revocation, a space switch or a sign-out stopped after any finished write never shows the old pairing offline, and the next start ends the erase', async () => {
  for (const flow of ['unpaired', 'switched', 'sign-out'] as const) {
    const c = pairedDisk();
    const states: Map<string, string>[] = [];
    const { write, remove } = c;
    let recording = flow !== 'sign-out';
    c.write = async (key, value) => { await write(key, value); if (recording) states.push(new Map(c.values)); };
    c.remove = async key => { await remove(key); if (recording) states.push(new Map(c.values)); };
    const { phone, access } = phoneOn(c, path => {
      if (path === '/m/browser/logout') return Response.json({ ok: true });
      return flow === 'unpaired' ? unpaired() : flow === 'switched' ? switched() : response();
    });
    await phone.boot();
    if (flow === 'sign-out') {
      recording = true;
      await phone.disconnectBrowser(access.forget);
    }
    assert.ok(states.length >= 3, flow);
    for (const [i, state] of states.entries()) {
      const label = `${flow} ${i}`;
      const disk = cache();
      for (const [key, value] of state) disk.values.set(key, value);
      const sent: string[] = [];
      const next = phoneOn(disk, () => down(), async (_s, path) => { sent.push(path); throw Error('offline'); }).phone;
      await next.boot().catch((error: Error) => assert.match(error.message, /PC injoignable/, label));
      await next.refresh();
      assert.deepEqual(next.local.drafts, {}, label);
      assert.equal(next.local.snapshot, null, label);
      assert.deepEqual(oldKeys(disk), [], label);
      const identity = disk.values.get(identityKey);
      assert.equal(identity === undefined || JSON.parse(identity).session?.spaceId === otherSession.spaceId, true, label);
      if (next.connection.kind === 'pairing') assert.equal(flow, 'switched', label);
    }
  }
});

test('the browser saves an erase instruction without an address or a secret, and nothing else that is not a pairing of this PC', async () => {
  const c = cache();
  const access = createBrowserAccess(c, session.url, async () => down());
  const erase = { erase: { spaceId: session.spaceId, deviceId: session.deviceId } };
  for (const refused of [{ erase: { ...erase.erase, url: session.url } }, { erase: { ...erase.erase, token: 'a'.repeat(64) } }, { erase: scope(session) }])
    await assert.rejects(access.writeSecret(JSON.stringify(refused)), JSON.stringify(refused));
  assert.equal(c.values.size, 0);
  await access.writeSecret(JSON.stringify(erase));
  assert.deepEqual(JSON.parse(c.values.get(identityKey) ?? 'null'), erase);
  assert.deepEqual(JSON.parse(await access.readSecret() ?? 'null'), erase);
});

test('a storage that refuses every read gives the same storage message at start and at sign-out, without any request', async () => {
  const c = pairedDisk();
  c.read = async () => { throw new DOMException('The operation is insecure.', 'SecurityError'); };
  const calls: string[] = [];
  const { phone, access } = phoneOn(c, path => { calls.push(path); return response(); });
  await assert.rejects(phone.boot(), { message: storageMessage });
  await assert.rejects(phone.disconnectBrowser(access.forget), { message: storageMessage });
  assert.deepEqual(calls, []);
});

test('after a refused sign-out that had to read the pairing again, a refresh reads it again only after a transient failure, then finds the data of the same space', async () => {
  const revoked = () => Response.json({ code: 'unauthorized', message: 'Cookie refusé.' }, { status: 401 });
  for (const followUp of ['read', 'transient failure', 'refusal'] as const) {
    const c = pairedDisk();
    const calls: string[] = [];
    const sessions = [unavailable, response, ...followUp === 'read' ? [] : [followUp === 'refusal' ? revoked : unavailable]];
    const { phone, access } = phoneOn(c, path => {
      calls.push(path);
      if (path === '/m/browser/session') return (sessions.shift() ?? response)();
      return unavailable();
    }, async (_s, path) => {
      calls.push(path);
      if (path === '/m/pair/status') return { state: 'active', deviceId: session.deviceId, spaceId: session.spaceId, confirmCode: '271828' };
      assert.match(path, /^\/m\/view/);
      return cachedView;
    });
    await assert.rejects(phone.boot(), /Panne transitoire/);
    await assert.rejects(phone.disconnectBrowser(access.forget), /Panne transitoire/);
    await phone.refresh();
    const signOut = ['/m/browser/session', '/m/browser/session', '/m/browser/logout', '/m/browser/session'];
    if (followUp === 'refusal') {
      assert.notEqual(phone.connection.kind, 'online');
      assert.equal(phone.local.snapshot, null);
      assert.deepEqual(calls, signOut);
      continue;
    }
    assert.equal(phone.connection.kind, 'online', followUp);
    assert.equal(phone.local.snapshot?.rev, 1, followUp);
    assert.equal(phone.local.drafts.mino?.text, 'Brouillon fictif', followUp);
    assert.deepEqual(calls, [...signOut, ...followUp === 'read' ? [] : ['/m/browser/session'], '/m/pair/status', '/m/view?after=1'], followUp);
  }
});

test('a command sent before a sign-out gets the decision of the PC, and no other command leaves while the sign-out runs', async () => {
  for (const decision of ['refused', 'accepted'] as const) {
    const c = pairedDisk();
    c.values.delete(draftsScope(session));
    const logoutStarted = Promise.withResolvers<void>();
    const logoutReply = Promise.withResolvers<Response>();
    const postStarted = Promise.withResolvers<void>();
    const postReply = Promise.withResolvers<unknown>();
    const posts: string[] = [];
    const { phone, access } = phoneOn(c, path => {
      if (path === '/m/browser/session') return response();
      logoutStarted.resolve();
      return logoutReply.promise;
    }, async (_s, path, body) => {
      if (path === '/m/pair/status') return { state: 'active', deviceId: session.deviceId, spaceId: session.spaceId, confirmCode: '271828' };
      if (!body) return cachedView;
      posts.push(JSON.parse(body).requestId);
      if (posts.length > 1) return { ok: true, replayed: false, result: { kind: 'message', messageId: 'm2', workId: 'w2' }, view: cachedView };
      postStarted.resolve();
      return postReply.promise;
    });
    await phone.boot();
    await phone.refresh();
    const say = (requestId: string) => ({ type: 'message.say' as const, requestId, botId: 'mino', text: 'Bonjour', attachments: [] });
    await phone.enqueue(say('request-0001'));
    await phone.enqueue(say('request-0002'));
    const updating = phone.refresh();
    await postStarted.promise;
    const signingOut = assert.rejects(phone.disconnectBrowser(access.forget), /Panne transitoire/);
    await logoutStarted.promise;
    postReply.resolve(decision === 'refused'
      ? { ok: false, message: 'Refus fictif du PC', view: cachedView }
      : { ok: true, replayed: false, result: { kind: 'message', messageId: 'm', workId: 'w' }, view: cachedView });
    await updating;
    await phone.refresh();
    assert.deepEqual(posts, ['request-0001'], decision);
    const expected = decision === 'refused' ? ['refused', 'queued'] : ['queued'];
    assert.deepEqual(phone.local.queue.map(p => p.state), expected, decision);
    assert.deepEqual(JSON.parse(c.values.get(scope(session)) ?? 'null').queue.map((p: { state: string }) => p.state), expected, decision);
    logoutReply.resolve(unavailable());
    await signingOut;
    await phone.refresh();
    assert.deepEqual(posts, decision === 'refused' ? ['request-0001'] : ['request-0001', 'request-0002'], decision);
  }
});

test('a sign-out ends an erase already decided before it asks the PC, even when the PC is offline', async () => {
  const c = pairedDisk();
  let online = true;
  const remove = c.remove;
  let failIdentity = true;
  c.remove = async key => {
    if (key === identityKey && failIdentity) { failIdentity = false; throw Error('EIO'); }
    await remove(key);
  };
  const { phone, access } = phoneOn(c, path => {
    if (!online) return down();
    return path === '/m/browser/session' ? response() : Response.json({ ok: true });
  }, async (_s, path) => {
    if (path === '/m/pair/status') return { state: 'revoked', deviceId: session.deviceId, spaceId: session.spaceId, confirmCode: '271828' };
    throw Error('offline');
  });
  await phone.boot();
  await phone.refresh();
  assert.equal(phone.connection.kind, 'revoked');
  assert.match(JSON.stringify(phone.connection), /interrompu/);
  online = false;
  await assert.rejects(phone.disconnectBrowser(access.forget), /PC injoignable/);
  assert.deepEqual([...c.values.keys()], []);
  assert.deepEqual(phone.connection, { kind: 'revoked', message: 'Association révoquée ou expirée.' });
});

test('a request for access and a sign-out started together never leave a new pairing that the other one erases', async () => {
  for (const first of ['sign-out', 'access'] as const) {
    const c = pairedDisk();
    const calls: string[] = [];
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Response>();
    let paired = first === 'sign-out';
    const { phone, access } = phoneOn(c, async path => {
      calls.push(path);
      if (path === '/m/browser/session') return paired ? response() : unpaired();
      held.resolve();
      if (path === '/m/browser/logout') { await release.promise; paired = false; return Response.json({ ok: true }); }
      await release.promise;
      paired = true;
      return response('pending');
    });
    await phone.boot();
    const started = first === 'sign-out' ? phone.disconnectBrowser(access.forget) : requestAccess(phone, access);
    await held.promise;
    const second = first === 'sign-out' ? requestAccess(phone, access) : phone.disconnectBrowser(access.forget);
    await assert.rejects(second, first === 'sign-out' ? /Déconnexion en cours/ : /Demande d’accès en cours/);
    release.resolve(Response.json({}));
    await started;
    const expectedCalls = first === 'sign-out' ? ['/m/browser/session', '/m/browser/logout'] : ['/m/browser/session', '/m/browser/claim'];
    assert.deepEqual(calls, expectedCalls, first);
    assert.equal(phone.connection.kind, first === 'sign-out' ? 'revoked' : 'pairing', first);
    assert.equal(c.values.has(identityKey), first === 'access', first);
  }
});

const activeStatus = { state: 'active', deviceId: session.deviceId, spaceId: session.spaceId, confirmCode: '271828' };
const say = (requestId: string) => ({ type: 'message.say' as const, requestId, botId: 'mino', text: 'Bonjour', attachments: [] });

test('once a sign-out starts, no view, status or command request leaves, and a command stopped before it left keeps its state', async () => {
  for (const point of ['late status', 'poll ended by a new command', 'queue save', 'queue emit', 'rollback EIO'] as const) {
    const c = pairedDisk();
    if (point === 'late status') {
      const command = say('request-0001');
      c.values.set(scope(session), JSON.stringify({ drafts: {}, selected: 'mino', queue: [{ command, bytes: JSON.stringify(command), state: 'unknown' }], snapshot: cachedView, lastSeen: 1 }));
    }
    const logoutStarted = Promise.withResolvers<void>();
    const logoutReply = Promise.withResolvers<Response>();
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holding: 'status' | 'poll' | 'save' | null = point === 'late status' ? 'status' : null;
    let signingOut = false;
    const late: string[] = [];
    const posts: string[] = [];
    const write = c.write;
    c.write = async (key, value) => {
      if (point === 'rollback EIO' && signingOut && key === scope(session) && JSON.parse(value).queue[0]?.state === 'queued')
        throw Error('EIO');
      if (holding === 'save' && key === scope(session) && JSON.parse(value).queue[0]?.state === 'unknown') {
        holding = null;
        held.resolve();
        await release.promise;
      }
      await write(key, value);
    };
    const { phone, access } = phoneOn(c, path => {
      if (path === '/m/browser/session') return response();
      logoutStarted.resolve();
      return logoutReply.promise;
    }, async (_s, path, body, signal) => {
      if (signingOut) late.push(path);
      if (path === '/m/pair/status') {
        if (holding !== 'status') return activeStatus;
        holding = null;
        held.resolve();
        await release.promise;
        return activeStatus;
      }
      if (body) {
        posts.push(JSON.parse(body).requestId);
        return { ok: true, replayed: false, result: { kind: 'message', messageId: 'm', workId: 'w' }, view: cachedView };
      }
      if (holding === 'poll' && path === '/m/view?after=1') {
        holding = null;
        held.resolve();
        return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(Error('aborted')), { once: true }));
      }
      return cachedView;
    });
    let signOut: Promise<void> | undefined;
    const startSignOut = () => {
      signingOut = true;
      signOut = assert.rejects(phone.disconnectBrowser(access.forget), /Panne transitoire/);
    };
    await phone.boot();
    if (point !== 'late status') {
      await phone.refresh();
      if (point !== 'poll ended by a new command') await phone.enqueue(say('request-0001'));
      holding = point === 'poll ended by a new command' ? 'poll' : point === 'queue save' ? 'save' : null;
    }
    const signOutAtEmit = point === 'queue emit' || point === 'rollback EIO';
    const stop = phone.subscribe(() => {
      if (signOutAtEmit && !signOut && phone.local.queue[0]?.state === 'unknown') startSignOut();
    });
    const updating = phone.refresh();
    if (!signOutAtEmit) {
      await held.promise;
      startSignOut();
    }
    if (point === 'queue save') release.resolve();
    await logoutStarted.promise;
    if (point === 'poll ended by a new command') await phone.enqueue(say('request-0001'));
    release.resolve();
    await updating;
    stop();
    assert.deepEqual(late, [], point);
    const expected = point === 'late status' ? 'unknown' : 'queued';
    assert.deepEqual(phone.local.queue.map(p => p.state), [expected], point);
    const onDisk = JSON.parse(c.values.get(scope(session)) ?? 'null').queue.map((p: { state: string }) => p.state);
    assert.deepEqual(onDisk, [point === 'rollback EIO' ? 'unknown' : expected], point);
    logoutReply.resolve(unavailable());
    if (point === 'rollback EIO') assert.deepEqual(phone.connection, { kind: 'offline', message: storageMessage });
    await signOut;
    signingOut = false;
    await phone.refresh();
    assert.deepEqual(posts, ['request-0001'], point);
    assert.deepEqual(phone.local.queue, [], point);
  }
});

test('an answer read by another tab after an erase began never brings back the old pairing or its local data', async () => {
  for (const late of ['session', 'network error', 'pair status'] as const) {
    const c = pairedDisk();
    const command = say('request-0001');
    c.values.set(scope(session), JSON.stringify({ drafts: {}, selected: 'mino', queue: [{ command, bytes: JSON.stringify(command), state: 'queued' }], snapshot: cachedView, lastSeen: 1 }));
    const oldIdentity = c.values.get(identityKey);
    const remove = c.remove;
    let failDrafts = false;
    c.remove = async key => {
      if (key === draftsScope(session) && failDrafts) { failDrafts = false; throw Error('EIO'); }
      await remove(key);
    };
    const opened = phoneOn(c, path => path === '/m/browser/session' ? response() : Response.json({ ok: true }));
    await opened.phone.boot();
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const hold = async () => { asked.resolve(); await answer.promise; };
    const other = phoneOn(c, async path => {
      if (late === 'pair status') return response();
      await hold();
      return late === 'session' ? response() : down();
    }, async (_s, path) => {
      if (path !== '/m/pair/status') throw Error('offline');
      await hold();
      return activeStatus;
    });
    const reading = late === 'pair status' ? other.phone.boot().then(() => other.phone.refresh()) : other.phone.boot();
    await asked.promise;
    failDrafts = true;
    await assert.rejects(opened.phone.disconnectBrowser(opened.access.forget), { message: storageMessage }, late);
    assert.deepEqual(JSON.parse(c.values.get(identityKey) ?? 'null'), { erase: { spaceId: session.spaceId, deviceId: session.deviceId } }, late);
    answer.resolve();
    await reading;
    assert.notEqual(c.values.get(identityKey), oldIdentity, late);
    if (late !== 'pair status') {
      assert.equal(other.phone.connection.kind, 'revoked', late);
      assert.deepEqual(other.phone.local.drafts, {}, late);
      assert.deepEqual(other.phone.local.queue, [], late);
    }
    const restarted = phoneOn(c, () => down()).phone;
    await restarted.boot().catch(() => {});
    assert.notEqual(restarted.connection.kind, 'pairing', late);
    assert.deepEqual(restarted.local.drafts, {}, late);
    assert.deepEqual(restarted.local.queue, [], late);
    assert.deepEqual(oldKeys(c), [], late);
  }
});

test('after a start stopped while erasing an old pairing, a request for access reads the pairing of the PC again before it claims', async () => {
  for (const reply of [switched, unpaired]) {
    const c = pairedDisk();
    const remove = c.remove;
    let failOnce = true;
    c.remove = async key => {
      if (key === draftsScope(session) && failOnce) { failOnce = false; throw Error('EIO'); }
      await remove(key);
    };
    const calls: string[] = [];
    const { phone, access } = phoneOn(c, path => {
      calls.push(path);
      return path === '/m/browser/session' ? reply() : response('pending');
    });
    await assert.rejects(phone.boot(), { message: storageMessage }, reply.name);
    assert.deepEqual(calls, ['/m/browser/session'], reply.name);
    await requestAccess(phone, access);
    assert.deepEqual(calls, ['/m/browser/session', '/m/browser/session', ...reply === unpaired ? ['/m/browser/claim'] : []], reply.name);
    assert.equal(phone.connection.kind, 'pairing', reply.name);
    assert.deepEqual(oldKeys(c), [], reply.name);
  }
});

test('a pairing saved for another origin is erased, even offline, and nothing is sent to it', async () => {
  const c = pairedDisk();
  c.values.set(identityKey, JSON.stringify({ session: { ...session, url: 'https://autre.example' }, claim: null }));
  const sent: string[] = [];
  const { phone } = phoneOn(c, () => down(), async (s, path) => {
    sent.push(`${s.url}${path}`);
    throw Error('offline');
  });
  await phone.boot().catch(() => {});
  await phone.refresh();
  assert.deepEqual(sent, []);
  assert.notEqual(phone.connection.kind, 'pairing');
  assert.deepEqual([...c.values.keys()], []);
});

for (const reply of [response, down]) {
  test(`a browser identity replaced during a session check cannot redirect the phone (${reply.name})`, async () => {
    const c = pairedDisk();
    const sent: string[] = [];
    const { phone } = phoneOn(c, () => {
      c.values.set(identityKey, JSON.stringify({ session: { ...session, url: 'https://autre.example' }, claim: null }));
      return reply();
    }, async (s, path) => {
      sent.push(`${s.url}${path}`);
      throw Error('offline');
    });
    await phone.boot();
    await phone.refresh();
    assert.deepEqual(sent, []);
    assert.deepEqual([...c.values.keys()], []);
    assert.deepEqual(phone.local.drafts, {});
  });
}

test('an unpaired answer after a network outage clears the offline warning', async () => {
  const c = pairedDisk();
  const replies = [unavailable, unavailable, unpaired];
  const { phone } = phoneOn(c, () => (replies.shift() ?? down)());
  await assert.rejects(phone.boot(), /Panne transitoire/);
  await phone.refresh();
  assert.equal(phone.connection.kind, 'offline');
  await phone.refresh();
  assert.deepEqual(phone.connection, { kind: 'unpaired' });
  assert.equal(c.values.size, 0);
});

test('a failed erase during recovery remains revoked until the next recovery finishes it', async () => {
  const c = pairedDisk();
  c.values.set(scope(session), 'mino:effacement-a-terminer');
  const replies = [unavailable, response, unpaired];
  const remove = c.remove;
  let failOnce = true;
  c.remove = async key => {
    if (key === draftsScope(session) && failOnce) {
      failOnce = false;
      throw Error('EIO');
    }
    await remove(key);
  };
  const { phone } = phoneOn(c, () => (replies.shift() ?? down)());
  await assert.rejects(phone.boot(), /Panne transitoire/);
  await phone.refresh();
  assert.equal(phone.connection.kind, 'revoked');
  await phone.recover();
  assert.equal(phone.connection.kind, 'revoked');
  assert.doesNotMatch(phone.connection.message, /interrompu|impossible/);
  assert.equal(c.values.size, 0);
});

test('after another tab switches pairing, cleanup only removes the old cache', async () => {
  const c = pairedDisk();
  const { remove, write } = c;
  c.write = async (key, value) => {
    if (key === identityKey && value.includes('"erase"')) {
      c.write = write;
      throw Error('QuotaExceededError');
    }
    await write(key, value);
  };
  c.remove = async key => {
    if (key === draftsScope(session)) {
      c.remove = remove;
      throw Error('EIO');
    }
    await remove(key);
  };
  const { phone } = phoneOn(c, switched);
  await assert.rejects(phone.boot(), { message: storageMessage });
  const next = JSON.stringify({ session: otherSession, claim: null });
  c.values.set(identityKey, next);
  c.values.set(draftsScope(otherSession), '{}');
  await phone.recover();
  assert.deepEqual(oldKeys(c), []);
  assert.equal(c.values.get(identityKey), next);
  assert.equal(c.values.get(draftsScope(otherSession)), '{}');
});

test('an interrupted erase belongs to the revoked pairing, even after another tab has paired', async () => {
  for (const at of ['before recovery', 'during recovery'] as const) {
    const c = pairedDisk();
    const { remove } = c;
    const next = JSON.stringify({ session: otherSession, claim: null });
    const pairAgain = () => {
      c.values.set(identityKey, next);
      c.values.set(draftsScope(otherSession), '{}');
    };
    let attempts = 0;
    c.remove = async key => {
      if (key === draftsScope(session)) {
        if (++attempts === 1) throw Error('EIO');
        if (at === 'during recovery') pairAgain();
      }
      await remove(key);
    };
    const { phone } = phoneOn(c, down, async () => ({
      state: 'revoked', deviceId: session.deviceId, spaceId: session.spaceId, confirmCode: '271828',
    }));
    await phone.boot();
    await phone.refresh();
    assert.equal(phone.connection.kind, 'revoked');
    if (at === 'before recovery') pairAgain();
    await phone.recover();
    assert.deepEqual(oldKeys(c), [], at);
    assert.equal(c.values.get(identityKey), next, at);
    assert.equal(c.values.get(draftsScope(otherSession)), '{}', at);
    const restarted = phoneOn(c, down).phone;
    await restarted.boot();
    assert.equal(restarted.connection.kind, 'pairing', at);
  }
});

test('a replacement written during the removal of an older cache survives a late switch response', async () => {
  const c = pairedDisk();
  const third = { ...otherSession, spaceId: 'space-c' };
  const next = JSON.stringify({ session: third, claim: null });
  const remove = c.remove;
  c.remove = async key => {
    if (key === draftsScope(session)) c.values.set(identityKey, next);
    await remove(key);
  };
  const { phone } = phoneOn(c, switched);
  await phone.boot();
  assert.deepEqual(oldKeys(c), []);
  assert.equal(c.values.get(identityKey), next);
  assert.equal(phone.connection.kind, 'pairing');
});

test('a browser that remembers a revocation finishes it offline even when the disk kept the old session', async () => {
  const c = pairedDisk();
  const { remove, write } = c;
  c.remove = async () => { throw Error('EIO'); };
  c.write = async () => { throw Error('EIO'); };
  const replies = [unpaired, down];
  const { phone } = phoneOn(c, () => (replies.shift() ?? down)());
  await assert.rejects(phone.boot(), { message: storageMessage });
  assert.equal(c.values.has(identityKey), true);
  Object.assign(c, { remove, write });
  await phone.recover();
  assert.deepEqual(phone.local.drafts, {});
  assert.notEqual(phone.connection.kind, 'pairing');
  assert.equal(c.values.size, 0);
});

test('an unpaired reply during recovery remains a revocation when deleting the drafts fails', async () => {
  const c = pairedDisk();
  const remove = c.remove;
  let failOnce = true;
  c.remove = async key => {
    if (key === draftsScope(session) && failOnce) { failOnce = false; throw Error('EIO'); }
    await remove(key);
  };
  const replies = [unavailable, unpaired];
  const { phone } = phoneOn(c, () => (replies.shift() ?? down)());
  await assert.rejects(phone.boot(), /Panne transitoire/);
  await phone.refresh();
  assert.deepEqual(phone.connection, { kind: 'revoked', message: storageMessage });
  await phone.recover();
  assert.equal(c.values.size, 0);
  assert.doesNotMatch(JSON.stringify(phone.connection), /impossible/);
});

test('an explicit unpaired reply clears the old warning even if the sign-out POST fails', async () => {
  const c = pairedDisk();
  const replies = [unavailable, unavailable, unpaired];
  const { phone, access } = phoneOn(c, path => path === '/m/browser/session' ? (replies.shift() ?? down)() : unavailable());
  await assert.rejects(phone.boot(), /Panne transitoire/);
  await phone.refresh();
  await assert.rejects(phone.disconnectBrowser(access.forget), /Panne transitoire/);
  await phone.refresh();
  assert.deepEqual(phone.connection, { kind: 'unpaired' });
  assert.equal(c.values.size, 0);
});

test('an interrupted erase with no writes still checks for an existing session before asking for access', async () => {
  const c = pairedDisk();
  c.values.set(draftsScope(otherSession), JSON.stringify({ mino: { text: 'Espace B', mentions: [] } }));
  const { write, remove } = c;
  c.write = c.remove = async () => { throw Error('EIO'); };
  const calls: string[] = [];
  const { phone, access } = phoneOn(c, path => {
    calls.push(path);
    return path === '/m/browser/session' ? switched() : new Response('{}', { status: 429 });
  });
  await assert.rejects(phone.boot(), { message: storageMessage });
  Object.assign(c, { write, remove });
  await requestAccess(phone, access);
  assert.deepEqual(calls, ['/m/browser/session', '/m/browser/session']);
  assert.deepEqual(oldKeys(c), []);
  assert.equal(phone.local.drafts.mino?.text, 'Espace B');
});

test('cleanup works offline and clears the local error even without a saved erase instruction', async () => {
  for (const removed of [true, false]) {
    const c = pairedDisk();
    const { write, remove } = c;
    c.write = async () => { throw Error('EIO'); };
    c.remove = async key => {
      if (removed && key === identityKey) return remove(key);
      throw Error('EIO');
    };
    const replies = [unavailable, unpaired];
    let calls = 0;
    const { phone } = phoneOn(c, () => { calls++; return (replies.shift() ?? down)(); });
    await assert.rejects(phone.boot(), /Panne transitoire/);
    await phone.refresh();
    assert.deepEqual(phone.connection, { kind: 'revoked', message: storageMessage });
    Object.assign(c, { write, remove });
    await phone.recover();
    assert.equal(calls, 2);
    assert.equal(c.values.size, 0);
    assert.doesNotMatch(JSON.stringify(phone.connection), /impossible/);
  }
});

test('if a refused sign-out discovers a revocation, a failed cleanup stays visible', async () => {
  const c = pairedDisk();
  const replies = [unavailable, response, unpaired];
  const { phone, access } = phoneOn(c, path => path === '/m/browser/session' ? (replies.shift() ?? down)() : unavailable());
  await assert.rejects(phone.boot(), /Panne transitoire/);
  c.remove = async () => { throw Error('EIO'); };
  await assert.rejects(phone.disconnectBrowser(access.forget), /Panne transitoire/);
  assert.deepEqual(phone.connection, { kind: 'revoked', message: storageMessage });
});

for (const [reason, reply, expected] of [
  ['another computer', () => Response.json({ state: 'active', session: { ...session, url: 'https://autre.example' }, confirmCode: '271828', expiresAt: '2027-01-01T00:00:00Z' }), /autre ordinateur/],
  ['unknown status', () => response('unknown'), /réponse du PC est illisible/],
  ['invalid JSON', () => new Response('{'), /réponse du PC est illisible/],
] as const) test(`a session reply with ${reason} explains the refusal and keeps the cache closed`, async () => {
  const c = pairedDisk();
  const before = [...c.values];
  const { phone } = phoneOn(c, reply);
  await assert.rejects(phone.boot(), expected);
  assert.deepEqual(phone.local.drafts, {});
  assert.deepEqual([...c.values], before);
});

test('a failed erase never announces completion until the last local key is gone', async () => {
  const c = pairedDisk();
  c.values.set(identityKey, JSON.stringify({ erase: { spaceId: session.spaceId, deviceId: session.deviceId } }));
  const remove = c.remove;
  let failing = true;
  c.remove = async key => {
    if (failing && key === draftsScope(session)) throw Error('EIO');
    await remove(key);
  };
  const { phone } = phoneOn(c, down);
  const messages: string[] = [];
  phone.subscribe(() => {
    if (phone.connection.kind === 'revoked' && c.values.size) messages.push(phone.connection.message);
  });
  await assert.rejects(phone.boot(), /données locales/);
  await assert.rejects(phone.recover(), /données locales/);
  assert.equal(c.values.size, 3);
  assert.deepEqual(phone.connection, { kind: 'revoked', message: storageMessage });
  assert.doesNotMatch(messages.join(' '), /terminée/);
  failing = false;
  await phone.forget();
  assert.equal(c.values.size, 0);
  assert.match(JSON.stringify(phone.connection), /Déconnexion terminée/);
});

test('after a 401, recovery finishes the erase offline and reads only a replacement stored locally', async () => {
  for (const replaced of [false, true]) {
    const c = pairedDisk();
    const remove = c.remove;
    let failing = true;
    c.remove = async key => {
      if (failing && key === draftsScope(session)) throw Error('EIO');
      await remove(key);
    };
    const calls: string[] = [];
    const { phone } = phoneOn(c, path => {
      calls.push(path);
      return calls.length === 1 ? response() : down();
    }, async () => { throw new RemoteError(401, 'revoked', 'Révoqué'); });
    await phone.boot();
    await phone.refresh();
    assert.equal(phone.connection.kind, 'revoked');
    assert.equal(oldKeys(c).length, 2);
    failing = false;
    if (replaced) {
      c.values.set(identityKey, JSON.stringify({ session: otherSession, claim: null }));
      c.values.set(draftsScope(otherSession), JSON.stringify({ mino: { text: 'Autre espace', mentions: [] } }));
    }
    await phone.recover();
    assert.deepEqual(calls, ['/m/browser/session']);
    assert.deepEqual(oldKeys(c), []);
    assert.equal(phone.local.drafts.mino?.text, replaced ? 'Autre espace' : undefined);
    assert.equal(c.values.has(identityKey), replaced);
  }
});

test('browser bootstrap reports an HTTP outage consistently for HTML and empty error bodies', async () => {
  for (const [status, body] of [[502, '<html>Erreur</html>'], [503, '']] as const) {
    const c = pairedDisk();
    const before = [...c.values];
    const { phone } = phoneOn(c, () => new Response(body, { status }));
    await assert.rejects(phone.boot(), error => error instanceof RemoteError && error.status === status && error.code === 'browser_error');
    assert.deepEqual([...c.values], before);
    assert.deepEqual(phone.local.drafts, {});
  }
});

test('access after an interrupted erase checks the replacement with the PC before choosing a session', async () => {
  for (const active of [true, false]) {
    const c = pairedDisk();
    const calls: string[] = [];
    const remove = c.remove;
    let fail = true;
    c.remove = async key => {
      if (fail && key === draftsScope(session)) throw Error('EIO');
      await remove(key);
    };
    const { phone, access } = phoneOn(c, path => {
      calls.push(path);
      if (calls.length === 1 || path === '/m/browser/claim') return response();
      return active ? response() : unpaired();
    }, async () => { throw new RemoteError(401, 'revoked', 'Révoqué'); });
    await phone.boot();
    await phone.refresh();
    fail = false;
    c.values.set(identityKey, JSON.stringify({ session: otherSession, claim: null }));
    c.values.set(draftsScope(otherSession), JSON.stringify({ mino: { text: 'Ancien', mentions: [] } }));
    await requestAccess(phone, access);
    assert.deepEqual(calls, ['/m/browser/session', '/m/browser/session', ...(active ? [] : ['/m/browser/claim'])]);
    assert.equal(JSON.parse(c.values.get(identityKey)!).session.spaceId, session.spaceId);
    assert.equal(c.values.has(draftsScope(otherSession)), false);
    assert.deepEqual(phone.local.drafts, {});
  }
});

test('a failed local read just after erasure is retried offline', async () => {
  const c = pairedDisk();
  const read = c.read;
  const remove = c.remove;
  let failRead = true;
  let failRemove = true;
  c.read = async key => {
    if (failRead && key === identityKey && !c.values.has(key)) {
      failRead = false;
      throw Error('EIO');
    }
    return read(key);
  };
  c.remove = async key => {
    if (failRemove && key === draftsScope(session)) throw Error('EIO');
    await remove(key);
  };
  let requests = 0;
  const { phone } = phoneOn(c, () => ++requests === 1 ? response() : unavailable(),
    async () => { throw new RemoteError(401, 'revoked', 'Révoqué'); });
  await phone.boot();
  await phone.refresh();
  failRemove = false;
  await assert.rejects(phone.recover(), /données locales/);
  await phone.recover();
  assert.equal(c.values.size, 0);
  assert.equal(requests, 1);
  assert.equal(phone.connection.kind, 'revoked');
});

test('the HTTP status still applies when the error body is interrupted', async () => {
  const c = pairedDisk();
  const before = [...c.values];
  const { phone } = phoneOn(c, () => new Response(new ReadableStream({
    start(stream) { stream.error(new TypeError('Lecture interrompue')); },
  }), { status: 503 }));
  await assert.rejects(phone.boot(), error => error instanceof RemoteError && error.status === 503);
  assert.deepEqual(phone.local.drafts, {});
  assert.deepEqual([...c.values], before);
});

test('a second erase failure keeps both the revocation and the storage warning', async () => {
  const c = pairedDisk();
  const remove = c.remove;
  c.remove = async key => {
    if (key === draftsScope(session)) throw Error('EIO');
    await remove(key);
  };
  const { phone } = phoneOn(c, () => response(), async () => { throw new RemoteError(401, 'revoked', 'Révoqué'); });
  await phone.boot();
  await phone.refresh();
  const warning = phone.connection;
  assert.equal(warning.kind, 'revoked');
  assert.match(warning.message, /révoquée.*interrompu/);
  await assert.rejects(phone.recover(), /données locales/);
  assert.deepEqual(phone.connection, warning);
});

test('a browser cleanup followed by a local replacement checks that pairing before restoring its drafts', async () => {
  for (const decision of [switched, response, unpaired]) {
    const c = pairedDisk();
    const remove = c.remove;
    let fail = true;
    c.remove = async key => {
      if (fail && key === draftsScope(session)) throw Error('EIO');
      await remove(key);
    };
    const calls: string[] = [];
    const { phone, access } = phoneOn(c, path => {
      calls.push(path);
      if (calls.length === 1) return unpaired();
      return path === '/m/browser/claim' ? response('pending') : decision();
    });
    await assert.rejects(phone.boot(), { message: storageMessage });
    fail = false;
    c.values.set(identityKey, JSON.stringify({ session: otherSession, claim: null }));
    c.values.set(draftsScope(otherSession), JSON.stringify({ mino: { text: 'Espace B', mentions: [] } }));
    await requestAccess(phone, access);
    assert.deepEqual(calls, ['/m/browser/session', '/m/browser/session', ...(decision === unpaired ? ['/m/browser/claim'] : [])]);
    assert.equal(phone.local.drafts.mino?.text, decision === switched ? 'Espace B' : undefined);
    assert.deepEqual(oldKeys(c), []);
  }
});

test('a retry after the session service was unavailable uses its first unpaired reply', async () => {
  const calls: string[] = [];
  const { phone, access } = phoneOn(pairedDisk(), path => {
    calls.push(path);
    if (calls.length === 1) return response();
    if (calls.length === 3) return unpaired();
    return path === '/m/browser/claim' ? response('pending') : unavailable();
  }, async () => { throw new RemoteError(401, 'revoked', 'Révoqué'); });
  await phone.boot();
  await phone.refresh();
  await assert.rejects(requestAccess(phone, access), /Panne transitoire/);
  await requestAccess(phone, access);
  assert.deepEqual(calls, ['/m/browser/session', '/m/browser/session', '/m/browser/session', '/m/browser/claim']);
  assert.equal(phone.connection.kind, 'pairing');
});

for (const fault of ['session', 'cache']) {
  test('recovery retries the PC after an access failure at the ' + fault, async () => {
    const c = pairedDisk();
    c.values.set(draftsScope(otherSession), JSON.stringify({ mino: { text: 'Espace B', mentions: [] } }));
    const read = c.read;
    let requests = 0;
    let failRead = true;
    c.read = async key => {
      if (failRead && key === scope(otherSession)) {
        failRead = false;
        throw Error('EIO');
      }
      return read(key);
    };
    const { phone, access } = phoneOn(c, () => {
      if (++requests === 1) return response();
      if (requests === 2) return fault === 'session' ? unavailable() : switched();
      return fault === 'session' ? response() : unpaired();
    }, async () => { throw new RemoteError(401, 'revoked', 'Révoqué'); });
    await phone.boot();
    await phone.refresh();
    await assert.rejects(requestAccess(phone, access), fault === 'session' ? /Panne transitoire/ : /données locales/);
    await phone.recover();
    assert.equal(requests, 3);
    assert.equal(phone.connection.kind, fault === 'session' ? 'pairing' : 'revoked');
    assert.deepEqual(phone.local.drafts, {});
  });
}

for (const previous of ['mino:effacement-a-terminer', JSON.stringify({ snapshot: cachedView })]) {
  test('access after an outage rechecks a pairing whose cache was erased because of ' +
    (previous.startsWith('mino:') ? 'an unfinished erase' : 'another space'), async () => {
    const c = pairedDisk();
    c.values.set(scope(otherSession), previous);
    c.values.set(draftsScope(otherSession), JSON.stringify({ mino: { text: 'Ancien', mentions: [] } }));
    const calls: string[] = [];
    const { phone, access } = phoneOn(c, path => {
      calls.push(path);
      if (path === '/m/browser/claim') return new Response('{}', { status: 429 });
      if (calls.length === 1) return response();
      if (calls.length === 2) return unavailable();
      return switched();
    }, async () => { throw new RemoteError(401, 'revoked', 'Révoqué'); });
    await phone.boot();
    await phone.refresh();
    await assert.rejects(requestAccess(phone, access), /Panne transitoire/);
    await requestAccess(phone, access);
    assert.deepEqual(calls, Array(4).fill('/m/browser/session'));
    assert.equal(phone.connection.kind, 'pairing');
    assert.equal(JSON.parse(c.values.get(identityKey)!).session.spaceId, otherSession.spaceId);
    assert.equal(c.values.has(draftsScope(otherSession)), false);
    assert.deepEqual(phone.local.drafts, {});
  });
}

test('a second refused cache ends recovery without a claim or a third session check', async () => {
  const c = pairedDisk();
  const calls: string[] = [];
  const { phone, access } = phoneOn(c, path => {
    calls.push(path);
    if (calls.length === 1) return response();
    c.values.set(scope(otherSession), JSON.stringify({ snapshot: cachedView }));
    return switched();
  }, async () => { throw new RemoteError(401, 'revoked', 'Révoqué'); });
  await phone.boot();
  await phone.refresh();
  await assert.rejects(requestAccess(phone, access), /Données locales invalides/);
  assert.deepEqual(calls, Array(3).fill('/m/browser/session'));
  assert.equal(phone.connection.kind, 'revoked');
  assert.equal(c.values.size, 0);
});

test('sign-out cannot turn an unfinished local cleanup into a verified replacement', async () => {
  const c = pairedDisk();
  const remove = c.remove;
  let fail = true;
  c.remove = async key => {
    if (fail && key === draftsScope(session)) throw Error('EIO');
    await remove(key);
  };
  const calls: string[] = [];
  const { phone, access } = phoneOn(c, path => {
    calls.push(path);
    return path === '/m/browser/claim' ? response('pending') : unpaired();
  });
  await assert.rejects(phone.boot(), { message: storageMessage });
  c.values.set(identityKey, JSON.stringify({ session: otherSession, claim: null }));
  c.values.set(draftsScope(otherSession), JSON.stringify({ mino: { text: 'Ancien', mentions: [] } }));
  await assert.rejects(disconnect(phone, access), { message: storageMessage });
  fail = false;
  await requestAccess(phone, access);
  assert.deepEqual(calls, ['/m/browser/session', '/m/browser/session', '/m/browser/claim']);
  assert.deepEqual(phone.local.drafts, {});
  assert.equal(c.values.has(draftsScope(otherSession)), false);
});

test('two failed local reads across sign-out do not turn cleanup into a network operation', async () => {
  const c = pairedDisk();
  const { read, remove } = c;
  let failRemove = true;
  let failRead = false;
  c.remove = async key => {
    if (failRemove && key === draftsScope(session)) throw Error('EIO');
    await remove(key);
  };
  c.read = async key => {
    if (failRead && key === identityKey && !c.values.has(key)) throw Error('EIO');
    return read(key);
  };
  const calls: string[] = [];
  const { phone, access } = phoneOn(c, path => {
    calls.push(path);
    return calls.length === 1 ? response() : down();
  }, async () => { throw new RemoteError(401, 'revoked', 'Révoqué'); });
  await phone.boot();
  await phone.refresh();
  failRemove = false;
  failRead = true;
  await assert.rejects(phone.recover(), { message: storageMessage });
  await assert.rejects(disconnect(phone, access), { message: storageMessage });
  failRead = false;
  await phone.recover();
  assert.deepEqual(calls, ['/m/browser/session']);
  assert.equal(c.values.size, 0);
});

test('finishing a stored erase after a failed first read does not consume a session check', async () => {
  const c = pairedDisk();
  c.values.set(identityKey, JSON.stringify({ erase: { spaceId: session.spaceId, deviceId: session.deviceId } }));
  c.values.set(scope(otherSession), JSON.stringify({ snapshot: cachedView }));
  c.values.set(draftsScope(otherSession), JSON.stringify({ mino: { text: 'Ancien', mentions: [] } }));
  const { read } = c;
  let fail = true;
  c.read = async key => {
    if (fail && key === identityKey) throw Error('EIO');
    return read(key);
  };
  const calls: string[] = [];
  const { phone, access } = phoneOn(c, path => {
    calls.push(path);
    return switched();
  });
  await assert.rejects(phone.boot(), { message: storageMessage });
  fail = false;
  await requestAccess(phone, access);
  assert.deepEqual(calls, ['/m/browser/session', '/m/browser/session']);
  assert.equal(phone.connection.kind, 'pairing');
  assert.equal(JSON.parse(c.values.get(identityKey)!).session.spaceId, otherSession.spaceId);
  assert.deepEqual(oldKeys(c), []);
  assert.equal(c.values.has(draftsScope(otherSession)), false);
  assert.deepEqual(phone.local.drafts, {});
});

test('an identity from a different PC is discarded before checking the current PC for an existing session', async () => {
  const c = pairedDisk();
  c.values.set(identityKey, JSON.stringify({ session: { ...session, url: 'https://autre.example' }, claim: null }));
  const calls: string[] = [];
  const { phone, access } = phoneOn(c, path => {
    calls.push(path);
    return path === '/m/browser/claim' ? new Response('{}', { status: 429 }) : switched();
  });
  await phone.boot();
  await requestAccess(phone, access);
  assert.deepEqual(calls, ['/m/browser/session']);
  assert.equal(JSON.parse(c.values.get(identityKey)!).session.spaceId, otherSession.spaceId);
  assert.deepEqual(oldKeys(c), []);
  assert.deepEqual(phone.local.drafts, {});
});

test('a failed access request preserves the offline status until the PC answers', async () => {
  const { controller, access, calls } = webPhone({ '/m/browser/session': [unavailable, unavailable, unavailable, unpaired] });
  await assert.rejects(controller.boot(), /Panne transitoire/);
  await controller.refresh();
  assert.equal(controller.connection.kind, 'offline');
  await assert.rejects(requestAccess(controller, access), /Panne transitoire/);
  assert.equal(controller.connection.kind, 'offline');
  await controller.refresh();
  assert.equal(controller.connection.kind, 'unpaired');
  assert.deepEqual(calls, Array(4).fill('/m/browser/session'));
});

for (const initial of ['local', 'network']) {
  test(`an unreadable identity during access after a ${initial} failure still needs the PC to confirm the session`, async () => {
    const c = pairedDisk();
    const { read } = c;
    let unreadable = initial === 'local';
    c.read = async key => {
      if (unreadable && key === identityKey) throw Error('EIO');
      return read(key);
    };
    const calls: string[] = [];
    const { phone, access } = phoneOn(c, path => {
      calls.push(path);
      return initial === 'network' && calls.length === 1 ? unavailable() : unpaired();
    });
    await assert.rejects(phone.boot(), initial === 'local' ? /données locales/ : /Panne transitoire/);
    unreadable = true;
    await assert.rejects(requestAccess(phone, access), { message: storageMessage });
    unreadable = false;
    await phone.recover();
    assert.deepEqual(calls, Array(initial === 'network' ? 2 : 1).fill('/m/browser/session'));
    assert.deepEqual(phone.local.drafts, {});
    assert.equal(c.values.size, 0);
    assert.equal(phone.connection.kind, 'unpaired');
  });
}
