import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { createServer, request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY } from '../src/admission.js';
import { createBrowserSessionRegistry, type SessionChangeKind, type SessionDriver } from '../src/browser-session.js';
import { createChannelRuntime } from '../src/channel-runtime.js';
import { loadMascots } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import { createIntegrationsRuntime } from '../src/integrations-runtime.js';
import { createLiveHub } from '../src/live.js';
import { BrowserSchema } from '../src/live-protocol.js';
import type { Podman } from '../src/sandbox.js';
import { openStore } from '../src/store.js';
import { createActionDesk } from '../src/tool-desk.js';
import { createWorker } from '../src/worker.js';
import { fakeSessionDriver, PUBLIC_LOOKUP, syntheticPage } from './fixtures/fake-session-driver.js';
import { pcSession, sessionCookie } from './fixtures/pc-session.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const idleEngine: Engine = {
  status: () => ({ state: 'unavailable', message: 'Désactivé pour le test.' }),
  catalog: async () => ({ state: 'unavailable', message: 'Désactivé pour le test.' }),
  run: async () => ({ kind: 'cancelled' }),
  onUsage: () => () => {},
  close: async () => {},
};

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

type Frame = { event: string; data: unknown } | { comment: string } | { retry: number };

function parseFrames(text: string): Frame[] {
  return text.split('\n\n').filter(Boolean).map(block => {
    if (block.startsWith(':')) return { comment: block.slice(1).trim() };
    if (block.startsWith('retry: ')) return { retry: Number(block.slice(7)) };
    const event = /^event: (.*)$/m.exec(block)?.[1] ?? '';
    const data = /^data: (.*)$/m.exec(block)?.[1] ?? 'null';
    return { event, data: JSON.parse(data) };
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const address = probe.address();
  await new Promise<void>(r => probe.close(() => r()));
  return typeof address === 'object' && address ? address.port : 0;
}

function listenStream(port: number, options: { cookie?: string; host?: string } = {}): Promise<{ response: IncomingMessage; raw(): string; frames(): Frame[]; stop(): void }> {
  const host = options.host ?? `127.0.0.1:${port}`;
  const headers: Record<string, string> = { host };
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/stream', headers }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('error', () => {});
      done({ response, raw: () => text, frames: () => parseFrames(text), stop: () => req.destroy() });
    });
    req.on('error', fail);
    req.end();
  });
}

function fakeClient() {
  const sent: string[] = [];
  const res = {
    write: (chunk: string) => { sent.push(chunk); return true; },
    writableLength: 0,
    on: () => res,
    end: () => {},
    destroy: () => {},
  };
  return {
    res: res as never,
    sent,
    browserFrames: () => parseFrames(sent.join('')).filter(frame => 'event' in frame && frame.event === 'browser'),
  };
}

test('a session that opens, attaches, changes approval or closes announces a session change, while frames stay silent', async () => {
  const { sessions, emitFrame } = setup();
  const seen: string[] = [];
  sessions.onChange((id: string, kind: SessionChangeKind) => {
    seen.push(`${id} ${kind} ${sessions.info(id)?.mode ?? 'gone'}`);
  });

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
  const proposal = await sessions.inspect('s1', { action: 'click', intent: 'tester le geste', hint: { selector: '#ok' } });
  assert.equal(proposal.ok, true);
  assert.deepEqual(seen, [], 'inspecting an observing session does not announce a list change');
  const asking = sessions.askApproval('s1', proposal.value);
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

test('a successful navigation publishes the new address without a pending approval', async () => {
  const { sessions } = setup();
  try {
    assert.ok((await sessions.open('s1', 'https://example.com/')).ok);
    const addresses: string[] = [];
    sessions.onChange((id, kind) => {
      if (kind === 'session') addresses.push(sessions.info(id)?.url ?? '');
    });
    assert.ok((await sessions.navigate('s1', 'https://example.com/etape-2')).ok);
    assert.deepEqual(addresses, ['https://example.com/etape-2']);
  } finally {
    await sessions.closeAll();
  }
});

test('viewer arrivals and departures are marked as viewers only, while waking a paused session still announces a session change', async () => {
  const { sessions } = setup();
  assert.equal((await sessions.open('s1', 'https://example.com/')).ok, true);
  const seen: string[] = [];
  sessions.onChange((id: string, kind: SessionChangeKind) => {
    seen.push(`${id} ${kind} ${sessions.info(id)?.mode ?? 'gone'}`);
  });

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

test('publishBrowser sends an empty browser event and coalesces simultaneous and burst updates', async () => {
  const live = createLiveHub({ rev: 1, throttleMs: 40 });
  const client = fakeClient();
  live.attach(client.res);

  for (let i = 0; i < 8; i += 1) live.publishBrowser();
  await Promise.resolve();
  assert.equal(client.browserFrames().length, 1, 'simultaneous calls collapse into one signal');
  assert.deepEqual(BrowserSchema.parse((client.browserFrames()[0] as { data: unknown }).data), {});

  for (let i = 0; i < 6; i += 1) live.publishBrowser();
  assert.equal(client.browserFrames().length, 1, 'burst inside throttle window waits for one trailing signal');
  await sleep(70);
  assert.equal(client.browserFrames().length, 2, 'trailing signal fires once after window');
  live.close();
});

test('the PC stream guards browser signals like #250, leaks no session data, and ignores frames and viewers', async () => {
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-bss-live-'));
  const store = openStore({ path: join(dataDir, 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
  const worker = createWorker({ store, engines: { chat: idleEngine, doc: idleEngine } });
  const live = createLiveHub({ rev: store.rev, throttleMs: 0 });
  const { sessions, emitFrame } = setup();
  const off = sessions.onChange((_, kind) => {
    if (kind !== 'viewers') live.publishBrowser();
  });
  const server = createHttpServer({
    sessions: pcSession(port).sessions,
    store,
    worker,
    engine: idleEngine,
    port,
    root,
    csrfToken: 'a'.repeat(64),
    live,
    browserSessions: sessions,
  });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  try {
    const noSession = await listenStream(port);
    assert.equal(noSession.response.statusCode, 401, 'unauthenticated caller is refused');
    noSession.stop();

    const wrongHost = await listenStream(port, { cookie: sessionCookie(port), host: 'evil.example' });
    assert.equal(wrongHost.response.statusCode, 421, 'foreign Host is refused');
    wrongHost.stop();

    const stream = await listenStream(port, { cookie: sessionCookie(port) });
    assert.equal(stream.response.statusCode, 200);
    await sleep(30);
    const browserCount = () => stream.frames().filter(frame => 'event' in frame && frame.event === 'browser').length;
    assert.equal(browserCount(), 0);

    const opened = await sessions.open('secret-session-42', 'https://example.com/private-path');
    assert.equal(opened.ok, true);
    await sleep(30);
    assert.equal(browserCount(), 1);

    const beforeViewers = browserCount();
    emitFrame();
    emitFrame();
    assert.equal((await sessions.addViewer('secret-session-42', 'viewer-1')).ok, true);
    assert.equal(sessions.removeViewer('secret-session-42', 'viewer-1'), true);
    await sleep(30);
    assert.equal(browserCount(), beforeViewers, 'video frames and viewer changes send no browser event');

    const proposal = await sessions.inspect('secret-session-42', { action: 'type', intent: 'tester le geste', hint: { selector: '#ok' }, text: 'Confirmer-Secret' });
    assert.equal(proposal.ok, true);
    const asking = sessions.askApproval('secret-session-42', proposal.value);
    await sleep(30);
    assert.equal(browserCount(), beforeViewers + 1);
    const approvalId = sessions.info('secret-session-42')!.approval!.id;
    assert.equal(sessions.decideApproval('secret-session-42', approvalId, false).ok, true);
    await asking;
    await sleep(30);
    assert.equal(browserCount(), beforeViewers + 2);

    assert.equal((await sessions.close('secret-session-42')).ok, true);
    await sleep(30);
    assert.equal(browserCount(), beforeViewers + 3);

    const raw = stream.raw();
    assert.doesNotMatch(raw, /secret-session-42|private-path|Confirmer-Secret|Valider|Commande 42|mino-bss-/);
    for (const frame of stream.frames()) {
      if ('event' in frame && frame.event === 'browser') {
        assert.deepEqual(BrowserSchema.parse(frame.data), {});
      }
    }
    stream.stop();
  } finally {
    off();
    live.close();
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    await sessions.closeAll();
    await worker.close();
    store.close();
  }
});

test('integrations runtime signals on Podman enable, hot-replace, and disable, and closes replaced registries', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mino-bss-integ-'));
  const store = openStore({ path: join(dataDir, 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')), policy: DEFAULT_POLICY });
  const actions = createActionDesk({ store, provider: null, port: 4317, wake: () => {} });
  const worker = createWorker({ store, engines: { chat: idleEngine, doc: idleEngine } });
  const channels = createChannelRuntime({
    ledger: store.channels,
    onMessage: () => {},
    backoffMs: { initial: 10, max: 20 },
    pollTimeoutSeconds: 0,
    config: { telegram: null, slack: null, allowInsecureLoopbackForTest: true },
  });
  const podman: Podman = async () => ({ exitCode: 0, stdout: '', stderr: '' });
  let signals = 0;
  const runtime = createIntegrationsRuntime({
    store,
    actions,
    channels,
    dataDir,
    podman,
    phone: { worker, engine: idleEngine },
    log: () => {},
    onBrowserSessionsChange: () => { signals += 1; },
  });
  try {
    assert.equal(runtime.browserSessions(), undefined);
    await runtime.podman({ browserImage: 'localhost/browser:v1' });
    const first = runtime.browserSessions();
    assert.ok(first);
    assert.equal(signals, 1, 'enabling Podman notifies clients to leave 503');

    await runtime.podman({ browserImage: 'localhost/browser:v2' });
    const second = runtime.browserSessions();
    assert.ok(second && second !== first);
    assert.equal(signals, 2, 'hot-replacing the Podman driver notifies clients');
    const staleOpen = await first.open('stale', 'https://93.184.215.14/');
    assert.equal(staleOpen.ok, false);
    assert.equal(staleOpen.code, 'closed');
    assert.equal(signals, 2);

    await runtime.podman(null);
    assert.equal(runtime.browserSessions(), undefined);
    assert.equal(signals, 3, 'disabling Podman notifies clients');
    const disabledOpen = await second.open('stale-2', 'https://93.184.215.14/');
    assert.equal(disabledOpen.ok, false);
    assert.equal(disabledOpen.code, 'closed');
    assert.equal(signals, 3);

    await runtime.podman(null);
    assert.equal(signals, 3);
  } finally {
    await runtime.close();
    await channels.stop();
    await worker.close();
    await actions.close();
    store.close();
  }
});
