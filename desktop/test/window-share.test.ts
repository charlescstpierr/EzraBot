import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { HelperCallbacks, HelperMessage } from '../src/share-helper';
import {
  createWindowShare, endedMessage, FIRST_FRAME_MS, HELPER_START_MS, PREVIEW_READY_MS, shareUnsupported, STOP_GRACE_MS,
  type PreviewEvents, type PreviewStop, type StopReason,
} from '../src/window-share';

const JPEG = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]);

/** A share wired to doubles that record what reaches the preview, the helper and the person. */
function harness(t: TestContext, options: { unsupported?: StopReason; spawnThrows?: boolean; previewThrows?: boolean } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const seen = { kinds: [] as string[], ended: [] as StopReason[], frames: [] as Buffer[], previews: 0, chosen: 0, closed: 0, spawned: 0, stops: 0, kills: 0 };
  let helper: HelperCallbacks | null = null;
  let preview: PreviewEvents | null = null;
  const share = createWindowShare({
    unsupported: () => options.unsupported ?? null,
    openPreview: events => {
      if (options.previewThrows) throw new Error('window');
      seen.previews++;
      preview = events;
      return { chosen: () => { seen.chosen++; }, frame: jpeg => { seen.frames.push(jpeg); }, close: () => { seen.closed++; } };
    },
    spawnHelper: callbacks => {
      if (options.spawnThrows) throw new Error('spawn');
      seen.spawned++;
      helper = callbacks;
      return { stop: () => { seen.stops++; }, kill: () => { seen.kills++; } };
    },
    onChange: kind => seen.kinds.push(kind),
    onEnded: reason => seen.ended.push(reason),
    log: () => undefined,
  });
  return {
    share, seen,
    ready: () => preview?.ready(),
    painted: () => preview?.painted(),
    press: (reason: PreviewStop = 'user') => preview?.stop(reason),
    send: (message: HelperMessage) => helper?.onMessage(message),
    exit: (protocol = false) => helper?.onExit({ code: 0, protocol }),
    tick: (ms: number) => t.mock.timers.tick(ms),
  };
}

/** Up to GNOME's answer: the window is chosen, no image drawn yet. */
function toChosen(h: ReturnType<typeof harness>): void {
  h.share.start();
  h.ready();
  h.send({ event: 'selecting' });
  h.send({ event: 'started' });
}

function toPreview(h: ReturnType<typeof harness>): void {
  toChosen(h);
  h.send({ event: 'frame', jpeg: JPEG });
  h.painted();
}

test('a transparent frame clears the preview without restarting the first-frame deadline', t => {
  const h = harness(t);
  toChosen(h);
  h.tick(FIRST_FRAME_MS - 1);
  h.send({ event: 'empty' });
  assert.equal(h.seen.chosen, 2);
  assert.equal(h.share.kind(), 'selecting');
  h.tick(1);
  h.exit();
  assert.deepEqual(h.seen.ended, ['no-frame']);
  toPreview(h);
  h.send({ event: 'empty' });
  assert.equal(h.seen.chosen, 4);
  assert.equal(h.share.kind(), 'previewing');
  h.press();
  h.exit();
});

test('a window is chosen, its images reach the preview only, Arrêter ends everything', t => {
  const h = harness(t);
  h.share.start();
  assert.equal(h.seen.previews, 1, 'the preview with its stop button opens before GNOME asks');
  assert.equal(h.seen.spawned, 0, 'no helper before the preview says its Arrêter works');
  h.ready();
  assert.equal(h.seen.spawned, 1);
  h.send({ event: 'selecting' });
  h.send({ event: 'started' });
  assert.equal(h.seen.chosen, 1);
  assert.equal(h.share.kind(), 'selecting', 'GNOME’s answer alone is not a preview');
  h.send({ event: 'frame', jpeg: JPEG });
  assert.equal(h.share.kind(), 'selecting', 'an image on its way is not a preview either');
  h.painted();
  assert.equal(h.share.kind(), 'previewing', 'previewing once the first image is drawn');
  h.send({ event: 'frame', jpeg: JPEG });
  h.painted();
  assert.equal(h.seen.frames.length, 2);
  h.press('user');
  assert.equal(h.seen.closed, 1, 'the preview and its images go at once');
  assert.equal(h.share.kind(), 'stopping');
  assert.equal(h.seen.stops, 1);
  h.send({ event: 'frame', jpeg: JPEG });
  assert.equal(h.seen.frames.length, 2, 'no image after the stop');
  h.exit();
  assert.equal(h.share.kind(), 'idle');
  assert.deepEqual(h.seen.kinds, ['selecting', 'previewing', 'stopping', 'idle']);
  assert.deepEqual(h.seen.ended, ['user']);
  assert.equal(endedMessage('user'), null, 'the person’s own stop needs no message');
});

test('the helper never starts when the preview fails, closes, times out or the person stops first', t => {
  const cases: [string, (h: ReturnType<typeof harness>) => void, StopReason][] = [
    ['Arrêter', h => h.press('user'), 'user'],
    ['menu', h => h.share.stop('user'), 'user'],
    ['closed', h => h.press('preview-closed'), 'preview-closed'],
    ['crash, load failure or hang', h => h.press('preview-failed'), 'preview-failed'],
    ['no readiness', h => h.tick(PREVIEW_READY_MS), 'no-preview'],
  ];
  for (const [label, act, reason] of cases) {
    const h = harness(t);
    h.share.start();
    act(h);
    assert.equal(h.share.kind(), 'idle', label);
    h.ready();
    h.tick(PREVIEW_READY_MS * 4);
    assert.equal(h.seen.spawned, 0, `${label}: a late readiness starts nothing`);
    assert.equal(h.seen.closed, 1, label);
    assert.deepEqual(h.seen.ended, [reason], label);
    t.mock.timers.reset();
  }
  assert.match(endedMessage('preview-failed') ?? '', /aperçu/);
  assert.match(endedMessage('no-preview') ?? '', /aperçu/);

  const broken = harness(t, { previewThrows: true });
  broken.share.start();
  assert.deepEqual([broken.share.kind(), broken.seen.spawned, broken.seen.ended], ['idle', 0, ['no-preview']]);
});

test('the first image must be drawn soon after GNOME answers; a still window then keeps its preview', t => {
  for (const sendFrame of [false, true]) {
    const h = harness(t);
    toChosen(h);
    if (sendFrame) h.send({ event: 'frame', jpeg: JPEG });
    h.tick(FIRST_FRAME_MS - 1);
    assert.equal(h.share.kind(), 'selecting');
    h.tick(1);
    assert.equal(h.share.kind(), 'stopping', sendFrame ? 'an image never drawn' : 'no image');
    h.exit();
    assert.deepEqual(h.seen.ended, ['no-frame']);
    t.mock.timers.reset();
  }
  assert.match(endedMessage('no-frame') ?? '', /aucune image/);

  const still = harness(t);
  toPreview(still);
  still.tick(FIRST_FRAME_MS * 200);
  assert.equal(still.share.kind(), 'previewing', 'no new image for minutes is no failure');
});

test('a preview that fails while sharing stops the helper', t => {
  const h = harness(t);
  toPreview(h);
  h.press('preview-failed');
  assert.equal(h.seen.stops, 1);
  h.exit();
  assert.deepEqual(h.seen.ended, ['preview-failed']);
});

test('stopping while the GNOME dialog is open stops the helper, which closes the request', t => {
  const h = harness(t);
  h.share.start();
  h.ready();
  h.send({ event: 'selecting' });
  h.share.stop('user');
  assert.equal(h.seen.stops, 1);
  assert.equal(h.seen.closed, 1);
  h.send({ event: 'started' });
  assert.equal(h.seen.chosen, 0, 'a late start after the stop shows nothing');
  h.exit();
  assert.deepEqual(h.seen.ended, ['user']);
});

test('a helper that does not leave within the grace period is killed', t => {
  const h = harness(t);
  toPreview(h);
  h.share.stop('user');
  h.tick(STOP_GRACE_MS - 1);
  assert.equal(h.seen.kills, 0);
  h.tick(1);
  assert.equal(h.seen.kills, 1);
  h.exit();
  assert.equal(h.share.kind(), 'idle');
});

test('GNOME, the portal, the lock, idleness, a lost stream or a refused source end the sharing with that reason', t => {
  const reasons = ['portal-closed', 'gnome-lost', 'locked', 'idle', 'invalid-source', 'cancelled', 'stream-ended'] as const;
  for (const reason of reasons) {
    const h = harness(t);
    toPreview(h);
    h.send({ event: 'ended', reason });
    assert.equal(h.seen.closed, 1, reason);
    h.exit();
    assert.deepEqual(h.seen.ended, [reason]);
    t.mock.timers.reset();
  }
  assert.match(endedMessage('invalid-source') ?? '', /seule fenêtre/);
  assert.match(endedMessage('gnome-lost') ?? '', /GNOME Shell/);
  assert.match(endedMessage('idle') ?? '', /cinq minutes/);
  assert.match(endedMessage('no-idle-monitor') ?? '', /inactivité/);
  assert.equal(endedMessage('portal-closed'), null, 'a stop from the GNOME indicator needs no message');
});

test('closing the preview window stops the sharing', t => {
  const h = harness(t);
  toPreview(h);
  h.press('preview-closed');
  h.exit();
  assert.deepEqual(h.seen.ended, ['preview-closed']);
});

test('a crash of the helper closes the preview', t => {
  const h = harness(t);
  toPreview(h);
  h.exit();
  assert.equal(h.seen.closed, 1);
  assert.equal(h.share.kind(), 'idle');
  assert.deepEqual(h.seen.ended, ['helper-exit']);
  assert.match(endedMessage('helper-exit') ?? '', /erreur/);
});

test('messages out of order stop the sharing as a protocol error', t => {
  const cases: HelperMessage[][] = [
    [{ event: 'frame', jpeg: JPEG }],
    [{ event: 'started' }],
    [{ event: 'selecting' }, { event: 'selecting' }],
    [{ event: 'selecting' }, { event: 'frame', jpeg: JPEG }],
    [{ event: 'selecting' }, { event: 'started' }, { event: 'started' }],
  ];
  for (const messages of cases) {
    const h = harness(t);
    h.share.start();
    h.ready();
    for (const message of messages) h.send(message);
    h.exit();
    assert.deepEqual(h.seen.ended, ['protocol'], JSON.stringify(messages.map(m => m.event)));
    assert.equal(h.seen.frames.length, 0);
    t.mock.timers.reset();
  }
});

test('a helper that never reaches the GNOME dialog times out; the person’s choice has no limit', t => {
  const slow = harness(t);
  slow.share.start();
  slow.ready();
  slow.tick(HELPER_START_MS);
  assert.equal(slow.share.kind(), 'stopping');
  slow.exit();
  assert.deepEqual(slow.seen.ended, ['timeout']);
  t.mock.timers.reset();

  const choosing = harness(t);
  choosing.share.start();
  choosing.ready();
  choosing.send({ event: 'selecting' });
  choosing.tick(HELPER_START_MS * 30);
  assert.equal(choosing.share.kind(), 'selecting');
});

test('nothing opens when the desktop cannot share or while sharing already runs', t => {
  const unsupported = harness(t, { unsupported: 'not-gnome-wayland' });
  unsupported.share.start();
  assert.deepEqual([unsupported.seen.previews, unsupported.seen.spawned, unsupported.seen.kinds.length], [0, 0, 0]);
  assert.deepEqual(unsupported.seen.ended, ['not-gnome-wayland']);
  t.mock.timers.reset();

  const busy = harness(t);
  busy.share.start();
  busy.ready();
  busy.share.start();
  assert.deepEqual([busy.seen.previews, busy.seen.spawned], [1, 1]);
  busy.share.stop('user');
  busy.share.start();
  assert.equal(busy.seen.spawned, 1, 'no new start while the helper is still stopping');
  t.mock.timers.reset();

  const broken = harness(t, { spawnThrows: true });
  broken.share.start();
  broken.ready();
  assert.equal(broken.share.kind(), 'idle');
  assert.equal(broken.seen.closed, 1);
  assert.deepEqual(broken.seen.ended, ['helper-exit']);
});

test('quitting waits for the helper to leave', async t => {
  const h = harness(t);
  await h.share.dispose();
  toPreview(h);
  let done = false;
  const disposed = h.share.dispose().then(() => { done = true; });
  await Promise.resolve();
  assert.equal(done, false);
  h.exit();
  await disposed;
  assert.deepEqual(h.seen.ended, ['quit']);
});

test('only GNOME on Wayland may share', () => {
  assert.equal(shareUnsupported('linux', { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }), null);
  assert.equal(shareUnsupported('linux', { XDG_SESSION_TYPE: 'x11', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }), 'not-gnome-wayland');
  assert.equal(shareUnsupported('linux', { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' }), 'not-gnome-wayland');
  assert.equal(shareUnsupported('linux', {}), 'not-gnome-wayland');
  assert.equal(shareUnsupported('darwin', { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'GNOME' }), 'not-gnome-wayland');
});
