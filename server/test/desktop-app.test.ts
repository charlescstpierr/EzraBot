import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serveDesktopApp } from '../src/desktop-app.js';
import type { DispatchOutcome } from '../src/protocol.js';
import { openStore } from '../src/store.js';
import { mkdtempSync } from './fixtures/temp.js';
import { mascots } from './fixtures/tools-app.js';

function sent(outcome: DispatchOutcome): string {
  if (!outcome.ok || outcome.result.kind !== 'message') throw new Error('not a message');
  return outcome.result.workId;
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
