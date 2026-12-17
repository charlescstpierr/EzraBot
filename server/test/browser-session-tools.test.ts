import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { DEFAULT_POLICY, withReadCapabilities } from '../src/admission.js';
import type { Lookup } from '../src/browser-sandbox.js';
import {
  BROWSER_SESSION_LABEL, createBrowserSessionRegistry, podmanSessionDriver, type AgentScope, type BrowserSessionRegistry, type BrowserSessionRegistryOptions, type SessionDriver,
  type SessionPage,
} from '../src/browser-session.js';
import { createBrowserSessionHttpHandler } from '../src/browser-session-http.js';
import type { BrowserSessionReply } from '../src/browser-session-protocol.js';
import { createBrowserSessionTools, type BrowserSessionTools } from '../src/browser-session-tools.js';
import type { ToolReply } from '../src/engine.js';
import { openStore, type Claim } from '../src/store.js';
import { createActionDesk, type ActionDesk } from '../src/tool-desk.js';
import { mkdtempSync } from './fixtures/temp.js';
import { mascots } from './fixtures/tools-app.js';
import { sessionFetch as fetch } from './fixtures/pc-session.js';

// Every session here runs over a driver with no container, except the live test at the end, which needs MINO_BROWSER_IMAGE.

const CSRF = 'csrf-test-token';
const PUBLIC: Lookup = async () => [{ address: '93.184.215.14', family: 4 }];
const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
const settled = <T>(promise: Promise<T>, ms = 30) => Promise.race([promise.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))]);

async function until(check: () => boolean, ms = 5_000) {
  for (const end = Date.now() + ms; Date.now() < end; await tick(10)) if (check()) return;
  assert.fail('the condition never held');
}

/** `hold` keeps each click running until it resolves. */
function fakeDriver(options: { hold?: Promise<void> } = {}) {
  const calls: string[] = [];
  const driver: SessionDriver = {
    async start({ containerName }) {
      calls.push(`start ${containerName}`);
      const page: SessionPage = {
        navigate: async href => { calls.push(`navigate ${href}`); return { ok: true, value: undefined }; },
        click: async input => { calls.push(`click ${JSON.stringify(input)}`); await options.hold; return { ok: true, value: undefined }; },
        type: async input => { calls.push(`type ${input.text}`); return { ok: true, value: undefined }; },
        input: async input => { calls.push(`input ${JSON.stringify(input)}`); return { ok: true, value: undefined }; },
        snapshot: async () => { calls.push('snapshot'); return { ok: true, value: { url: 'https://example.com/', text: 'Texte de la page', truncated: false } }; },
        screenshot: async () => ({ ok: false, code: 'failed', message: 'non' }),
        close: async () => { calls.push(`close ${containerName}`); return true; },
      };
      return { ok: true, value: page };
    },
    pause: async () => true,
    unpause: async () => true,
    sweep: async () => 'dead',
  };
  return { driver, calls, acted: () => calls.filter(call => call.startsWith('click') || call.startsWith('type')) };
}

/** The registry and the bridge wired the way `main.ts` wires them. */
function wired(fake: ReturnType<typeof fakeDriver>, extra: Partial<BrowserSessionRegistryOptions> = {}) {
  let bridge: BrowserSessionTools | undefined;
  const registry = createBrowserSessionRegistry({ driver: fake.driver, lookup: PUBLIC, confirmAgentPause: input => bridge?.confirmAgentPause(input) ?? Promise.resolve(true), ...extra });
  bridge = createBrowserSessionTools({ registry });
  return { registry, bridge };
}

const claimFor = (workId: string, readTools: string[]): Claim => ({
  lane: 'chat', workId, attemptId: 'a_test', n: 1, botId: 'nova', threadBotId: 'nova', chatThreadId: 'nova', choice: { model: null, effort: null, speed: 'standard' }, engine: 'codex',
  turn: { baseInstructions: '', input: '', outputSchema: {} as Claim['turn']['outputSchema'] }, toolGrants: [], readTools, purpose: { kind: 'request' },
});
/** A Bot step outside any desk: the first conversation of nova, in a synthetic space. */
const SCOPE: AgentScope = { spaceId: 'espace-test', botId: 'nova', threadId: 'nova', workId: 'w_test', attemptId: 'a_test' };

const NAMES = ['browser_session_open', 'browser_session_navigate', 'browser_session_snapshot', 'browser_session_click', 'browser_session_type'];

/** A store and a desk that offer the bridge to the running turn of a request the person typed in the PC chat. */
function desk(registry: BrowserSessionRegistry, bridge: BrowserSessionTools) {
  const path = join(mkdtempSync(join(tmpdir(), 'mino-bss-tools-')), 'mino.sqlite');
  let actions: ActionDesk | undefined;
  const store = openStore({ path, mascots, serviceTools: false, readTools: () => actions?.readTools() ?? [], policy: withReadCapabilities(DEFAULT_POLICY, { webSearch: false, browser: true }) });
  const desk = createActionDesk({ store, provider: null, sessionTools: bridge.tools, port: 0, wake: () => {} });
  actions = desk;
  assert.equal(store.dispatch({ type: 'message.send', requestId: randomUUID(), botId: 'nova', text: 'Ouvre la page', attachments: [] }, { activeWorkIds: [], entry: 'pc' }).ok, true);
  const claim = store.claimNextJob();
  assert(claim, 'the request is claimed');
  const turn = desk.forClaim(claim);
  assert(turn, 'a chat request of the person is offered the bridge');
  const call = (tool: string, args: unknown, signal = new AbortController().signal) => turn.call({ callId: randomUUID(), tool, arguments: args }, signal);
  /** Opens a session as the person does on the PC, then attaches it to this conversation. */
  const openOnPc = async (sessionId: string) => {
    const opened = await registry.open(sessionId, 'https://example.com/');
    assert.ok(opened.ok);
    assert.ok(registry.attach(sessionId, opened.value.instance, { spaceId: store.spaceId, botId: 'nova', threadId: claim.chatThreadId }).ok);
  };
  return { store, actions: desk, turn, call, openOnPc, workId: claim.workId, close: async () => { await desk.close(); store.close(); } };
}

test('a session a chat turn opens keeps that turn\'s work as its origin, which the model cannot set; one opened from the PC has none', async () => {
  const fake = fakeDriver();
  const { registry, bridge } = wired(fake);
  const d = desk(registry, bridge);
  const http = await serve(registry);
  try {
    assert.ok(d.workId);
    const forged = await d.call('browser_session_open', { url: 'https://example.com/', sessionId: 'forged', origin: { workId: 'w_other' } });
    assert.equal(forged.success, false, 'an origin in the model\'s arguments is refused');
    assert.equal(registry.info('forged'), null);
    assert.equal((await d.call('browser_session_open', { url: 'https://example.com/', sessionId: 'chat-1' })).success, true);
    assert.deepEqual(registry.info('chat-1')?.origin, { workId: d.workId });
    assert.equal((await http.call('POST', '', { url: 'https://example.com/', sessionId: 'pc-1' })).status, 201);
    const listed = await http.call('GET', '');
    assert.ok(listed.reply.ok);
    assert.deepEqual(
      Object.fromEntries((listed.reply.sessions ?? []).map(session => [session.id, session.origin])),
      { 'chat-1': { workId: d.workId }, 'pc-1': null },
    );
  } finally {
    await http.close();
    await d.close();
    await registry.closeAll();
  }
});

test('the desk offers the five session tools; open, navigate and snapshot run under a browser permit and an audit row, and return the session text', async () => {
  const fake = fakeDriver();
  const { registry, bridge } = wired(fake);
  const d = desk(registry, bridge);
  try {
    assert.deepEqual(d.actions.readTools().sort(), [...NAMES].sort());
    assert.deepEqual(d.turn.specs.map(spec => spec.name), NAMES);
    const opened = await d.call('browser_session_open', { url: 'https://example.com/', sessionId: 'chat-1' });
    assert.equal(opened.success, true, opened.text);
    assert.match(opened.text, /Session « chat-1 » ouverte sur https:\/\/example\.com\//);
    assert.match(opened.text, /Texte de la page/);
    assert.equal(registry.info('chat-1')?.mode, 'observing');
    assert.equal((await d.call('browser_session_navigate', { sessionId: 'chat-1', url: 'https://example.com/b' })).success, true);
    assert.equal((await d.call('browser_session_snapshot', { sessionId: 'chat-1' })).success, true);
    for (const [tool, args] of [
      ['browser_session_open', { url: 'http://127.0.0.1/' }], ['browser_session_open', { url: 'file:///etc/passwd' }], ['browser_session_navigate', { sessionId: 'chat-1', url: 'http://10.0.0.1/' }],
      ['browser_session_snapshot', { sessionId: '../x' }],
    ] as const) assert.equal((await d.call(tool, args)).success, false, `${tool} ${JSON.stringify(args)}`);
    assert.equal(fake.calls.filter(call => call.startsWith('start')).length, 1, 'a refused open starts no container');
    assert.deepEqual(d.store.tools.listAudit(20).reverse().map(entry => [entry.toolSlug, entry.decision, entry.actionClass]), [
      ['browser_session_open', 'approved_rule', 'read'], ['browser_session_navigate', 'approved_rule', 'read'], ['browser_session_snapshot', 'approved_rule', 'read'],
      ['browser_session_open', 'blocked_policy', 'read'], ['browser_session_open', 'blocked_policy', 'read'], ['browser_session_navigate', 'blocked_policy', 'read'],
      ['browser_session_snapshot', 'blocked_policy', 'read'],
    ]);
  } finally {
    await d.close();
    await registry.closeAll();
  }
});

test('a click or typing waits for the PC: nothing reaches the page before the answer, a refusal sends nothing, an approval sends exactly that step', async () => {
  const fake = fakeDriver();
  const { registry, bridge } = wired(fake);
  const d = desk(registry, bridge);
  try {
    await d.openOnPc('s1');
    const refused = d.call('browser_session_click', { sessionId: 's1', selector: '#acheter' });
    await until(() => registry.info('s1')?.approval !== null);
    const asked = registry.info('s1')!.approval!;
    assert.deepEqual([asked.action, asked.detail], ['click', 'Cliquer sur « #acheter »']);
    assert.equal(await settled(refused), false, 'the click waits for the person');
    assert.equal((await registry.suspend('s1')).ok, false, 'a session with a waiting approval never goes to sleep');
    assert.equal((await registry.decideApproval('s1', asked.id, false)).ok, true);
    const no = await refused;
    assert.equal(no.success, false);
    assert.match(no.text, /refusé cette action/);
    assert.deepEqual(fake.acted(), [], 'a refused click never reaches the page');
    assert.equal(registry.decideApproval('s1', asked.id, true).ok, false, 'an answered approval cannot be approved later');

    const typed = d.call('browser_session_type', { sessionId: 's1', text: 'bonjour', selector: '#q' });
    await until(() => registry.info('s1')?.approval !== null);
    const second = registry.info('s1')!.approval!;
    assert.equal(second.detail, 'Saisir « bonjour » dans « #q »');
    assert.equal(registry.decideApproval('s1', second.id, true).ok, true);
    const yes = await typed;
    assert.equal(yes.success, true, yes.text);
    assert.match(yes.text, /Saisie approuvée sur le PC/);
    assert.deepEqual(fake.acted(), ['type bonjour']);
    assert.equal(d.store.tools.listAudit(20).some(entry => entry.toolSlug === 'browser_session_click' || entry.toolSlug === 'browser_session_type'), false,
      'the audit log keeps reads only: a click or typing is never written as a read');

    const stopped = new AbortController();
    const cut = d.call('browser_session_click', { sessionId: 's1', x: 10, y: 20 }, stopped.signal);
    await until(() => registry.info('s1')?.approval !== null);
    stopped.abort();
    assert.equal((await cut).success, false, 'the end of the turn ends the wait');
    assert.equal(registry.info('s1')?.approval, null);
    assert.deepEqual(fake.acted(), ['type bonjour']);
  } finally {
    await d.close();
    await registry.closeAll();
  }
});

test('a takeover while a click waits for the PC refuses that click at once, grants the lease, and a late approval sends nothing', async () => {
  const fake = fakeDriver();
  const { registry, bridge } = wired(fake);
  const d = desk(registry, bridge);
  try {
    await d.openOnPc('s1');
    const waiting = d.call('browser_session_click', { sessionId: 's1', selector: '#payer' });
    await until(() => registry.info('s1')?.approval !== null);
    const asked = registry.info('s1')!.approval!;
    const lease = await registry.requestTakeover('s1', { controllerId: 'alice' });
    assert.ok(lease.ok, JSON.stringify(lease));
    const reply = await waiting;
    assert.equal(reply.success, false);
    assert.match(reply.text, /pris la main/);
    assert.equal(registry.decideApproval('s1', asked.id, true).ok, false, 'the approval ended with the takeover');
    const during = await d.call('browser_session_click', { sessionId: 's1', selector: '#payer' });
    assert.equal(during.success, false, 'no new approval is asked while a person holds the session');
    assert.equal(registry.info('s1')?.approval, null);
    assert.deepEqual(fake.acted(), [], 'no ghost click after the takeover');
  } finally {
    await d.close();
    await registry.closeAll();
  }
});

test('confirmAgentPause waits for the bridge click already on the page, then grants the lease; the next bridge step gets human_control and never runs', async () => {
  let release = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  const fake = fakeDriver({ hold });
  const { registry, bridge } = wired(fake);
  const d = desk(registry, bridge);
  try {
    await d.openOnPc('s1');
    const clicking = d.call('browser_session_click', { sessionId: 's1', x: 5, y: 6 });
    await until(() => registry.info('s1')?.approval !== null);
    registry.decideApproval('s1', registry.info('s1')!.approval!.id, true);
    await until(() => fake.acted().length === 1);
    const taking = registry.requestTakeover('s1', { controllerId: 'alice' });
    await tick();
    assert.equal(registry.info('s1')?.mode, 'pausing_agent');
    assert.equal(await settled(taking, 50), false, 'the lease waits for the click on the page');
    const blocked = await d.call('browser_session_snapshot', { sessionId: 's1' });
    assert.equal(blocked.success, false);
    assert.match(blocked.text, /prend la main/);
    release();
    const lease = await taking;
    assert.ok(lease.ok, JSON.stringify(lease));
    const clicked = await clicking;
    assert.equal(clicked.success, true, 'the click that was on the page ends normally');
    assert.match(clicked.text, /La page n’a pas pu être relue/, 'its follow-up read is refused once the person asked for the session');
    assert.equal(registry.info('s1')?.mode, 'control');
    const later = await d.call('browser_session_navigate', { sessionId: 's1', url: 'https://example.com/plus' });
    assert.equal(later.success, false);
    assert.match(later.text, /a la main/);
    assert.deepEqual(fake.acted(), ['click {"x":5,"y":6}']);
    assert.equal(fake.calls.filter(call => call === 'navigate https://example.com/plus').length, 0);
  } finally {
    release();
    await d.close();
    await registry.closeAll();
  }
});

test('a turn that ends as the person approves sends nothing to the page, before or after prepare returns', async () => {
  const fake = fakeDriver();
  const { registry, bridge } = wired(fake);
  const click = bridge.tools.find(tool => tool.spec.name === 'browser_session_click')!;
  const typing = bridge.tools.find(tool => tool.spec.name === 'browser_session_type')!;
  const approve = async () => {
    await until(() => registry.info('s1')?.approval !== null);
    return registry.decideApproval('s1', registry.info('s1')!.approval!.id, true);
  };
  try {
    const opened = await registry.open('s1', 'https://example.com/');
    assert.ok(opened.ok);
    assert.ok(registry.attach('s1', opened.value.instance, SCOPE).ok);
    const racing = new AbortController();
    const preparing = click.prepare({ sessionId: 's1', selector: '#payer' }, SCOPE, racing.signal);
    assert.ok((await approve()).ok);
    racing.abort();
    const raced = await preparing;
    assert.equal(raced.ok, false, 'an approval that lands with the end of the turn runs nothing');

    const later = new AbortController();
    const prepared = typing.prepare({ sessionId: 's1', text: 'fantome' }, SCOPE, later.signal);
    assert.ok((await approve()).ok);
    const ready = await prepared;
    assert.ok(ready.ok);
    later.abort();
    const ran = await ready.run();
    assert.equal(ran.reply.success, false);
    assert.deepEqual(fake.acted(), [], 'no late step reached Chromium');
  } finally {
    await registry.closeAll();
  }
});

test('a click or typing too long to show whole on the PC is refused, and the longest one allowed is shown byte for byte', async () => {
  const fake = fakeDriver();
  const { registry, bridge } = wired(fake);
  const d = desk(registry, bridge);
  try {
    await d.openOnPc('s1');
    for (const [tool, args] of [
      ['browser_session_click', { sessionId: 's1', selector: '#'.repeat(201) }],
      ['browser_session_type', { sessionId: 's1', text: 'a'.repeat(401) }],
      ['browser_session_type', { sessionId: 's1', text: 'a', selector: '#'.repeat(201) }],
    ] as const) {
      assert.equal((await d.call(tool, args)).success, false, `${tool} ${JSON.stringify(args).length}`);
      assert.equal(registry.info('s1')?.approval, null);
    }
    const text = `${'«»'.repeat(199)}fin`.slice(0, 400);
    const selector = `${'#x '.repeat(66)}#z`;
    assert.deepEqual([text.length, selector.length], [400, 200]);
    const typing = d.call('browser_session_type', { sessionId: 's1', text, selector });
    await until(() => registry.info('s1')?.approval !== null);
    const shown = registry.info('s1')!.approval!;
    assert.equal(shown.detail, `Saisir « ${text} » dans « ${selector} »`);
    registry.decideApproval('s1', shown.id, true);
    assert.equal((await typing).success, true);
    assert.deepEqual(fake.acted(), [`type ${text}`], 'what ran is what the person saw');
  } finally {
    await d.close();
    await registry.closeAll();
  }
});

test('the bridge is never offered to a mission or to a request whose origin cannot be read', async () => {
  const fake = fakeDriver();
  const { registry, bridge } = wired(fake);
  const path = join(mkdtempSync(join(tmpdir(), 'mino-bss-tools-')), 'mino.sqlite');
  const store = openStore({ path, mascots, serviceTools: false, policy: withReadCapabilities(DEFAULT_POLICY, { webSearch: false, browser: true }) });
  const actions = createActionDesk({ store, provider: null, sessionTools: bridge.tools, port: 0, wake: () => {} });
  try {
    assert.equal(actions.forMission({ missionId: 'm1', queuedBy: 'human' }), undefined);
    assert.equal(actions.forClaim(claimFor('w_unknown', NAMES)), undefined, 'a work with no readable origin gets nothing');
  } finally {
    await actions.close();
    store.close();
    await registry.closeAll();
  }
});

// A real Chromium container: `POST /api/browser-sessions` opens it, `suspendIdle` freezes it, and a takeover coordinates with a bridge step on it.

const IMAGE = process.env.MINO_BROWSER_IMAGE?.trim() ?? '';
const podman = (...args: string[]) => spawnSync('podman', args, { encoding: 'utf8' });
const skip = !IMAGE ? 'MINO_BROWSER_IMAGE n’est pas défini : la vraie session Chromium n’est pas vérifiée.'
  : podman('info', '--format', '{{.Host.Security.Rootless}}').stdout.trim() !== 'true' ? 'Podman rootless est absent.'
  : podman('image', 'exists', IMAGE).status !== 0 ? `L’image ${IMAGE} est absente.`
  : false;
const instanceId = `bss-tools-${randomUUID().slice(0, 8)}`;
const labeled = () => podman('ps', '-a', '--filter', `label=${BROWSER_SESSION_LABEL}=${instanceId}`, '--format', '{{.Names}}').stdout.trim().split('\n').filter(Boolean);
let liveRegistry: BrowserSessionRegistry | null = null;
after(async () => {
  if (liveRegistry) await liveRegistry.closeAll();
  if (!skip) assert.deepEqual(labeled(), [], 'no session container is left behind');
});

const PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<body><input id="field" style="width:400px;height:60px" oninput="document.getElementById('echo').textContent='saisi='+this.value"><p id="echo">saisi=</p></body>`)}`;

async function serve(registry: BrowserSessionRegistry) {
  let origin = '';
  const sameToken = (req: IncomingMessage) => { if (req.headers['x-mino-csrf'] !== CSRF) throw Object.assign(new Error('Session expirée.'), { status: 403 }); };
  const handle = createBrowserSessionHttpHandler({
    registry, checkLocalGet: sameToken, conversation: (botId, threadId) => ({ spaceId: SCOPE.spaceId, botId, threadId }),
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
  const call = async (method: string, path: string, payload?: unknown) => {
    const res = await fetch(`${base}/api/browser-sessions${path}`, {
      method, headers: { 'x-mino-csrf': CSRF, origin: base, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    return { status: res.status, reply: await res.json() as BrowserSessionReply };
  };
  return { call, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

test('a real Chromium session: POST opens the container, suspendIdle freezes it, a takeover waits for the bridge step and refuses the waiting typing, and nothing is left', { skip }, async () => {
  let bridge: BrowserSessionTools | undefined;
  const registry = createBrowserSessionRegistry({
    driver: podmanSessionDriver({ image: IMAGE, instanceId, stopGraceMs: 2_000 }), allowDataUrlsForTest: true, idleMs: 0,
    confirmAgentPause: input => bridge?.confirmAgentPause(input) ?? Promise.resolve(true),
  });
  liveRegistry = registry;
  bridge = createBrowserSessionTools({ registry });
  const tool = (name: string) => bridge!.tools.find(candidate => candidate.spec.name === name)!;
  const run = async (name: string, args: unknown): Promise<ToolReply> => {
    const prepared = await tool(name).prepare(args, SCOPE);
    return prepared.ok ? (await prepared.run()).reply : { success: false, text: prepared.reason };
  };
  const http = await serve(registry);
  try {
    const opened = await http.call('POST', '', { url: PAGE, sessionId: 'live-open' });
    assert.equal(opened.status, 201, JSON.stringify(opened.reply));
    assert.equal(opened.reply.ok && opened.reply.session?.mode, 'observing');
    const containerName = registry.info('live-open')!.containerName;
    assert.deepEqual(labeled(), [containerName], 'POST started one real container');
    assert.equal(JSON.stringify(opened.reply).includes(containerName), false, 'the reply never names the container');
    const state = () => podman('inspect', '--format', '{{.State.Status}}', containerName).stdout.trim();
    assert.equal(state(), 'running');
    const attached = await http.call('POST', '/live-open/attach', { botId: SCOPE.botId, threadId: SCOPE.threadId, instance: opened.reply.ok && opened.reply.session?.instance });
    assert.equal(attached.status, 200, 'the person gives the session opened on the PC to one conversation');

    assert.deepEqual(await registry.suspendIdle(), ['live-open']);
    assert.equal(registry.info('live-open')?.mode, 'paused');
    assert.equal(state(), 'paused', 'suspendIdle froze the real container');
    console.log(`suspendIdle: podman state ${state()}`);

    const read = await run('browser_session_snapshot', { sessionId: 'live-open' });
    assert.equal(read.success, true, read.text);
    assert.match(read.text, /saisi=/);
    assert.equal(state(), 'running', 'a bridge read wakes the container');

    const typing = run('browser_session_type', { sessionId: 'live-open', text: 'fantome', selector: '#field' });
    await until(() => registry.info('live-open')?.approval !== null);
    const reading = run('browser_session_snapshot', { sessionId: 'live-open' });
    const taken = await http.call('POST', '/live-open/takeover', { controllerId: 'human-1' });
    assert.equal(taken.status, 200, JSON.stringify(taken.reply));
    assert.equal(taken.reply.ok && taken.reply.session?.mode, 'control');
    const refusedTyping = await typing;
    assert.equal(refusedTyping.success, false);
    assert.match(refusedTyping.text, /pris la main/);
    await reading;
    const lease = taken.reply.ok ? taken.reply.lease! : assert.fail('no lease');
    const released = await http.call('POST', '/live-open/release', { leaseId: lease.leaseId });
    assert.equal(released.status, 200);
    const snapshot = released.reply.ok ? released.reply.snapshot?.text ?? '' : '';
    assert.match(snapshot, /saisi=(?!fantome)/, 'the typing refused by the takeover never reached the real page');
    console.log(`release snapshot after the refused typing: ${JSON.stringify(snapshot.match(/saisi=\S*/g))}`);

    const closed = await http.call('DELETE', '/live-open');
    assert.equal(closed.status, 200);
    assert.deepEqual(labeled(), [], 'DELETE removed the real container');
  } finally {
    await http.close();
  }
});
