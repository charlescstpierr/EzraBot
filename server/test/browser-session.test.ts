import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { Lookup } from '../src/browser-sandbox.js';
import {
  BROWSER_SESSION_LABEL, createBrowserSessionRegistry, podmanSessionDriver, type BrowserSessionRegistry, type BrowserSessionRegistryOptions, type Frame, type GestureRequest,
  type Gestured, type Scrolled, type SessionDriver, type SessionPage, type SessionResult,
} from '../src/browser-session.js';
import type { Podman, PodmanChannel, PodmanResult } from '../src/sandbox.js';
import { NOT_SENT, approvedGesture, askClick, bindAny, gestureLabel, noReveal, noTargets, plainFacts } from './fixtures/fake-session-driver.js';

const PUBLIC: Lookup = async () => [{ address: '93.184.215.14', family: 4 }];
const png = (width: number, height: number, fill = 0) => {
  const bytes = Buffer.alloc(40, fill);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};
const tick = (ms = 1) => new Promise(resolve => setTimeout(resolve, ms));
const code = (result: SessionResult<unknown>) => result.ok ? 'ok' : result.code;

/** Records every call that would reach a container; `overlap` counts pause and unpause calls that ran at the same time. */
function fakeDriver(options: { hold?: Promise<void>; delay?: () => number } = {}) {
  const calls: string[] = [];
  const frozen = new Map<string, boolean>();
  const frames = new Map<string, (png: Buffer) => void>();
  const navigations = new Map<string, () => void>();
  let running = 0;
  let overlap = 0;
  const step = async <T>(label: string, work: () => T): Promise<T> => {
    calls.push(label);
    running += 1;
    if (running > 1) overlap += 1;
    await tick(options.delay?.() ?? 1);
    running -= 1;
    return work();
  };
  const driver: SessionDriver = {
    async start({ containerName, onFrame, onNavigated }) {
      calls.push(`start ${containerName}`);
      frames.set(containerName, onFrame);
      navigations.set(containerName, onNavigated);
      frozen.set(containerName, false);
      const page: SessionPage = {
        navigate: async href => { calls.push(`navigate ${href}`); return { ok: true, value: undefined }; },
        inspect: bindAny,
        gesture: async (target, request, go) => {
          if (!go()) return NOT_SENT;
          calls.push(gestureLabel(target, request));
          if (request.action === 'click') await options.hold;
          return { ok: true, value: { sent: true } };
        },
        input: async input => { calls.push(`input ${JSON.stringify(input)}`); return { ok: true, value: undefined }; },
        snapshot: async () => { calls.push('snapshot'); return { ok: true, value: { url: 'https://example.com/', text: 'page', truncated: false } }; },
        targets: noTargets,
        reveal: noReveal,
        screenshot: async () => { calls.push('screenshot'); return { ok: true, value: { png: png(1280, 800), width: 1280, height: 800 } }; },
        close: async () => { calls.push(`close ${containerName}`); frozen.delete(containerName); return true; },
      };
      return { ok: true, value: page };
    },
    pause: name => step(`pause ${name}`, () => { frozen.set(name, true); return true; }),
    unpause: name => step(`unpause ${name}`, () => { frozen.set(name, false); return true; }),
    sweep: async () => 'dead',
  };
  return { driver, calls, frozen, frames, navigations, overlap: () => overlap, touched: () => calls.filter(call => !call.startsWith('start') && !call.startsWith('navigate')) };
}

const registryOver = (fake: ReturnType<typeof fakeDriver>, extra: Partial<BrowserSessionRegistryOptions> = {}) =>
  createBrowserSessionRegistry({ driver: fake.driver, lookup: PUBLIC, ...extra });

async function opened(registry: BrowserSessionRegistry, id: string, url = 'https://example.com/') {
  const result = await registry.open(id, url);
  assert.ok(result.ok, JSON.stringify(result));
  return result.ok ? result.value : assert.fail();
}

test('observation refuses mouse, keyboard and clipboard input at the server, awake or asleep, and nothing reaches the page', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  await opened(registry, 's1');
  const inputs = [
    { kind: 'mouse', x: 10, y: 10, type: 'down' }, { kind: 'keyboard', key: 'Enter', type: 'down' }, { kind: 'clipboard', text: 'secret' },
  ] as const;
  for (const input of inputs) assert.equal(code(await registry.dispatchInput('s1', input)), 'observe_only');
  assert.ok((await registry.suspend('s1')).ok);
  for (const input of inputs) assert.equal(code(await registry.dispatchInput('s1', input)), 'observe_only');
  assert.deepEqual(fake.touched().filter(call => !call.startsWith('pause')), [], 'no input and no wake reached the container');
  assert.equal(code(await registry.dispatchInput('missing', inputs[0])), 'not_found');
});

test('an active viewer or an action in flight keeps the session awake', async () => {
  let release = () => {};
  const fake = fakeDriver({ hold: new Promise(resolve => { release = resolve; }) });
  const registry = registryOver(fake);
  await opened(registry, 's1');
  assert.ok((await registry.addViewer('s1', 'v1')).ok);
  assert.equal(code(await registry.suspend('s1')), 'busy');
  assert.ok(registry.removeViewer('s1', 'v1'));

  const clicking = approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { x: 5, y: 5 } });
  assert.equal(registry.info('s1')?.inFlightActions, 1);
  assert.equal(code(await registry.suspend('s1')), 'busy');
  release();
  assert.ok((await clicking).ok);
  assert.ok((await registry.suspend('s1')).ok);
  assert.deepEqual(fake.calls.filter(call => call.startsWith('pause')).length, 1);
});

test('a viewer that arrives wakes a paused session and receives the latest frame, then each new one', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  const { containerName } = await opened(registry, 's1');
  fake.frames.get(containerName)!(png(1280, 800, 1));
  const suspended = await registry.suspend('s1');
  assert.ok(suspended.ok && suspended.value.mode === 'paused');
  assert.equal(fake.frozen.get(containerName), true);

  const seen: Frame[] = [];
  const woke = await registry.addViewer('s1', 'v1', frame => seen.push(frame));
  assert.ok(woke.ok && woke.value.mode === 'observing' && woke.value.generation > suspended.value.generation, JSON.stringify(woke));
  assert.equal(fake.frozen.get(containerName), false);
  fake.frames.get(containerName)!(png(1280, 800, 2));
  assert.deepEqual(seen.map(frame => frame.seq), [1, 2]);
  assert.ok((await registry.addViewer('s1', 'broken', () => { throw new Error('viewer gone'); })).ok);
  assert.deepEqual(registry.info('s1')?.viewers, ['v1'], 'a viewer whose callback throws is dropped');
  fake.frames.get(containerName)!(png(1280, 800, 3));
  assert.deepEqual(seen.map(frame => frame.seq), [1, 2, 3]);
  assert.deepEqual(registry.info('s1')?.viewers, ['v1']);
});

test('concurrent suspend and resume calls run one at a time and end in the state of the last call', async () => {
  for (const last of ['suspend', 'resume'] as const) {
    const fake = fakeDriver({ delay: () => Math.floor(Math.random() * 5) });
    const registry = registryOver(fake);
    const { containerName } = await opened(registry, 's1');
    const order = [...Array.from({ length: 12 }, (_, i) => (i % 2 ? 'resume' : 'suspend') as 'suspend' | 'resume'), last];
    const generations: number[] = [];
    await Promise.all(order.map(async op => {
      const result = await registry[op]('s1');
      assert.ok(result.ok, JSON.stringify(result));
      if (result.ok) generations.push(result.value.generation);
    }));
    assert.equal(fake.overlap(), 0, 'no pause ever ran beside an unpause');
    assert.equal(registry.info('s1')?.mode, last === 'suspend' ? 'paused' : 'observing');
    assert.equal(fake.frozen.get(containerName), last === 'suspend', 'the container matches the registry');
    assert.deepEqual(generations, [...generations].sort((x, y) => x - y), 'each later call sees an equal or later generation');
  }
});

test('the session cap refuses a new session and never evicts an open one', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake, { maxSessions: 2 });
  const first = await Promise.all(['a', 'b', 'x'].map(id => registry.open(id, 'https://example.com/')));
  assert.deepEqual(first.map(code), ['ok', 'ok', 'limit'], 'sessions still starting count toward the cap');
  const [c, d] = await Promise.all([registry.open('c', 'https://example.com/'), registry.open('d', 'https://example.com/')]);
  assert.deepEqual([code(c), code(d)], ['limit', 'limit']);
  assert.equal(registry.info('a')?.mode, 'observing');
  assert.equal(registry.info('b')?.mode, 'observing');
  assert.deepEqual(fake.calls.filter(call => call.startsWith('close')), []);
  assert.equal(code(await registry.open('a', 'https://example.com/')), 'exists');
  assert.ok((await registry.close('a')).ok);
  assert.ok((await registry.open('c', 'https://example.com/')).ok);
});

test('local, private, metadata, file and data addresses are refused before any container or DevTools call', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  const bad = [
    'http://127.0.0.1/', 'http://localhost:8080/', 'http://[::1]/', 'http://10.0.0.1/', 'http://172.16.0.1/', 'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/', 'file:///etc/passwd', 'data:text/html,<h1>x</h1>', 'DATA:text/html,x', 'javascript:alert(1)',
  ];
  for (const url of bad) assert.equal(code(await registry.open('s1', url)), 'bad_url', url);
  const resolvesPrivate = createBrowserSessionRegistry({ driver: fake.driver, lookup: async () => [{ address: '10.1.2.3', family: 4 }] });
  assert.equal(code(await resolvesPrivate.open('s1', 'https://rebind.example/')), 'bad_url');
  assert.deepEqual(fake.calls, [], 'no container started');

  await opened(registry, 's1');
  const before = fake.calls.length;
  for (const url of bad) assert.equal(code(await registry.navigate('s1', url)), 'bad_url', url);
  assert.equal(code(await registry.navigate('s1', 'https://other.example/')), 'other_host');
  assert.equal(fake.calls.length, before, 'no navigation reached the page');
  assert.ok((await registry.navigate('s1', 'https://example.com/next')).ok);
  assert.equal(fake.calls.at(-1), 'navigate https://example.com/next');

  const testing = registryOver(fakeDriver(), { allowDataUrlsForTest: true });
  assert.ok((await testing.open('d', 'data:text/html,ok')).ok);
  assert.equal(code(await testing.navigate('d', 'https://example.com/')), 'other_host', 'a data session never goes online');
});

test('agent actions check their input, and a paused session wakes for them in turn', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  const { containerName } = await opened(registry, 's1');
  assert.equal(code(await approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { x: -1, y: 0 } })), 'bad_input');
  assert.equal(code(await approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { x: Number.NaN, y: 0 } })), 'bad_input');
  assert.equal(code(await approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { selector: '' } })), 'bad_input');
  assert.equal(code(await approvedGesture(registry, 's1', { action: 'type', intent: 'tester le geste', hint: { focused: true }, text: 'x'.repeat(10_001) })), 'bad_input');
  for (const intent of ['', ' ouvrir', 'é'.repeat(161), 'ouvrir\nle lien', 'ouvrir \u202ele lien', 'ouvrir le\u200b lien']) {
    assert.equal(code(await approvedGesture(registry, 's1', { action: 'click', intent, hint: { x: 1, y: 1 } })), 'bad_input', `intent ${JSON.stringify(intent)}`);
  }
  assert.equal(code(await registry.snapshot('s1', { maxBytes: 0 })), 'bad_input');
  assert.ok((await registry.suspend('s1')).ok);
  const shot = await registry.screenshot('s1');
  assert.ok(shot.ok && shot.value.width === 1280);
  assert.deepEqual(fake.touched(), [`pause ${containerName}`, `unpause ${containerName}`, 'screenshot']);
  assert.equal(registry.info('s1')?.mode, 'observing');
  assert.equal(code(await approvedGesture(registry, 'missing', { action: 'click', intent: 'tester le geste', hint: { x: 1, y: 1 } })), 'not_found');
});

test('frames are kept one at a time, and a frame that is not a PNG or is too large is dropped', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake, { maxFrameBytes: 100 });
  const { containerName } = await opened(registry, 's1');
  const push = fake.frames.get(containerName)!;
  push(png(800, 600, 1));
  push(Buffer.from('not a png at all, not at all, not at all'));
  push(Buffer.concat([png(800, 600, 3), Buffer.alloc(200)]));
  push(png(640, 480, 4));
  const frame = registry.frame('s1');
  assert.deepEqual([frame?.seq, frame?.width, frame?.height, frame?.png[30]], [2, 640, 480, 4]);
});

test('idle sessions with no viewer go to sleep; close and closeAll remove every container and refuse new sessions', async () => {
  let clock = 1_000;
  const fake = fakeDriver();
  const registry = registryOver(fake, { idleMs: 60_000, now: () => clock });
  await opened(registry, 'quiet');
  await opened(registry, 'watched');
  assert.ok((await registry.addViewer('watched', 'v1')).ok);
  clock += 30_000;
  assert.deepEqual(await registry.suspendIdle(), []);
  clock += 31_000;
  assert.deepEqual(await registry.suspendIdle(), ['quiet']);
  assert.equal(registry.info('watched')?.mode, 'observing');

  assert.ok((await registry.close('quiet')).ok);
  assert.equal(registry.info('quiet'), null);
  assert.equal(code(await registry.suspend('quiet')), 'not_found');
  assert.equal(await registry.closeAll(), 'dead');
  assert.equal(fake.calls.filter(call => call.startsWith('close')).length, 2);
  assert.equal(code(await registry.open('new', 'https://example.com/')), 'closed');
});

/** A Podman whose container runs a Chromium that answers a session's DevTools calls and sends one screencast frame. */
function fakePodman() {
  const calls: string[][] = [];
  const seen: { method: string; params?: Record<string, unknown> }[] = [];
  const podman: Podman = async (args, options = {}) => {
    calls.push(args);
    if (args[0] === 'container') return { exitCode: 1, stdout: '', stderr: '' };
    if (args[0] !== 'run') return { exitCode: 0, stdout: '', stderr: '' };
    return new Promise<PodmanResult>(resolve => {
      const send = new PassThrough();
      const receive = new PassThrough();
      const reply = (message: Record<string, unknown>) => { if (!receive.writableEnded) receive.write(`${JSON.stringify(message)}\0`); };
      let buffered = '';
      send.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        for (let end = buffered.indexOf('\0'); end >= 0; end = buffered.indexOf('\0')) {
          const { id, method, params, sessionId } = JSON.parse(buffered.slice(0, end)) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
          buffered = buffered.slice(end + 1);
          seen.push({ method, ...(params ? { params } : {}) });
          if (method === 'Target.createTarget') reply({ id, result: { targetId: 't1' } });
          else if (method === 'Target.attachToTarget') reply({ id, result: { sessionId: 's1' } });
          else if (method === 'Page.startScreencast') {
            reply({ id, sessionId, result: {} });
            reply({ method: 'Page.screencastFrame', sessionId, params: { data: png(1280, 800).toString('base64'), sessionId: 41, metadata: {} } });
            // Two moves of the main frame, and two of a child frame that spend nothing.
            reply({ method: 'Page.frameNavigated', sessionId, params: { frame: { id: 't1', loaderId: 'l2', url: 'data:,' } } });
            reply({ method: 'Page.frameNavigated', sessionId, params: { frame: { id: 'f2', parentId: 't1', loaderId: 'l3', url: 'data:,' } } });
            reply({ method: 'Page.navigatedWithinDocument', sessionId, params: { frameId: 't1', url: 'data:,#suite' } });
            reply({ method: 'Page.navigatedWithinDocument', sessionId, params: { frameId: 'f2', url: 'data:,#cadre' } });
          } else if (method === 'Page.captureScreenshot') reply({ id, sessionId, result: { data: png(1280, 800).toString('base64') } });
          else if (method === 'Browser.close') { reply({ id, result: {} }); receive.end(); resolve({ exitCode: 0, stdout: '', stderr: '' }); }
          else reply({ id, sessionId, result: {} });
        }
      });
      options.kill?.addEventListener('abort', () => resolve({ exitCode: null, stdout: '', stderr: '' }), { once: true });
      options.channel?.({ send, receive } satisfies PodmanChannel);
    });
  };
  return { podman, calls, seen };
}

test('the Podman driver starts a labelled container with no mount, acknowledges every frame, and removes the container on close', async () => {
  const fake = fakePodman();
  const driver = podmanSessionDriver({ image: 'localhost/chromium:test', instanceId: 'unit', podman: fake.podman, stopGraceMs: 50 });
  const frames: Buffer[] = [];
  let moves = 0;
  const started = await driver.start({ containerName: 'mino-bss-1', target: { kind: 'data' }, onFrame: frame => frames.push(frame), onNavigated: () => { moves += 1; } });
  assert.ok(started.ok, JSON.stringify(started));
  if (!started.ok) return;
  await tick(5);
  assert.equal(moves, 2, 'a new document and a move within the main frame each spend the bound nodes; a child frame does not');
  const run = fake.calls.find(call => call[0] === 'run')!;
  assert.ok(run.includes(`${BROWSER_SESSION_LABEL}=unit`));
  assert.ok(run.includes('--network=none') && run.includes('--preserve-fds=2') && !run.includes('-v'));
  assert.ok(run.includes('--host-resolver-rules=MAP * ~NOTFOUND') && run.includes('--remote-debugging-pipe'));
  assert.equal(frames.length, 1);
  assert.deepEqual(fake.seen.find(message => message.method === 'Page.screencastFrameAck')?.params, { sessionId: 41 });
  const shot = await started.value.screenshot();
  assert.ok(shot.ok && shot.value.height === 800);
  assert.equal(await started.value.close(), true);
  assert.ok(fake.calls.some(call => call[0] === 'rm' && call.includes('mino-bss-1')));
});

test('close during an in-flight suspend or resume keeps the session closed', async () => {
  for (const op of ['suspend', 'resume'] as const) {
    const fake = fakeDriver();
    const registry = registryOver(fake);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { pause, unpause, start } = fake.driver;
    const blocked = op === 'suspend' ? 'pause' : 'unpause';
    fake.driver[blocked] = async name => { await gate; return (blocked === 'pause' ? pause : unpause)(name); };
    let modeAtRemoval: string | undefined;
    fake.driver.start = async options => {
      const started = await start(options);
      if (!started.ok) return started;
      const close = started.value.close;
      return { ok: true, value: { ...started.value, close: async () => { modeAtRemoval = registry.info('s1')?.mode; return close(); } } };
    };
    await opened(registry, 's1');
    if (op === 'resume') {
      fake.driver.pause = pause;
      assert.ok((await registry.suspend('s1')).ok);
      fake.driver.pause = async name => { await gate; return pause(name); };
    }
    const pending = registry[op]('s1');
    await tick(5);
    const closing = registry.close('s1');
    assert.equal(registry.info('s1')?.mode, 'closed');
    release();
    assert.equal(code(await pending), 'closed', `${op} reports closed`);
    assert.equal(modeAtRemoval, 'closed', `${op} never overwrote closed before the container was removed`);
    assert.equal(code(await closing), 'ok');
    assert.equal(registry.info('s1'), null);
  }
});

test('a turn that ends while a click or typing waits its turn never reaches the page', async () => {
  let release = () => {};
  const fake = fakeDriver({ hold: new Promise<void>(resolve => { release = resolve; }) });
  const registry = registryOver(fake);
  await opened(registry, 's1');
  const stopped = new AbortController();
  stopped.abort();
  assert.equal(code(await approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { x: 1, y: 1 } }, stopped.signal)), 'denied');
  assert.equal(code(await approvedGesture(registry, 's1', { action: 'type', intent: 'tester le geste', hint: { focused: true }, text: 'tard' }, stopped.signal)), 'denied');
  const first = approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { x: 2, y: 2 } });
  await tick(5);
  const cut = new AbortController();
  const queued = approvedGesture(registry, 's1', { action: 'type', intent: 'tester le geste', hint: { focused: true }, text: 'fantome' }, cut.signal);
  cut.abort();
  release();
  assert.equal(code(await first), 'ok');
  assert.equal(code(await queued), 'denied');
  assert.deepEqual(fake.calls.filter(call => call.startsWith('click') || call.startsWith('type')), ['click {"x":2,"y":2}'], 'only the step of the running turn reached the page');
});

test('a turn that ends while the approval wakes the session leaves no approval waiting on the PC', async () => {
  const fake = fakeDriver({ delay: () => 30 });
  const registry = registryOver(fake);
  await opened(registry, 's1');
  assert.ok((await registry.suspend('s1')).ok);
  const stopped = new AbortController();
  const asking = askClick(registry, 's1', '#ok', stopped.signal, 200);
  await tick(5);
  stopped.abort();
  assert.equal(code(await asking), 'denied');
  assert.equal(registry.info('s1')?.approval, null);
});

test('the PC shows the approval detail whole, built from the bound node and the exact text, and refuses one it could not show whole', async () => {
  const registry = registryOver(fakeDriver());
  await opened(registry, 's1');
  const ask = async (text: string) => {
    const proposal = await registry.inspect('s1', { action: 'type', intent: 'tester le geste', hint: { selector: '#champ' }, text });
    return proposal.ok ? registry.askApproval('s1', proposal.value) : proposal;
  };
  assert.equal(code(await ask('x'.repeat(801))), 'bad_input');
  assert.equal(code(await ask('')), 'bad_input');
  assert.equal(registry.info('s1')?.approval, null);
  const text = `${'é'.repeat(300)}${'😀'.repeat(200)}`;
  const asking = ask(text);
  for (let tries = 0; tries < 100 && !registry.info('s1')?.approval; tries += 1) await tick();
  const shown = registry.info('s1')!.approval!;
  assert.equal(shown.detail, `Saisir « ${text} » dans le bouton « Valider ». But du Bot : « tester le geste »`);
  assert.deepEqual(shown.target, { role: 'button', name: 'Valider', context: 'Commande 42', box: { x: 10, y: 20, width: 100, height: 40 } });
  registry.decideApproval('s1', shown.id, false);
  assert.equal(code(await asking), 'denied');
});

test('close ends the PC approval before it publishes closed, so the closed update shows none and a late answer approves nothing', async () => {
  const registry = registryOver(fakeDriver());
  await opened(registry, 's1');
  const asking = askClick(registry, 's1', '#payer');
  for (let tries = 0; tries < 100 && !registry.info('s1')?.approval; tries += 1) await tick();
  const shown = registry.info('s1')!.approval!;
  const seen: string[] = [];
  const late: string[] = [];
  registry.onChange(id => {
    const now = registry.info(id)!;
    seen.push(`${now.mode} approval=${now.approval !== null}`);
    if (now.mode === 'closed') late.push(code(registry.decideApproval(id, shown.id, true)));
  });
  assert.equal(code(await registry.close('s1')), 'ok');
  assert.equal(code(await asking), 'closed', 'the close, not a late answer, ends the agent wait');
  assert.deepEqual(seen, ['closed approval=false']);
  assert.deepEqual(late, ['closed']);
});

test('a close in the update that wakes the session for an approval leaves no approval on the closed session', async () => {
  const registry = registryOver(fakeDriver());
  await opened(registry, 's1');
  assert.ok((await registry.suspend('s1')).ok);
  const seen: string[] = [];
  let closing: Promise<SessionResult> | undefined;
  registry.onChange(id => {
    const now = registry.info(id);
    if (!now) return;
    seen.push(`${now.mode} approval=${now.approval !== null}`);
    if (now.mode === 'observing') closing ??= registry.close(id);
  });
  assert.equal(code(await askClick(registry, 's1', '#ok', undefined, 200)), 'closed');
  assert.deepEqual(seen, ['observing approval=false', 'closed approval=false']);
  assert.equal(code(await closing!), 'ok');
  assert.equal(registry.info('s1'), null);
});

async function shownClick(registry: BrowserSessionRegistry, id: string, signal?: AbortSignal, timeoutMs?: number) {
  const proposal = await registry.inspect(id, { action: 'click', intent: 'tester le geste', hint: { selector: '#ok' } }, signal);
  assert.ok(proposal.ok, JSON.stringify(proposal));
  const answer = registry.askApproval(id, proposal.value, signal, timeoutMs);
  for (let tries = 0; tries < 100 && !registry.info(id)?.approval; tries += 1) await tick();
  return { shown: registry.info(id)!.approval!, answer, proposal: proposal.value };
}

async function approvedClick(registry: BrowserSessionRegistry, id: string) {
  const { shown, answer } = await shownClick(registry, id);
  assert.equal(code(registry.decideApproval(id, shown.id, true)), 'ok');
  const token = await answer;
  assert.ok(token.ok);
  return token.value;
}

const gestures = (fake: ReturnType<typeof fakeDriver>) => fake.calls.filter(call => call.startsWith('click') || call.startsWith('type'));
const ALWAYS = () => true;

test('an approval token acts once: a second use, a forged token, a token of another session and an approval answered twice send nothing more', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  await opened(registry, 's1');
  await opened(registry, 's2');
  const { shown, answer } = await shownClick(registry, 's1');
  assert.equal(code(registry.decideApproval('s1', shown.id, true)), 'ok');
  assert.equal(code(registry.decideApproval('s1', shown.id, true)), 'not_found', 'a duplicate answer finds nothing');
  const token = await answer;
  assert.ok(token.ok);
  assert.deepEqual(Object.keys(token.value), ['approvalId'], 'the token carries the approval id only');
  assert.equal(code(await registry.perform('s2', token.value, ALWAYS)), 'stale_target', 'a token is bound to its own session');
  assert.equal(code(await registry.perform('s1', token.value, ALWAYS)), 'stale_target', 'a token tried on another session is spent');
  const again = await approvedClick(registry, 's1');
  assert.equal(code(await registry.perform('s1', again, ALWAYS)), 'ok');
  assert.equal(code(await registry.perform('s1', again, ALWAYS)), 'stale_target', 'a token acts once');
  assert.equal(code(await registry.perform('s1', Object.freeze({ approvalId: shown.id }), ALWAYS)), 'stale_target', 'a token copied by hand acts never');
  const proposal = await registry.inspect('s1', { action: 'click', intent: 'tester le geste', hint: { selector: '#ok' } });
  assert.ok(proposal.ok);
  assert.equal(code(await registry.perform('s1', proposal.value as never, ALWAYS)), 'stale_target', 'a proposal is not a token');
  assert.deepEqual(gestures(fake), ['click {"selector":"#ok"}']);
});

test('an approval that expires, or a session closed and reopened under the same id, leaves the old approval and its token spent', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  await opened(registry, 's1');
  const expiring = await shownClick(registry, 's1', undefined, 30);
  const expired = await expiring.answer;
  assert.equal(code(expired), 'timeout');
  assert.equal(registry.info('s1')?.approval, null);
  assert.equal(code(registry.decideApproval('s1', expiring.shown.id, true)), 'not_found', 'an expired approval cannot be approved');

  const pending = await shownClick(registry, 's1');
  const token = await approvedClick(registry, 's1').catch(() => null);
  assert.equal(token, null, 'a second approval is not shown while one waits');
  assert.equal(code(await registry.close('s1')), 'ok');
  assert.equal(code(await pending.answer), 'closed');
  await opened(registry, 's1');
  assert.equal(code(registry.decideApproval('s1', pending.shown.id, true)), 'not_found', 'the new session never answers the old approval');
  assert.equal(code(await registry.askApproval('s1', pending.proposal)), 'stale_target', 'the old proposal is spent');
  const old = await approvedClick(registry, 's1');
  assert.equal(code(await registry.close('s1')), 'ok');
  await opened(registry, 's1');
  assert.equal(code(await registry.perform('s1', old, ALWAYS)), 'stale_target', 'a token of the closed session acts never on the reopened one');
  assert.deepEqual(gestures(fake), []);
});

test('a takeover and its release between the approval and the gesture spend the token, though the session is observing again', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  await opened(registry, 's1');
  const token = await approvedClick(registry, 's1');
  const lease = await registry.requestTakeover('s1', { controllerId: 'alice' });
  assert.ok(lease.ok);
  assert.equal(code(await registry.perform('s1', token, ALWAYS)), 'human_control', 'refused while the person holds the session');
  const second = await approvedClick(registry, 's1').catch(() => null);
  assert.equal(second, null, 'no approval is asked while the person holds the session');
  assert.ok((await registry.releaseTakeover('s1', { reason: 'release', leaseId: lease.value.leaseId })).ok);
  const before = await registry.inspect('s1', { action: 'click', intent: 'tester le geste', hint: { selector: '#ok' } });
  assert.ok(before.ok);
  const lent = await approvedClick(registry, 's1');
  const again = await registry.requestTakeover('s1', { controllerId: 'alice' });
  assert.ok(again.ok);
  assert.ok((await registry.releaseTakeover('s1', { reason: 'release', leaseId: again.value.leaseId })).ok);
  assert.equal(registry.info('s1')?.mode, 'observing');
  assert.equal(code(await registry.perform('s1', lent, ALWAYS)), 'stale_target', 'the claim count moved: the token is stale after the release');
  assert.equal(code(await registry.askApproval('s1', before.value)), 'stale_target', 'a proposal made before a takeover is spent too');
  assert.deepEqual(gestures(fake), []);
});

test('a freeze between the approval and the gesture spends the token, and the stale gesture never wakes the container', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  const { containerName } = await opened(registry, 's1');
  const wakes = () => fake.calls.filter(call => call === `unpause ${containerName}`).length;
  const asleep = await approvedClick(registry, 's1');
  assert.ok((await registry.suspend('s1')).ok);
  assert.equal(code(await registry.perform('s1', asleep, ALWAYS)), 'stale_target');
  assert.equal(registry.info('s1')?.mode, 'paused');
  assert.equal(wakes(), 0, 'a stale approval never thaws the container');

  assert.ok((await registry.resume('s1')).ok);
  const woken = await approvedClick(registry, 's1');
  assert.ok((await registry.suspend('s1')).ok);
  assert.ok((await registry.resume('s1')).ok);
  assert.equal(registry.info('s1')?.mode, 'observing');
  const woke = wakes();
  assert.equal(code(await registry.perform('s1', woken, ALWAYS)), 'stale_target', 'a freeze and a wake meanwhile still spend the token');
  assert.equal(wakes(), woke);

  const failing = await approvedClick(registry, 's1');
  fake.driver.pause = async name => { fake.calls.push(`pause ${name}`); return false; };
  assert.equal(code(await registry.suspend('s1')), 'failed');
  assert.equal(registry.info('s1')?.mode, 'observing', 'the failed freeze left the session awake');
  const after = wakes();
  assert.equal(code(await registry.perform('s1', failing, ALWAYS)), 'stale_target', 'a freeze attempt counts even when Podman does not freeze');
  assert.equal(wakes(), after, 'a stale gesture never touches the container');
  assert.deepEqual(gestures(fake), []);
});

test('a navigation spends the waiting approval and every token, and the Podman driver reports each main-frame move', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  const { containerName } = await opened(registry, 's1');
  const pending = await shownClick(registry, 's1');
  fake.navigations.get(containerName)!();
  assert.equal(code(await pending.answer), 'stale_target', 'a move in the page ends the wait on the PC');
  assert.equal(registry.info('s1')?.approval, null);
  const token = await approvedClick(registry, 's1');
  fake.navigations.get(containerName)!();
  assert.equal(code(await registry.perform('s1', token, ALWAYS)), 'stale_target');
  const proposal = await registry.inspect('s1', { action: 'click', intent: 'tester le geste', hint: { selector: '#ok' } });
  assert.ok(proposal.ok);
  assert.ok((await registry.navigate('s1', 'https://example.com/b')).ok);
  assert.equal(code(await registry.askApproval('s1', proposal.value)), 'stale_target', 'a navigation the Bot asked spends the proposal too');
  assert.deepEqual(gestures(fake), []);
});

test('the final guard runs once, after the last wait: a desk that refuses then, or a turn that ends during the inspection, sends nothing', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  await opened(registry, 's1');
  let asked = 0;
  const refusing = await approvedClick(registry, 's1');
  assert.equal(code(await registry.perform('s1', refusing, () => { asked += 1; return false; })), 'denied');
  assert.equal(asked, 1, 'the desk is asked once, at the gesture');
  const stopped = new AbortController();
  const slow = registryOver(fakeDriver());
  await opened(slow, 's2');
  const inspecting = slow.inspect('s2', { action: 'click', intent: 'tester le geste', hint: { selector: '#ok' } }, stopped.signal);
  stopped.abort();
  assert.equal(code(await inspecting), 'denied', 'a turn that ends during the inspection gets no proposal');
  assert.equal(slow.info('s2')?.approval, null);
  assert.equal(code(await registry.perform('s1', Object.freeze({ approvalId: 'x' }), () => { asked += 1; return true; })), 'stale_target');
  assert.equal(asked, 1, 'a spent token never reaches the guard');
  assert.deepEqual(gestures(fake), []);
});

test('a scroll checks its direction, shows it to the PC on the bound page, and answers where the page stopped; a page that moved refuses it', async () => {
  const fake = fakeDriver();
  const view: Scrolled = { from: 0, to: 600, max: 1600, targets: [{ role: 'button', name: 'Confirmer', x: 640, y: 430 }], truncated: false };
  let answer: Gestured = { sent: true, scrolled: view };
  const driver: SessionDriver = {
    ...fake.driver,
    async start(input) {
      const started = await fake.driver.start(input);
      if (!started.ok) return started;
      const page: SessionPage = {
        ...started.value,
        inspect: async request => ({
          ok: true,
          value: {
            found: true, target: { role: 'document', name: 'Catalogue', context: 'Position 0 px sur 1600 px ; le pas fait 600 px.', box: { x: 0, y: 0, width: 1280, height: 800 }, ref: request },
            facts: request.action === 'scroll' ? null : plainFacts('Catalogue'),
          },
        }),
        gesture: async (_target, request, go) => {
          if (!go()) return NOT_SENT;
          fake.calls.push(`${request.action} ${'direction' in request ? request.direction : ''}`);
          return { ok: true, value: answer };
        },
      };
      return { ok: true, value: page };
    },
  };
  const registry = createBrowserSessionRegistry({ driver, lookup: PUBLIC });
  await opened(registry, 's1');
  const sideways = { action: 'scroll', direction: 'left' } as unknown as GestureRequest;
  assert.equal(code(await registry.inspect('s1', sideways)), 'bad_input', 'only up or down');
  const scroll = async (direction: 'up' | 'down') => {
    const proposal = await registry.inspect('s1', { action: 'scroll', direction });
    assert.ok(proposal.ok, JSON.stringify(proposal));
    const asking = registry.askApproval('s1', proposal.value);
    const shown = registry.info('s1')!.approval!;
    assert.deepEqual([shown.action, shown.detail, shown.target.role], ['scroll', `Faire défiler la page « Catalogue » vers le ${direction === 'down' ? 'bas' : 'haut'}`, 'document']);
    registry.decideApproval('s1', shown.id, true);
    const token = await asking;
    return token.ok ? registry.perform('s1', token.value, () => true) : token;
  };
  const moved = await scroll('down');
  assert.deepEqual(moved, { ok: true, value: { scrolled: view, changed: true, href: null } }, 'the page answers where it stopped, with its visible targets');
  answer = { sent: false, reason: 'a changé d’adresse ou de position depuis la demande au PC' };
  const drifted = await scroll('up');
  assert.equal(code(drifted), 'stale_target');
  assert.match(drifted.ok ? '' : drifted.message, /^La page a changé d’adresse ou de position depuis la demande au PC\. Rien n’a été fait\.$/);
  assert.deepEqual(fake.calls.filter(call => call.startsWith('scroll')), ['scroll down', 'scroll up']);
  answer = { sent: true };
  const clicked = await approvedClick(registry, 's1');
  assert.deepEqual(await registry.perform('s1', clicked, () => true), { ok: true, value: { scrolled: null, changed: false, href: null } }, 'a click answers no position');
});
