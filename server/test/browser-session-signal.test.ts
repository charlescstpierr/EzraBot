import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrowserSessionRegistry, type SessionDriver } from '../src/browser-session.js';
import { fakeSessionDriver, PUBLIC_LOOKUP, syntheticPage } from './fixtures/fake-session-driver.js';

const setup = () => {
  const fake = fakeSessionDriver();
  let pushFrame: ((png: Buffer) => void) | null = null;
  const driver: SessionDriver = {
    ...fake.driver,
    start(input) {
      pushFrame = input.onFrame;
      return fake.driver.start(input);
    },
  };
  const sessions = createBrowserSessionRegistry({ driver, lookup: PUBLIC_LOOKUP });
  return {
    sessions,
    emitFrame: () => pushFrame?.(syntheticPage(64, 40, 1)),
  };
};

test('a session that opens, attaches, changes approval or closes announces a session change, while frames stay silent', async () => {
  const { sessions, emitFrame } = setup();
  const seen: string[] = [];
  sessions.onChange(((id: string, kind?: string) => {
    seen.push(`${id} ${kind ?? 'missing'} ${sessions.info(id)?.mode ?? 'gone'}`);
  }) as (sessionId: string) => void);

  const opened = await sessions.open('s1', 'https://example.com/');
  assert.equal(opened.ok, true);
  assert.deepEqual(seen, ['s1 session observing']);

  seen.length = 0;
  emitFrame();
  emitFrame();
  assert.deepEqual(seen, [], 'video frames never announce a list change');

  const attached = sessions.attach('s1', opened.value.instance, { spaceId: 'sp1', botId: 'mino', threadId: 'mino' });
  assert.equal(attached.ok, true);
  assert.deepEqual(seen, ['s1 session observing']);

  seen.length = 0;
  const asking = sessions.askApproval('s1', { action: 'click', detail: 'Valider' });
  const approvalId = sessions.info('s1')?.approval?.id;
  assert.ok(approvalId);
  assert.deepEqual(seen, ['s1 session observing']);

  seen.length = 0;
  assert.equal(sessions.decideApproval('s1', approvalId, true).ok, true);
  assert.equal((await asking).ok, true);
  assert.deepEqual(seen, ['s1 session observing']);

  seen.length = 0;
  assert.equal((await sessions.close('s1')).ok, true);
  assert.deepEqual(seen, ['s1 session closed']);
  await sessions.closeAll();
});

test('viewer arrivals and departures are marked as viewers only, while waking a paused session still announces a session change', async () => {
  const { sessions } = setup();
  assert.equal((await sessions.open('s1', 'https://example.com/')).ok, true);
  const seen: string[] = [];
  sessions.onChange(((id: string, kind?: string) => {
    seen.push(`${id} ${kind ?? 'missing'} ${sessions.info(id)?.mode ?? 'gone'}`);
  }) as (sessionId: string) => void);

  assert.equal((await sessions.addViewer('s1', 'v1')).ok, true);
  assert.equal(sessions.removeViewer('s1', 'v1'), true);
  assert.deepEqual(seen, ['s1 viewers observing', 's1 viewers observing']);

  seen.length = 0;
  assert.equal((await sessions.suspend('s1')).ok, true);
  assert.deepEqual(seen, ['s1 session paused']);

  seen.length = 0;
  assert.equal((await sessions.addViewer('s1', 'v2')).ok, true);
  assert.deepEqual(seen, ['s1 viewers paused', 's1 session observing']);
  sessions.removeViewer('s1', 'v2');
  await sessions.closeAll();
});
