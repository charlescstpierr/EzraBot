/**
 * The HTTP routes of the PC, phone and event servers, as their real handlers answer them.
 * Each route of the table gets each method, from each kind of caller, with an empty JSON body. The snapshot keeps the
 * status, the refusal `code`, the message of a 404 and of a 403 without `code`, the stand-in desk that answered and the
 * origin that CORS allows, so a method, a path, a guard or a refusal that changes shows in the diff. The answers of one
 * method are sorted by caller name, so the order of the caller list is no contract. The fixture of
 * `public-routes-fixture.ts` holds one record of each kind that a route reads, so a read reaches its handler instead of a 404.
 * Each command dispatcher also gets valid commands that hit known refusals, and each view is checked against its shape.
 * Every server runs on a temporary folder, with fake engines and no provider: no probe reaches the network.
 */
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { z } from 'zod';
import { createAgentRoutes } from '../src/agent-http.js';
import type { AgentWorker } from '../src/agent-worker.js';
import { createBrowserSessionRegistry, type BrowserSessionRegistry } from '../src/browser-session.js';
import { createChannelRuntime } from '../src/channel-runtime.js';
import { createDeviceHandler } from '../src/device-http.js';
import { createEventIngress } from '../src/event-ingress.js';
import { createHttpServer } from '../src/http.js';
import { createLiveHub } from '../src/live.js';
import { MobileSnapshotSchema } from '../src/mobile-protocol.js';
import { createSkillRegistry } from '../src/skills.js';
import { createActionDesk } from '../src/tool-desk.js';
import { createBrowserAdmission } from '../src/web-admission.js';
import { createWorker } from '../src/worker.js';
import { PUBLIC_LOOKUP, fakeSessionDriver } from './fixtures/fake-session-driver.js';
import {
  AGENT_ENGINE, ENGINE, INTEGRATIONS_DESK, PROVIDER_DESK, SESSION, SKILL, SKILL_TEXT, XAI_DESK, callerNamed, must, openFixture, pcCallers, phoneCallers, root,
  type Caller, type Fixture,
} from './public-routes-fixture.js';

const METHODS = ['DELETE', 'GET', 'PATCH', 'POST', 'PUT'] as const;
type Method = (typeof METHODS)[number];
type Answers = Record<string, Record<Method, string>>;

/**
 * The routes of `createHttpServer`, with the routes it hands to the agents, tools, channels and browser sessions modules.
 * `:name` is a sample. `:id80` probes the length limit of a route pattern on a record that does not exist.
 */
const PC_ROUTES = [
  '/api/agents/catalog',
  '/api/agents/commands',
  '/api/agents/missions/:mission',
  '/api/agents/missions/:id80',
  '/api/agents/view',
  '/api/attachments',
  '/api/attachments/:upload',
  '/api/attachments/:id80',
  '/api/attachments/:attachment/download',
  '/api/attachments/:id80/download',
  '/api/browser-sessions',
  '/api/browser-sessions/:session',
  '/api/browser-sessions/:session/approval',
  '/api/browser-sessions/:session/frame',
  '/api/browser-sessions/:session/frame/x',
  '/api/browser-sessions/:session/input',
  '/api/browser-sessions/:session/release',
  '/api/browser-sessions/:session/resume',
  '/api/browser-sessions/:session/stream',
  '/api/browser-sessions/:session/suspend',
  '/api/browser-sessions/:session/takeover',
  '/api/catalog',
  '/api/channels',
  '/api/channels/slack/config',
  '/api/channels/slack/release-unknown',
  '/api/channels/slack/start',
  '/api/channels/slack/stop',
  '/api/channels/telegram/config',
  '/api/channels/telegram/release-unknown',
  '/api/channels/telegram/start',
  '/api/channels/telegram/stop',
  '/api/commands',
  '/api/desktop/logs/open',
  '/api/desktop/settings',
  '/api/devices',
  '/api/devices/approve',
  '/api/devices/browser-window',
  '/api/devices/pairings',
  '/api/devices/revoke',
  '/api/diagnostics',
  '/api/events/commands',
  '/api/export',
  '/api/integrations/config',
  '/api/integrations/config/podman/check',
  '/api/integrations/config/remove',
  '/api/memory/commands',
  '/api/memory/provenance?messageId=:reply',
  '/api/messages/:reply/download',
  '/api/messages/:reply/preview',
  '/api/messages/:reply/visuals/0?theme=light',
  '/api/messages/:id80/download',
  '/api/messages/:id80/visuals/999?theme=light',
  '/api/profile/photo',
  '/api/providers/config',
  '/api/providers/config/refresh',
  '/api/providers/config/remove',
  '/api/providers/oauth/xai/cancel',
  '/api/providers/oauth/xai/disconnect',
  '/api/providers/oauth/xai/start',
  '/api/providers/oauth/xai/status',
  '/api/publications/:publication/download',
  '/api/publications/:publication/preview',
  '/api/publications/:id80/download',
  '/api/skills',
  '/api/skills/:skill',
  '/api/skills/approve',
  '/api/skills/drafts',
  '/api/skills/drafts/from-thread',
  '/api/skills/revoke',
  '/api/stream',
  '/api/tools/audit',
  '/api/tools/available',
  '/api/tools/callback',
  '/api/tools/catalog',
  '/api/tools/commands',
  '/api/tools/connections/:id80/link',
  '/api/tools/link',
  '/api/tools/links/:id80/check',
  '/api/tools/provider-key',
  '/api/tools/provider-key/remove',
  '/api/tools/rules',
  '/api/tools/rules/revoke',
  '/api/tools/rules/what-if',
  '/api/versions/:version/download',
  '/api/versions/:version/preview',
  '/api/versions/:id80/download',
  '/api/view',
] as const;

/** The routes of `createDeviceHandler`, with the agent routes it hands on. */
const PHONE_ROUTES = [
  '/m/agents/catalog',
  '/m/agents/commands',
  '/m/agents/missions/:mission',
  '/m/agents/missions/:id80',
  '/m/agents/view',
  '/m/browser/claim',
  '/m/browser/logout',
  '/m/browser/session',
  '/m/catalog',
  '/m/commands',
  '/m/pair/claim',
  '/m/pair/status',
  '/m/profile/photo',
  '/m/view',
] as const;

/** The route of `createEventIngress`. */
const EVENT_ROUTES = ['/events/composio'] as const;

export const PROBED_ROUTES: readonly string[] = [...PC_ROUTES, ...PHONE_ROUTES, ...EVENT_ROUTES];

/**
 * A valid command that a dispatcher refuses for a known reason. A string value `:name` of the body is a sample.
 * `contentType` replaces `application/json`; `note` tells two probes of one command type apart.
 */
type Command = { route: string; body: Record<string, unknown>; contentType?: string; note?: string };

/** Sent by the PC page: a missing record, an engine without catalog, a lease the page does not hold, a session that exists. */
const PC_COMMANDS: readonly Command[] = [
  { route: '/api/commands', body: { type: 'work.cancel', workId: ':id80' } },
  { route: '/api/commands', body: { type: 'bot.configure', botId: 'nova', model: null, effort: null, speed: 'standard' } },
  { route: '/api/memory/commands', body: { type: 'memory.declare', botId: ':id80', text: 'Une déclaration de sonde.' } },
  { route: '/api/events/commands', body: { type: 'subscription.reads', subscriptionId: ':id80', expectedRevision: 1, reads: [] } },
  { route: '/api/agents/commands', body: { type: 'mission.stop', missionId: ':id80' } },
  { route: '/api/agents/commands', body: { type: 'project.archive', projectId: ':id80' } },
  { route: '/api/tools/commands', body: { type: 'tools.refuse', proposalId: ':id80' } },
  { route: '/api/browser-sessions', body: { url: 'https://example.com/', sessionId: ':session' } },
  { route: '/api/browser-sessions/:session/input', body: { kind: 'text', text: 'a' } },
  { route: '/api/browser-sessions/:session/input', body: { kind: 'text', text: 'a' }, contentType: 'text/plain' },
  { route: '/api/browser-sessions/:session/approval', body: { approvalId: 'approbation-absente', approve: true } },
  { route: '/api/browser-sessions/:session/release', body: { leaseId: 'bail-absent' } },
  { route: '/api/browser-sessions/:absent-session/suspend', body: {} },
  { route: '/api/browser-sessions/:absent-session/resume', body: {} },
  { route: '/api/browser-sessions/:absent-session/takeover', body: { controllerId: 'sonde' } },
];

const SCHEDULE = { text: 'Routine de sonde.', time: '08:00', weekdays: [1], zone: 'Europe/Paris', endsOn: '2030-01-01', cap: 1 };
const SCOPE = { text: 'Abonnement de sonde.', fields: [], perDay: 1 };

/**
 * Sent by a paired phone: one command for each type that `/m/commands` keeps for the PC, and for each type of `PC_ONLY`
 * in agent-http.ts; a pause that the phone may send, a catalog that is not ready, a body that is not JSON on each
 * dispatcher, and a missing record. The allowed pauses are a sample: `checkin.pause` is not sent, so a probe never pauses the check-ins of the store.
 */
const PHONE_COMMANDS: readonly Command[] = [
  { route: '/m/commands', body: { type: 'memory.declare', botId: 'nova', text: 'Une déclaration de sonde.' } },
  { route: '/m/commands', body: { type: 'profile.update', name: 'Sonde' } },
  { route: '/m/commands', body: { type: 'preferences.update', autoVisuals: true } },
  { route: '/m/commands', body: { type: 'storage.purge' } },
  { route: '/m/commands', body: { type: 'bot.select', botId: 'nova' } },
  { route: '/m/commands', body: { type: 'message.send', botId: 'nova', text: 'Sonde', attachments: [], source: { workId: ':id80', versionId: ':id80' } } },
  { route: '/m/commands', body: { type: 'routine.create', botId: 'nova', ...SCHEDULE } },
  { route: '/m/commands', body: { type: 'routine.update', routineId: ':id80', expectedRevision: 1, ...SCHEDULE } },
  { route: '/m/commands', body: { type: 'routine.activate', routineId: ':id80', expectedRevision: 1 } },
  { route: '/m/commands', body: { type: 'routine.delete', routineId: ':id80' } },
  { route: '/m/commands', body: { type: 'subscription.create', botId: 'nova', accountId: 'sonde', triggerId: 'sonde', triggerSlug: 'SONDE', ...SCOPE } },
  { route: '/m/commands', body: { type: 'subscription.update', subscriptionId: ':id80', expectedRevision: 1, ...SCOPE } },
  { route: '/m/commands', body: { type: 'subscription.activate', subscriptionId: ':id80', expectedRevision: 1 } },
  { route: '/m/commands', body: { type: 'subscription.resume', subscriptionId: ':id80', expectedRevision: 1 } },
  { route: '/m/commands', body: { type: 'subscription.revoke', subscriptionId: ':id80' } },
  { route: '/m/commands', body: { type: 'subscription.pause', subscriptionId: ':id80' } },
  { route: '/m/commands', body: { type: 'checkin.activate', expectedRevision: 1 } },
  { route: '/m/commands', body: { type: 'checkin.resume', expectedRevision: 1 } },
  { route: '/m/commands', body: { type: 'routine.resume', routineId: ':id80', confirmBlocker: 'sonde' }, note: 'confirmBlocker' },
  { route: '/m/commands', body: { type: 'routine.resume', routineId: ':id80' } },
  { route: '/m/commands', body: { type: 'bot.configure', botId: 'nova', model: null, effort: null, speed: 'standard' } },
  { route: '/m/commands', body: { type: 'work.cancel', workId: ':id80' } },
  { route: '/m/commands', body: { type: 'work.cancel', workId: ':id80' }, contentType: 'text/plain' },
  { route: '/m/agents/commands', body: { type: 'project.add', path: 'sonde' } },
  { route: '/m/agents/commands', body: { type: 'project.update', projectId: ':project', checkCommand: '' } },
  { route: '/m/agents/commands', body: { type: 'project.archive', projectId: ':project' } },
  { route: '/m/agents/commands', body: { type: 'mission.stop', missionId: ':id80' } },
  { route: '/m/agents/commands', body: { type: 'mission.stop', missionId: ':id80' }, contentType: 'text/plain' },
];

/** The view routes. A view with an exported schema is parsed by it; every view keeps the shape of its JSON. */
const PC_VIEWS: Record<string, z.ZodType | null> = { '/api/view': null, '/api/agents/view': null };
const PHONE_VIEWS: Record<string, z.ZodType | null> = { '/m/view': MobileSnapshotSchema, '/m/agents/view': null };

type Reply = { status: number; headers: IncomingHttpHeaders; body: string };
/** A listening server, the values of its samples, and what runs before each probe. */
type Target = { port: number; samples: Record<string, string>; prepare(): Promise<void> };

function fill(text: string, samples: Record<string, string>): string {
  return text.replace(/(?<=[/=]|^):[a-z][\w-]*/g, name => {
    const value = samples[name];
    if (value === undefined) throw new Error(`Échantillon inconnu : ${name}`);
    return value;
  });
}

/** Listens on a free port of 127.0.0.1 and returns it. */
async function listen(listening: Server): Promise<number> {
  await new Promise<void>(done => listening.listen(0, '127.0.0.1', done));
  return (listening.address() as AddressInfo).port;
}

async function closeServer(listening: Server): Promise<void> {
  listening.closeAllConnections();
  await new Promise<void>(done => listening.close(() => done()));
}

/** A raw request, so the probe sets `Host`, `Origin` and `Cookie` itself. An event stream is closed once its headers arrive. */
function send(port: number, method: string, path: string, headers: Record<string, string>, json = '{}', contentType = 'application/json'): Promise<Reply> {
  const body = method === 'GET' || method === 'OPTIONS' ? undefined : json;
  const typed = body ? { 'content-type': contentType, 'content-length': String(Buffer.byteLength(body)) } : {};
  const all = { host: `127.0.0.1:${port}`, ...typed, ...headers };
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

/**
 * The status, then the refusal `code`, then the stand-in desk that answered, then the origin that CORS allows. A 404 also
 * keeps its message: it is the only thing that tells a record that is missing from a route that is missing. A 403
 * without `code` keeps its message too: it tells « Origine refusée » from « Session expirée ».
 */
function outcome(reply: Reply): string {
  let parsed: { code?: unknown; message?: unknown; error?: unknown; standIn?: unknown } = {};
  try { parsed = JSON.parse(reply.body) as typeof parsed; } catch { /* Not JSON: a page, a file or a stream. */ }
  const message = parsed.message ?? parsed.error;
  const coded = typeof parsed.code === 'string';
  const allowed = reply.headers['access-control-allow-origin'];
  return [
    String(reply.status),
    ...(coded ? [parsed.code] : []),
    ...((reply.status === 404 || (reply.status === 403 && !coded)) && typeof message === 'string' ? [`« ${message} »`] : []),
    ...(typeof parsed.standIn === 'string' ? [`⇒ ${parsed.standIn}`] : []),
    ...(allowed === undefined ? [] : [`CORS ${String(allowed)}`]),
  ].join(' ');
}

/** The answers of one route, by method. The answers of one method are sorted by caller name. */
async function probeRoute(target: Target, route: string, callers: readonly Caller[]): Promise<Record<Method, string>> {
  const results = {} as Record<Method, string>;
  for (const method of METHODS) {
    const answers: string[] = [];
    for (const caller of callers) {
      await target.prepare();
      answers.push(`${caller.name} ${outcome(await send(target.port, method, fill(route, target.samples), caller.headers()))}`);
    }
    results[method] = answers.sort().join(' · ');
  }
  return results;
}

async function probeAll(target: Target, routes: readonly string[], callers: readonly Caller[]): Promise<Answers> {
  const results: Answers = {};
  for (const route of routes) results[route] = await probeRoute(target, route, callers);
  return results;
}

/** Each command once, by `caller`. The key is the route, the command type and its note; the value is what `caller` got. */
async function probeCommands(target: Target, commands: readonly Command[], caller: Caller): Promise<Record<string, string>> {
  const results: Record<string, string> = {};
  for (const [index, { route, body, contentType, note = contentType }] of commands.entries()) {
    const name = typeof body.type === 'string' ? body.type : `{${Object.keys(body).join(', ')}}`;
    const key = `POST ${route} ${name}${note ? ` (${note})` : ''}`;
    if (key in results) throw new Error(`Commande de sonde en double : ${key}`);
    const filled = Object.fromEntries(Object.entries(body).map(([field, value]) => [field, fillValue(value, target.samples)]));
    const json = JSON.stringify('type' in body ? { requestId: `sonde-commande-${index}`, ...filled } : filled);
    await target.prepare();
    results[key] = `${caller.name} ${outcome(await send(target.port, 'POST', fill(route, target.samples), caller.headers(), json, contentType))}`;
  }
  return results;
}

/** A body value with its samples filled in, in strings and in nested objects. */
function fillValue(value: unknown, samples: Record<string, string>): unknown {
  if (typeof value === 'string') return fill(value, samples);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, fillValue(item, samples)]));
  }
  return value;
}

/** Each path of a JSON value, with `[]` for the items of an array, and the types found there. */
function shapeOf(value: unknown, path = '', shape = new Map<string, Set<string>>()): Map<string, Set<string>> {
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  shape.set(path || '.', (shape.get(path || '.') ?? new Set()).add(type));
  if (Array.isArray(value)) value.forEach(item => shapeOf(item, `${path}[]`, shape));
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) shapeOf(item, `${path}.${key}`, shape);
  return shape;
}

/** The status of each view, whether its schema parses it, and the shape of its JSON. */
async function probeViews(target: Target, views: Record<string, z.ZodType | null>, caller: Caller): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {};
  for (const [route, schema] of Object.entries(views)) {
    const answer = await send(target.port, 'GET', route, caller.headers());
    const body: unknown = JSON.parse(answer.body);
    const parsed = schema?.safeParse(body);
    const shape = Object.fromEntries([...shapeOf(body)].map(([path, types]) => [path, [...types].sort().join(' | ')]));
    results[route] = {
      status: answer.status,
      ...(parsed ? { schema: parsed.success ? 'valide' : parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`) } : {}),
      shape,
    };
  }
  return results;
}

function agentRoutes(fixture: Fixture) {
  return createAgentRoutes({ missions: fixture.missions, worker: { sync: () => {} } as unknown as AgentWorker, engine: AGENT_ENGINE });
}

/** Puts the sample session back in `observing` mode before each probe: a probe may close, suspend or take it. */
async function keepSession(registry: BrowserSessionRegistry): Promise<void> {
  const mode = registry.info(SESSION)?.mode;
  if (mode === 'observing') return;
  if (mode && mode !== 'closed') await registry.close(SESSION);
  const opened = await registry.open(SESSION, 'https://example.com/');
  if (!opened.ok) throw new Error(`Session de sonde refusée : ${opened.message}`);
}

/**
 * `createHttpServer` checks `Host` against the port it is given. A plain server takes a free port first and hands each
 * request to it, so no other process can take the port in between.
 */
async function probePc(fixture: Fixture): Promise<{ routes: Answers; commands: Record<string, string>; views: Record<string, unknown> }> {
  const { dir, store, devices } = fixture;
  const csrf = 'p'.repeat(64);
  const worker = createWorker({ store, engines: { chat: ENGINE, doc: ENGINE } });
  const actions = createActionDesk({ store, provider: null, port: 0, wake: () => {} });
  const live = createLiveHub({ rev: store.rev });
  const browserSessions = createBrowserSessionRegistry({ driver: fakeSessionDriver().driver, lookup: PUBLIC_LOOKUP });
  const channels = createChannelRuntime({
    config: { telegram: null, slack: null, allowInsecureLoopbackForTest: false }, ledger: store.channels, onMessage: () => {},
  });
  const skills = createSkillRegistry({ dataDir: dir });
  must(skills.createDraft(SKILL, SKILL_TEXT), 'La compétence');
  const listening = createServer();
  const port = await listen(listening);
  const handler = createHttpServer({
    store, worker, engine: ENGINE, port, root, csrfToken: csrf, longPollMs: 10, devices, browserAdmission: createBrowserAdmission(devices),
    agents: agentRoutes(fixture), actions, live, browserSessions, skills, channels,
    providerConfig: PROVIDER_DESK, xaiOAuth: XAI_DESK, integrationsConfig: INTEGRATIONS_DESK,
  });
  listening.on('request', (req, res) => handler.emit('request', req, res));
  try {
    const target = { port, samples: fixture.samples, prepare: () => keepSession(browserSessions) };
    const callers = pcCallers(port, csrf);
    const routes = await probeAll(target, PC_ROUTES, callers);
    const page = callerNamed(callers, 'page');
    const commands = await probeCommands(target, PC_COMMANDS, page);
    return { routes, commands, views: await probeViews(target, PC_VIEWS, page) };
  } finally {
    await closeServer(listening);
    live.close();
    await Promise.all([worker.close(), actions.close(), channels.stop(), browserSessions.closeAll()]);
  }
}

/**
 * The browser-session routes of a PC without « Navigateur des Bots » (no `MINO_BROWSER_IMAGE`): `http.ts` answers them
 * with its own guards. Their keys end with « (sans navigateur) ».
 */
async function probePcWithoutBrowser(fixture: Fixture): Promise<Answers> {
  const csrf = 'p'.repeat(64);
  const worker = createWorker({ store: fixture.store, engines: { chat: ENGINE, doc: ENGINE } });
  const listening = createServer();
  const port = await listen(listening);
  const handler = createHttpServer({ store: fixture.store, worker, engine: ENGINE, port, root, csrfToken: csrf, longPollMs: 10 });
  listening.on('request', (req, res) => handler.emit('request', req, res));
  try {
    const routes = PC_ROUTES.filter(route => route.startsWith('/api/browser-sessions'));
    const answers = await probeAll({ port, samples: fixture.samples, prepare: async () => {} }, routes, pcCallers(port, csrf));
    return Object.fromEntries(Object.entries(answers).map(([route, byMethod]) => [`${route} (sans navigateur)`, byMethod]));
  } finally {
    await closeServer(listening);
    await worker.close();
  }
}

async function probePhone(fixture: Fixture): Promise<{ routes: Answers; commands: Record<string, string>; views: Record<string, unknown>; cors: string }> {
  const { store, devices } = fixture;
  const worker = createWorker({ store, engines: { chat: ENGINE, doc: ENGINE } });
  const listening = createServer();
  const port = await listen(listening);
  const publicUrl = `https://127.0.0.1:${port}`;
  const webOrigin = 'https://web.invalid';
  listening.on('request', createDeviceHandler({
    store, worker, engine: ENGINE, devices, agents: agentRoutes(fixture), publicUrl, longPollMs: 10, allowedOrigins: [webOrigin],
    browserAdmission: createBrowserAdmission(devices),
  }));
  try {
    const target = { port, samples: fixture.samples, prepare: async () => {} };
    const callers = phoneCallers(devices, publicUrl, webOrigin);
    const routes = await probeAll(target, PHONE_ROUTES, callers);
    const device = callerNamed(callers, 'appareil');
    const commands = await probeCommands(target, PHONE_COMMANDS, device);
    const views = await probeViews(target, PHONE_VIEWS, device);
    const preflight = await send(port, 'OPTIONS', '/m/view', { origin: webOrigin });
    const allowed = ['origin', 'methods', 'headers'].map(name => preflight.headers[`access-control-allow-${name}`]);
    const cors = [preflight.status, ...allowed].join(' · ');
    return { routes, commands, views, cors };
  } finally {
    await closeServer(listening);
    await worker.close();
  }
}

async function probeEvents(fixture: Fixture): Promise<Answers> {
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

/** The answer of every route of the table, of every refused command and of every view, and the phone CORS preflight. */
export async function probeRoutes(): Promise<{ routes: Answers; commands: Record<string, string>; views: Record<string, unknown>; phoneCors: string }> {
  const fixture = openFixture();
  try {
    const pc = await probePc(fixture);
    const withoutBrowser = await probePcWithoutBrowser(fixture);
    const phone = await probePhone(fixture);
    const events = await probeEvents(fixture);
    return {
      routes: { ...pc.routes, ...withoutBrowser, ...phone.routes, ...events },
      commands: { ...pc.commands, ...phone.commands },
      views: { ...pc.views, ...phone.views },
      phoneCors: phone.cors,
    };
  } finally {
    await fixture.stop();
  }
}
