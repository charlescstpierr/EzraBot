/**
 * The HTTP routes of the PC, phone and event servers, as their real handlers answer them.
 * Each route of the table gets each method, from each kind of caller, with an empty JSON body. The snapshot keeps the
 * status, the refusal `code`, the message of a 404 and the stand-in desk that answered, so a method, a path, a guard or a
 * refusal that changes shows in the diff. The fixture holds one record of each kind that a route reads, created through
 * the store and module APIs, so a read reaches its handler instead of a 404.
 * Each command dispatcher also gets valid commands that hit known refusals, and each view is checked against its shape.
 * Every server runs on a temporary folder, with fake engines and no provider: no probe reaches the network.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { z } from 'zod';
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
import { MobileSnapshotSchema } from '../src/mobile-protocol.js';
import type { Command as StoreCommand, CommandResult, EngineReply, EngineStatus } from '../src/protocol.js';
import type { ProviderDesk, XaiOAuthDesk } from '../src/provider-config-protocol.js';
import { createSkillRegistry } from '../src/skills.js';
import { openStore, type Store } from '../src/store.js';
import { createActionDesk } from '../src/tool-desk.js';
import { createBrowserAdmission } from '../src/web-admission.js';
import { createWorker } from '../src/worker.js';
import { png } from './fixtures/documents.js';
import { PUBLIC_LOOKUP, fakeSessionDriver } from './fixtures/fake-session-driver.js';

/** The `server` folder: the static files and the mascots that the servers read come from there. */
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const METHODS = ['DELETE', 'GET', 'PATCH', 'POST', 'PUT'] as const;
type Method = (typeof METHODS)[number];
type Answers = Record<string, Record<Method, string>>;

/** The longest values that the route patterns accept: an 80-character id, a 63-character skill slug, a 64-character session id. */
const ID_80 = 'x'.repeat(80);
const SKILL = 'sonde-'.padEnd(63, 'x');
const SESSION = 'sonde-session-'.padEnd(64, 'x');

/** The samples that need no record. The fixture adds the ids of the records it creates. */
const FIXED_SAMPLES: Record<string, string> = { ':id80': ID_80, ':skill': SKILL, ':session': SESSION, ':absent-session': 'session-absente' };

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

/** A valid command that a dispatcher refuses for a known reason. A string value `:name` of the body is a sample. */
type Command = { route: string; body: Record<string, unknown> };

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
  { route: '/api/browser-sessions/:session/approval', body: { approvalId: 'approbation-absente', approve: true } },
  { route: '/api/browser-sessions/:session/release', body: { leaseId: 'bail-absent' } },
  { route: '/api/browser-sessions/:absent-session/suspend', body: {} },
];

/** Sent by a paired phone: what only the PC may do, and a missing record. */
const PHONE_COMMANDS: readonly Command[] = [
  { route: '/m/commands', body: { type: 'profile.update', name: 'Sonde' } },
  { route: '/m/commands', body: { type: 'memory.declare', botId: 'nova', text: 'Une déclaration de sonde.' } },
  { route: '/m/commands', body: { type: 'work.cancel', workId: ':id80' } },
  { route: '/m/agents/commands', body: { type: 'project.archive', projectId: ':project' } },
  { route: '/m/agents/commands', body: { type: 'mission.stop', missionId: ':id80' } },
];

/** The view routes. A view with an exported schema is parsed by it; every view keeps the shape of its JSON. */
const PC_VIEWS: Record<string, z.ZodType | null> = { '/api/view': null, '/api/agents/view': null };
const PHONE_VIEWS: Record<string, z.ZodType | null> = { '/m/view': MobileSnapshotSchema, '/m/agents/view': null };

type Reply = { status: number; headers: IncomingHttpHeaders; body: string };
type Caller = { name: string; headers(): Record<string, string> };
/** A listening server, the values of its samples, and what runs before each probe. */
type Target = { port: number; samples: Record<string, string>; prepare(): Promise<void> };

const STATUS: EngineStatus = { state: 'unavailable', message: 'Moteur absent pendant la sonde des routes.' };
const ENGINE = {
  status: () => STATUS, catalog: async () => STATUS, close: async () => {}, onUsage: () => () => {},
  run: async () => ({ kind: 'failed', code: 'engine_unavailable', message: 'Moteur absent.' }),
} as unknown as Engine;
const AGENT_ENGINE = { status: () => ({ state: 'unavailable' }), catalog: async () => ({ ok: false, message: 'Moteur absent.' }) } as unknown as AgentEngine;

/**
 * The desks whose work calls a provider, Podman or the desktop app. Each method names itself in its reply, so the probe
 * checks which method `http.ts` reaches, not the desk's own checks.
 */
const reply = (standIn: string) => ({ status: 200, body: { ok: true as const, standIn } });
const answer = (standIn: string) => async () => reply(standIn);
const PROVIDER_DESK = {
  restore: async () => [], view: () => ({ standIn: 'providers.view' }),
  save: answer('providers.save'), remove: answer('providers.remove'), refresh: answer('providers.refresh'),
} as unknown as ProviderDesk;
const INTEGRATIONS_DESK = {
  restore: async () => {}, view: () => ({ standIn: 'integrations.view' }), close: async () => {},
  save: answer('integrations.save'), remove: answer('integrations.remove'), checkPodman: answer('integrations.checkPodman'),
} as unknown as IntegrationsDesk;
const XAI_DESK = {
  start: answer('xai.start'), status: () => reply('xai.status'), cancel: answer('xai.cancel'), disconnect: answer('xai.disconnect'),
  reset: () => {}, close: () => {},
} as unknown as XaiOAuthDesk;

const HTML_PAGE = '<!doctype html><html lang="fr"><head><meta charset="utf-8"></head><body><p>Sonde</p></body></html>';
const SKILL_TEXT = '---\nname: Sonde\ndescription: Une compétence de sonde.\nversion: 1.0.0\nallowedTools: []\n---\nRéponds.\n';
const VISUAL_REPLY = `Voici.\n\n\`\`\`visual Carte\n<div>Sonde</div>\n\`\`\`\n\n\`\`\`html\n${HTML_PAGE}\n\`\`\``;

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
function send(port: number, method: string, path: string, headers: Record<string, string>, json = '{}'): Promise<Reply> {
  const body = method === 'GET' || method === 'OPTIONS' ? undefined : json;
  const typed = body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {};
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
 * The status, then the refusal `code`, then the stand-in desk that answered. A 404 also keeps its message: it is the only
 * thing that tells a record that is missing from a route that is missing.
 */
function outcome(reply: Reply): string {
  let parsed: { code?: unknown; message?: unknown; error?: unknown; standIn?: unknown } = {};
  try { parsed = JSON.parse(reply.body) as typeof parsed; } catch { /* Not JSON: a page, a file or a stream. */ }
  const message = parsed.message ?? parsed.error;
  return [
    String(reply.status),
    ...(typeof parsed.code === 'string' ? [parsed.code] : []),
    ...(reply.status === 404 && typeof message === 'string' ? [`« ${message} »`] : []),
    ...(typeof parsed.standIn === 'string' ? [`⇒ ${parsed.standIn}`] : []),
  ].join(' ');
}

async function probeRoute(target: Target, route: string, callers: readonly Caller[]): Promise<Record<Method, string>> {
  const results = {} as Record<Method, string>;
  for (const method of METHODS) {
    const answers: string[] = [];
    for (const caller of callers) {
      await target.prepare();
      answers.push(`${caller.name} ${outcome(await send(target.port, method, fill(route, target.samples), caller.headers()))}`);
    }
    results[method] = answers.join(' · ');
  }
  return results;
}

async function probeAll(target: Target, routes: readonly string[], callers: readonly Caller[]): Promise<Answers> {
  const results: Answers = {};
  for (const route of routes) results[route] = await probeRoute(target, route, callers);
  return results;
}

/** Each command once, by `caller`. The key is the route and the command type; the value is what `caller` got. */
async function probeCommands(target: Target, commands: readonly Command[], caller: Caller): Promise<Record<string, string>> {
  const results: Record<string, string> = {};
  for (const [index, { route, body }] of commands.entries()) {
    const key = `POST ${route} ${typeof body.type === 'string' ? body.type : `{${Object.keys(body).join(', ')}}`}`;
    if (key in results) throw new Error(`Commande de sonde en double : ${key}`);
    const filled = Object.fromEntries(Object.entries(body).map(([name, value]) => [name, typeof value === 'string' ? fill(value, target.samples) : value]));
    const json = JSON.stringify('type' in body ? { requestId: `sonde-commande-${index}`, ...filled } : filled);
    await target.prepare();
    results[key] = `${caller.name} ${outcome(await send(target.port, 'POST', fill(route, target.samples), caller.headers(), json))}`;
  }
  return results;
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

/** The PC page, a frame of the page, a page of another site, a page without the token, and a call without a page. */
function pcCallers(port: number, csrf: string): Caller[] {
  const origin = `http://127.0.0.1:${port}`;
  return [
    { name: 'page', headers: () => ({ origin, 'x-mino-csrf': csrf }) },
    { name: 'cadre', headers: () => ({ 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' }) },
    { name: 'autre-site', headers: () => ({ origin: 'https://autre.invalid', 'sec-fetch-site': 'cross-site' }) },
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
    {
      name: 'safari',
      headers: () => ({ cookie: `__Host-mino-device=${safari = liveToken(devices, safari, pairSafari)}`, 'x-mino-web': '1', origin: publicOrigin }),
    },
    { name: 'anonyme', headers: () => ({}) },
  ];
}

/** Everything the probes write and the samples of the records it holds. Removed by `stop`. */
type Fixture = { dir: string; store: Store; devices: Devices; missions: Missions; samples: Record<string, string>; stop(): Promise<void> };

function must<T extends { ok: boolean }>(outcome: T, what: string): Extract<T, { ok: true }> {
  if (!outcome.ok) throw new Error(`${what} refusé pendant la préparation de la sonde : ${JSON.stringify(outcome)}`);
  return outcome as Extract<T, { ok: true }>;
}

/** A project folder and one mission in it. The probe worker never runs it, so it stays queued. */
function seedMission(missions: Missions, project: string): { project: string; mission: string } {
  const added = must(missions.dispatch({ type: 'project.add', requestId: 'sonde-projet-1', path: project }, null), 'Le projet');
  const mission = { type: 'mission.create', requestId: 'sonde-mission-1', projectId: added.id, goal: 'Sonde des routes', model: null, effort: null } as const;
  const created = must(missions.dispatch(mission, null), 'La mission');
  return { project: added.id, mission: created.id };
}

/** A typed request of the person to Nova, then the reply the engine gave, as the worker records it. */
function exchange(store: Store, requestId: string, reply: EngineReply): string {
  must(store.dispatch({ type: 'message.send', requestId, botId: 'nova', text: 'Demande de sonde', attachments: [] }), 'Le message');
  const claim = store.claimNext('chat');
  if (!claim) throw new Error('La demande de sonde n’a pas été prise.');
  store.finishJob(claim, { kind: 'succeeded', reply, used: { model: 'sonde', effort: 'low', speed: 'standard' }, threadId: 'sonde', turnId: requestId });
  return claim.workId;
}

function result(store: Store, command: StoreCommand): CommandResult {
  return must(store.dispatch(command), command.type).result;
}

/**
 * The records the routes read: an HTML version and its publication, a reply with a visual and an HTML block, two
 * uploads (one to download, one to discard) and the profile photo.
 */
function seedStore(store: Store): Record<string, string> {
  const workId = exchange(store, 'sonde-page-1', { reply: 'Voici ta page.', deliverable: { title: 'Page de sonde', body: HTML_PAGE } });
  const version = store.view().works.find(work => work.id === workId)?.versions[0]?.id;
  if (!version) throw new Error('La version de sonde manque.');
  const proposal = result(store, { type: 'publication.propose', requestId: 'sonde-proposition-1', workId, versionId: version, destination: 'carnet' });
  if (proposal.kind !== 'proposal') throw new Error('La proposition de sonde manque.');
  const decision = result(store, {
    type: 'publication.approve', requestId: 'sonde-publication-1', proposalId: proposal.proposalId, action: 'publish', destination: 'carnet',
    versionId: version, payloadSha256: proposal.payloadSha256,
  });
  if (decision.kind !== 'decision' || !decision.publicationId) throw new Error('La publication de sonde manque.');
  const replyWorkId = exchange(store, 'sonde-visuel-1', { reply: VISUAL_REPLY, deliverable: null });
  const replyId = store.view().messages.find(message => message.role === 'assistant' && message.workId === replyWorkId)?.id;
  if (!replyId) throw new Error('La réponse de sonde manque.');
  const upload = (name: string, color: number) => must(store.upload({ name, mediaType: 'image/png', bytes: png({ color }) }), 'Le fichier').file.id;
  must(store.setProfilePhoto({ mediaType: 'image/png', bytes: png() }), 'La photo');
  return {
    ':version': version, ':publication': decision.publicationId, ':reply': replyId, ':attachment': upload('garde.png', 1), ':upload': upload('jete.png', 2),
  };
}

function openFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'mino-public-routes-'));
  const opened: { close(): void }[] = [];
  try {
    const data = join(dir, 'data');
    const home = join(dir, 'home');
    mkdirSync(data);
    mkdirSync(join(home, 'projet'), { recursive: true });
    const store = openStore({ path: join(dir, 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
    opened.push(store);
    const devices = openDevices({ path: join(dir, 'devices.sqlite'), spaceId: store.spaceId, publicUrl: 'https://127.0.0.1:1' });
    opened.push(devices);
    const missions = openMissions({ path: join(data, 'missions.sqlite'), minoRoot: root, dataDir: data, home, admission: store.admission });
    opened.push(missions);
    const { project, mission } = seedMission(missions, join(home, 'projet'));
    const samples = { ...FIXED_SAMPLES, ':project': project, ':mission': mission, ...seedStore(store) };
    const stop = async () => {
      for (const each of opened.reverse()) each.close();
      rmSync(dir, { recursive: true, force: true });
    };
    return { dir, store, devices, missions, samples, stop };
  } catch (error) {
    for (const each of opened.reverse()) each.close();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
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
    const commands = await probeCommands(target, PC_COMMANDS, callers[0]!);
    return { routes, commands, views: await probeViews(target, PC_VIEWS, callers[0]!) };
  } finally {
    await closeServer(listening);
    live.close();
    await Promise.all([worker.close(), actions.close(), channels.stop(), browserSessions.closeAll()]);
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
    const callers = phoneCallers(devices, publicUrl);
    const routes = await probeAll(target, PHONE_ROUTES, callers);
    const commands = await probeCommands(target, PHONE_COMMANDS, callers[0]!);
    const views = await probeViews(target, PHONE_VIEWS, callers[0]!);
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
    const phone = await probePhone(fixture);
    const events = await probeEvents(fixture);
    return {
      routes: { ...pc.routes, ...phone.routes, ...events },
      commands: { ...pc.commands, ...phone.commands },
      views: { ...pc.views, ...phone.views },
      phoneCors: phone.cors,
    };
  } finally {
    await fixture.stop();
  }
}
