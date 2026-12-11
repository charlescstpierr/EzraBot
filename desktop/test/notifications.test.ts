import assert from 'node:assert/strict';
import { test } from 'node:test';
import { notificationForEvent, type NoticeState } from '../src/notifications';

const away: NoticeState = { windowFocused: false, notificationsEnabled: true, now: 0 };

test('an approval while the window is away names the tool, or says an action waits', () => {
  assert.deepEqual(notificationForEvent({ event: 'approval-needed', action: 'propose', ok: true, code: 'GMAIL_SEND_EMAIL' }, away, new Map()), {
    key: 'approval:GMAIL_SEND_EMAIL', title: 'EzraBot — Approbation requise', body: 'L’outil « GMAIL_SEND_EMAIL » attend votre accord sur cet ordinateur.',
  });
  assert.deepEqual(notificationForEvent({ event: 'approval-needed', tool: 'shell' }, away, new Map()), {
    key: 'approval:shell', title: 'EzraBot — Approbation requise', body: 'L’outil « shell » attend votre accord sur cet ordinateur.',
  });
  assert.deepEqual(notificationForEvent({ event: 'approval-needed' }, away, new Map()), {
    key: 'approval:', title: 'EzraBot — Approbation requise', body: 'Une action attend votre accord sur cet ordinateur.',
  });
});

test('nothing shows when notifications are off or the window is in front', () => {
  const event = { event: 'approval-needed', tool: 'shell' };
  assert.equal(notificationForEvent(event, { ...away, windowFocused: true }, new Map()), null);
  assert.equal(notificationForEvent(event, { ...away, notificationsEnabled: false }, new Map()), null);
});

test('a channel error names its kind but never its reason; other channel states stay quiet', () => {
  const notice = notificationForEvent({ event: 'channel', kind: 'telegram', state: 'error', reason: 'token 123:ABC refusé' }, away, new Map());
  assert.equal(notice?.title, 'EzraBot — Erreur de canal');
  assert.match(notice!.body, /telegram/);
  assert.doesNotMatch(notice!.body, /123:ABC/);
  for (const state of ['retry', 'running', 'stopped', 'disabled']) {
    assert.equal(notificationForEvent({ event: 'channel', kind: 'telegram', state }, away, new Map()), null);
  }
  assert.equal(notificationForEvent({ event: 'channel', state: 'error' }, away, new Map()), null);
});

test('server restarts and failures are announced', () => {
  assert.deepEqual(notificationForEvent({ event: 'backend-restarting', attempt: 1 }, away, new Map()), {
    key: 'backend-restarting', title: 'EzraBot — Redémarrage du serveur', body: 'Le serveur local redémarre automatiquement.',
  });
  assert.deepEqual(notificationForEvent({ event: 'backend-failed', code: 'crashed' }, away, new Map()), {
    key: 'backend-failed', title: 'EzraBot — Serveur arrêté', body: 'Ouvrez EzraBot pour relancer le serveur local.',
  });
  for (const event of ['ready', 'backend-ready', 'stopped', 42]) assert.equal(notificationForEvent({ event }, away, new Map()), null);
});

test('the same notice stays quiet for its window: 15 s per approval tool, 60 s per channel, 30 s per server state', () => {
  const dedupe = new Map<string, number>();
  const at = (now: number, event: Record<string, unknown>) => notificationForEvent(event, { ...away, now }, dedupe) !== null;
  const approval = { event: 'approval-needed', tool: 'shell' };
  assert.equal(at(0, approval), true);
  assert.equal(at(14_999, approval), false);
  assert.equal(at(1_000, { event: 'approval-needed', tool: 'browser' }), true, 'another tool is another notice');
  assert.equal(at(15_000, approval), true);

  const channel = { event: 'channel', kind: 'slack', state: 'error' };
  assert.equal(at(0, channel), true);
  assert.equal(at(59_999, channel), false);
  assert.equal(at(60_000, channel), true);

  assert.equal(at(0, { event: 'backend-restarting', attempt: 1 }), true);
  assert.equal(at(29_999, { event: 'backend-restarting', attempt: 2 }), false);
  assert.equal(at(30_000, { event: 'backend-restarting', attempt: 3 }), true);
});
