/**
 * The HTTP routes of the PC, phone and event servers, as their real handlers answer them.
 * Each route of the table gets each method, from each kind of caller, with an empty JSON body. The snapshot keeps the
 * status, the refusal `code`, the message of a 404 and of a 403 without `code`, the stand-in desk that answered and the
 * origin that CORS allows, so a method, a path, a guard or a refusal that changes shows in the diff. Each caller has its
 * own line under its name: the snapshot sorts the names, so the order of the caller list is no contract, and a change
 * for one caller is a one-line diff. The fixture of
 * `public-routes-fixture.ts` holds one record of each kind that a route reads, so a read reaches its handler instead of a 404.
 * Each command dispatcher also gets valid commands that hit known refusals; their answers keep the types of their
 * top-level fields. Each view and each read that a client reads keeps the shape of its JSON (`public-routes-replies.ts`),
 * and so does each successful write, on a fixture of its own.
 * The phone server also gets the raw probes of `public-routes-raw.ts`: bodies at and past a size limit, a body that is not
 * JSON, two `Host` lines, two `Authorization` lines and two Safari cookies.
 * Every server runs on a temporary folder, with fake engines and no provider: no probe reaches the network.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { BrowserSessionRegistry } from '../src/browser-session.js';
import { openDevices } from '../src/devices.js';
import { createEventIngress } from '../src/event-ingress.js';
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { z } from 'zod';
import {
  AGENT_ENGINE, SESSION, callerNamed, openFixture, pcCallers, phoneCallers, startBarePc, startPc, startPhone, type Caller, type Fixture,
} from './public-routes-fixture.js';
import { closeServer, listen, outcome, probePhoneRaw, send } from './public-routes-raw.js';
import { viewTypes } from './fixtures/view-types.js';
import { fieldsOf, fill, probeReplies, probeViews, type Target, type View } from './public-routes-replies.js';

const METHODS = ['DELETE', 'GET', 'PATCH', 'POST', 'PUT'] as const;
type Method = (typeof METHODS)[number];
type Answers = Record<string, Record<Method, Record<string, string>>>;

/**
 * The routes of `createHttpServer`, with the routes it hands to the agents, tools, channels and browser sessions modules.
 * `:name` is a sample. `:id80` probes the length limit of a route pattern on a record that does not exist.
 */
export const PC_ROUTES = [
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
  '/api/browser-sessions/:session/attach',
  '/api/browser-sessions/:absent-session/frame',
  '/api/browser-sessions/:session/frame',
  '/api/browser-sessions/:session/frame/x',
  '/api/browser-sessions/:session/input',
  '/api/browser-sessions/:session/release',
  '/api/browser-sessions/:session/resume',
  '/api/browser-sessions/:session/stream',
  '/api/browser-sessions/:session/stream?controllerId=!',
  '/api/browser-sessions/:session/suspend',
  '/api/browser-sessions/:session/takeover',
  '/api/browser-sessions/:session/unlock',
  // Not a route: a path that only starts like one belongs to no module.
  '/api/browser-sessionsx',
  '/api/catalog',
  '/api/channels',
  '/api/channels/slack/config',
  '/api/channels/slack/personal',
  '/api/channels/slack/release-unknown',
  '/api/channels/slack/start',
  '/api/channels/slack/stop',
  '/api/channels/telegram/config',
  '/api/channels/telegram/personal',
  '/api/channels/telegram/release-unknown',
  '/api/channels/telegram/start',
  '/api/channels/telegram/stop',
  '/api/commands',
  '/api/desktop/gestures',
  '/api/desktop/gestures/unlock',
  '/api/desktop/logs/open',
  '/api/desktop/settings',
  '/api/desktop/trace',
  '/api/desktop/trace?botId=nova&threadId=nova',
  '/api/devices',
  '/api/devices/access-key/remove',
  '/api/devices/access-key/validate',
  '/api/devices/approve',
  '/api/devices/browser-control',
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
  '/api/providers/config/decision',
  '/api/providers/config/decision/check',
  '/api/providers/config/decision/remove',
  '/api/providers/config/refresh',
  '/api/providers/config/remove',
  '/api/providers/oauth/xai/cancel',
  '/api/providers/oauth/xai/disconnect',
  '/api/providers/oauth/xai/start',
  '/api/providers/oauth/xai/status',
  '/api/publications/:publication/download',
  '/api/publications/:publication/preview',
  '/api/publications/:id80/download',
  '/api/session',
  '/api/skills',
  '/api/skills/:skill',
  '/api/skills/approve',
  '/api/skills/drafts',
  '/api/skills/drafts/from-thread',
  '/api/skills/revoke',
  '/api/stream',
  '/api/tools/audit',
  '/api/tools/audit?limit=',
  '/api/tools/audit?limit=0',
  '/api/tools/audit?limit=500',
  '/api/tools/audit?limit=501',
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
  '/m/access-key/options',
  '/m/access-key/register',
  '/m/access-key/status',
  '/m/browser-sessions/acquire',
  '/m/browser-sessions/confirm',
  '/m/browser-sessions/confirm-options',
  '/m/browser-sessions/heartbeat',
  '/m/browser-sessions/input',
  '/m/browser-sessions/list',
  '/m/browser-sessions/release',
  '/m/browser/claim',
  '/m/browser/logout',
  '/m/browser/session',
  '/m/catalog',
  '/m/catalog/pinned?botId=absent&engine=claude',
  '/m/commands',
  '/m/pair/claim',
  '/m/pair/status',
  '/m/profile/photo',
  '/m/profile/photo?v=obsolete',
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

/** Sent by the PC page: a missing record, an engine without catalog, a lease the page does not hold, an empty lease, a session that exists. */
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
  { route: '/api/browser-sessions/:session/attach', body: { botId: 'nova', threadId: 'fil-absent', instance: 'instance-absente' } },
  { route: '/api/browser-sessions/:session/release', body: { leaseId: 'bail-absent' } },
  { route: '/api/browser-sessions/:session/release', body: { leaseId: '' }, note: 'bail vide' },
  { route: '/api/browser-sessions/:absent-session/suspend', body: {} },
  { route: '/api/browser-sessions/:absent-session/resume', body: {} },
  { route: '/api/browser-sessions/:absent-session/takeover', body: { controllerId: 'sonde' } },
  {
    route: '/api/devices/approve', note: 'code à 5 chiffres',
    body: { pairingId: '00000000-0000-4000-8000-000000000000', deviceId: '00000000-0000-4000-8000-000000000001', confirmCode: '12345' },
  },
];

const SCHEDULE = { text: 'Routine de sonde.', time: '08:00', weekdays: [1], zone: 'Europe/Paris', endsOn: '2030-01-01', cap: 1 };
const SCOPE = { text: 'Abonnement de sonde.', fields: [], perDay: 1 };

/**
 * Sent by a paired phone: one command for each type that `/m/commands` keeps for the PC, and for each type of `PC_ONLY`
 * in agent-http.ts; the pauses that the phone may send, a catalog that is not ready, a body that is not JSON on each
 * dispatcher, and a missing record. The check-ins of the fixture are off: `checkin.pause` is refused and changes nothing.
 */
const PHONE_COMMANDS: readonly Command[] = [
  { route: '/m/commands', body: { type: 'memory.declare', botId: 'nova', text: 'Une déclaration de sonde.' } },
  { route: '/m/commands', body: { type: 'profile.update', name: 'Sonde' } },
  { route: '/m/commands', body: { type: 'preferences.update', autoVisuals: true } },
  { route: '/m/commands', body: { type: 'storage.purge' } },
  { route: '/m/commands', body: { type: 'bot.select', botId: 'nova' } },
  {
    route: '/m/commands',
    body: { type: 'message.send', botId: 'nova', text: 'Sonde', attachments: [], source: { workId: ':id80', versionId: ':id80' } },
  },
  { route: '/m/commands', body: { type: 'routine.create', botId: 'nova', ...SCHEDULE } },
  { route: '/m/commands', body: { type: 'routine.update', routineId: ':id80', expectedRevision: 1, ...SCHEDULE } },
  { route: '/m/commands', body: { type: 'routine.activate', routineId: ':id80', expectedRevision: 1 } },
  { route: '/m/commands', body: { type: 'routine.delete', routineId: ':id80' } },
  {
    route: '/m/commands',
    body: { type: 'subscription.create', botId: 'nova', accountId: 'sonde', triggerId: 'sonde', triggerSlug: 'SONDE', ...SCOPE },
  },
  { route: '/m/commands', body: { type: 'subscription.update', subscriptionId: ':id80', expectedRevision: 1, ...SCOPE } },
  { route: '/m/commands', body: { type: 'subscription.activate', subscriptionId: ':id80', expectedRevision: 1 } },
  { route: '/m/commands', body: { type: 'subscription.resume', subscriptionId: ':id80', expectedRevision: 1 } },
  { route: '/m/commands', body: { type: 'subscription.revoke', subscriptionId: ':id80' } },
  { route: '/m/commands', body: { type: 'subscription.pause', subscriptionId: ':id80' } },
  { route: '/m/commands', body: { type: 'checkin.activate', expectedRevision: 1 } },
  { route: '/m/commands', body: { type: 'checkin.pause' } },
  { route: '/m/commands', body: { type: 'checkin.resume', expectedRevision: 1 } },
  { route: '/m/commands', body: { type: 'routine.resume', routineId: ':id80', confirmBlocker: 'sonde' }, note: 'confirmBlocker' },
  { route: '/m/commands', body: { type: 'routine.resume', routineId: ':id80' } },
  { route: '/m/commands', body: { type: 'bot.configure', botId: 'nova', model: null, effort: null, speed: 'standard' } },
  { route: '/m/commands', body: { type: 'work.cancel', workId: ':id80' } },
  { route: '/m/commands', body: { type: 'work.cancel', workId: ':id80' }, contentType: 'text/plain' },
  { route: '/m/agents/commands', body: { type: 'project.add', path: 'sonde' } },
  { route: '/m/agents/commands', body: { type: 'project.add' }, note: 'invalide' },
  { route: '/m/agents/commands', body: { type: 'project.update', projectId: ':project', checkCommand: '' } },
  { route: '/m/agents/commands', body: { type: 'project.archive', projectId: ':project' } },
  { route: '/m/agents/commands', body: { type: 'mission.stop', missionId: ':id80' } },
  { route: '/m/agents/commands', body: { type: 'mission.stop', missionId: ':id80' }, contentType: 'text/plain' },
];

/** What `web/device-admin.ts` reads in a refusal: its `message`, shown as is. */
const DEVICE_REFUSAL_SCHEMA = z.object({ message: z.string() });

/**
 * The views and the reads that a client reads, from the records of the fixture. A view read with the client's schema is
 * parsed by it; every view keeps the shape of its JSON. A key that starts with `POST ` is sent as a POST with the body
 * `{}`: the QR payload of a new pairing, read by `device-admin.ts`. The desks of the providers and of the integrations
 * are stand-ins: their views keep what `http.ts` adds, `ok`, and the name of the stand-in.
 */
const PC_VIEWS: Record<string, View> = {
  // `web/device-admin.ts` reads `/api/devices` with no extra header.
  '/api/view': {}, '/api/agents/view': {}, '/api/devices': { caller: 'anonyme' }, 'POST /api/devices/pairings': {},
  '/api/agents/missions/:mission': {},
  '/api/memory/provenance?messageId=:reply': {},
  '/api/diagnostics': {},
  '/api/channels': {},
  '/api/skills': {}, '/api/skills/:skill': {},
  '/api/browser-sessions': {},
  '/api/tools/rules': {}, '/api/tools/audit': {},
  '/api/desktop/settings': {}, '/api/desktop/gestures': {}, '/api/desktop/trace?botId=nova&threadId=nova': {},
  '/api/providers/config': { standIn: true }, '/api/integrations/config': { standIn: true },
};
const PHONE_VIEWS: Record<string, View> = {
  '/m/view': {}, '/m/agents/view': {}, '/m/agents/missions/:mission': {},
  '/m/pair/status': {}, '/m/browser/session': { caller: 'safari-accès' },
};

/** The answers of one route, by method, then by caller name. */
async function probeRoute(target: Target, route: string, callers: readonly Caller[]): Promise<Record<Method, Record<string, string>>> {
  const results = {} as Record<Method, Record<string, string>>;
  for (const method of METHODS) {
    const answers: Record<string, string> = {};
    for (const caller of callers) {
      if (caller.name in answers) throw new Error(`Appelant de sonde en double : ${caller.name}`);
      await target.prepare();
      answers[caller.name] = outcome(await send(target.port, method, fill(route, target.samples), caller.headers(method)));
    }
    results[method] = answers;
  }
  return results;
}

async function probeAll(target: Target, routes: readonly string[], callers: readonly Caller[]): Promise<Answers> {
  const results: Answers = {};
  for (const route of routes) results[route] = await probeRoute(target, route, callers);
  return results;
}

/** The read whose view a command dispatcher sends back: a client shows the `view` of a command as the view of that read. */
function viewRead(route: string): string {
  if (route.startsWith('/m/')) return route.startsWith('/m/agents/') ? '/m/agents/view' : '/m/view';
  return route.startsWith('/api/agents/') ? '/api/agents/view' : '/api/view';
}

/**
 * Each command once, by `caller`. The key is the route, the command type and its note; the value is what `caller` got,
 * then the types of the top-level fields of the answer: a client reads `view` from a refusal too, as a whole view, so a
 * `view` without the keys of its read, or with a field of another type, shows them.
 */
async function probeCommands(target: Target, commands: readonly Command[], caller: Caller): Promise<Record<string, string>> {
  const results: Record<string, string> = {};
  const readTypes = new Map<string, Record<string, string>>();
  const typesOf = async (path: string) => {
    const known = readTypes.get(path);
    if (known) return known;
    const types = viewTypes(JSON.parse((await send(target.port, 'GET', path, caller.headers('GET'))).body) as object);
    readTypes.set(path, types);
    return types;
  };
  for (const [index, { route, body, contentType, note = contentType }] of commands.entries()) {
    const name = typeof body.type === 'string' ? body.type : `{${Object.keys(body).join(', ')}}`;
    const key = `POST ${route} ${name}${note ? ` (${note})` : ''}`;
    if (key in results) throw new Error(`Commande de sonde en double : ${key}`);
    const filled = Object.fromEntries(Object.entries(body).map(([field, value]) => [field, fillValue(value, target.samples)]));
    const json = JSON.stringify('type' in body ? { requestId: `sonde-commande-${index}`, ...filled } : filled);
    await target.prepare();
    const types = await typesOf(viewRead(route));
    const reply = await send(target.port, 'POST', fill(route, target.samples), caller.headers('POST'), json, contentType);
    results[key] = `${caller.name} ${outcome(reply)}${fieldsOf(reply, types)}`;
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

/**
 * What `web/device-admin.ts` finds with `meta[name=mino-csrf]` in the devices page: the token of the page, another value,
 * or no tag. `parse5`, the HTML parser of jsdom, reads the page as the browser does: comments, scripts, quotes and
 * character references. Like `querySelector`, the search goes in document order and skips the content of `<template>`,
 * which `parse5` keeps out of `childNodes`.
 */
function csrfMeta(html: string, token: string): string {
  type Element = DefaultTreeAdapterMap['element'];
  const find = (node: DefaultTreeAdapterMap['parentNode']): Element | undefined => {
    for (const child of node.childNodes) {
      if (!('tagName' in child)) continue;
      if (child.tagName === 'meta' && child.attrs.some(attr => attr.name === 'name' && attr.value === 'mino-csrf')) return child;
      const found = find(child);
      if (found) return found;
    }
    return undefined;
  };
  const tag = find(parse(html));
  if (!tag) return 'absente';
  return tag.attrs.find(attr => attr.name === 'content')?.value === token ? 'jeton de la page' : 'autre valeur';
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
 * The PC has devices of its own: the phone probes pair devices too, so the list of `/api/devices` does not depend on
 * which server the probe runs first. The devices page reads `/api/devices` once before the probes, as it finds it at
 * start: no device, and no Safari window (`browserWindowExpiresAt: null`).
 */
async function probePc(fixture: Fixture): Promise<{ routes: Answers; commands: Record<string, string>; views: Record<string, unknown> }> {
  const devices = openDevices({ path: join(fixture.dir, 'pc-devices.sqlite'), spaceId: fixture.store.spaceId, publicUrl: 'https://127.0.0.1:1' });
  try {
    const pc = await startPc(fixture, devices, AGENT_ENGINE);
    try {
      const target = { port: pc.port, samples: fixture.samples, prepare: () => keepSession(pc.browserSessions) };
      const callers = pcCallers(pc.port, pc.csrf, pc.cookie);
      const initial = await probeViews(target, { 'GET /api/devices (au départ)': {} }, callers, 'anonyme');
      const routes = await probeAll(target, PC_ROUTES, callers);
      const commands = await probeCommands(target, PC_COMMANDS, callerNamed(callers, 'page'));
      // A browser opens the page as a visit: it has no token yet, since this page gives it.
      const page = await send(pc.port, 'GET', '/devices', callerNamed(callers, 'navigation').headers());
      // A phone that waits for confirmation, so the list of `/api/devices` has an item whose shape is kept.
      const grant = devices.createGrant();
      const deviceToken = randomBytes(32).toString('hex');
      devices.claim({ pairingId: grant.pairingId, secret: grant.secret, deviceId: randomUUID(), deviceName: 'Téléphone de sonde', deviceToken });
      const csrfTag = { 'GET /devices (balise mino-csrf)': { status: page.status, csrf: csrfMeta(page.body, pc.csrf) } };
      // Another account of this computer opens each page: it gets the login page, which gives no token.
      const unsigned: Record<string, unknown> = {};
      for (const path of ['/', '/advanced', '/devices', '/login']) {
        const reply = await send(pc.port, 'GET', path, callerNamed(callers, 'sans-session').headers('GET'));
        unsigned[`GET ${path} (sans session)`] = { status: reply.status, csrf: csrfMeta(reply.body, pc.csrf), connexion: reply.body.includes('<script src="/login.js"></script>') };
      }
      return { routes, commands, views: { ...initial, ...csrfTag, ...unsigned, ...await probeViews(target, PC_VIEWS, callers, 'page') } };
    } finally {
      await pc.close();
    }
  } finally {
    devices.close();
  }
}

/**
 * The routes of a PC without « Navigateur des Bots » (no `MINO_BROWSER_IMAGE`) and without phone connection: `http.ts`
 * answers the browser-session routes and the `/api/devices` routes with its own guards. Their keys end with
 * « (sans navigateur) » and « (sans téléphone) ». The devices page shows the `message` of its `/api/devices`.
 */
async function probePcWithoutBrowser(fixture: Fixture): Promise<{ routes: Answers; views: Record<string, unknown> }> {
  const { target, callers, close } = await startBarePc(fixture);
  try {
    const guarded = PC_ROUTES.filter(route => route.startsWith('/api/browser-sessions') || route.startsWith('/api/devices'));
    const answers = await probeAll(target, guarded, callers);
    const views = await probeViews(target, { 'GET /api/devices (sans téléphone)': { schema: DEVICE_REFUSAL_SCHEMA } }, callers, 'anonyme');
    const missing = (route: string) => (route.startsWith('/api/devices') ? 'sans téléphone' : 'sans navigateur');
    return { routes: Object.fromEntries(Object.entries(answers).map(([route, byMethod]) => [`${route} (${missing(route)})`, byMethod])), views };
  } finally {
    await close();
  }
}

/**
 * `/api/devices` on a PC with a phone connection but no Safari connection, as `main.ts` starts it without
 * `MINO_BROWSER_CLIENT_DIR`: the devices page reads the list with its schema, then disables its Safari button.
 */
async function probePcWithoutSafari(fixture: Fixture): Promise<Record<string, unknown>> {
  const devices = openDevices({ path: join(fixture.dir, 'pc-sans-safari.sqlite'), spaceId: fixture.store.spaceId, publicUrl: 'https://127.0.0.1:1' });
  try {
    const { target, callers, close } = await startBarePc(fixture, devices);
    try {
      // No `schema:`: the reader comes from `readerOf`, since `parseKey` cuts the note « (sans Safari) » off the key.
      return await probeViews(target, { 'GET /api/devices (sans Safari)': {} }, callers, 'anonyme');
    } finally {
      await close();
    }
  } finally {
    devices.close();
  }
}

type PhoneAnswers = { routes: Answers; commands: Record<string, string>; views: Record<string, unknown>; cors: string; raw: Record<string, string> };

async function probePhone(fixture: Fixture): Promise<PhoneAnswers> {
  const phone = await startPhone(fixture, AGENT_ENGINE);
  const { port } = phone;
  try {
    const target = { port, samples: fixture.samples, prepare: async () => {} };
    const callers = phoneCallers(fixture.devices, phone.publicUrl, phone.webOrigin);
    const routes = await probeAll(target, PHONE_ROUTES, callers);
    const device = callerNamed(callers, 'appareil');
    const commands = await probeCommands(target, PHONE_COMMANDS, device);
    const views = await probeViews(target, PHONE_VIEWS, callers, 'appareil');
    const preflight = await send(port, 'OPTIONS', '/m/view', { origin: phone.webOrigin });
    const allowed = ['origin', 'methods', 'headers'].map(name => preflight.headers[`access-control-allow-${name}`]);
    // `vary: Origin` keeps a cache from serving the answer of one origin to another.
    const cors = [preflight.status, ...allowed, `vary: ${String(preflight.headers.vary)}`].join(' · ');
    return { routes, commands, views, cors, raw: await probePhoneRaw(port, device, callerNamed(callers, 'safari')) };
  } finally {
    await phone.close();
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

type Probed = {
  routes: Answers; commands: Record<string, string>; views: Record<string, unknown>; replies: Record<string, unknown>;
  phoneCors: string; raw: Record<string, string>;
};

/**
 * The answer of every route of the table, of every refused command, of every view and of every raw probe, the phone
 * CORS preflight, and, on a fixture of their own, the successful writes.
 */
export async function probeRoutes(): Promise<Probed> {
  const fixture = openFixture();
  try {
    const pc = await probePc(fixture);
    const withoutBrowser = await probePcWithoutBrowser(fixture);
    const withoutSafari = await probePcWithoutSafari(fixture);
    const phone = await probePhone(fixture);
    const events = await probeEvents(fixture);
    return {
      routes: { ...pc.routes, ...withoutBrowser.routes, ...phone.routes, ...events },
      commands: { ...pc.commands, ...phone.commands },
      views: { ...pc.views, ...withoutBrowser.views, ...withoutSafari, ...phone.views },
      replies: await probeReplies(),
      phoneCors: phone.cors,
      raw: phone.raw,
    };
  } finally {
    await fixture.stop();
  }
}
