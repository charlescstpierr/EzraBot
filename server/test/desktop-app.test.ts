import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_POLICY, withDesktopCapability } from '../src/admission.js';
import { serveDesktopApp, type DesktopApp } from '../src/desktop-app.js';
import { PILOT_MESSAGES } from '../src/desktop-pilot.js';
import type { DispatchOutcome } from '../src/protocol.js';
import { openStore, type Store } from '../src/store.js';
import { mkdtempSync } from './fixtures/temp.js';
import { mascots } from './fixtures/tools-app.js';

function sent(outcome: DispatchOutcome): string {
  if (!outcome.ok || outcome.result.kind !== 'message') throw new Error('not a message');
  return outcome.result.workId;
}

/** A running turn of the desktop mode, on Nova's default thread. */
function desktopTurn(store: Store, app: DesktopApp) {
  const opened = app.mode.open('nova', 'nova');
  assert.ok(opened.ok);
  const { ref } = opened.session;
  const said = store.dispatch({ type: 'message.say', requestId: randomUUID(), botId: 'nova', text: 'Clique', attachments: [], desktopMode: true },
    { activeWorkIds: [], entry: 'pc', desktopMode: app.mode.ticket(ref) });
  assert.ok(said.ok);
  const claim = store.claimNextJob();
  assert.ok(claim);
  return { ref, claim };
}

/**
 * The server as the desktop app starts it, on a real store. The test process has no IPC channel, so the app's messages
 * reach the server as `process.emit('message')`, the way Node delivers them.
 */
test('a stop that ends the turn cancels the works of the mode’s conversation, the default thread too, and only those', () => {
  assert.notEqual(process.connected, true, 'the test runs without an IPC channel: nothing leaves this process');
  const store = openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-desktop-app-')), 'mino.sqlite'), mascots });
  const logged: Record<string, unknown>[] = [];
  const app = serveDesktopApp(store, event => logged.push(event), () => ({ activeWorkIds: [], sync: () => {} }));
  try {
    const say = (botId: string, threadId?: string) => sent(store.dispatch(
      { type: 'message.send', requestId: randomUUID(), botId, text: 'Bonjour', attachments: [], ...(threadId ? { threadId } : {}) },
      { activeWorkIds: [], entry: 'pc' },
    ));
    const created = store.dispatch({ type: 'thread.create', requestId: randomUUID(), botId: 'nova', title: 'Fil créé' });
    assert.ok(created.ok && created.result.kind === 'thread');
    const threadId = created.result.threadId;
    const inDefault = say('nova');
    const inCreated = say('nova', threadId);
    const otherBot = say('pixel');
    const state = (workId: string) => store.view().works.find(work => work.id === workId)?.state;
    let generation = 0;
    const stop = (kind: string, ref: string) => {
      generation++;
      process.emit('message', { type: 'desktop:stop', kind, generation, epoch: generation, granted: true, ref }, undefined);
    };

    const inMain = app.mode.open('nova', 'nova');
    assert.ok(inMain.ok, 'the default thread « Fil principal » opens a desktop mode');
    stop('interrupt', inMain.session.ref);
    assert.deepEqual([state(inDefault), state(inCreated), state(otherBot)], ['cancelled', 'pending', 'pending'],
      'a stop in the default thread ends its turn, and only its');
    assert.deepEqual(logged.at(-1), { event: 'desktop-stop', kind: 'interrupt', cancelled: 1 });

    const inThread = app.mode.open('nova', threadId);
    assert.ok(inThread.ok);
    stop('takeover', inThread.session.ref);
    assert.deepEqual([state(inCreated), state(otherBot)], ['cancelled', 'pending'], 'a created thread ends its turn, not another Bot’s');
  } finally {
    app.mode.end('link');
    app.pilot.close();
    store.close();
  }
});

test('only a turn of the open desktop mode commands the pilot: the plain chat, and the turn of a mode that closed, send nothing', async () => {
  const store = openStore({
    path: join(mkdtempSync(join(tmpdir(), 'mino-desktop-app-')), 'mino.sqlite'), mascots, serviceTools: false, readTools: () => [], chatCapacity: 2,
    policy: withDesktopCapability(DEFAULT_POLICY),
  });
  const app = serveDesktopApp(store, () => {}, () => ({ activeWorkIds: [], sync: () => {} }));
  try {
    process.emit('message', { type: PILOT_MESSAGES.state, kind: 'acting', instance: 'consentement-1' }, undefined);
    store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'pixel', text: 'Clique', attachments: [] }, { activeWorkIds: [], entry: 'pc' });
    const plain = store.claimNextJob();
    assert.ok(plain);
    const { ref, claim } = desktopTurn(store, app);
    const gestures: string[] = [];
    const replies = ([['plain', plain], ['desktop', claim]] as const).map(async ([name, asked]) => {
      gestures.push(`${name} ${(await app.pilot.gesture(asked, { kind: 'move', x: 1, y: 1 })).state}`);
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(gestures, ['plain not_sent'], 'the gesture of the desktop turn left and waits for its answer');
    app.mode.leave(ref);
    assert.equal(app.tools.forClaim(claim), undefined);
    assert.equal(app.tools.screen('dm_autre'), null);
    app.pilot.close();
    await Promise.all(replies);
  } finally {
    app.mode.end('link');
    app.pilot.close();
    store.close();
  }
});

test('each desktop receipt written or ended gives a new revision, so the PC chat reads the locked gestures again (#444)', async () => {
  const store = openStore({
    path: join(mkdtempSync(join(tmpdir(), 'mino-desktop-app-')), 'mino.sqlite'), mascots, serviceTools: false, readTools: () => [],
    policy: withDesktopCapability(DEFAULT_POLICY),
  });
  const app = serveDesktopApp(store, () => {}, () => ({ activeWorkIds: [], sync: () => {} }));
  try {
    const { claim } = desktopTurn(store, app);
    process.emit('message', { type: PILOT_MESSAGES.state, kind: 'acting', instance: 'consentement-1' }, undefined);
    const before = store.rev;
    const pending = app.pilot.gesture(claim, { kind: 'move', x: 1, y: 1 });
    await new Promise<void>(resolve => setImmediate(resolve));
    const written = store.rev;
    assert.ok(written > before, 'the receipt written sent gives a new revision');
    app.pilot.close();
    const ended = await pending;
    assert.equal(ended.state, 'unknown');
    assert.ok(store.rev > written, 'the receipt ended unknown gives a new revision');
    assert.deepEqual(store.gestures.locks('desktop', 'gnome').map(receipt => receipt.id), [ended.receiptId]);
  } finally {
    app.mode.end('link');
    app.pilot.close();
    store.close();
  }
});
