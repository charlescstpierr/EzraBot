/**
 * The JSON answers that a client reads, kept as their shape: the views and reads that `public-routes.ts` sends on its
 * fixture, and the successful answers of the writes that the PC page, the devices page and the phone send, on a fixture
 * of their own. A write changes the records: on a fixture of its own, it changes no other probe.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { Devices } from '../src/devices.js';
import { readIssues, readerOf } from './fixtures/client-reads.js';
import { png } from './fixtures/documents.js';
import { typeOf, viewTypes } from './fixtures/view-types.js';
import {
  READY_AGENT_ENGINE, SKILL_TEXT, callerNamed, openFixture, pcCallers, phoneCallers, startPc, startPhone, type Caller,
} from './public-routes-fixture.js';
import { send, type Reply } from './public-routes-raw.js';

/**
 * How one answer is asked for and read. `caller` names the caller when it is not the one the table names. A successful
 * answer is read as its client reads it (`fixtures/client-reads.ts`); `schema` reads a refusal with the schema of its
 * reader. `standIn` marks an answer of a stand-in desk, which no client reads: the targeted tests of the real desk read
 * it. `fieldsUnread` marks an answer whose client checks the status and parses the JSON, but reads no field of it: only
 * its status and its `content-type` are kept. `body` replaces the JSON body `{}`, `contentType` its type, and `headers`
 * add to the caller's own. `unread` names the paths of the shape that no client reads: they are left out, so they stay
 * free to change.
 */
export type View = {
  schema?: z.ZodType; caller?: string; standIn?: true; fieldsUnread?: true;
  body?: string | Buffer; contentType?: string; headers?: Record<string, string>; unread?: string[];
};

/** A listening server, the values of its samples, and what runs before each probe. */
export type Target = { port: number; samples: Record<string, string>; prepare(): Promise<void> };

export function fill(text: string, samples: Record<string, string>): string {
  return text.replace(/(?<=[/=]|^):[a-z][\w-]*/g, name => {
    const value = samples[name];
    if (value === undefined) throw new Error(`Échantillon inconnu : ${name}`);
    return value;
  });
}

/** `METHOD path note`: the method is GET when the key starts with the path. The note tells two probes of one route apart. */
function parseKey(key: string): { method: string; path: string } {
  const [, method = 'GET', path = ''] = /^(?:(DELETE|GET|POST|PUT|PATCH) )?(\S+)/.exec(key) ?? [];
  return { method, path };
}

/**
 * Each path of a JSON value, with `[]` for the items of an array, and the types found there. A top-level `view` keeps
 * only its keys and their types: the view itself is kept by the view probes, and its records move while a command runs.
 * A top-level `kind` or `ok` keeps its value too: a client compares it before it reads the answer.
 */
function shapeOf(value: unknown, path = '', shape = new Map<string, Set<string>>()): Map<string, Set<string>> {
  const type = typeOf(value);
  const at = shape.get(path || '.') ?? new Set<string>();
  shape.set(path || '.', at);
  if (path === '.view' && type === 'object') {
    const fields = Object.entries(viewTypes(value as object)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    at.add(`object {${fields.map(([key, item]) => `${key}: ${item}`).join(', ')}}`);
    return shape;
  }
  const compared = (path === '.kind' && type === 'string') || (path === '.ok' && type === 'boolean');
  at.add(compared ? `${type} ${JSON.stringify(value)}` : type);
  if (Array.isArray(value)) value.forEach(item => shapeOf(item, `${path}[]`, shape));
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) shapeOf(item, `${path}.${key}`, shape);
  return shape;
}

/**
 * The top-level fields of a JSON answer and their types, as ` {name: type, …}`; nothing for an answer that is not a JSON
 * object. A boolean `ok` keeps its value: a client reads a refusal only when `ok` is false. A `view` object is compared
 * with `expected`, the types of the fields of the view that the client reads: only the gaps follow its type, the keys it
 * lacks, the keys it adds, and each field of another type.
 */
export function fieldsOf(reply: Reply, expected: Record<string, string>): string {
  let value: unknown;
  try { value = JSON.parse(reply.body); } catch { return ''; }
  if (typeOf(value) !== 'object') return '';
  const field = ([key, item]: [string, unknown]) => {
    if (key === 'ok' && typeof item === 'boolean') return `${key}: ${item}`;
    if (key !== 'view' || typeOf(item) !== 'object') return `${key}: ${typeOf(item)}`;
    const types = viewTypes(item as object);
    // Sorted by code unit, not by language: the label does not depend on the locale or on the order of the keys.
    const lacks = Object.keys(expected).filter(name => !(name in types)).sort();
    const adds = Object.keys(types).filter(name => !(name in expected)).sort();
    const moved = Object.entries(types).filter(([name, type]) => name in expected && expected[name] !== type).sort(([a], [b]) => (a < b ? -1 : 1));
    const gaps = [
      ...lacks.length ? [`sans ${lacks.join(' ')}`] : [], ...adds.length ? [`avec ${adds.join(' ')}`] : [],
      ...moved.map(([name, type]) => `${name} en ${type} au lieu de ${expected[name]}`),
    ];
    return `${key}: object${gaps.map(gap => ` ${gap}`).join('')}`;
  };
  return ` {${Object.entries(value as object).map(field).sort().join(', ')}}`;
}

/** The sorted names of the projects of a view, or nothing for a view without projects. */
function projectNames(body: unknown): { projects?: string[] } {
  const projects = (body as { projects?: unknown }).projects;
  if (!Array.isArray(projects)) return {};
  return { projects: projects.map(project => String((project as { name?: unknown }).name)).sort() };
}

/**
 * The status of an answer, whether its reader's schema parses it, the shape of its JSON, the number of items of each
 * array at its top level, and the names of its projects: a record that a view should hide changes a count or a name, not a shape.
 */
function describe(key: string, reply: Reply, view: View): Record<string, unknown> {
  if (view.fieldsUnread) {
    JSON.parse(reply.body);
    return { status: reply.status, contentType: reply.headers['content-type'] };
  }
  let body: unknown;
  try { body = JSON.parse(reply.body); } catch { throw new Error(`${key} : réponse ${reply.status} qui n’est pas du JSON.`); }
  const record = (typeOf(body) === 'object' ? body : {}) as Record<string, unknown>;
  const { method, path: route } = parseKey(key);
  const read = reply.status < 300 && !view.standIn;
  const reader = view.schema ? { schema: view.schema, part: 'all' as const } : read ? readerOf(method, route) : undefined;
  const issues = reader && readIssues(reader, body);
  const kept = (path: string) => !view.unread?.some(unread => path === unread || path.startsWith(`${unread}.`) || path.startsWith(`${unread}[]`));
  const shape = Object.fromEntries([...shapeOf(body)].filter(([path]) => kept(path)).map(([path, types]) => [path, [...types].sort().join(' | ')]));
  return {
    status: reply.status,
    ...(issues ? { schema: issues.length ? issues : 'valide' } : {}),
    shape,
    items: Object.fromEntries(Object.entries(record).flatMap(([name, item]) => Array.isArray(item) ? [[name, item.length]] : [])),
    ...projectNames(record),
  };
}

/** Asks for one answer and describes it. Returns the description and the parsed body, for a probe that reads it. */
async function ask(target: Target, callers: readonly Caller[], named: string, key: string, view: View) {
  const { method, path } = parseKey(key);
  const caller = callerNamed(callers, view.caller ?? named);
  await target.prepare();
  const headers = { ...caller.headers(method), ...view.headers };
  const reply = await send(target.port, method, fill(path, target.samples), headers, view.body ?? '{}', view.contentType);
  return { described: describe(key, reply, view), body: JSON.parse(reply.body) as Record<string, unknown> };
}

/** Each view of the table, by the caller `named` unless the view names its own. */
export async function probeViews(
  target: Target, views: Record<string, View>, callers: readonly Caller[], named: string,
): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {};
  for (const [key, view] of Object.entries(views)) results[key] = (await ask(target, callers, named, key, view)).described;
  return results;
}

const json = (value: unknown) => JSON.stringify(value);
const SESSION_PATH = '/api/browser-sessions/reponse-session';

/**
 * The successful writes of the PC page and of the devices page: a mission, a store command, a file, a profile photo,
 * the Safari window, a phone approved then removed, a skill from draft to revocation and read back once approved, a channel, and a browser session
 * from opening to closing. A write that needs the reply of another reads it from that reply, or from a read that is not kept.
 */
async function pcReplies(
  target: Target, callers: readonly Caller[], project: string, threadId: string, devices: Devices,
): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {};
  const write = async (key: string, view: View = {}) => {
    const { described, body } = await ask(target, callers, 'page', key, view);
    results[key] = described;
    return body;
  };
  // A read that a write needs, already kept by the views: its answer is not kept twice.
  const read = async (key: string) => (await ask(target, callers, 'page', key, {})).body;
  await write('GET /api/agents/catalog');
  await write('POST /api/agents/commands mission.create', {
    body: json({ type: 'mission.create', requestId: 'reponse-mission-1', projectId: project, goal: 'Réponse de sonde', model: null, effort: null }),
  });
  await write('POST /api/commands preferences.update', {
    body: json({ type: 'preferences.update', requestId: 'reponse-commande-1', autoVisuals: true }),
  });
  await write('POST /api/attachments', { body: png({ color: 3 }), contentType: 'image/png', headers: { 'x-mino-filename': 'reponse.png' } });
  await write('POST /api/profile/photo', { body: png({ color: 4 }), contentType: 'image/png' });
  await write('POST /api/devices/browser-window');
  // `device-admin.ts` checks the status of an approval and of a removal and parses their JSON, then reads the list again.
  const grant = devices.createGrant();
  const phone = { deviceId: randomUUID(), deviceName: 'Réponse à confirmer', deviceToken: randomBytes(32).toString('hex') };
  const { confirmCode } = devices.claim({ pairingId: grant.pairingId, secret: grant.secret, ...phone });
  const approval = { pairingId: grant.pairingId, deviceId: phone.deviceId, confirmCode };
  await write('POST /api/devices/approve', { body: json(approval), fieldsUnread: true });
  await write('POST /api/devices/revoke', { body: json({ deviceId: phone.deviceId }), fieldsUnread: true });
  const skill = { slug: 'reponse-sonde' };
  await write('POST /api/skills/drafts', { body: json({ ...skill, text: SKILL_TEXT }) });
  await write('POST /api/skills/drafts/from-thread', { body: json({ botId: 'nova', threadId }) });
  const review = (await read('GET /api/skills/reponse-sonde')).skill as { skill?: { sha256?: string } } | undefined;
  await write('POST /api/skills/approve', { body: json({ ...skill, allowedTools: [], sha256: review?.skill?.sha256 }) });
  // The page shows an approval from the list and from the review, without a schema: both are kept with one.
  await write('GET /api/skills (compétence approuvée)');
  await write('GET /api/skills/reponse-sonde (compétence approuvée)');
  await write('POST /api/skills/revoke', { body: json(skill) });
  await write('POST /api/channels/telegram/config', { body: json({ allowlist: [] }) });
  await write('POST /api/channels/telegram/stop');
  await write('POST /api/channels/telegram/release-unknown', { body: json({ accountRef: 'carte-sans-compte' }) });
  await write('POST /api/channels/telegram/personal', { body: json({ accountRef: 'carte-sans-compte', senderIds: [] }) });
  await write('POST /api/browser-sessions', { body: json({ url: 'https://example.com/', sessionId: 'reponse-session' }) });
  const takeover = { body: json({ controllerId: 'reponse' }), unread: ['.lease.acquiredAt'] };
  const lease = (await write(`POST ${SESSION_PATH}/takeover`, takeover)).lease as { leaseId?: string; generation?: number } | undefined;
  await write(`POST ${SESSION_PATH}/input`, { body: json({ kind: 'text', text: 'a', leaseId: lease?.leaseId, generation: lease?.generation }) });
  await write(`POST ${SESSION_PATH}/release`, { body: json({ leaseId: lease?.leaseId }) });
  await write(`POST ${SESSION_PATH}/suspend`);
  await write(`POST ${SESSION_PATH}/resume`);
  await write(`DELETE ${SESSION_PATH}`);
  return results;
}

/**
 * The successful writes of the phone: a mission, a message, a pairing claim, a Safari claim with its session read back,
 * and a Safari sign-out, whose JSON `browser.ts` parses without reading a field of it.
 */
async function phoneReplies(
  target: Target, callers: readonly Caller[], project: string, grant: { pairingId: string; secret: string; spaceId: string }, origin: string,
) {
  const results: Record<string, unknown> = {};
  const write = async (key: string, view: View = {}) => { results[key] = (await ask(target, callers, 'appareil', key, view)).described; };
  // Safari before its cookie, as `mobile/src/browser.ts`: a same-origin GET carries no `Origin`, a POST does.
  const safariGet = { caller: 'anonyme', headers: { 'x-mino-web': '1', 'content-type': 'application/json' } };
  const safariPost = { caller: 'anonyme', headers: { ...safariGet.headers, origin } };
  await write('GET /m/agents/catalog');
  await write('POST /m/agents/commands mission.create', {
    body: json({ type: 'mission.create', requestId: 'reponse-mission-2', projectId: project, goal: 'Réponse de sonde', model: null, effort: null }),
  });
  await write('POST /m/commands message.send', {
    body: json({ type: 'message.send', requestId: 'reponse-message-1', botId: 'nova', text: 'Réponse de sonde', attachments: [] }),
  });
  const device = { deviceId: randomUUID(), deviceName: 'Réponse', deviceToken: randomBytes(32).toString('hex') };
  const claim = { pairingId: grant.pairingId, secret: grant.secret, ...device };
  // The app claims with the session it builds from the QR (`mobile/src/network.ts`): its new token and its space.
  const app = { authorization: `Bearer ${device.deviceToken}`, 'x-mino-space': grant.spaceId, 'content-type': 'application/json' };
  await write('POST /m/pair/claim', { caller: 'anonyme', headers: app, body: json(claim) });
  await write('GET /m/browser/session (sans cookie)', safariGet);
  await write('POST /m/browser/claim', { ...safariPost, body: json({ deviceName: 'Réponse Safari' }) });
  await write('POST /m/browser/logout', { caller: 'safari-accès', fieldsUnread: true });
  return results;
}

/** The successful answers, on a fixture of their own: the PC page and the devices page first, then the phone. */
export async function probeReplies(): Promise<Record<string, unknown>> {
  const fixture = openFixture();
  try {
    const project = fixture.samples[':project']!;
    const threadId = fixture.store.view().bots.find(bot => bot.id === 'nova')?.threads[0]?.id ?? '';
    const pc = await startPc(fixture, fixture.devices, READY_AGENT_ENGINE);
    let pcAnswers: Record<string, unknown>;
    try {
      const target = { port: pc.port, samples: fixture.samples, prepare: async () => {} };
      pcAnswers = await pcReplies(target, pcCallers(pc.port, pc.csrf, pc.cookie), project, threadId, fixture.devices);
    } finally {
      await pc.close();
    }
    const phone = await startPhone(fixture, READY_AGENT_ENGINE);
    try {
      const target = { port: phone.port, samples: fixture.samples, prepare: async () => {} };
      const callers = phoneCallers(fixture.devices, phone.publicUrl, phone.webOrigin);
      phone.admission.open();
      const grant = fixture.devices.createGrant();
      return { ...pcAnswers, ...await phoneReplies(target, callers, project, grant, phone.publicUrl) };
    } finally {
      await phone.close();
    }
  } finally {
    await fixture.stop();
  }
}
