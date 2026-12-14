/**
 * The HTTP routes of the PC, phone and event servers, as their real handlers answer them.
 * Each route of the table gets each method, from each kind of caller, with an empty JSON body. The snapshot keeps the
 * status and the refusal `code`, so a method, a path, a guard or a refusal that changes shows in the diff.
 * Every server runs on a temporary folder, with fake engines and no provider: no probe reaches the network.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { AgentEngine } from '../src/agent-engine.js';
import { createAgentRoutes } from '../src/agent-http.js';
import type { AgentWorker } from '../src/agent-worker.js';
import { createBrowserSessionRegistry, type BrowserSessionRegistry } from '../src/browser-session.js';
import { createChannelRuntime } from '../src/channel-runtime.js';
import { createDeviceHandler } from '../src/device-http.js';
import { openDevices, type Devices } from '../src/devices.js';
import { loadMascots } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createEventIngress } from '../src/event-ingress.js';
import { createHttpServer } from '../src/http.js';
import type { IntegrationsDesk } from '../src/integrations-config-protocol.js';
import { createLiveHub } from '../src/live.js';
import { openMissions, type Missions } from '../src/missions.js';
import type { EngineStatus } from '../src/protocol.js';
import type { ProviderDesk, XaiOAuthDesk } from '../src/provider-config-protocol.js';
import { createSkillRegistry } from '../src/skills.js';
import { openStore, type Store } from '../src/store.js';
import { createActionDesk } from '../src/tool-desk.js';
import { createBrowserAdmission } from '../src/web-admission.js';
import { createWorker } from '../src/worker.js';
import { PUBLIC_LOOKUP, fakeSessionDriver } from './fixtures/fake-session-driver.js';

/** The `server` folder: the static files and the mascots that the servers read come from there. */
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const METHODS = ['DELETE', 'GET', 'PATCH', 'POST', 'PUT'] as const;
type Method = (typeof METHODS)[number];

/**
 * A sample value for each `:name` of a route. `:mission` and `:session` name a mission and a browser session that exist,
 * so a method that a handler refuses never looks like a record that is missing.
 */
const SAMPLES: Record<string, string> = { ':id': 'probe-1', ':channel': 'telegram', ':index': '0', ':slug': 'probe-skill', ':session': 'probe-session' };

/** The routes of `createHttpServer`, with the routes it hands to the agents, tools, channels and browser sessions modules. */
const PC_ROUTES = [
  '/api/agents/catalog', '/api/agents/commands', '/api/agents/missions/:mission', '/api/agents/view',
  '/api/attachments', '/api/attachments/:id', '/api/attachments/:id/download',
  '/api/browser-sessions', '/api/browser-sessions/:session', '/api/browser-sessions/:session/approval', '/api/browser-sessions/:session/frame',
  '/api/browser-sessions/:session/input', '/api/browser-sessions/:session/release', '/api/browser-sessions/:session/resume', '/api/browser-sessions/:session/stream',
  '/api/browser-sessions/:session/suspend', '/api/browser-sessions/:session/takeover',
  '/api/catalog',
  '/api/channels', '/api/channels/:channel/config', '/api/channels/:channel/release-unknown', '/api/channels/:channel/start', '/api/channels/:channel/stop',
  '/api/commands',
  '/api/desktop/logs/open', '/api/desktop/settings',
  '/api/devices', '/api/devices/approve', '/api/devices/browser-window', '/api/devices/pairings', '/api/devices/revoke',
  '/api/diagnostics',
  '/api/events/commands',
  '/api/export',
  '/api/integrations/config', '/api/integrations/config/podman/check', '/api/integrations/config/remove',
  '/api/memory/commands', '/api/memory/provenance',
  '/api/messages/:id/download', '/api/messages/:id/preview', '/api/messages/:id/visuals/:index',
  '/api/profile/photo',
  '/api/providers/config', '/api/providers/config/refresh', '/api/providers/config/remove',
  '/api/providers/oauth/xai/cancel', '/api/providers/oauth/xai/disconnect', '/api/providers/oauth/xai/start', '/api/providers/oauth/xai/status',
  '/api/publications/:id/download', '/api/publications/:id/preview',
  '/api/skills', '/api/skills/:slug', '/api/skills/approve', '/api/skills/drafts', '/api/skills/drafts/from-thread', '/api/skills/revoke',
  '/api/stream',
  '/api/tools/audit', '/api/tools/available', '/api/tools/callback', '/api/tools/catalog', '/api/tools/commands', '/api/tools/connections/:id/link',
  '/api/tools/link', '/api/tools/links/:id/check', '/api/tools/provider-key', '/api/tools/provider-key/remove', '/api/tools/rules',
  '/api/tools/rules/revoke', '/api/tools/rules/what-if',
  '/api/versions/:id/download', '/api/versions/:id/preview',
  '/api/view',
] as const;

/** The routes of `createDeviceHandler`, with the agent routes it hands on. */
const PHONE_ROUTES = [
  '/m/agents/catalog', '/m/agents/commands', '/m/agents/missions/:mission', '/m/agents/view',
  '/m/browser/claim', '/m/browser/logout', '/m/browser/session',
  '/m/catalog', '/m/commands', '/m/pair/claim', '/m/pair/status', '/m/profile/photo', '/m/view',
] as const;

/** The route of `createEventIngress`. */
const EVENT_ROUTES = ['/events/composio'] as const;

const PROBED_ROUTES: readonly string[] = [...PC_ROUTES, ...PHONE_ROUTES, ...EVENT_ROUTES];

/**
 * Route-shaped literals of `server/src` that name no route of their own. Each entry gives the file, the literal and the reason.
 * The prefixes that a handler tests are not here: a prefix is covered when a probed route starts with it.
 */
const NOT_ROUTES: readonly { file: string; literal: string; reason: string }[] = [];

type Reply = { status: number; headers: IncomingHttpHeaders; body: string };
type Caller = { name: string; headers(): Record<string, string> };
/** A listening server, the values of its route samples, and what runs before each probe. */
type Target = { port: number; samples: Record<string, string>; prepare(): Promise<void> };

const STATUS: EngineStatus = { state: 'unavailable', message: 'Moteur absent pendant la sonde des routes.' };
const ENGINE = {
  status: () => STATUS, catalog: async () => STATUS, close: async () => {}, onUsage: () => () => {},
  run: async () => ({ kind: 'failed', code: 'engine_unavailable', message: 'Moteur absent.' }),
} as unknown as Engine;
const AGENT_ENGINE = { status: () => ({ state: 'unavailable' }), catalog: async () => ({ ok: false, message: 'Moteur absent.' }) } as unknown as AgentEngine;

/** The desks whose work calls a provider, Podman or the desktop app. The probe checks how `http.ts` reaches them, not their own checks. */
const DESK_REPLY = { status: 200, body: { ok: true as const } };
const PROVIDER_DESK = { restore: async () => [], view: () => ({}), save: async () => DESK_REPLY, remove: async () => DESK_REPLY, refresh: async () => DESK_REPLY } as unknown as ProviderDesk;
const INTEGRATIONS_DESK = { restore: async () => {}, view: () => ({}), save: async () => DESK_REPLY, remove: async () => DESK_REPLY, checkPodman: async () => DESK_REPLY, close: async () => {} } as unknown as IntegrationsDesk;
const XAI_DESK = { start: async () => DESK_REPLY, status: () => DESK_REPLY, cancel: async () => DESK_REPLY, disconnect: async () => DESK_REPLY, reset: () => {}, close: () => {} } as unknown as XaiOAuthDesk;

function samplePath(route: string, samples: Record<string, string>): string {
  return route.split('/').map(segment => samples[segment] ?? SAMPLES[segment] ?? segment).join('/');
}

/** Listens on `port`, or on a free port when it is 0, and returns the port. */
async function listen(listening: Server, port = 0): Promise<number> {
  await new Promise<void>(done => listening.listen(port, '127.0.0.1', done));
  return (listening.address() as AddressInfo).port;
}

/** `createHttpServer` checks `Host` against the port it is given, so the port is chosen before the server. */
async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listen(probe);
  await closeServer(probe);
  return port;
}

async function closeServer(listening: Server): Promise<void> {
  listening.closeAllConnections();
  await new Promise<void>(done => listening.close(() => done()));
}

/** A raw request, so the probe sets `Host`, `Origin` and `Cookie` itself. An event stream is closed once its headers arrive. */
function send(port: number, method: string, path: string, headers: Record<string, string>): Promise<Reply> {
  const body = method === 'GET' || method === 'OPTIONS' ? undefined : '{}';
  const all = { host: `127.0.0.1:${port}`, ...(body ? { 'content-type': 'application/json', 'content-length': String(body.length) } : {}), ...headers };
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: all }, res => {
      if (String(res.headers['content-type']).startsWith('text/event-stream')) {
        res.destroy();
        return done({ status: res.statusCode ?? 0, headers: res.headers, body: '' });
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', fail);
    req.end(body);
  });
}

/** `200`, or `422 invalid_command` when the JSON body names a refusal code. */
function outcome(reply: Reply): string {
  let code: unknown;
  try { code = (JSON.parse(reply.body) as { code?: unknown }).code; } catch { code = undefined; }
  return typeof code === 'string' ? `${reply.status} ${code}` : String(reply.status);
}

async function probeOnce(target: Target, method: Method, route: string, caller: Caller): Promise<string> {
  await target.prepare();
  return `${caller.name} ${outcome(await send(target.port, method, samplePath(route, target.samples), caller.headers()))}`;
}

async function probeRoute(target: Target, route: string, callers: readonly Caller[]): Promise<Record<Method, string>> {
  const results = {} as Record<Method, string>;
  for (const method of METHODS) {
    const answers: string[] = [];
    for (const caller of callers) answers.push(await probeOnce(target, method, route, caller));
    results[method] = answers.join(' · ');
  }
  return results;
}

async function probeAll(target: Target, routes: readonly string[], callers: readonly Caller[]): Promise<Record<string, Record<Method, string>>> {
  const results: Record<string, Record<Method, string>> = {};
  for (const route of routes) results[route] = await probeRoute(target, route, callers);
  return results;
}

/** A device paired and confirmed as the phone app pairs one. */
function pairApp(devices: Devices): string {
  const grant = devices.createGrant();
  const token = randomBytes(32).toString('hex');
  const deviceId = randomUUID();
  const status = devices.claim({ pairingId: grant.pairingId, secret: grant.secret, deviceId, deviceToken: token, deviceName: 'Sonde' });
  devices.approve(grant.pairingId, deviceId, status.confirmCode);
  return token;
}

/** A Safari device paired and confirmed as the web client pairs one. */
function pairSafari(devices: Devices): string {
  const admission = createBrowserAdmission(devices);
  admission.open();
  const { token, device } = admission.claim('Sonde Safari');
  devices.approve(device.pairing_id, device.id, device.code);
  return token;
}

/** A token that still signs in: `/m/browser/logout` revokes the Safari device, so the next probe pairs a new one. */
function liveToken(devices: Devices, current: string, pair: (devices: Devices) => string): string {
  try {
    devices.authenticate(current, devices.spaceId);
    return current;
  } catch {
    return pair(devices);
  }
}

function pcCallers(port: number, csrf: string): Caller[] {
  const origin = `http://127.0.0.1:${port}`;
  return [
    { name: 'page', headers: () => ({ origin, 'x-mino-csrf': csrf }) },
    { name: 'sans-jeton', headers: () => ({ origin }) },
    { name: 'anonyme', headers: () => ({}) },
  ];
}

function phoneCallers(devices: Devices, publicOrigin: string): Caller[] {
  let app = pairApp(devices);
  let safari = pairSafari(devices);
  return [
    { name: 'appareil', headers: () => ({ authorization: `Bearer ${app = liveToken(devices, app, pairApp)}`, 'x-mino-space': devices.spaceId }) },
    { name: 'sans-espace', headers: () => ({ authorization: `Bearer ${app = liveToken(devices, app, pairApp)}` }) },
    { name: 'safari', headers: () => ({ cookie: `__Host-mino-device=${safari = liveToken(devices, safari, pairSafari)}`, 'x-mino-web': '1', origin: publicOrigin }) },
    { name: 'anonyme', headers: () => ({}) },
  ];
}

/** Everything the probes write: the stores, the devices, the skills and the missions. Removed by `stop`. */
type Fixture = { dir: string; store: Store; devices: Devices; missions: Missions; missionId: string; stop(): Promise<void> };

/** A project folder and one mission in it. The probe worker never runs it, so it stays queued. */
function seedMission(missions: Missions, project: string): string {
  const added = missions.dispatch({ type: 'project.add', requestId: 'probe-project-1', path: project }, null);
  if (!added.ok) throw new Error(`Projet de sonde refusé : ${added.message}`);
  const created = missions.dispatch({ type: 'mission.create', requestId: 'probe-mission-1', projectId: added.id, goal: 'Sonde des routes', model: null, effort: null }, null);
  if (!created.ok) throw new Error(`Mission de sonde refusée : ${created.message}`);
  return created.id;
}

function openFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'mino-public-routes-'));
  const data = join(dir, 'data');
  const home = join(dir, 'home');
  mkdirSync(data);
  mkdirSync(join(home, 'projet'), { recursive: true });
  const store = openStore({ path: join(dir, 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
  const devices = openDevices({ path: join(dir, 'devices.sqlite'), spaceId: store.spaceId, publicUrl: 'https://127.0.0.1:1' });
  const missions = openMissions({ path: join(data, 'missions.sqlite'), minoRoot: root, dataDir: data, home, admission: store.admission });
  const missionId = seedMission(missions, join(home, 'projet'));
  const stop = async () => {
    missions.close();
    devices.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, store, devices, missions, missionId, stop };
}

function agentRoutes(fixture: Fixture) {
  return createAgentRoutes({ missions: fixture.missions, worker: { sync: () => {} } as unknown as AgentWorker, engine: AGENT_ENGINE });
}

/** Opens the sample session again when a probe closed it, so each probe finds it. */
async function keepSession(registry: BrowserSessionRegistry): Promise<void> {
  const id = SAMPLES[':session']!;
  const mode = registry.info(id)?.mode;
  if (mode && mode !== 'closed') return;
  const opened = await registry.open(id, 'https://example.com/');
  if (!opened.ok) throw new Error(`Session de sonde refusée : ${opened.message}`);
}

async function probePc(fixture: Fixture): Promise<Record<string, Record<Method, string>>> {
  const { dir, store, devices } = fixture;
  const csrf = 'p'.repeat(64);
  const worker = createWorker({ store, engines: { chat: ENGINE, doc: ENGINE } });
  const actions = createActionDesk({ store, provider: null, port: 0, wake: () => {} });
  const live = createLiveHub({ rev: store.rev });
  const browserSessions = createBrowserSessionRegistry({ driver: fakeSessionDriver().driver, lookup: PUBLIC_LOOKUP });
  const channels = createChannelRuntime({ config: { telegram: null, slack: null, allowInsecureLoopbackForTest: false }, ledger: store.channels, onMessage: () => {} });
  const port = await freePort();
  const listening = createHttpServer({
    store, worker, engine: ENGINE, port, root, csrfToken: csrf, longPollMs: 10, devices, browserAdmission: createBrowserAdmission(devices), agents: agentRoutes(fixture), actions, live,
    browserSessions, skills: createSkillRegistry({ dataDir: dir }), channels, providerConfig: PROVIDER_DESK, xaiOAuth: XAI_DESK, integrationsConfig: INTEGRATIONS_DESK,
  });
  await listen(listening, port);
  try {
    const target = { port, samples: { ':mission': fixture.missionId }, prepare: () => keepSession(browserSessions) };
    return await probeAll(target, PC_ROUTES, pcCallers(port, csrf));
  } finally {
    await closeServer(listening);
    live.close();
    await Promise.all([worker.close(), actions.close(), channels.stop(), browserSessions.closeAll()]);
  }
}

async function probePhone(fixture: Fixture): Promise<{ routes: Record<string, Record<Method, string>>; cors: string }> {
  const { store, devices } = fixture;
  const worker = createWorker({ store, engines: { chat: ENGINE, doc: ENGINE } });
  const listening = createServer();
  const port = await listen(listening);
  const publicUrl = `https://127.0.0.1:${port}`;
  const webOrigin = 'https://web.invalid';
  listening.on('request', createDeviceHandler({
    store, worker, engine: ENGINE, devices, agents: agentRoutes(fixture), publicUrl, longPollMs: 10, allowedOrigins: [webOrigin], browserAdmission: createBrowserAdmission(devices),
  }));
  try {
    const target = { port, samples: { ':mission': fixture.missionId }, prepare: async () => {} };
    const routes = await probeAll(target, PHONE_ROUTES, phoneCallers(devices, publicUrl));
    const preflight = await send(port, 'OPTIONS', '/m/view', { origin: webOrigin });
    const cors = [preflight.status, preflight.headers['access-control-allow-origin'], preflight.headers['access-control-allow-methods'], preflight.headers['access-control-allow-headers']].join(' · ');
    return { routes, cors };
  } finally {
    await closeServer(listening);
    await worker.close();
  }
}

async function probeEvents(fixture: Fixture): Promise<Record<string, Record<Method, string>>> {
  const ingress = createEventIngress({
    config: { transport: 'sonde', secrets: [Buffer.from('s'.repeat(32))], port: 0, bind: '127.0.0.1' },
    ownerId: fixture.store.tools.ownerId, receive: delivery => fixture.store.receiveEvent(delivery), wake: () => {},
  });
  const port = await listen(ingress);
  try {
    return await probeAll({ port, samples: {}, prepare: async () => {} }, EVENT_ROUTES, [{ name: 'non-signé', headers: () => ({}) }]);
  } finally {
    await closeServer(ingress);
  }
}

/** The answer of every route of the table, and the CORS preflight a phone web origin gets. */
export async function probeRoutes(): Promise<{ routes: Record<string, Record<Method, string>>; phoneCors: string }> {
  const fixture = openFixture();
  try {
    const pc = await probePc(fixture);
    const phone = await probePhone(fixture);
    const events = await probeEvents(fixture);
    return { routes: { ...pc, ...phone.routes, ...events }, phoneCors: phone.cors };
  } finally {
    await fixture.stop();
  }
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

const ROUTE_SHAPE = /^\/(api|m|events)(\/|$)/;

/**
 * The paths a route regex accepts, with `:` for each variable segment: `/^\/api\/(a|b)\/([0-9]+)$/` gives `/api/a/:` and
 * `/api/b/:`. Null when the regex does not start with a route path.
 */
function regexPaths(literal: string): string[] | null {
  const source = literal.slice(1, literal.lastIndexOf('/')).replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/');
  if (!ROUTE_SHAPE.test(source)) return null;
  const parts = source.replace(/\[[^\]]*\](\{\d+(,\d+)?\}|[+*?])?/g, ':').split(/(\([^()]*\))/);
  let paths = [''];
  for (const part of parts) {
    const group = /^\((.*)\)$/.exec(part)?.[1];
    const options = group === undefined ? [part] : /^[\w-]+(\|[\w-]+)*$/.test(group) ? group.split('|') : [':'];
    paths = paths.flatMap(path => options.map(option => path + option));
  }
  return paths;
}

function sameRoute(path: string, route: string): boolean {
  const a = path.split('/');
  const b = route.split('/');
  return a.length === b.length && a.every((segment, i) => segment === b[i] || segment.startsWith(':') || b[i]!.startsWith(':'));
}

/** A literal ending with `/` is a prefix: one probed route must start with it. Any other literal must be a probed route. */
function covered(path: string): boolean {
  if (path.endsWith('/')) return PROBED_ROUTES.some(route => route.startsWith(path));
  return PROBED_ROUTES.some(route => sameRoute(path, route));
}

/** Route-shaped string literals and route regexes of `server/src` that no probed route covers, as `file:line literal`. */
export function uncoveredRouteLiterals(): string[] {
  const out: string[] = [];
  for (const path of sourceFiles(join(root, 'src')).sort()) {
    const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const name = relative(root, path);
    const visit = (node: ts.Node): void => {
      const paths = ts.isStringLiteralLike(node) && ROUTE_SHAPE.test(node.text) ? [node.text]
        : node.kind === ts.SyntaxKind.RegularExpressionLiteral ? regexPaths(node.getText(file)) ?? [] : [];
      for (const literal of paths) {
        if (covered(literal) || NOT_ROUTES.some(entry => entry.file === name && entry.literal === literal)) continue;
        out.push(`${name}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1} ${literal}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return out;
}
