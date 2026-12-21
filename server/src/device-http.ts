import { createServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { z } from 'zod';
import { acceptedCoding, createBrowserStatic } from './browser-static.js';
import type { BrowserAdmission } from './web-admission.js';
import { DeviceError } from './device-error.js';
import type { Devices } from './devices.js';
import { resolveChoice } from './domain.js';
import type { Engine } from './engine.js';
import { choiceEngine, isRouter } from './engine-pool.js';
import { CommandSchema, ENGINE_KINDS, LIMITS, type AppView, type EngineKind } from './protocol.js';
import { MobileSnapshotSchema, type AccessKeyReply } from './mobile-protocol.js';
import { PHOTO_HEADERS, storeViewSoon } from './http.js';
import { MEMORY_COMMAND_TYPES } from './memory-protocol.js';
import type { Store } from './store.js';
import type { Worker } from './worker.js';
import type { AgentRoutes } from './agent-http.js';
import type { BrowserSessionRegistry } from './browser-session.js';
import { createPhoneBrowserControl } from './phone-browser-control.js';
import { createAccessKeys } from './access-keys.js';

type Options = { store: Store; worker: Worker; engine: Engine; devices: Devices; publicUrl: string; allowedOrigins?: readonly string[]; longPollMs?: number; browserAdmission?: BrowserAdmission; browserClientDir?: string; agents?: AgentRoutes;
  browserSessions?: () => BrowserSessionRegistry | undefined };
const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
const browserCookie = '__Host-mino-device';
const WEB_ONLY = 'Les clés d’accès passent par Mino dans le navigateur du téléphone, à son adresse HTTPS. L’application Expo garde le droit donné par le PC.';
/** Fastest levels: on a 4.6 MB snapshot brotli 1 gives 0.84 MB in 28 ms, gzip 1 gives 0.98 MB in 41 ms. */
const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const ENCODERS = {
  br: (body: string) => brotliAsync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 1 } }),
  gzip: (body: string) => gzipAsync(body, { level: 1 }),
};
const COMPRESS_FROM = 1024;
type Credentials = { kind: 'none' } | { kind: 'bearer'; token: string } | { kind: 'cookie'; token: string };
function headerCount(req: IncomingMessage, name: string): number {
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i]?.toLowerCase() === name) count++;
  return count;
}
function credentials(req: IncomingMessage): Credentials {
  const cookies: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i]?.toLowerCase() !== 'cookie') continue;
    for (const cookie of (req.rawHeaders[i + 1] ?? '').split(';')) {
      const separator = cookie.indexOf('=');
      const name = (separator < 0 ? cookie : cookie.slice(0, separator)).trim();
      if (name === browserCookie) cookies.push(separator < 0 ? '' : cookie.slice(separator + 1).trim());
    }
  }
  const authorizations = headerCount(req, 'authorization');
  if (authorizations > 1 || cookies.length > 1 || (authorizations && cookies.length)) throw new DeviceError(400, 'ambiguous_credentials', 'Identifiants contradictoires.');
  const cookie = cookies[0];
  if (cookie !== undefined) return { kind: 'cookie', token: cookie };
  if (authorizations) return { kind: 'bearer', token: req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '' };
  return { kind: 'none' };
}
function setCookie(res: ServerResponse, token: string, expires: number): void {
  const seconds = Math.max(0, Math.ceil((expires - Date.now()) / 1000));
  res.setHeader('set-cookie', `${browserCookie}=${token}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${seconds}`);
}
function clearCookie(res: ServerResponse): void {
  res.setHeader('set-cookie', `${browserCookie}=; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}
function cookieExpiry(device: ReturnType<Devices['authenticate']>): number {
  return device.state === 'pending' ? device.created + 30 * 24 * 60 * 60_000 : device.expires;
}

export function createDeviceHandler(options: Options) {
  const originSet = new Set(options.allowedOrigins ?? []);
  const publicOrigin = new URL(options.publicUrl).origin;
  const host = new URL(options.publicUrl).host;
  const browserStatic = options.browserClientDir ? createBrowserStatic(options.browserClientDir) : undefined;
  const claimRates = new Map<string, { at: number; count: number }>();
  const accessKeys = createAccessKeys({ devices: options.devices, publicUrl: options.publicUrl });
  type KeyRoute = (caller: { id: string; name: string }, input: unknown, assertAuthorized: () => void) => AccessKeyReply | Promise<AccessKeyReply>;
  const KEY_ROUTES: Record<string, KeyRoute | undefined> = {
    '/m/access-key/status': caller => accessKeys.status(caller.id),
    '/m/access-key/options': caller => accessKeys.registrationOptions(caller),
    '/m/access-key/register': (caller, input, assertAuthorized) => accessKeys.register(caller.id, input, assertAuthorized),
  };
  const browserControl = createPhoneBrowserControl({
    devices: options.devices,
    accessKeys,
    registry: () => options.browserSessions?.(),
    conversation: (botId, threadId) => options.store.liveConversation(botId, threadId) !== null,
    onStoreChange: listener => options.store.onChange(listener),
  });
  function send(res: ServerResponse, status: number, value: unknown) {
    const body = JSON.stringify(value);
    res.writeHead(status, headers); res.end(body);
  }
  /** A snapshot: compressed when the client accepts it, re-checking device auth after async compression right before sending headers. */
  async function sendSnapshot(req: IncomingMessage, res: ServerResponse, status: number, body: string, authorize: () => void): Promise<void> {
    if (body.length >= COMPRESS_FROM) {
      const coding = acceptedCoding(req);
      if (coding) {
        const compressed = await ENCODERS[coding](body);
        if (res.destroyed) return;
        authorize();
        const vary = res.getHeader('vary');
        res.setHeader('vary', vary ? `${String(vary)}, Accept-Encoding` : 'Accept-Encoding');
        res.writeHead(status, { ...headers, 'content-encoding': coding }); res.end(compressed); return;
      }
      authorize();
      const vary = res.getHeader('vary');
      res.setHeader('vary', vary ? `${String(vary)}, Accept-Encoding` : 'Accept-Encoding');
      res.writeHead(status, headers); res.end(body); return;
    }
    authorize();
    res.writeHead(status, headers); res.end(body);
  }
  async function read(req: IncomingMessage): Promise<unknown> {
    if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new DeviceError(415, 'content_type', 'Format refusé.');
    const parts: Buffer[] = []; let bytes = 0;
    for await (const part of req) { const buffer = Buffer.isBuffer(part) ? part : Buffer.from(String(part)); bytes += buffer.length; if (bytes > LIMITS.requestBodyBytes) throw new DeviceError(413, 'body_too_large', 'Cette demande est trop volumineuse.'); parts.push(buffer); }
    try { return JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw new DeviceError(400, 'invalid_json', 'Contenu JSON invalide.'); }
  }
  let nextSnapshot: Promise<string> | null = null;
  /** The snapshot as JSON, serialized once per store view for every phone waiting on it. */
  function snapshotJson(): Promise<string> {
    nextSnapshot ??= storeViewSoon(options.store).then(base => {
      nextSnapshot = null;
      const view: AppView = { ...base, engine: options.engine.status() };
      return JSON.stringify(MobileSnapshotSchema.parse({ ...view, schemaVersion: 1 }));
    }, (error: unknown) => {
      nextSnapshot = null;
      throw error;
    });
    return nextSnapshot;
  }
  async function sendPinnedCatalog(query: URLSearchParams, res: ServerResponse, authorize: () => void): Promise<void> {
    const botId = query.get('botId');
    const kind = ENGINE_KINDS.find(candidate => candidate === query.get('engine'));
    if (!botId || !kind) throw new DeviceError(400, 'invalid_query', 'Indiquez un Bot et le moteur épinglé à ce Bot.');
    const target = () => {
      const pinned = options.store.botEngine(botId);
      if (pinned === undefined) throw new DeviceError(404, 'unknown_bot', 'Ce Bot n’existe pas.');
      if (pinned !== kind) throw new DeviceError(409, 'engine_changed', 'Le moteur de ce Bot a changé. Rouvrez ses réglages.');
      return isRouter(options.engine) ? options.engine.engineFor(kind) : undefined;
    };
    const engine = target();
    if (!engine) {
      send(res, 200, { state: 'unavailable', message: `Le moteur « ${kind} » n’est pas configuré sur ce serveur.` });
      return;
    }
    const status = await engine.catalog();
    authorize();
    if (target() !== engine) throw new DeviceError(409, 'engine_changed', 'Le moteur de ce Bot a changé. Rouvrez ses réglages.');
    send(res, 200, status);
  }
  function limitClaim(req: IncomingMessage): void {
    const address = req.socket.remoteAddress ?? 'unknown';
    let rate = claimRates.get(address);
    if (!rate || Date.now() - rate.at > 60_000) {
      if (claimRates.size >= 256) { const first = claimRates.keys().next().value; if (first !== undefined) claimRates.delete(first); }
      rate = { at: Date.now(), count: 0 }; claimRates.set(address, rate);
    }
    if (++rate.count > 30) throw new DeviceError(429, 'rate_limit', 'Trop de tentatives. Réessayez dans une minute.');
  }
  function browserIdentity(auth: Credentials) {
    if (auth.kind !== 'cookie') return null;
    try { return options.devices.authenticate(auth.token, options.devices.spaceId, true); }
    catch (error) {
      if (error instanceof DeviceError && (error.status === 401 || error.code === 'space_mismatch')) return null;
      throw error;
    }
  }
  function browserSession(res: ServerResponse, token: string, device: ReturnType<Devices['authenticate']>) {
    setCookie(res, token, cookieExpiry(device));
    return { state: device.state, session: { kind: 'cookie', url: publicOrigin, spaceId: device.space, deviceId: device.id }, confirmCode: device.code, expiresAt: new Date(device.expires).toISOString() };
  }
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (headerCount(req, 'host') !== 1 || req.headers.host !== host) throw new DeviceError(421, 'host_refused', 'Hôte refusé.');
    const auth = credentials(req);
    const url = new URL(req.url ?? '/', options.publicUrl);
    const browserRoute = url.pathname.startsWith('/m/browser/');
    const browserApi = browserRoute || (url.pathname.startsWith('/m/') && auth.kind === 'cookie');
    const origin = req.headers.origin;
    if (browserApi) {
      if (auth.kind === 'bearer') throw new DeviceError(400, 'ambiguous_credentials', 'Cette connexion utilise un cookie Safari.');
      if (req.headers['x-mino-web'] !== '1' || (req.headers['sec-fetch-site'] !== undefined && req.headers['sec-fetch-site'] !== 'same-origin')) throw new DeviceError(403, 'browser_request_refused', 'Ouvre Mino depuis son adresse Safari.');
      if ((req.method === 'POST' && origin !== publicOrigin) || (origin !== undefined && origin !== publicOrigin)) throw new DeviceError(403, 'origin_refused', 'Origine refusée.');
    } else {
      if (origin && origin !== publicOrigin && !originSet.has(origin)) throw new DeviceError(403, 'origin_refused', 'Origine refusée.');
      if (origin && originSet.has(origin)) { res.setHeader('access-control-allow-origin', origin); res.setHeader('vary', 'Origin'); }
      if (req.method === 'OPTIONS' && origin && originSet.has(origin)) { res.writeHead(204, { ...headers, 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'Content-Type, Authorization, X-Mino-Space' }); res.end(); return; }
    }
    if (!url.pathname.startsWith('/m/')) {
      if (browserStatic?.(req, res)) return;
      throw new DeviceError(404, 'not_found', 'Introuvable.');
    }
    if (req.method === 'GET' && url.pathname === '/m/browser/session') {
      const device = browserIdentity(auth);
      if (!device || auth.kind !== 'cookie') {
        if (auth.kind === 'cookie') clearCookie(res);
        send(res, 200, { state: 'unpaired' }); return;
      }
      send(res, 200, browserSession(res, auth.token, device)); return;
    }
    if (req.method === 'POST' && url.pathname === '/m/browser/claim') {
      limitClaim(req);
      const input = z.strictObject({ deviceName: z.string().trim().min(1).max(50) }).safeParse(await read(req));
      if (!input.success) throw new DeviceError(422, 'invalid_pairing', 'Donne un nom à cet appareil, entre 1 et 50 caractères.');
      const prior = browserIdentity(auth);
      if (prior && auth.kind === 'cookie') { send(res, 200, browserSession(res, auth.token, prior)); return; }
      if (auth.kind === 'cookie') clearCookie(res);
      if (!options.browserAdmission) throw new DeviceError(503, 'browser_unavailable', 'La connexion Safari n’est pas configurée.');
      const claim = options.browserAdmission.claim(input.data.deviceName);
      send(res, 200, browserSession(res, claim.token, claim.device)); return;
    }
    if (req.method === 'POST' && url.pathname === '/m/browser/logout') {
      const device = browserIdentity(auth);
      if (device) options.devices.revoke(device.id);
      req.resume();
      clearCookie(res); send(res, 200, { ok: true }); return;
    }
    if (req.method === 'POST' && url.pathname === '/m/pair/claim') {
      if (auth.kind === 'cookie') throw new DeviceError(400, 'ambiguous_credentials', 'Cette connexion utilise un cookie Safari.');
      limitClaim(req);
      send(res, 200, options.devices.claim(await read(req))); return;
    }
    const token = auth.kind === 'none' ? '' : auth.token;
    const space = auth.kind === 'cookie' ? options.devices.spaceId : typeof req.headers['x-mino-space'] === 'string' ? req.headers['x-mino-space'] : '';
    if (req.method === 'GET' && url.pathname === '/m/pair/status') {
      const status = options.devices.pairStatus(token, space);
      if (auth.kind === 'cookie') setCookie(res, token, cookieExpiry(options.devices.authenticate(token, space, true)));
      send(res, 200, status); return;
    }
    const caller = options.devices.authenticate(token, space);
    const keyRoute = url.pathname.startsWith('/m/access-key/') || url.pathname.startsWith('/m/browser-sessions/confirm');
    if (keyRoute && auth.kind !== 'cookie') {
      throw new DeviceError(400, 'access_key_web_only', WEB_ONLY);
    }
    if (req.method === 'POST' && url.pathname.startsWith('/m/access-key/')) {
      const input = await read(req);
      const assertAuthorized = () => { options.devices.authenticate(token, space); };
      const route = KEY_ROUTES[url.pathname];
      if (!route) throw new DeviceError(404, 'not_found', 'Introuvable.');
      const reply = await route(caller, input, assertAuthorized);
      assertAuthorized();
      send(res, 200, reply); return;
    }
    if (req.method === 'POST' && url.pathname.startsWith('/m/browser-sessions/')) {
      const input = await read(req);
      const gone = new AbortController();
      res.once('close', () => gone.abort());
      const assertAuthorized = () => { options.devices.authenticate(token, space); };
      assertAuthorized();
      if (res.destroyed) return;
      const reply = await browserControl.handle(url.pathname, input, { deviceId: caller.id, assertAuthorized }, gone.signal);
      if (!reply) throw new DeviceError(404, 'not_found', 'Introuvable.');
      send(res, 200, reply); return;
    }
    if (options.agents && await options.agents.handle(req, res, url, 'device', () => options.devices.authenticate(token, space))) return;
    if (req.method === 'GET' && url.pathname === '/m/view') {
      const after = url.searchParams.get('after');
      if (after !== null && /^\d+$/.test(after) && Number(after) === options.store.rev) {
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); unstore(); unauth(); res.off('close', done); resolve(); };
          const unstore = options.store.onChange(done); const unauth = options.devices.onChange(done);
          const timer = setTimeout(done, options.longPollMs ?? 25_000); res.on('close', done);
        });
      }
      if (res.destroyed) return;
      options.devices.authenticate(token, space);
      const body = await snapshotJson();
      if (res.destroyed) return;
      options.devices.authenticate(token, space);
      await sendSnapshot(req, res, 200, body, () => options.devices.authenticate(token, space)); return;
    }
    if (req.method === 'GET' && url.pathname === '/m/profile/photo') {
      const photo = options.store.profilePhoto();
      const wanted = url.searchParams.get('v');
      if (!photo || (wanted !== null && wanted !== photo.sha256)) throw new DeviceError(404, 'not_found', 'Aucune photo de profil.');
      res.writeHead(200, { ...PHOTO_HEADERS, 'content-type': photo.mediaType, 'referrer-policy': 'no-referrer' });
      res.end(photo.bytes); return;
    }
    if (req.method === 'GET' && url.pathname === '/m/catalog') {
      const status = await options.engine.catalog();
      options.devices.authenticate(token, space);
      send(res, 200, status); return;
    }
    if (req.method === 'GET' && url.pathname === '/m/catalog/pinned') {
      return sendPinnedCatalog(url.searchParams, res, () => options.devices.authenticate(token, space));
    }
    if (req.method === 'POST' && url.pathname === '/m/commands') {
      const input = await read(req);
      if (input !== null && typeof input === 'object' && 'type' in input && MEMORY_COMMAND_TYPES.some(type => type === input.type)) {
        throw new DeviceError(403, 'command_refused', 'La mémoire Honcho d’un Bot se gère sur l’ordinateur.');
      }
      const parsed = CommandSchema.safeParse(input);
      if (!parsed.success) throw new DeviceError(422, 'invalid_command', 'Cette commande est invalide.');
      const command = parsed.data;
      if (command.type === 'profile.update') throw new DeviceError(403, 'command_refused', 'Le profil se modifie sur l’ordinateur.');
      if (command.type === 'preferences.update') throw new DeviceError(403, 'command_refused', 'Les préférences se modifient sur l’ordinateur.');
      if (command.type === 'storage.purge' || command.type === 'bot.select') throw new DeviceError(403, 'command_refused', 'Cette commande se fait sur l’ordinateur.');
      if (command.type === 'message.send' && command.source) throw new DeviceError(403, 'command_refused', 'Une action depuis une version de document se prépare sur l’ordinateur.');
      if (command.type === 'routine.create' || command.type === 'routine.update' || command.type === 'routine.activate' || command.type === 'routine.delete') {
        throw new DeviceError(403, 'command_refused', 'Une routine se crée, se modifie, s’active et se supprime sur l’ordinateur. Le téléphone peut la mettre en pause ou la reprendre.');
      }
      if (command.type.startsWith('subscription.') && command.type !== 'subscription.pause') {
        throw new DeviceError(403, 'command_refused', 'Un abonnement à des événements se crée, se modifie, s’active, reprend et se révoque sur l’ordinateur. Le téléphone peut seulement le mettre en pause.');
      }
      if (command.type.startsWith('checkin.') && command.type !== 'checkin.pause') {
        throw new DeviceError(403, 'command_refused', 'Les bilans de Mino s’activent, reprennent et se confirment sur l’ordinateur. Le téléphone peut seulement les mettre en pause.');
      }
      if (command.type === 'routine.resume' && command.confirmBlocker !== undefined) {
        throw new DeviceError(403, 'command_refused', 'Un effet incertain se vérifie sur l’ordinateur avant de reprendre cette routine.');
      }
      let checkedEngine: EngineKind | null | undefined;
      if (command.type === 'bot.configure') {
        checkedEngine = command.engine === undefined ? options.store.botEngine(command.botId) ?? null : command.engine;
        const target = choiceEngine(options.engine, checkedEngine);
        if (!target) throw new DeviceError(422, 'choice_unavailable', 'Ce moteur n’est pas configuré sur ce serveur.');
        const catalog = await target.catalog();
        if (catalog.state !== 'ready') throw new DeviceError(409, 'choice_unavailable', 'Le catalogue est indisponible.');
        const result = resolveChoice(catalog.models, command);
        if (!result.ok) throw new DeviceError(422, 'choice_unavailable', result.message);
      }
      options.devices.authenticate(token, space);
      const result = options.store.dispatch(command, { activeWorkIds: options.worker.activeWorkIds, entry: 'device', ...(checkedEngine === undefined ? {} : { checkedEngine }) });
      if (result.ok) options.worker.sync();
      const view = await snapshotJson();
      options.devices.authenticate(token, space);
      await sendSnapshot(req, res, result.ok ? 200 : 409, `${JSON.stringify(result).slice(0, -1)},"view":${view}}`, () => options.devices.authenticate(token, space)); return;
    }
    throw new DeviceError(404, 'not_found', 'Introuvable.');
  }
  return Object.assign((req: IncomingMessage, res: ServerResponse): void => {
    void handle(req, res).catch((error: unknown) => {
      if (res.destroyed) return;
      if (res.headersSent) { res.end(); return; }
      if (error instanceof DeviceError) send(res, error.status, { ok: false, code: error.code, message: error.message });
      else send(res, 500, { ok: false, code: 'internal', message: 'La demande a rencontré une erreur. Son résultat peut déjà être enregistré. Conservez son identifiant pour vérifier.' });
    });
  }, {
    close: () => { browserControl.closeAll(); accessKeys.close(); },
  });
}

export function createDeviceServer(options: Options & { cert: string; key: string }) {
  const url = new URL(options.publicUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('MINO_DEVICE_URL doit être une origine HTTPS sans chemin ni identifiant.');
  const cert = new X509Certificate(options.cert);
  const name = url.hostname.replace(/^\[|\]$/g, '');
  if (!(isIP(name) ? cert.checkIP(name) : cert.checkHost(name)) || !cert.checkPrivateKey(createPrivateKey(options.key)) || cert.validToDate.getTime() <= Date.now() || cert.validFromDate.getTime() > Date.now()) throw new Error('Le certificat ne correspond pas à cette adresse, à cette clé ou à la date courante.');
  const handler = createDeviceHandler(options);
  const server = createServer({ cert: options.cert, key: options.key, minVersion: 'TLSv1.2', requestTimeout: 15_000, headersTimeout: 10_000, keepAliveTimeout: 1000 }, handler);
  server.on('close', handler.close);
  server.maxConnections = 64;
  server.maxRequestsPerSocket = 100;
  return server;
}
