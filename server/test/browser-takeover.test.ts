import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { after, test, type TestContext } from 'node:test';
import type { Lookup } from '../src/browser-sandbox.js';
import {
  BROWSER_SESSION_LABEL, createBrowserSessionRegistry, podmanSessionDriver, type BrowserSessionRegistry, type BrowserSessionRegistryOptions, type SessionDriver,
  type SessionPage, type SessionResult,
} from '../src/browser-session.js';
import { createBrowserSessionHttpHandler } from '../src/browser-session-http.js';
import type { BrowserSessionReply } from '../src/browser-session-protocol.js';
import type { Podman, PodmanChannel, PodmanResult } from '../src/sandbox.js';
import { NOT_SENT, approvedGesture, askClick, bindAny, noReveal, noTargets } from './fixtures/fake-session-driver.js';

const CSRF = 'csrf-test-token';
const PUBLIC: Lookup = async () => [{ address: '93.184.215.14', family: 4 }];
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const code = (result: SessionResult<unknown>) => result.ok ? 'ok' : result.code;
const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
const settled = <T>(promise: Promise<T>, ms = 30) => Promise.race([promise.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))]);

async function until(check: () => boolean, ms = 5_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 10))) if (check()) return;
  assert.fail('the condition never held');
}

type Ok = Extract<BrowserSessionReply, { ok: true }>;
type Reply = Partial<Ok> & { ok: boolean; code?: string; error?: string };
const body = async (res: Response) => await res.json() as Reply;

/** `hold` keeps each agent click running until it resolves; `clickTimesOut` makes the click end the way a hung DevTools call does. */
function fakeDriver(options: { hold?: Promise<void>; clickTimesOut?: boolean; removalFailed?: boolean } = {}) {
  const calls: string[] = [];
  const driver: SessionDriver = {
    async start({ containerName }) {
      calls.push(`start ${containerName}`);
      const page: SessionPage = {
        navigate: async href => { calls.push(`navigate ${href}`); return { ok: true, value: undefined }; },
        inspect: bindAny,
        gesture: async (_target, request, go) => {
          if (!go()) return NOT_SENT;
          if (request.action === 'type') {
            calls.push(`type ${request.text}`);
            return { ok: true, value: { sent: true } };
          }
          calls.push('click');
          await options.hold;
          return options.clickTimesOut ? { ok: false, code: 'timeout', message: 'Chromium n’a pas répondu.' } : { ok: true, value: { sent: true } };
        },
        input: async input => { calls.push(`input ${JSON.stringify(input)}`); return { ok: true, value: undefined }; },
        snapshot: async () => { calls.push('snapshot'); return { ok: true, value: { url: 'https://example.com/', text: 'après la main', truncated: false } }; },
        targets: noTargets,
        reveal: noReveal,
        screenshot: async () => ({ ok: true, value: { png: PNG_MAGIC, width: 1, height: 1 } }),
        close: async () => { calls.push(`close ${containerName}`); return !options.removalFailed; },
      };
      return { ok: true, value: page };
    },
    pause: async name => { calls.push(`pause ${name}`); frozen.now = true; return true; },
    unpause: async name => { calls.push(`unpause ${name}`); frozen.now = false; return true; },
    sweep: async () => 'dead',
  };
  const frozen = { now: false };
  const count = (prefix: string) => calls.filter(call => call.startsWith(prefix)).length;
  return { driver, calls, count, frozen, inputs: () => calls.filter(call => call.startsWith('input ')) };
}

async function opened(registry: BrowserSessionRegistry, id = 's1', url = 'https://example.com/') {
  const result = await registry.open(id, url);
  assert.ok(result.ok, JSON.stringify(result));
}

const registryOver = (fake: ReturnType<typeof fakeDriver>, extra: Partial<BrowserSessionRegistryOptions> = {}) =>
  createBrowserSessionRegistry({ driver: fake.driver, lookup: PUBLIC, ...extra });

async function serve(registry: BrowserSessionRegistry) {
  let origin = '';
  const sameToken = (req: IncomingMessage) => { if (req.headers['x-mino-csrf'] !== CSRF) throw Object.assign(new Error('Session expirée.'), { status: 403 }); };
  const handle = createBrowserSessionHttpHandler({
    registry,
    conversation: () => null,
    checkLocalGet: sameToken,
    checkLocalPost: req => {
      if (req.headers.origin !== origin) throw Object.assign(new Error('Origine refusée.'), { status: 403 });
      sameToken(req);
    },
  });
  const server: Server = createServer((req, res) => {
    handle(req, res, new URL(req.url ?? '/', 'http://127.0.0.1')).then(handled => { if (!handled) res.writeHead(404).end(); }, () => res.writeHead(500).end());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  origin = base;
  const call = (method: string, path: string, payload?: unknown, headers: Record<string, string> = {}) => fetch(`${base}/api/browser-sessions${path}`, {
    method,
    headers: { 'x-mino-csrf': CSRF, origin: base, ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  const stream = async (id: string, controllerId?: string) => {
    const controller = new AbortController();
    const query = controllerId ? `?controllerId=${controllerId}` : '';
    const res = await fetch(`${base}/api/browser-sessions/${id}/stream${query}`, { headers: { 'x-mino-csrf': CSRF }, signal: controller.signal });
    const modes: string[] = [];
    void (async () => {
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += value;
          for (let cut = buffer.indexOf('\n\n'); cut >= 0; cut = buffer.indexOf('\n\n')) {
            const block = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            const data = /^data: (.+)$/m.exec(block)?.[1];
            if (/^event: session$/m.test(block) && data) modes.push((JSON.parse(data) as { mode: string }).mode);
          }
        }
      } catch {}
    })();
    return { res, modes, close: () => controller.abort() };
  };
  return { base, call, stream, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

test('a takeover during an agent action blocks new actions at once, waits for that action, and grants the lease only after it ends', async () => {
  let release = () => {};
  const fake = fakeDriver({ hold: new Promise(resolve => { release = resolve; }) });
  const registry = registryOver(fake);
  await opened(registry);
  const before = registry.info('s1')!.generation;

  const running = approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { x: 5, y: 5 } });
  await until(() => fake.count('click') === 1);
  const queued = approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { x: 6, y: 6 } });
  const taking = registry.requestTakeover('s1', { controllerId: 'alice' });
  assert.equal(registry.info('s1')?.mode, 'pausing_agent', 'the claim lands before any wait');
  assert.equal(code(await approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { x: 7, y: 7 } })), 'takeover_pending');
  assert.equal(code(await registry.navigate('s1', 'https://example.com/b')), 'takeover_pending');
  assert.equal(code(await registry.suspend('s1')), 'busy');
  assert.equal(await settled(taking), false, 'no lease while the agent action is still running');

  release();
  assert.equal(code(await running), 'ok', 'the action in flight finishes');
  assert.equal(code(await queued), 'takeover_pending', 'an action still waiting its turn is refused there, never run');
  const lease = await taking;
  assert.ok(lease.ok, JSON.stringify(lease));
  assert.equal(registry.info('s1')?.mode, 'control');
  assert.equal(lease.value.generation, registry.info('s1')?.generation);
  assert.ok(lease.value.generation > before);
  assert.match(lease.value.leaseId, /^[0-9a-f-]{36}$/);
  assert.equal(fake.count('click'), 1, 'only the action already running reached the page');
  assert.equal(code(await approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { x: 8, y: 8 } })), 'human_control');
  assert.equal(code(await registry.suspend('s1')), 'busy', 'a session under human control never freezes');
  assert.equal(fake.count('pause'), 0);
});

test('a takeover that lands between the approval and the departure never reaches the final guard: no right to act leaves', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  await opened(registry);
  const proposal = await registry.inspect('s1', { action: 'click', intent: 'tester le geste', hint: { x: 5, y: 5 } });
  assert.ok(proposal.ok);
  const asked = registry.askApproval('s1', proposal.value);
  registry.decideApproval('s1', registry.info('s1')!.approval!.id, true);
  const token = await asked;
  assert.ok(token.ok);
  const lease = await registry.requestTakeover('s1', { controllerId: 'alice' });
  assert.ok(lease.ok, JSON.stringify(lease));
  let guards = 0;
  const late = await registry.perform('s1', token.value, () => { guards += 1; return true; });
  assert.equal(code(late), 'human_control');
  assert.equal(guards, 0, 'the desk never departs the permit, so the right to act is released and no receipt is written');
  assert.equal(fake.count('click'), 0);
});

test('a slow pause times out and a failed or uncertain pause is refused; each leaves the session observing with no lease', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  await opened(registry);
  const slow = await registry.requestTakeover('s1', { controllerId: 'alice', pauseTimeoutMs: 30, confirmAgentPause: () => new Promise(() => {}) });
  assert.equal(code(slow), 'pause_timeout');
  assert.equal(registry.info('s1')?.mode, 'observing');

  for (const confirmAgentPause of [async () => false, async () => 'unknown' as const, async () => { throw new Error('agent gone'); }]) {
    assert.equal(code(await registry.requestTakeover('s1', { controllerId: 'alice', confirmAgentPause })), 'pause_failed');
    assert.equal(registry.info('s1')?.mode, 'observing');
    assert.equal(code(await registry.dispatchInput('s1', { kind: 'mouse', x: 1, y: 1, type: 'click' })), 'observe_only');
  }

  let release = () => {};
  const held = fakeDriver({ hold: new Promise(resolve => { release = resolve; }) });
  const busy = registryOver(held, { pauseTimeoutMs: 30 });
  await opened(busy);
  const clicking = approvedGesture(busy, 's1', { action: 'click', intent: 'tester le geste', hint: { x: 1, y: 1 } });
  await until(() => held.count('click') === 1);
  assert.equal(code(await busy.requestTakeover('s1', { controllerId: 'alice' })), 'pause_timeout', 'an agent action that outlasts the timeout refuses control');
  assert.equal(busy.info('s1')?.mode, 'observing');
  release();
  assert.equal(code(await clicking), 'ok');
  assert.equal(code(await approvedGesture(busy, 's1', { action: 'click', intent: 'tester le geste', hint: { x: 2, y: 2 } })), 'ok', 'the agent works again after a refused takeover');
  assert.deepEqual(fake.inputs(), []);
  assert.deepEqual(held.inputs(), []);
});

test('a takeover wakes a paused session, and closing the session ends the lease', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  await opened(registry);
  assert.ok((await registry.suspend('s1')).ok);
  const lease = await registry.requestTakeover('s1', { controllerId: 'alice' });
  assert.ok(lease.ok);
  assert.equal(fake.count('unpause'), 1);
  assert.ok((await registry.close('s1')).ok);
  assert.equal(code(await registry.dispatchInput('s1', { kind: 'text', text: 'x' }, lease.value)), 'not_found');
  assert.deepEqual(fake.inputs(), []);
});

test('two concurrent controllers over HTTP: one 200 with a lease, one 409 conflict, and only the winner reaches the page', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  const http = await serve(registry);
  try {
    await opened(registry);
    const [first, second] = await Promise.all(['alice', 'bob'].map(controllerId => http.call('POST', '/s1/takeover', { controllerId })));
    const replies = [{ res: first!, reply: await body(first!) }, { res: second!, reply: await body(second!) }];
    assert.deepEqual(replies.map(({ res }) => res.status).sort(), [200, 409]);
    const winner = replies.find(({ res }) => res.status === 200)!.reply;
    const loser = replies.find(({ res }) => res.status === 409)!.reply;
    assert.equal(loser.code, 'conflict');
    assert.equal(winner.session?.mode, 'control');
    assert.ok(winner.lease && !('controllerId' in winner.lease));

    const again = await http.call('POST', '/s1/takeover', { controllerId: 'carol' });
    assert.equal(again.status, 409);
    assert.equal((await body(again)).code, 'conflict');
    const blind = await http.call('POST', '/s1/input', { kind: 'mouse', x: 10, y: 10, type: 'click' });
    assert.equal(blind.status, 409);
    assert.equal((await body(blind)).code, 'stale_lease');
    const { leaseId, generation } = winner.lease!;
    const sent = await http.call('POST', '/s1/input', { kind: 'mouse', x: 10, y: 10, type: 'click', leaseId, generation });
    assert.equal(sent.status, 200);
    assert.deepEqual(fake.inputs(), ['input {"kind":"mouse","x":10,"y":10,"type":"click"}']);
  } finally {
    await http.close();
  }
});

test('a stale lease id or generation gets 409 stale_lease and sends nothing; the clipboard stays closed under a valid lease', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  const http = await serve(registry);
  try {
    await opened(registry);
    const taken = await body(await http.call('POST', '/s1/takeover', { controllerId: 'alice' }));
    const { leaseId, generation } = taken.lease!;
    const click = { kind: 'mouse', x: 100, y: 100, type: 'click' };
    for (const proof of [{ leaseId: randomUUID(), generation }, { leaseId, generation: generation - 1 }, { leaseId, generation: generation + 1 }, {}]) {
      const res = await http.call('POST', '/s1/input', { ...click, ...proof });
      assert.equal(res.status, 409, JSON.stringify(proof));
      assert.equal((await body(res)).code, 'stale_lease');
    }
    const clipboard = await http.call('POST', '/s1/input', { kind: 'clipboard', text: 'secret', leaseId, generation });
    assert.equal(clipboard.status, 403);
    assert.equal((await body(clipboard)).code, 'clipboard_disabled');
    const outside = await http.call('POST', '/s1/input', { kind: 'mouse', x: 1280, y: 10, type: 'click', leaseId, generation });
    assert.equal(outside.status, 400, 'a click outside the 1280×800 page is refused');
    assert.deepEqual(fake.inputs(), [], 'no stale, clipboard or out-of-page input reached the page');

    for (const input of [{ kind: 'text', text: 'bonjour' }, { kind: 'keyboard', key: 'Enter', type: 'press' }]) {
      assert.equal((await http.call('POST', '/s1/input', { ...input, leaseId, generation })).status, 200);
    }
    assert.equal(fake.inputs().length, 2);
    const wrong = await http.call('POST', '/s1/release', { leaseId: randomUUID() });
    assert.equal(wrong.status, 409);
    assert.equal((await body(wrong)).code, 'stale_lease');
    assert.equal(registry.info('s1')?.mode, 'control', 'a wrong lease id never releases the session');
  } finally {
    await http.close();
  }
});

test('a controller that disconnects its stream, or a revoke, returns the session to observing and the old lease gets 403 observe_only', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  const http = await serve(registry);
  try {
    await opened(registry);
    const watcher = await http.stream('s1');
    const controller = await http.stream('s1', 'alice');
    assert.equal(controller.res.status, 200);
    const taken = await body(await http.call('POST', '/s1/takeover', { controllerId: 'alice' }));
    const proof = { leaseId: taken.lease!.leaseId, generation: taken.lease!.generation };
    await until(() => watcher.modes.includes('control'));
    assert.equal((await http.call('POST', '/s1/suspend')).status, 409);

    controller.close();
    await until(() => registry.info('s1')?.mode === 'observing');
    await until(() => watcher.modes.at(-1) === 'observing');
    assert.ok(registry.info('s1')!.generation > proof.generation, 'the disconnect moved the generation past the old lease');
    const late = await http.call('POST', '/s1/input', { kind: 'mouse', x: 1, y: 1, type: 'click', ...proof });
    assert.equal(late.status, 403);
    assert.equal((await body(late)).code, 'observe_only');

    const second = await body(await http.call('POST', '/s1/takeover', { controllerId: 'bob' }));
    assert.equal(second.session?.mode, 'control');
    const revoked = await http.call('POST', '/s1/release', {});
    assert.equal(revoked.status, 200);
    assert.equal((await body(revoked)).session?.mode, 'observing');
    const old = await http.call('POST', '/s1/input', { kind: 'text', text: 'x', leaseId: second.lease!.leaseId, generation: second.lease!.generation });
    assert.equal(old.status, 403);
    assert.equal((await body(old)).code, 'observe_only');
    assert.equal(code(await approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { x: 1, y: 1 } })), 'ok', 'the agent acts again once the session is back to observing');
    assert.deepEqual(fake.inputs(), []);
    watcher.close();
  } finally {
    await http.close();
  }
});

test('an agent click with an unknown outcome is recorded once and never replayed; release returns a fresh snapshot', async () => {
  const fake = fakeDriver({ clickTimesOut: true });
  const registry = registryOver(fake);
  const http = await serve(registry);
  try {
    await opened(registry);
    assert.equal(code(await approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { x: 3, y: 3 } })), 'timeout');
    const taken = await body(await http.call('POST', '/s1/takeover', { controllerId: 'alice' }));
    const { leaseId, generation } = taken.lease!;
    assert.equal((await http.call('POST', '/s1/input', { kind: 'text', text: 'saisi à la main', leaseId, generation })).status, 200);
    const snapshotsBefore = fake.count('snapshot');

    const released = await http.call('POST', '/s1/release', { leaseId });
    assert.equal(released.status, 200);
    const reply = await body(released);
    assert.equal(reply.session?.mode, 'observing');
    assert.deepEqual(reply.snapshot, { url: 'https://example.com/', text: 'après la main', truncated: false });
    assert.equal(fake.count('snapshot'), snapshotsBefore + 1, 'the release read the page after the person left it');
    assert.deepEqual(reply.uncertainActions?.map(({ action, status }) => ({ action, status })), [{ action: 'click', status: 'unknown' }]);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(fake.count('click'), 1, 'the uncertain click was never sent again');
    const twice = await http.call('POST', '/s1/release', { leaseId });
    assert.equal(twice.status, 409, 'a used lease cannot release twice');
    assert.equal((await body(twice)).code, 'stale_lease');
  } finally {
    await http.close();
  }
});

const IMAGE = process.env.MINO_BROWSER_IMAGE?.trim() ?? '';
const podman = (...args: string[]) => spawnSync('podman', args, { encoding: 'utf8' });
const skip = !IMAGE ? 'MINO_BROWSER_IMAGE n’est pas défini : la prise de main sur une vraie session Chromium n’est pas vérifiée.'
  : podman('info', '--format', '{{.Host.Security.Rootless}}').stdout.trim() !== 'true' ? 'Podman rootless est absent.'
  : podman('image', 'exists', IMAGE).status !== 0 ? `L’image ${IMAGE} est absente.`
  : false;
const instanceId = `live-takeover-${randomUUID()}`;
const labeled = () => podman('ps', '-a', '--filter', `label=${BROWSER_SESSION_LABEL}=${instanceId}`, '--format', '{{.Names}}').stdout.trim().split('\n').filter(Boolean);
const live = skip ? null : createBrowserSessionRegistry({ driver: podmanSessionDriver({ image: IMAGE, instanceId, stopGraceMs: 2_000 }), allowDataUrlsForTest: true });
after(async () => {
  if (!live) return;
  await live.closeAll();
  assert.deepEqual(labeled(), [], 'no session container of this run is left');
});

const PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<body style="margin:0;background:#fff">
<button id="go" style="position:absolute;left:0;top:0;width:400px;height:200px;border:0;background:#ccc" onclick="document.body.style.background='#0a0';document.getElementById('count').textContent='clics='+(++window.clicks)">go</button>
<input id="field" style="position:absolute;left:0;top:300px;width:400px;height:60px" oninput="document.getElementById('echo').textContent='saisi='+this.value">
<p id="count" style="position:absolute;top:400px">clics=0</p><p id="echo" style="position:absolute;top:450px">saisi=</p>
<script>window.clicks = 0</script>
</body>`)}`;

test('a real Chromium session: observation refuses a click, the lease drives real mouse and keys, release reads the edit, the old lease is refused', { skip }, async () => {
  const registry = live!;
  const http = await serve(registry);
  try {
    const opened = await registry.open('live-takeover', PAGE);
    assert.ok(opened.ok, JSON.stringify(opened));
    const latest = () => registry.frame('live-takeover');
    await until(() => latest() !== null, 15_000);
    const before = latest()!;
    assert.ok(before.png.subarray(0, 8).equals(PNG_MAGIC));

    const observed = await http.call('POST', '/live-takeover/input', { kind: 'mouse', x: 200, y: 100, type: 'click' });
    assert.equal(observed.status, 403);
    assert.equal((await body(observed)).code, 'observe_only');

    const taken = await http.call('POST', '/live-takeover/takeover', { controllerId: 'human-1' });
    assert.equal(taken.status, 200);
    const { lease, session } = await body(taken);
    assert.equal(session?.mode, 'control');
    const proof = { leaseId: lease!.leaseId, generation: lease!.generation };
    for (const input of [
      { kind: 'mouse', x: 200, y: 100, type: 'click' }, { kind: 'mouse', x: 200, y: 330, type: 'click' }, { kind: 'text', text: 'bonjourx' },
      { kind: 'keyboard', key: 'Backspace', type: 'press' },
    ]) {
      const res = await http.call('POST', '/live-takeover/input', { ...input, ...proof });
      assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    }
    await until(() => latest()!.seq > before.seq && !latest()!.png.equals(before.png), 15_000);
    console.log(`screencast PNG before seq ${before.seq} (${before.png.length} bytes) after seq ${latest()!.seq} (${latest()!.png.length} bytes)`);

    const released = await http.call('POST', '/live-takeover/release', { leaseId: proof.leaseId });
    assert.equal(released.status, 200);
    const reply = await body(released);
    assert.equal(reply.session?.mode, 'observing');
    assert.match(reply.snapshot?.text ?? '', /clics=1/);
    assert.match(reply.snapshot?.text ?? '', /saisi=bonjour(?!x)/);
    console.log(`release snapshot: ${JSON.stringify(reply.snapshot?.text.match(/clics=\d+|saisi=\S*/g))}`);

    const stale = await http.call('POST', '/live-takeover/input', { kind: 'mouse', x: 200, y: 100, type: 'click', ...proof });
    assert.equal(stale.status, 403);
    assert.equal((await body(stale)).code, 'observe_only');
    const after = await registry.snapshot('live-takeover');
    assert.ok(after.ok && /clics=1/.test(after.value.text), 'the refused click never reached the page');

    const closed = await http.call('DELETE', '/live-takeover');
    assert.equal(closed.status, 200);
    assert.deepEqual(labeled(), [], 'DELETE removed the container');
  } finally {
    await http.close();
  }
});

test('a takeover that lands while Podman freezes the session thaws it first: the lease never comes with a frozen container', async () => {
  for (const thaws of [true, false]) {
    const fake = fakeDriver();
    const registry = registryOver(fake);
    await opened(registry);
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { pause, unpause } = fake.driver;
    let freezing = false;
    fake.driver.pause = async name => { freezing = true; await gate; return pause(name); };
    fake.driver.unpause = async name => { await unpause(name); if (thaws) return true; fake.frozen.now = true; return false; };
    const suspending = registry.suspend('s1');
    await until(() => freezing);
    const taking = registry.requestTakeover('s1', { controllerId: 'alice' });
    assert.equal(registry.info('s1')?.mode, 'pausing_agent');
    release();
    const [suspended, lease] = await Promise.all([suspending, taking]);
    assert.equal(code(suspended), thaws ? 'busy' : 'failed', 'the suspend gives way to the takeover');
    if (thaws) {
      assert.ok(lease.ok, JSON.stringify(lease));
      assert.equal(fake.frozen.now, false, 'the container is thawed when the lease is granted');
      assert.equal(registry.info('s1')?.mode, 'control');
      assert.equal(code(await registry.dispatchInput('s1', { kind: 'text', text: 'x' }, lease.value)), 'ok');
    } else {
      assert.equal(code(lease), 'failed', 'no lease while Podman cannot thaw the container');
      assert.equal(registry.info('s1')?.mode, 'paused', 'the registry says what the container is');
      assert.equal(code(await registry.dispatchInput('s1', { kind: 'text', text: 'x' })), 'observe_only');
    }
  }
});

test('navigate under human control is refused before the DNS lookup, and a takeover during the lookup refuses it after', async () => {
  let lookups = 0;
  let answer = () => {};
  let slow = false;
  const lookup: Lookup = async (...args) => {
    lookups += 1;
    if (slow) await new Promise<void>(resolve => { answer = resolve; });
    return PUBLIC(...args);
  };
  const fake = fakeDriver();
  const registry = registryOver(fake, { lookup });
  await opened(registry);
  const before = lookups;
  slow = true;

  const lease = await registry.requestTakeover('s1', { controllerId: 'alice' });
  assert.ok(lease.ok);
  const navigating = registry.navigate('s1', 'https://example.com/b');
  assert.equal(await settled(navigating), true, 'the refusal never waits for DNS');
  assert.equal(code(await navigating), 'human_control');
  assert.equal(lookups, before, 'no DNS lookup under human control');
  assert.ok((await registry.releaseTakeover('s1', { reason: 'release', leaseId: lease.value.leaseId })).ok);

  const stale = registry.navigate('s1', 'https://example.com/c');
  await until(() => lookups === before + 1);
  const again = await registry.requestTakeover('s1', { controllerId: 'bob' });
  assert.ok(again.ok);
  assert.ok((await registry.releaseTakeover('s1', { reason: 'release', leaseId: again.value.leaseId })).ok);
  assert.equal(registry.info('s1')?.mode, 'observing');
  answer();
  assert.equal(code(await stale), 'human_control', 'a navigate that started before the takeover never runs after it');
  assert.deepEqual(fake.calls.filter(call => call.startsWith('navigate')), ['navigate https://example.com/'], 'only the open navigated');
});

/**
 * A Podman whose Chromium answers the exact-node protocol: one button bound by any hint. The `held`-th DevTools call whose label
 * is `label` waits for `answer()`. A gesture command is labelled `gesture`; every other call by its method.
 */
function slowCdpPodman(label: string, held = 1, role = 'button', ignored = false, backendDOMNodeId = 7) {
  const seen: string[] = [];
  let answer = () => {};
  let hold = () => {};
  const holding = new Promise<void>(resolve => { hold = resolve; });
  const podman: Podman = async (args, options = {}) => {
    if (args[0] !== 'run') return { exitCode: 0, stdout: '', stderr: '' };
    return new Promise<PodmanResult>(resolve => {
      const send = new PassThrough();
      const receive = new PassThrough();
      const reply = (message: Record<string, unknown>) => { if (!receive.writableEnded) receive.write(`${JSON.stringify(message)}\0`); };
      const results: Record<string, unknown> = {
        'Target.createTarget': { targetId: 't1' }, 'Target.attachToTarget': { sessionId: 's1' }, 'Page.navigate': { frameId: 't1' },
        'Page.createIsolatedWorld': { executionContextId: 1 }, 'Runtime.evaluate': { result: { type: 'object', subtype: 'node', objectId: 'n1' } },
        'DOM.describeNode': { node: { backendNodeId: 7 } }, 'DOM.resolveNode': { object: { objectId: 'n2' } },
        'Accessibility.getPartialAXTree': { nodes: [{ ignored, backendDOMNodeId, role: { value: role }, name: { value: 'Valider' } }] },
        'Runtime.callFunctionOn': {
          result: { value: { print: '[]', depth: 0, context: 'Commande 42', box: [0, 0, 10, 10], facts: { visibleText: 'Valider', ariaLabel: '', href: '', pageHost: '', nearby: [] } } },
        },
        gesture: { result: { value: { sent: true } } },
      };
      let buffered = '';
      send.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        for (let end = buffered.indexOf('\0'); end >= 0; end = buffered.indexOf('\0')) {
          const { id, method, params, sessionId } = JSON.parse(buffered.slice(0, end)) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
          buffered = buffered.slice(end + 1);
          const step = method === 'Runtime.callFunctionOn' && Array.isArray(params?.arguments) && params.arguments.length === 5 ? 'gesture' : method;
          seen.push(step);
          const result = { id, ...(sessionId ? { sessionId } : {}), result: results[step] ?? {} };
          if (method === 'Browser.close') { reply(result); receive.end(); resolve({ exitCode: 0, stdout: '', stderr: '' }); }
          else if (step === label && seen.filter(call => call === label).length === held) { answer = () => reply(result); hold(); }
          else reply(result);
        }
      });
      options.kill?.addEventListener('abort', () => resolve({ exitCode: null, stdout: '', stderr: '' }), { once: true });
      options.channel?.({ send, receive } satisfies PodmanChannel);
    });
  };
  return { podman, seen, holding, answer: () => answer() };
}

const drained = () => new Promise(resolve => setImmediate(resolve));

function stoppedClock(t: TestContext) {
  let now = performance.now();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  return (ms: number) => { now += ms; t.mock.timers.tick(ms); };
}

async function timesOutWhileHeld(fake: ReturnType<typeof slowCdpPodman>, gesture: Promise<SessionResult<unknown>>, advance: (ms: number) => void, budgetMs: number) {
  let outcome = 'waiting';
  const settled = gesture.then(result => { outcome = code(result); });
  await Promise.race([fake.holding, settled]);
  advance(budgetMs - 1);
  await drained();
  assert.equal(outcome, 'waiting');
  advance(1);
  await drained();
  assert.equal(outcome, 'timeout');
}

async function observeLateReply(fake: ReturnType<typeof slowCdpPodman>, advance: (ms: number) => void) {
  fake.answer();
  await drained();
  advance(50);
  await drained();
}

test('an agent gesture whose node check times out never sends the gesture, even once the late reply comes', async t => {
  const advance = stoppedClock(t);
  for (const action of ['click', 'type'] as const) {
    const fake = slowCdpPodman('Accessibility.getPartialAXTree', 2, action === 'click' ? 'button' : 'textbox');
    const registry = createBrowserSessionRegistry({
      driver: podmanSessionDriver({ image: 'localhost/chromium:test', instanceId: 'unit', podman: fake.podman, actionTimeoutMs: 50, stopGraceMs: 50 }),
      allowDataUrlsForTest: true,
    });
    assert.ok((await registry.open('s1', 'data:text/html,x')).ok);
    const gesture = action === 'click' ? approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { x: 10, y: 10 } }) : approvedGesture(registry, 's1', { action: 'type', intent: 'tester le geste', hint: { selector: '#field' }, text: 'agent' });
    await timesOutWhileHeld(fake, gesture, advance, 50);
    const lease = await registry.requestTakeover('s1', { controllerId: 'alice' });
    assert.ok(lease.ok, 'the person gets the session while the check is still unanswered');
    await observeLateReply(fake, advance);
    assert.equal(registry.info('s1')?.mode, 'control', `${action}: the late reply leaves the hand to the person`);
    assert.equal(fake.seen.filter(step => step === 'Accessibility.getPartialAXTree').length, 2);
    assert.deepEqual(fake.seen.filter(step => step === 'gesture' || step.startsWith('Input.')), [], `${action}: nothing follows the late reply`);
    const released = await registry.releaseTakeover('s1', { reason: 'release', leaseId: lease.value.leaseId });
    assert.deepEqual(released.ok && released.value.uncertain, [], `${action}: a step stopped before its gesture is not uncertain`);
    await registry.closeAll();
  }
});

test('an agent gesture whose command times out is recorded uncertain, sent once, and never followed by another', async t => {
  const advance = stoppedClock(t);
  for (const action of ['click', 'type'] as const) {
    const fake = slowCdpPodman('gesture', 1, action === 'click' ? 'button' : 'textbox');
    const registry = createBrowserSessionRegistry({
      driver: podmanSessionDriver({ image: 'localhost/chromium:test', instanceId: 'unit', podman: fake.podman, actionTimeoutMs: 50, stopGraceMs: 50 }),
      allowDataUrlsForTest: true,
    });
    assert.ok((await registry.open('s1', 'data:text/html,x')).ok);
    const gesture = action === 'click' ? approvedGesture(registry, 's1', { action: 'click', intent: 'tester le geste', hint: { selector: '#ok' } }) : approvedGesture(registry, 's1', { action: 'type', intent: 'tester le geste', hint: { selector: '#field' }, text: 'agent' });
    await timesOutWhileHeld(fake, gesture, advance, 50);
    const lease = await registry.requestTakeover('s1', { controllerId: 'alice' });
    assert.ok(lease.ok);
    await observeLateReply(fake, advance);
    assert.equal(registry.info('s1')?.mode, 'control', `${action}: the late reply leaves the hand to the person`);
    const released = await registry.releaseTakeover('s1', { reason: 'release', leaseId: lease.value.leaseId });
    assert.equal(fake.seen.filter(step => step === 'Accessibility.getPartialAXTree').length, 2);
    assert.deepEqual(released.ok && released.value.uncertain.map(entry => [entry.action, entry.status]), [[action, 'unknown']]);
    assert.deepEqual(fake.seen.filter(step => step === 'gesture' || step.startsWith('Input.')), ['gesture'], `${action}: one gesture, and no global input`);
    await registry.closeAll();
  }
});

test('a real Chromium session: a takeover during a Podman freeze leaves the container running and the lease drives the page', { skip }, async () => {
  const freezeId = `${instanceId}-freeze`;
  const real = podmanSessionDriver({ image: IMAGE, instanceId: freezeId, stopGraceMs: 2_000, actionTimeoutMs: 5_000 });
  let freezing = false;
  const registry = createBrowserSessionRegistry({
    driver: { ...real, pause: name => { freezing = true; return real.pause(name); } },
    allowDataUrlsForTest: true,
  });
  try {
    const opened = await registry.open('live-freeze', PAGE);
    assert.ok(opened.ok, JSON.stringify(opened));
    const name = opened.value.containerName;
    const suspending = registry.suspend('live-freeze');
    await until(() => freezing);
    const taking = registry.requestTakeover('live-freeze', { controllerId: 'human-1' });
    const [suspended, lease] = await Promise.all([suspending, taking]);
    const state = podman('inspect', '--format', '{{.State.Status}}', name).stdout.trim();
    console.log(`freeze vs takeover: suspend=${code(suspended)} takeover=${code(lease)} mode=${registry.info('live-freeze')?.mode} podman=${state}`);
    assert.equal(code(suspended), 'busy');
    assert.ok(lease.ok, JSON.stringify(lease));
    assert.equal(registry.info('live-freeze')?.mode, 'control');
    assert.equal(state, 'running', 'Podman reports the container running, never paused, once the lease is granted');
    assert.equal(code(await registry.dispatchInput('live-freeze', { kind: 'mouse', x: 200, y: 100, type: 'click' }, lease.value)), 'ok');
    const released = await registry.releaseTakeover('live-freeze', { reason: 'release', leaseId: lease.value.leaseId });
    assert.ok(released.ok && /clics=1/.test(released.value.snapshot?.text ?? ''), JSON.stringify(released.ok && released.value.snapshot));
  } finally {
    await registry.closeAll();
    assert.equal(podman('ps', '-a', '--filter', `label=${BROWSER_SESSION_LABEL}=${freezeId}`, '--format', '{{.Names}}').stdout.trim(), '');
  }
});

/** Suspend freezes, a takeover claims, and the rollback thaw is held at `gate` until the test lets it go. */
async function rollbackHeld<T>(fake: ReturnType<typeof fakeDriver>, registry: BrowserSessionRegistry, thaws: boolean, start: () => Promise<T>) {
  await opened(registry);
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let freeze = () => {};
  const frozen = new Promise<void>(resolve => { freeze = resolve; });
  const { pause, unpause } = fake.driver;
  let freezing = false;
  let thawing = false;
  fake.driver.pause = async name => { freezing = true; await frozen; return pause(name); };
  fake.driver.unpause = async name => { thawing = true; await gate; if (thaws) return unpause(name); return false; };
  const suspending = start();
  await until(() => freezing);
  const taking = registry.requestTakeover('s1', { controllerId: 'alice' });
  freeze();
  await until(() => thawing);
  return { suspending, taking, release };
}

test('a revoke while the suspend rollback thaws the container still answers busy, never null, and HTTP says 409', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  const held = await rollbackHeld(fake, registry, true, () => registry.suspend('s1'));
  const revoking = registry.releaseTakeover('s1', { reason: 'revoke' });
  held.release();
  assert.equal(code(await revoking), 'ok');
  const suspended = await held.suspending;
  assert.ok(suspended && !suspended.ok, JSON.stringify(suspended));
  assert.equal(suspended.code, 'busy');
  assert.equal(registry.info('s1')?.mode, 'observing');

  const fake2 = fakeDriver();
  const registry2 = registryOver(fake2);
  const http = await serve(registry2);
  try {
    const held2 = await rollbackHeld(fake2, registry2, true, () => http.call('POST', '/s1/suspend'));
      const revoking = registry2.releaseTakeover('s1', { reason: 'revoke' });
    held2.release();
    assert.equal(code(await revoking), 'ok');
    const res = await held2.suspending;
    assert.equal(res.status, 409);
    assert.equal((await body(res)).code, 'busy');
  } finally {
    await registry2.close('s1');
    await http.close();
  }
});

test('a close while the suspend rollback fails to thaw answers closed and never publishes paused after closed', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  const modes: string[] = [];
  registry.onChange(id => { modes.push(registry.info(id)?.mode ?? 'gone'); });
  const held = await rollbackHeld(fake, registry, false, () => registry.suspend('s1'));
  const closing = registry.close('s1');
  assert.ok(modes.includes('closed'));
  held.release();
  assert.equal(code(await held.suspending), 'closed');
  await closing;
  await held.taking;
  assert.deepEqual(modes.slice(modes.indexOf('closed')).filter(mode => mode === 'paused'), [], `modes: ${modes.join(',')}`);
});

test('a takeover ends the PC approval before it publishes pausing_agent, awake or woken by the inspection, so a late refusal finds nothing', async () => {
  for (const asleep of [false, true]) {
    const registry = registryOver(fakeDriver());
    await opened(registry);
    if (asleep) assert.ok((await registry.suspend('s1')).ok);
    const asking = askClick(registry, 's1', '#payer');
    await until(() => registry.info('s1')?.approval != null);
    assert.equal(registry.info('s1')?.mode, 'observing', 'the inspection woke a sleeping session before the PC was asked');
    const seen: string[] = [];
    const refusals: string[] = [];
    const shown = registry.info('s1')?.approval?.id;
    registry.onChange(id => {
      const now = registry.info(id)!;
      seen.push(`${now.mode} approval=${now.approval !== null}`);
      if (now.mode === 'pausing_agent' && shown) refusals.push(code(registry.decideApproval(id, shown, false)));
    });
    const lease = await registry.requestTakeover('s1', { controllerId: 'alice' });
    assert.ok(lease.ok, JSON.stringify(lease));
    assert.ok(shown, 'the agent asked the PC before the takeover');
    assert.equal(code(await asking), 'human_control', 'the takeover, not a late refusal, ends the agent wait');
    assert.deepEqual(refusals, ['not_found'], 'a refusal sent from the pausing_agent update finds no approval');
    assert.deepEqual(seen.slice(seen.findIndex(entry => entry.startsWith('pausing_agent'))), ['pausing_agent approval=false', 'control approval=false'], `asleep=${asleep}: ${seen.join(', ')}`);
    await registry.closeAll();
  }
});

/** Holds `driver.pause` until `freeze` is called; `froze` is what Podman then confirms. */
function freezeHeld(fake: ReturnType<typeof fakeDriver>, froze = true) {
  let freeze = () => {};
  const gate = new Promise<void>(resolve => { freeze = resolve; });
  const { pause } = fake.driver;
  const held = { freezing: false, freeze };
  fake.driver.pause = async name => {
    held.freezing = true;
    await gate;
    if (froze) return pause(name);
    fake.calls.push(`pause ${name}`);
    return false;
  };
  return held;
}

test('the Bot cannot ask the PC while Podman freezes the session: the inspection is refused busy and reads nothing', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  await opened(registry);
  const held = freezeHeld(fake);
  const seen: string[] = [];
  registry.onChange(id => {
    const now = registry.info(id)!;
    seen.push(`${now.mode} approval=${now.approval !== null}`);
  });
  const suspending = registry.suspend('s1');
  await until(() => held.freezing);
  const asking = askClick(registry, 's1', '#payer', undefined, 200);
  await tick();
  assert.equal(registry.info('s1')?.approval, null, 'no approval opens while the container freezes');
  held.freeze();
  assert.equal(code(await suspending), 'ok');
  assert.equal(code(await asking), 'busy');
  assert.deepEqual(seen.filter(entry => entry.endsWith('approval=true')), [], seen.join(', '));
  assert.equal(registry.info('s1')?.mode, 'paused');
  await registry.closeAll();
});

test('a freeze asked in the update that wakes a session for an inspection is refused busy, and the PC is then asked on an awake session', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  await opened(registry);
  assert.ok((await registry.suspend('s1')).ok);
  let suspending: Promise<SessionResult<unknown>> | undefined;
  registry.onChange(id => {
    if (registry.info(id)?.mode === 'observing') suspending ??= registry.suspend(id);
  });
  const asking = askClick(registry, 's1', '#payer', undefined, 200);
  await until(() => registry.info('s1')?.approval != null);
  assert.equal(code(await suspending!), 'busy', 'the inspection holds the session it woke');
  assert.equal(registry.info('s1')?.mode, 'observing');
  assert.equal(fake.count('pause '), 1, 'only the first freeze reached Podman');
  registry.decideApproval('s1', registry.info('s1')!.approval!.id, false);
  assert.equal(code(await asking), 'denied');
  await registry.closeAll();
});

test('a freeze and a thaw that Podman both fail to confirm close the session: never paused, no lease, nothing reaches the page', async () => {
  for (const claimed of [true, false]) {
    const fake = fakeDriver();
    const registry = registryOver(fake);
    await opened(registry);
    const held = freezeHeld(fake, false);
    fake.driver.unpause = async name => { fake.calls.push(`unpause ${name}`); return false; };
    const modes: string[] = [];
    registry.onChange(id => { modes.push(registry.info(id)?.mode ?? 'gone'); });
    const suspending = registry.suspend('s1');
    await until(() => held.freezing);
    const taking = claimed ? registry.requestTakeover('s1', { controllerId: 'alice' }) : undefined;
    held.freeze();
    assert.equal(code(await suspending), 'failed');
    if (taking) assert.equal(code(await taking), 'closed', 'no lease over a container in an unknown state');
    await until(() => registry.info('s1') === null);
    assert.deepEqual(modes.filter(mode => mode === 'paused'), [], `claimed=${claimed}: ${modes.join(',')}`);
    assert.ok(modes.includes('closed'), `claimed=${claimed}: ${modes.join(',')}`);
    assert.ok(fake.calls.some(call => call.startsWith('close ')), 'the container is removed');
    assert.deepEqual(fake.calls.filter(call => /^(snapshot|input|click|type)/.test(call)), [], 'nothing reaches the page');
  }
});

test('a revoke queued while Podman freezes the session reads nothing from the frozen page and does not wake it', async () => {
  const fake = fakeDriver();
  const registry = registryOver(fake);
  await opened(registry);
  const held = freezeHeld(fake);
  const suspending = registry.suspend('s1');
  await until(() => held.freezing);
  const taking = registry.requestTakeover('s1', { controllerId: 'alice' });
  const revoking = registry.releaseTakeover('s1', { reason: 'revoke' });
  held.freeze();
  const [suspended, lease, released] = await Promise.all([suspending, taking, revoking]);
  assert.equal(code(suspended), 'ok');
  assert.equal(code(lease), 'failed', 'no lease over a frozen container');
  assert.ok(released.ok && released.value.snapshot === null, JSON.stringify(released));
  assert.equal(registry.info('s1')?.mode, 'paused');
  assert.equal(fake.frozen.now, true);
  assert.deepEqual(fake.calls.filter(call => call === 'snapshot' || call.startsWith('unpause')), [], 'no read of the frozen page and no needless wake');
  await registry.closeAll();
});

test('an unconfirmed freeze and thaw report a failed removal without waiting on their own queue', { timeout: 5000 }, async () => {
  const fake = fakeDriver({ removalFailed: true });
  fake.driver.pause = fake.driver.unpause = async () => false;
  const registry = registryOver(fake);
  await opened(registry);
  const result = await registry.suspend('s1');
  assert.ok(!result.ok);
  assert.equal(result.code, 'failed');
  assert.match(result.message, /suppression du conteneur/);
  assert.equal(fake.count('close '), 1);
  assert.equal(registry.info('s1'), null);
});

test('an unconfirmed freeze followed by a confirmed thaw keeps the session usable with or without a takeover', async () => {
  for (const claimed of [false, true]) {
    const fake = fakeDriver();
    const registry = registryOver(fake);
    await opened(registry);
    const held = freezeHeld(fake, false);
    const suspending = registry.suspend('s1');
    await until(() => held.freezing);
    const taking = claimed ? registry.requestTakeover('s1', { controllerId: 'alice' }) : undefined;
    held.freeze();
    assert.equal(code(await suspending), claimed ? 'busy' : 'failed');
    if (taking) assert.equal(code(await taking), 'ok');
    assert.equal(registry.info('s1')?.mode, claimed ? 'control' : 'observing');
    assert.equal(fake.count('unpause '), 1);
    await registry.closeAll();
  }
});

test('a request made from the paused notification can wake the session and ask the PC', async () => {
  const registry = registryOver(fakeDriver());
  await opened(registry);
  let asking: Promise<SessionResult<unknown>> | undefined;
  registry.onChange(id => {
    const state = registry.info(id);
    if (state?.mode === 'paused') asking = askClick(registry, id, '#ok', undefined, 500);
    if (state?.approval) registry.decideApproval(id, state.approval.id, true);
  });
  assert.equal(code(await registry.suspend('s1')), 'ok');
  assert.ok(asking);
  assert.equal(code(await asking), 'ok');
  await registry.closeAll();
});


test('an ignored, incompatible or unrelated accessibility node cannot prompt for a click', async () => {
  for (const [role, ignored, nodeId] of [['button', true, 7], ['textbox', false, 7], ['button', false, 8]] as const) {
    const fake = slowCdpPodman('unused', 1, role, ignored, nodeId);
    const registry = createBrowserSessionRegistry({
      driver: podmanSessionDriver({ image: 'localhost/chromium:test', instanceId: 'unit', podman: fake.podman }),
      allowDataUrlsForTest: true,
    });
    try {
      assert.ok((await registry.open('s1', 'data:text/html,x')).ok);
      const result = await registry.inspect('s1', { action: 'click', intent: 'tester le geste', hint: { selector: '#go' } });
      assert.equal(code(result), 'bad_target');
      assert.equal(registry.info('s1')?.approval, null);
      assert.equal(fake.seen.includes('gesture'), false);
    } finally {
      await registry.closeAll();
    }
  }
});
