/**
 * What `public-routes.ts` probes with: the records that the routes read, the stand-in engines and desks, and the callers.
 * The records are created through the store and module APIs in a temporary folder, removed by `stop`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentEngine } from '../src/agent-engine.js';
import { createAgentRoutes } from '../src/agent-http.js';
import type { AgentWorker } from '../src/agent-worker.js';
import { createBrowserSessionRegistry, type BrowserSessionRegistry } from '../src/browser-session.js';
import { createChannelRuntime } from '../src/channel-runtime.js';
import { createDeviceHandler } from '../src/device-http.js';
import { openDevices, type Devices } from '../src/devices.js';
import { loadMascots } from '../src/domain.js';
import type { Engine } from '../src/engine.js';
import { createHttpServer } from '../src/http.js';
import type { IntegrationsDesk } from '../src/integrations-config-protocol.js';
import { createLiveHub } from '../src/live.js';
import { openMissions, type Missions } from '../src/missions.js';
import type { CatalogModel, Command as StoreCommand, CommandResult, EngineReply, EngineStatus } from '../src/protocol.js';
import type { ProviderDesk, XaiOAuthDesk } from '../src/provider-config-protocol.js';
import { createSkillRegistry, type SkillRegistry } from '../src/skills.js';
import { openStore, type Store } from '../src/store.js';
import { createActionDesk } from '../src/tool-desk.js';
import { createBrowserAdmission, type BrowserAdmission } from '../src/web-admission.js';
import { createWorker } from '../src/worker.js';
import { png } from './fixtures/documents.js';
import { PUBLIC_LOOKUP, fakeSessionDriver } from './fixtures/fake-session-driver.js';
import { closeServer, listen } from './public-routes-raw.js';
import { pcSession } from './fixtures/pc-session.js';

/** The `server` folder: the static files and the mascots that the servers read come from there. */
export const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));

/** The longest values that the route patterns accept: an 80-character id, a 63-character skill slug, a 64-character session id. */
const ID_80 = 'x'.repeat(80);
export const SKILL = 'sonde-'.padEnd(63, 'x');
export const SESSION = 'sonde-session-'.padEnd(64, 'x');

/** The samples that need no record. The fixture adds the ids of the records it creates. */
const FIXED_SAMPLES: Record<string, string> = { ':id80': ID_80, ':skill': SKILL, ':session': SESSION, ':absent-session': 'session-absente' };

export const SKILL_TEXT = '---\nname: Sonde\ndescription: Une compétence de sonde.\nversion: 1.0.0\nallowedTools: []\n---\nRéponds.\n';
const HTML_PAGE = '<!doctype html><html lang="fr"><head><meta charset="utf-8"></head><body><p>Sonde</p></body></html>';
const VISUAL_REPLY = `Voici.\n\n\`\`\`visual Carte\n<div>Sonde</div>\n\`\`\`\n\n\`\`\`html\n${HTML_PAGE}\n\`\`\``;

const STATUS: EngineStatus = { state: 'unavailable', message: 'Moteur absent pendant la sonde des routes.' };
export const ENGINE = {
  status: () => STATUS, catalog: async () => STATUS, close: async () => {}, onUsage: () => () => {},
  run: async () => ({ kind: 'failed', code: 'engine_unavailable', message: 'Moteur absent.' }),
} as unknown as Engine;
export const AGENT_ENGINE = {
  status: () => ({ state: 'unavailable' }), catalog: async () => ({ ok: false, message: 'Moteur absent.' }),
} as unknown as AgentEngine;
/**
 * A mission engine with a catalog of one model, of the type the real engine returns: a field that the catalog route
 * would pass on, or a projection that changes, shows in the snapshot. Only the successful answers of
 * `public-routes-replies.ts` use it.
 */
const MODEL: CatalogModel = {
  id: 'sonde', displayName: 'Modèle de sonde', isDefault: true, efforts: ['low'], defaultEffort: 'low',
  speeds: [{ id: 'sonde-rapide', name: 'Rapide', description: 'Vitesse de sonde.' }],
};
const READY = {
  status: () => ({ state: 'ready' }), catalog: async () => ({ ok: true, models: [MODEL] }),
} satisfies Pick<AgentEngine, 'status' | 'catalog'>;
export const READY_AGENT_ENGINE = READY as unknown as AgentEngine;

/**
 * The desks whose work calls a provider, Podman or the desktop app. Each method names itself in its reply, so the probe
 * checks which method `http.ts` reaches, not the desk's own checks.
 */
const reply = (standIn: string) => ({ status: 200, body: { ok: true as const, standIn } });
const answer = (standIn: string) => async () => reply(standIn);
export const PROVIDER_DESK = {
  restore: async () => [], view: () => ({ standIn: 'providers.view' }),
  save: answer('providers.save'), remove: answer('providers.remove'), refresh: answer('providers.refresh'),
  saveDecision: answer('providers.saveDecision'), removeDecision: answer('providers.removeDecision'), checkDecision: answer('providers.checkDecision'),
} as unknown as ProviderDesk;
export const INTEGRATIONS_DESK = {
  restore: async () => {}, view: () => ({ standIn: 'integrations.view' }), close: async () => {},
  save: answer('integrations.save'), remove: answer('integrations.remove'), checkPodman: answer('integrations.checkPodman'),
} as unknown as IntegrationsDesk;
export const XAI_DESK = {
  start: answer('xai.start'), status: () => reply('xai.status'), cancel: answer('xai.cancel'), disconnect: answer('xai.disconnect'),
  reset: () => {}, close: () => {},
} as unknown as XaiOAuthDesk;

/** `headers(method)`: a caller that sends `Origin` as a browser does leaves it out of a same-origin GET. */
export type Caller = { name: string; headers(method?: string): Record<string, string> };

/**
 * The PC page, the page served from `localhost`, the page with another `Host`, the page token sent from another site
 * and sent without `Origin`, the page sending text instead of JSON, a frame of the page and a frame of another site, a
 * page of another site, a page without the token, an address typed in the browser (`sec-fetch-site: none`), and a call
 * with no other header. Each of them carries the session cookie `cookie`, so their answers show the guards behind the
 * session. Two callers do not: another account of this computer that read the page token (`sans-session`), and the
 * same with a cookie the server never gave (`session-inconnue`).
 */
export function pcCallers(port: number, csrf: string, cookie: string): Caller[] {
  const origin = `http://127.0.0.1:${port}`;
  const signedIn: Caller[] = [
    { name: 'page', headers: () => ({ origin, 'x-mino-csrf': csrf }) },
    { name: 'page-localhost', headers: () => ({ host: `localhost:${port}`, origin: `http://localhost:${port}`, 'x-mino-csrf': csrf }) },
    { name: 'hôte-étranger', headers: () => ({ host: 'mino.invalid', origin, 'x-mino-csrf': csrf }) },
    { name: 'jeton-autre-site', headers: () => ({ origin: 'https://autre.invalid', 'x-mino-csrf': csrf }) },
    { name: 'jeton-sans-origine', headers: () => ({ 'x-mino-csrf': csrf }) },
    { name: 'page-texte', headers: () => ({ origin, 'x-mino-csrf': csrf, 'content-type': 'text/plain' }) },
    { name: 'cadre', headers: () => ({ 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' }) },
    { name: 'cadre-autre-site', headers: () => ({ 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'cross-site' }) },
    { name: 'autre-site', headers: () => ({ origin: 'https://autre.invalid', 'sec-fetch-site': 'cross-site' }) },
    { name: 'sans-jeton', headers: () => ({ origin }) },
    { name: 'navigation', headers: () => ({ 'sec-fetch-site': 'none' }) },
    { name: 'anonyme', headers: () => ({}) },
  ];
  return [
    ...signedIn.map(caller => ({ name: caller.name, headers: (method?: string) => ({ cookie, ...caller.headers(method) }) })),
    { name: 'sans-session', headers: () => ({ origin, 'x-mino-csrf': csrf }) },
    { name: 'session-inconnue', headers: () => ({ origin, 'x-mino-csrf': csrf, cookie: `${cookie.split('=')[0]}=${'x'.repeat(43)}` }) },
  ];
}

/** The caller named `name`: the commands and the views are sent by one named caller, not by the first of the list. */
export function callerNamed(callers: readonly Caller[], name: string): Caller {
  const found = callers.find(caller => caller.name === name);
  if (!found) throw new Error(`Appelant de sonde inconnu : ${name}`);
  return found;
}

/** A device claimed as the phone app claims one, then confirmed on the PC unless `confirm` is false. */
function pairApp(devices: Devices, confirm = true): string {
  const grant = devices.createGrant();
  const token = randomBytes(32).toString('hex');
  const deviceId = randomUUID();
  const status = devices.claim({ pairingId: grant.pairingId, secret: grant.secret, deviceId, deviceToken: token, deviceName: 'Sonde' });
  if (confirm) devices.approve(grant.pairingId, deviceId, status.confirmCode);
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
function liveToken(devices: Devices, current: string, pair: (devices: Devices) => string, pending = false): string {
  try {
    devices.authenticate(current, devices.spaceId, pending);
    return current;
  } catch {
    return pair(devices);
  }
}

/**
 * The paired app, the app with another `Host`, without its space, from another site, from the public origin of the phone
 * server and from the allowed web origin, a device that waits for its confirmation on the PC, Safari from its address by
 * its two clients (`safari` for `network.ts`, `safari-accès` for `browser.ts`), the same two that send `Origin` on a GET too,
 * Safari without `Origin`, from another origin and from another site, Safari that also sends the app token, and a call
 * without a device.
 */
export function phoneCallers(devices: Devices, publicOrigin: string, webOrigin: string): Caller[] {
  let app = pairApp(devices);
  let safari = pairSafari(devices);
  let waiting = pairApp(devices, false);
  const bearer = () => `Bearer ${app = liveToken(devices, app, pairApp)}`;
  const cookie = () => `__Host-mino-device=${safari = liveToken(devices, safari, pairSafari)}`;
  const space = devices.spaceId;
  const safariBase = (method?: string) => ({
    cookie: cookie(), 'x-mino-web': '1', 'content-type': 'application/json', ...(method === 'GET' ? {} : { origin: publicOrigin }),
  });
  return [
    // As `mobile/src/network.ts`: `Content-Type` goes with every request of the app, even a GET.
    { name: 'appareil', headers: () => ({ authorization: bearer(), 'x-mino-space': space, 'content-type': 'application/json' }) },
    { name: 'hôte-étranger', headers: () => ({ authorization: bearer(), 'x-mino-space': space, host: 'mino.invalid' }) },
    { name: 'sans-espace', headers: () => ({ authorization: bearer() }) },
    { name: 'autre-origine', headers: () => ({ authorization: bearer(), 'x-mino-space': space, origin: 'https://autre.invalid' }) },
    { name: 'même-origine', headers: () => ({ authorization: bearer(), 'x-mino-space': space, origin: publicOrigin }) },
    { name: 'web', headers: () => ({ authorization: bearer(), 'x-mino-space': space, origin: webOrigin }) },
    {
      name: 'en-attente',
      headers: () => {
        waiting = liveToken(devices, waiting, each => pairApp(each, false), true);
        return { authorization: `Bearer ${waiting}`, 'x-mino-space': space };
      },
    },
    // Safari's two clients send `Content-Type` with every request, even a GET. `network.ts` (`/m/view`, `/m/commands`,
    // `/m/agents/*`) adds `X-Mino-Space`; `browser.ts` (`/m/browser/*`) does not. Safari sends `Origin` except on a GET.
    { name: 'safari', headers: method => ({ ...safariBase(method), 'x-mino-space': space }) },
    { name: 'safari-accès', headers: safariBase },
    // WebKit may send `Origin` on a same-origin GET too, from both clients: the address of the phone server is the only one.
    { name: 'safari-origine', headers: () => ({ ...safariBase('POST'), 'x-mino-space': space }) },
    { name: 'safari-accès-origine', headers: () => safariBase('POST') },
    { name: 'safari-sans-origine', headers: () => ({ cookie: cookie(), 'x-mino-web': '1' }) },
    { name: 'safari-autre-origine', headers: () => ({ cookie: cookie(), 'x-mino-web': '1', origin: 'https://autre.invalid' }) },
    { name: 'safari-cross-site', headers: () => ({ cookie: cookie(), 'x-mino-web': '1', origin: publicOrigin, 'sec-fetch-site': 'cross-site' }) },
    {
      name: 'safari-et-jeton',
      headers: () => ({ cookie: cookie(), authorization: bearer(), 'x-mino-space': space, 'x-mino-web': '1', origin: publicOrigin }),
    },
    { name: 'anonyme', headers: () => ({}) },
  ];
}

/** Everything the probes write and the samples of the records it holds. Removed by `stop`. */
export type Fixture = { dir: string; store: Store; devices: Devices; missions: Missions; samples: Record<string, string>; stop(): Promise<void> };

function agentRoutes(fixture: Fixture, engine: AgentEngine) {
  return createAgentRoutes({ missions: fixture.missions, worker: { sync: () => {} } as unknown as AgentWorker, engine });
}

/** A PC server and what the probes reach through it. */
export type PcServer = { port: number; csrf: string; cookie: string; skills: SkillRegistry; browserSessions: BrowserSessionRegistry; close(): Promise<void> };

/**
 * A PC server with the stand-in desks, `devices` and the mission engine `agentEngine`. `createHttpServer` checks `Host`
 * against the port it is given: a plain server takes a free port first and hands each request to it, so no other
 * process can take the port in between.
 */
export async function startPc(fixture: Fixture, devices: Devices, agentEngine: AgentEngine): Promise<PcServer> {
  const { dir, store } = fixture;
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
  const { sessions, cookie } = pcSession(port);
  const handler = createHttpServer({
    sessions, store, worker, engine: ENGINE, port, root, csrfToken: csrf, longPollMs: 10, devices, browserAdmission: createBrowserAdmission(devices),
    agents: agentRoutes(fixture, agentEngine), actions, live, browserSessions, skills, channels,
    providerConfig: PROVIDER_DESK, xaiOAuth: XAI_DESK, integrationsConfig: INTEGRATIONS_DESK,
  });
  listening.on('request', (req, res) => handler.emit('request', req, res));
  return {
    port, csrf, cookie, skills, browserSessions,
    async close() {
      await closeServer(listening);
      live.close();
      await Promise.all([worker.close(), actions.close(), channels.stop(), browserSessions.closeAll()]);
    },
  };
}

/**
 * A PC server with no desk and no browser session, with `devices` only when given, and its probe target and callers.
 * `http.ts` answers the routes of what it lacks with its own guards.
 */
export async function startBarePc(fixture: Fixture, devices?: Devices) {
  const csrf = 'p'.repeat(64);
  const worker = createWorker({ store: fixture.store, engines: { chat: ENGINE, doc: ENGINE } });
  const listening = createServer();
  const port = await listen(listening);
  const { sessions, cookie } = pcSession(port);
  const handler = createHttpServer({
    sessions, store: fixture.store, worker, engine: ENGINE, port, root, csrfToken: csrf, longPollMs: 10, ...(devices ? { devices } : {}),
  });
  listening.on('request', (req, res) => handler.emit('request', req, res));
  return {
    target: { port, samples: fixture.samples, prepare: async () => {} }, callers: pcCallers(port, csrf, cookie),
    async close() {
      await closeServer(listening);
      await worker.close();
    },
  };
}

/** A phone server and what the probes reach through it. */
export type PhoneServer = { port: number; publicUrl: string; webOrigin: string; admission: BrowserAdmission; close(): Promise<void> };

/** A phone server on the devices of the fixture, with the mission engine `agentEngine`. */
export async function startPhone(fixture: Fixture, agentEngine: AgentEngine): Promise<PhoneServer> {
  const { store, devices } = fixture;
  const worker = createWorker({ store, engines: { chat: ENGINE, doc: ENGINE } });
  const listening = createServer();
  const port = await listen(listening);
  const publicUrl = `https://127.0.0.1:${port}`;
  const webOrigin = 'https://web.invalid';
  const admission = createBrowserAdmission(devices);
  listening.on('request', createDeviceHandler({
    store, worker, engine: ENGINE, devices, agents: agentRoutes(fixture, agentEngine), publicUrl, longPollMs: 10, allowedOrigins: [webOrigin],
    browserAdmission: admission,
  }));
  return {
    port, publicUrl, webOrigin, admission,
    async close() {
      await closeServer(listening);
      await worker.close();
    },
  };
}

export function must<T extends { ok: boolean }>(outcome: T, what: string): Extract<T, { ok: true }> {
  if (!outcome.ok) throw new Error(`${what} refusé pendant la préparation de la sonde : ${JSON.stringify(outcome)}`);
  return outcome as Extract<T, { ok: true }>;
}

/**
 * A project folder with one mission in it, and a second project, archived: the phone views hide it, the PC views keep it.
 * The probe worker never runs the mission, so it stays queued.
 */
function seedMission(missions: Missions, project: string, archived: string): { project: string; mission: string } {
  const added = must(missions.dispatch({ type: 'project.add', requestId: 'sonde-projet-1', path: project }, null), 'Le projet');
  const mission = {
    type: 'mission.create', requestId: 'sonde-mission-1', projectId: added.id, goal: 'Sonde des routes', model: null, effort: null,
  } as const;
  const created = must(missions.dispatch(mission, null), 'La mission');
  const retired = must(missions.dispatch({ type: 'project.add', requestId: 'sonde-projet-2', path: archived }, null), 'Le projet archivé');
  must(missions.dispatch({ type: 'project.archive', requestId: 'sonde-archive-1', projectId: retired.id }, null), 'L’archivage');
  return { project: added.id, mission: created.id };
}

/** A typed request of the person to Nova, then the reply the engine gave, as the worker records it. */
function exchange(store: Store, requestId: string, reply: EngineReply): string {
  must(store.dispatch({ type: 'message.send', requestId, botId: 'nova', text: 'Demande de sonde', attachments: [] }), 'Le message');
  const claim = store.claimNext('chat');
  if (!claim) throw new Error('La demande de sonde n’a pas été prise.');
  const used = { model: 'sonde', effort: 'low', speed: 'standard' } as const;
  store.finishJob(claim, { kind: 'succeeded', reply, used, threadId: 'sonde', turnId: requestId });
  return claim.workId;
}

function result(store: Store, command: StoreCommand): CommandResult {
  return must(store.dispatch(command), command.type).result;
}

/**
 * The records the routes read: an HTML version and its publication, a reply with a visual and an HTML block, two
 * uploads (one to download, one to discard), the profile photo, and one row of the tools audit, so the shape of an
 * entry of `/api/tools/audit` is kept.
 */
function seedStore(store: Store): Record<string, string> {
  const workId = exchange(store, 'sonde-page-1', { reply: 'Voici ta page.', deliverable: { title: 'Page de sonde', body: HTML_PAGE } });
  const version = store.view().works.find(work => work.id === workId)?.versions[0]?.id;
  if (!version) throw new Error('La version de sonde manque.');
  const propose = { type: 'publication.propose', requestId: 'sonde-proposition-1', workId, versionId: version, destination: 'carnet' } as const;
  const proposal = result(store, propose);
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
  const read = { serverId: 'sonde', toolName: 'lire_note', actionClass: 'read', reason: 'Lecture de sonde.', sourceKind: 'human' } as const;
  store.tools.recordMcpAudit({ ...read, decision: 'approved_rule' });
  return {
    ':version': version, ':publication': decision.publicationId, ':reply': replyId,
    ':attachment': upload('garde.png', 1), ':upload': upload('jete.png', 2),
  };
}

/**
 * The folder is resolved through its symbolic links, and the missions get their own Mino folder in it: a project is
 * refused under a link or inside the Mino folder, so the probe does not depend on where `TMPDIR` points.
 */
export function openFixture(): Fixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mino-public-routes-')));
  const opened: { close(): void }[] = [];
  const remove = () => {
    for (const each of opened.reverse()) each.close();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const minoRoot = join(dir, 'mino');
    const data = join(minoRoot, 'data');
    const home = join(dir, 'home');
    mkdirSync(data, { recursive: true });
    mkdirSync(join(home, 'projet'), { recursive: true });
    mkdirSync(join(home, 'projet-archive'), { recursive: true });
    const store = openStore({ path: join(dir, 'mino.sqlite'), mascots: loadMascots(join(root, 'assets/mascots.json')) });
    opened.push(store);
    const devices = openDevices({ path: join(dir, 'devices.sqlite'), spaceId: store.spaceId, publicUrl: 'https://127.0.0.1:1' });
    opened.push(devices);
    const missions = openMissions({ path: join(data, 'missions.sqlite'), minoRoot, dataDir: data, home, admission: store.admission });
    opened.push(missions);
    const { project, mission } = seedMission(missions, join(home, 'projet'), join(home, 'projet-archive'));
    const samples = { ...FIXED_SAMPLES, ':project': project, ':mission': mission, ...seedStore(store) };
    return { dir, store, devices, missions, samples, stop: async () => remove() };
  } catch (error) {
    remove();
    throw error;
  }
}
