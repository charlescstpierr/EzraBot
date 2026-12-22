import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join, sep } from 'node:path';
import { resolveChoice } from './domain.js';
import type { Engine } from './engine.js';
import { choiceEngine, isRouter } from './engine-pool.js';
import { ATTACHMENT_LIMITS, CommandSchema, DESKTOP_MODE_HEADER, DESKTOP_MODE_REF, ENGINE_KINDS, IMAGE_MEDIA_TYPES, LIMITS, PROFILE_LIMITS, RICH_MEDIA_TYPES, type Command, type DispatchOutcome, type EngineKind, type ProviderView, type ReadsView, type RefusalCode } from './protocol.js';
import type { DownloadFile, Store } from './store.js';
import type { Worker } from './worker.js';
import { DeviceError } from './device-error.js';
import type { Devices } from './devices.js';
import { z } from 'zod';
import type { BrowserAdmission } from './web-admission.js';
import type { AgentRoutes } from './agent-http.js';
import { CALLBACK_PAGE, type ActionDesk } from './tool-desk.js';
import type { PcView } from './tools-protocol.js';
import { MemoryCommandSchema, type MemoryRefusalCode } from './memory-protocol.js';
import type { LiveHub } from './live.js';
import { STREAM_PATH } from './live-protocol.js';
import { SKILL_LIMITS, SKILL_SLUG, SKILL_TOOL_NAME, SkillManifestError, SkillManifestTooLargeError, type SkillRegistry } from './skills.js';
import { buildSkillDraftFromThread } from './skill-draft-from-thread.js';
import { handleChannelRoute } from './channel-http.js';
import type { ChannelRuntime } from './channel-runtime.js';
import type { BrowserSessionRegistry, SessionOwner } from './browser-session.js';
import type { BrowserSessionLogEntry } from './browser-session-http.js';
import { createFileCache } from './browser-static.js';
import { matchesEtag } from './etag.js';
import { BROWSER_SESSIONS_PATH, type BrowserSessionReceipt } from './browser-session-protocol.js';
import type { ProviderDesk, XaiOAuthDesk } from './provider-config-protocol.js';
import type { DesktopPilotGateway } from './desktop-pilot.js';
import { PILOT_BUSY, PILOT_BUSY_CODE, decisionBody, decisionCommand, decisionRoute } from './pc-decisions.js';
import { DesktopSettingsPatchSchema, type IntegrationsDesk } from './integrations-config-protocol.js';
import { DesktopBridgeError, type DesktopBridge } from './desktop-bridge.js';
import { inlineVisuals } from './lazy-visuals.js';
import { samePcAccount } from './pc-peer.js';
import type { PcSessions } from './pc-session.js';
import type { DesktopModeRegistry, DesktopModeTicket } from './desktop-mode.js';
import { DESKTOP_SESSION_ID } from './desktop-pilot.js';
import { DESKTOP_GESTURES_PATH, DESKTOP_GESTURES_UNLOCK_PATH, type DesktopGestureReceipt } from './desktop-gestures-protocol.js';
import { DESKTOP_TRACE_PATH } from './desktop-trace-protocol.js';
import type { WorkReceiptView } from './gesture-receipts.js';

export type HttpOptions = {
  store: Store;
  worker: Worker;
  engine: Engine;
  port: number;
  root: string;
  csrfToken: string;
  sessions: PcSessions;
  /** A function is read at each request: the phone connection can start or stop while the server runs. */
  devices?: Devices | (() => Devices | undefined);
  browserAdmission?: BrowserAdmission | (() => BrowserAdmission | undefined);
  agents?: AgentRoutes;
  /** Connected services. Without it the PC view says the provider key is missing and the tools routes are closed. */
  actions?: ActionDesk;
  /** Serves `GET /api/stream`. Without it the page keeps polling `/api/view`. */
  live?: LiveHub;
  /** Serves `/api/browser-sessions*` for the « Navigateur des Bots » view. Without it these routes answer `503`. */
  browserSessions?: BrowserSessionRegistry | (() => BrowserSessionRegistry | undefined);
  /** The governed reads and services this server offers, for diagnostics. All off without it. A function is read at each request. */
  reads?: ReadsView | (() => ReadsView);
  /** Serves `/api/skills*` on the PC. Without it those routes answer 503. */
  skills?: SkillRegistry;
  /** Serves `/api/channels`. Without it those routes answer 503. */
  channels?: ChannelRuntime;
  /** Serves `/api/providers/oauth/xai/*`. Without it those routes answer 503. */
  xaiOAuth?: XaiOAuthDesk;
  /** Serves `/api/providers/config*`. Without it those routes answer 503. */
  providerConfig?: ProviderDesk;
  /** Serves `/api/integrations/config*`. Without it those routes answer 503. */
  integrationsConfig?: IntegrationsDesk;
  /** Serves `/api/desktop/*`. Without it the settings read as unavailable. */
  desktopBridge?: DesktopBridge;
  /** The desktop mode sessions the desktop app opened. Without it every message sent in desktop mode is refused. */
  desktopMode?: DesktopModeRegistry;
  /** The desktop app's pilot. While it may click on this desktop, the person's decisions on the PC are refused (pc-decisions.ts). */
  desktopPilot?: Pick<DesktopPilotGateway, 'busy'>;
  longPollMs?: number;
  log?: (entry: { event: 'command'; type: string; ok: boolean; code?: RefusalCode | MemoryRefusalCode }) => void;
  /** Server-side log of the « Navigateur des Bots » routes. Its detail never reaches the page. */
  browserSessionLog?: (entry: BrowserSessionLogEntry) => void;
};

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/theme-init.js': { file: 'dist/web/theme-init.js', type: 'text/javascript; charset=utf-8' },
  '/react-app.js': { file: 'dist/web/react-app.js', type: 'text/javascript; charset=utf-8' },
  '/react-app.css': { file: 'dist/web/react-app.css', type: 'text/css; charset=utf-8' },
  '/assets/prototype.css': { file: 'assets/prototype.css', type: 'text/css; charset=utf-8' },
  '/assets/symbols.svg': { file: 'assets/symbols.svg', type: 'image/svg+xml; charset=utf-8' },
  '/assets/mascots.json': { file: 'assets/mascots.json', type: 'application/json; charset=utf-8' },
  // Inter (SIL OFL 1.1, assets/fonts/OFL.txt): the text font off Apple, served by the app with no network call.
  '/assets/fonts/InterVariable.woff2': { file: 'assets/fonts/InterVariable.woff2', type: 'font/woff2' },
  '/assets/fonts/InterVariable-Italic.woff2': { file: 'assets/fonts/InterVariable-Italic.woff2', type: 'font/woff2' },
  '/mino.css': { file: 'web/mino.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'dist/web/app.js', type: 'text/javascript; charset=utf-8' },
  '/device-admin.js': { file: 'dist/web/device-admin.js', type: 'text/javascript; charset=utf-8' },
};

const PAGES = new Set(['/', '/advanced', '/devices']);
const LOGIN_SCRIPT = { file: 'dist/web/login.js', type: 'text/javascript; charset=utf-8' };
const SESSION_REQUIRED = 'Connexion requise. Ouvrez EzraBot depuis l’application de bureau ou avec le lien affiché dans le terminal du serveur.';
const LOGIN_REFUSED = 'Ce lien de connexion n’est pas valable. Utilisez le dernier lien affiché dans le terminal : il change à chaque démarrage.';

/** A page of the React app loaded at its first visit. The name holds no slash, so it never leaves `dist/web/chunks`. */
const CHUNK_PATH = /^\/chunks\/([A-Za-z0-9._-]+\.js)$/;

const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; frame-src 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
};

/** A page of Mino shown in a sandboxed frame: its scripts run, but it reaches no network, no parent and no device. */
const FRAME_HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts",
  'x-frame-options': 'SAMEORIGIN',
  'x-dns-prefetch-control': 'off',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=(), clipboard-write=()',
};

/** The profile photo, shown by an `<img>` of Mino only. */
export const PHOTO_HEADERS = {
  'content-disposition': 'inline',
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; sandbox",
  'cache-control': 'no-store',
} as const;

const REFUSAL_STATUS: Partial<Record<RefusalCode, number>> = {
  invalid_command: 422,
  unknown_shape: 422,
  choice_unavailable: 422,
  not_found: 404,
  busy: 409,
};

const MEMORY_STATUS: Partial<Record<MemoryRefusalCode, number>> = { invalid_command: 422, not_found: 404, memory_unavailable: 503 };

/** Every approval and revocation from the PC page is recorded under this name: the page has one person. */
const SKILL_ACTOR = 'Personne (PC)';
const SkillSlugSchema = z.string().regex(SKILL_SLUG);
const SKILL_COMMANDS = {
  approve: z.strictObject({
    slug: SkillSlugSchema,
    allowedTools: z.array(z.string().regex(SKILL_TOOL_NAME)).max(SKILL_LIMITS.allowedTools),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  revoke: z.strictObject({ slug: SkillSlugSchema }),
  drafts: z.strictObject({ slug: SkillSlugSchema, text: z.string().max(SKILL_LIMITS.fileBytes) }),
} as const;
const ThreadCaptureSchema = z.strictObject({
  botId: z.string().min(1).max(200),
  threadId: z.string().min(1).max(200),
  slug: SkillSlugSchema.optional(),
  name: z.string().max(SKILL_LIMITS.nameChars).optional(),
  description: z.string().max(SKILL_LIMITS.descriptionChars).optional(),
});

const CLOSE = Buffer.from('}');

const pendingViews = new WeakMap<Store, Promise<ReturnType<Store['view']>>>();
/**
 * The store view, built once for every caller of the PC or the phone server that asks before the build starts. Each
 * caller asked before the build, so none gets state older than its request.
 */
export function storeViewSoon(store: Store, schedule: 'immediate' | 'microtask' = 'immediate'): Promise<ReturnType<Store['view']>> {
  let next = pendingViews.get(store);
  if (!next) {
    const enqueue = schedule === 'microtask' ? queueMicrotask : setImmediate;
    next = new Promise((resolve, reject) => enqueue(() => {
      pendingViews.delete(store);
      try {
        resolve(store.view());
      } catch (error) {
        reject(error);
      }
    }));
    pendingViews.set(store, next);
  }
  return next;
}

const UnlockSchema = z.strictObject({ receiptId: z.string().min(1).max(64) });
const TraceSchema = z.strictObject({ botId: z.string().min(1).max(80), threadId: z.string().min(1).max(80) });

class HttpRefusal extends Error {
  /** `code` reaches only the « Navigateur des Bots » panel, which reads codes. */
  constructor(readonly status: number, message: string, readonly code?: typeof PILOT_BUSY_CODE) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type, ...extra });
  res.end(body);
}

const NO_READS: ReadsView = { mcp: false, webSearch: false, browser: false, composio: false };

/** A plain engine is the Codex default of a server without routing. */
function providersOf(engine: Engine): ProviderView[] {
  if (isRouter(engine)) return engine.providers();
  const status = engine.status();
  return ENGINE_KINDS.map(kind => ({
    engine: kind, configured: kind === 'codex', isDefault: kind === 'codex', state: kind === 'codex' ? status.state : null,
    models: kind === 'codex' && status.state === 'ready' ? status.models.map(model => model.id) : [],
  }));
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value));
}

function sendDownload(res: ServerResponse, file: DownloadFile | null): void {
  if (!file) {
    sendJson(res, 404, { ok: false, message: 'Ce fichier n’existe pas.' });
    return;
  }
  const ascii = file.filename.replace(/[^A-Za-z0-9 ._-]/g, '_');
  send(res, 200, `${file.mediaType}; charset=utf-8`, file.content, {
    'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
  });
}

async function readBody(req: IncomingMessage, limit: number, message: string): Promise<Buffer> {
  if (Number(req.headers['content-length'] ?? 0) > limit) throw new HttpRefusal(413, message);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > limit) throw new HttpRefusal(413, message);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const body = await readBody(req, LIMITS.requestBodyBytes, 'Ce message est trop volumineux.');
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpRefusal(400, 'Le contenu envoyé n’est pas du JSON valide.');
  }
}

/** An option given as is, or as a function read at each request. */
function resolveOpt<T extends object>(option: T | (() => T | undefined) | undefined): T | undefined {
  return typeof option === 'function' ? (option as () => T | undefined)() : option;
}

const DESKTOP_UNAVAILABLE = { available: false, settings: null, logsDir: null } as const;

function sameSecret(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createHttpServer(options: HttpOptions): Server {
  const { store, worker, engine, port, root, csrfToken, sessions: pcSessions } = options;
  const longPoll = options.longPollMs ?? 25_000;
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const builtIndex = join(root, 'dist/web/react.html');
  const indexHtml = readFileSync(existsSync(builtIndex) ? builtIndex : join(root, 'web/react.html'), 'utf8').replace('__MINO_CSRF__', csrfToken);
  const readStatic = createFileCache();
  const chunksRoot = join(root, 'dist/web/chunks');
  function readChunk(file: string): Buffer {
    try {
      const base = realpathSync(chunksRoot);
      const target = realpathSync(file);
      if (!target.startsWith(`${base}${sep}`) || !statSync(target).isFile())
        throw new HttpRefusal(404, 'Introuvable.');
      return readStatic(target).bytes;
    } catch (error) {
      if (error instanceof HttpRefusal) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR')
        throw new HttpRefusal(404, 'Introuvable.');
      throw error;
    }
  }
  type EncodedView = { rev: number; head: Buffer; tail: string; json: Buffer; etag: string };
  let nextView: Promise<EncodedView> | null = null;
  /**
   * The last PC view encoded: `head` holds every field that only a new revision changes, and ends with a comma. `tail`
   * holds the fields that move without one; it is small, so each request reads it again. `etag` names `json`: it takes
   * a new number each time `json` is replaced, and a word drawn at start, so a page open before a restart never matches.
   */
  let encoded: EncodedView | null = null;
  const etagPrefix = `W/"${randomBytes(9).toString('base64url')}-`;
  let encodings = 0;
  const encode = (rev: number, head: Buffer, tail: string): EncodedView =>
    ({ rev, head, tail, json: Buffer.concat([head, Buffer.from(tail)]), etag: `${etagPrefix}${++encodings}"` });
  function tailJson(clock: ReturnType<Store['clockView']>): string {
    const tail: Pick<PcView, keyof typeof clock | 'engine' | 'tools' | 'memory'> = {
      ...clock, engine: engine.status(), tools: options.actions?.view() ?? store.tools.view({ state: 'missing_key' }), memory: store.memory.view(),
    };
    return JSON.stringify(tail).slice(1);
  }
  /**
   * The PC view as UTF-8 JSON. The store view is built again only for a new revision. Paired devices get their own
   * projection, which has no tools field.
   */
  function viewJson(schedule: 'immediate' | 'microtask' = 'immediate'): Promise<EncodedView> {
    if (encoded?.rev === store.rev) {
      const tail = tailJson(store.clockView());
      if (tail !== encoded.tail) encoded = encode(encoded.rev, encoded.head, tail);
      return Promise.resolve(encoded);
    }
    nextView ??= storeViewSoon(store, schedule).then(base => {
      nextView = null;
      const { routines, events, checkin, ...rest } = base;
      const tail = tailJson({ routines, events, checkin });
      encoded = encode(base.rev, Buffer.from(`${JSON.stringify(rest).slice(0, -1)},`), tail);
      return encoded;
    }, (error: unknown) => {
      nextView = null;
      throw error;
    });
    return nextView;
  }

  /** Sends `{ ...outcome, view }` without serializing the view again for each caller. */
  async function sendWithView<T extends { ok: boolean }>(res: ServerResponse, status: number, outcome: T): Promise<void> {
    const head = JSON.stringify(outcome).slice(0, -1);
    const view = await viewJson('microtask');
    send(res, status, 'application/json; charset=utf-8', Buffer.concat([Buffer.from(`${head},"view":`), view.json, CLOSE]));
  }

  function waitForChange(after: number, req: IncomingMessage): Promise<void> {
    if (store.rev !== after) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        unsubscribe();
        req.off('close', done);
        resolve();
      };
      const unsubscribe = store.onChange(done);
      const timer = setTimeout(done, longPoll);
      req.on('close', done);
    });
  }

  function requireLocalCaller(req: IncomingMessage): void {
    const origin = req.headers.origin;
    if (!origin || !origins.has(origin)) throw new HttpRefusal(403, 'Origine refusée.');
    const token = req.headers['x-mino-csrf'];
    if (!sameSecret(typeof token === 'string' ? token : undefined, csrfToken)) {
      throw new HttpRefusal(403, 'Session expirée. Rechargez la page.');
    }
  }

  /** A read that a plain GET from another site must not reach: the page's session header is required. */
  function requireLocalRead(req: IncomingMessage): void {
    const token = req.headers['x-mino-csrf'];
    if (!sameSecret(typeof token === 'string' ? token : undefined, csrfToken)) throw new HttpRefusal(403, 'Session expirée. Rechargez la page.');
  }

  function requireLocalPost(req: IncomingMessage): void {
    requireLocalCaller(req);
    if ((req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase() !== 'application/json') throw new HttpRefusal(415, 'Format refusé.');
  }

  /** #443: a decision waits while the desktop pilot may click on this desktop. Nothing is kept to replay. */
  function refuseWhilePilot(decision: boolean): void {
    if (decision && options.desktopPilot?.busy()) throw new HttpRefusal(409, PILOT_BUSY, PILOT_BUSY_CODE);
  }

  /** A same-origin GET carries no `Origin`, so the page proves itself with the token; a foreign `Origin` is refused. */
  function requireLocalGet(req: IncomingMessage): void {
    const origin = req.headers.origin;
    if (origin !== undefined && !origins.has(origin)) throw new HttpRefusal(403, 'Origine refusée.');
    const token = req.headers['x-mino-csrf'];
    if (!sameSecret(typeof token === 'string' ? token : undefined, csrfToken)) throw new HttpRefusal(403, 'Session expirée. Rechargez la page.');
  }

  type BrowserSessionHandler = ReturnType<typeof import('./browser-session-http.js')['createBrowserSessionHttpHandler']>;
  let browserSessionHandler: { registry: BrowserSessionRegistry; handler: Promise<BrowserSessionHandler> } | undefined;
  /** A « Navigateur des Bots » session goes only to an open conversation of a Bot of this data space. */
  function conversation(botId: string, threadId: string): SessionOwner | null {
    return store.liveConversation(botId, threadId) ? { spaceId: store.spaceId, botId, threadId } : null;
  }

  const browserAction = (action: string): action is BrowserSessionReceipt['action'] => action === 'click' || action === 'type' || action === 'scroll';
  /** The browser gesture receipts the PC sees and unlocks. */
  const receipts = {
    latest(sessionId: string, instance: string): BrowserSessionReceipt | null {
      const found = store.gestures.latest('browser', sessionId, instance);
      if (!found || !browserAction(found.action)) return null;
      const { id, action, state, sentAt, endedAt, locked } = found;
      return { id, action, state, sentAt, endedAt, locked };
    },
    clear: (sessionId: string, receiptId: string): boolean => store.gestures.clear('browser', sessionId, receiptId),
  };

  const desktopReceipt = ({ surface: _surface, ...receipt }: WorkReceiptView): DesktopGestureReceipt => receipt;
  const desktopLocks = () => store.gestures.locks('desktop', DESKTOP_SESSION_ID).map(desktopReceipt);
  /**
   * The desktop gestures with no reliable answer, and their unlock (#444). Only the PC page reaches them: its origin and its
   * session header. The unlock lifts the lock and keeps the receipt as it is. Nothing goes to the desktop again.
   */
  async function desktopGestures(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const read = path === DESKTOP_GESTURES_PATH;
    if (req.method !== (read ? 'GET' : 'POST')) throw new HttpRefusal(405, 'Méthode refusée.');
    if (read) {
      requireLocalGet(req);
      return sendJson(res, 200, { ok: true, receipts: desktopLocks() });
    }
    requireLocalPost(req);
    const parsed = UnlockSchema.safeParse(await readJson(req));
    if (!parsed.success) throw new HttpRefusal(422, 'Donnez « receiptId », le reçu du geste à débloquer.');
    const { receiptId } = parsed.data;
    const cleared = store.gestures.clear('desktop', DESKTOP_SESSION_ID, receiptId);
    options.log?.({ event: 'command', type: 'desktop.gesture.unlock', ok: cleared });
    const receipt = cleared ? store.gestures.find('desktop', DESKTOP_SESSION_ID, receiptId) : null;
    if (!receipt) throw new HttpRefusal(404, 'Ce reçu ne bloque aucun geste du bureau.');
    store.touch();
    return sendJson(res, 200, { ok: true, receipt: desktopReceipt(receipt), receipts: desktopLocks() });
  }

  /** What the Bot did on the desktop in one conversation, in codes and durations. Only the PC page reaches it. */
  function desktopTrace(req: IncomingMessage, res: ServerResponse, query: URLSearchParams): void {
    if (req.method !== 'GET') throw new HttpRefusal(405, 'Méthode refusée.');
    requireLocalGet(req);
    const place = TraceSchema.safeParse(Object.fromEntries(query));
    if (!place.success) throw new HttpRefusal(422, 'Donnez « botId » et « threadId », la conversation à lire.');
    const etag = `"${store.desktopTraces.version()}"`;
    if (matchesEtag(req.headers['if-none-match'], etag)) {
      res.writeHead(304, { ...SECURITY_HEADERS, etag });
      res.end();
      return;
    }
    const body = JSON.stringify({ ok: true, turns: store.desktopTraces.turns(place.data.botId, place.data.threadId) });
    return send(res, 200, 'application/json; charset=utf-8', body, { etag });
  }

  /** The « Navigateur des Bots » routes load at their first request, and only on a server that has the sessions. A new registry gets a new handler. */
  function browserSessions(registry: BrowserSessionRegistry): Promise<BrowserSessionHandler> {
    if (browserSessionHandler?.registry === registry) return browserSessionHandler.handler;
    const handler = import('./browser-session-http.js').then(({ createBrowserSessionHttpHandler }) => createBrowserSessionHttpHandler({
      registry, checkLocalGet: requireLocalGet, conversation, receipts,
      // The panel reads its own refusal shape: the pilot's refusal goes through the handler's check.
      checkLocalPost: req => {
        requireLocalCaller(req);
        refuseWhilePilot(decisionRoute(req.method, new URL(req.url ?? '/', 'http://127.0.0.1').pathname));
      },
      ...(options.browserSessionLog ? { logger: options.browserSessionLog } : {}),
    }), error => {
      if (browserSessionHandler?.handler === handler) browserSessionHandler = undefined;
      throw error;
    });
    browserSessionHandler = { registry, handler };
    return handler;
  }

  /** Raw bytes, the declared type in `Content-Type` and the UTF-8 name percent-encoded in `X-Mino-Filename`. */
  async function upload(req: IncomingMessage, res: ServerResponse): Promise<void> {
    requireLocalCaller(req);
    const declared = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!RICH_MEDIA_TYPES.some(type => type === declared)) throw new HttpRefusal(415, 'Format refusé. Formats acceptés : PNG, JPEG, WebP, PDF et DOCX.');
    let name: string;
    try {
      name = decodeURIComponent(String(req.headers['x-mino-filename'] ?? ''));
    } catch {
      throw new HttpRefusal(422, 'Nom de fichier invalide.');
    }
    const bytes = await readBody(req, ATTACHMENT_LIMITS.documentBytes, 'Ce fichier est trop volumineux.');
    const outcome = store.upload({ name, mediaType: declared, bytes });
    options.log?.({ event: 'command', type: 'attachment.upload', ok: outcome.ok, ...(outcome.ok ? {} : { code: outcome.code }) });
    sendJson(res, outcome.ok ? 200 : outcome.code === 'limit_reached' ? 413 : 422, outcome);
  }

  /** Raw bytes of the new profile photo, with its declared type in `Content-Type`. */
  async function profilePhotoUpload(req: IncomingMessage, res: ServerResponse): Promise<void> {
    requireLocalCaller(req);
    const declared = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!IMAGE_MEDIA_TYPES.some(type => type === declared)) throw new HttpRefusal(415, 'Format refusé. Formats acceptés : PNG, JPEG et WebP.');
    const bytes = await readBody(req, PROFILE_LIMITS.photoBytes, `Une photo de profil dépasse ${PROFILE_LIMITS.photoBytes / 1024} Kio.`);
    const outcome = store.setProfilePhoto({ mediaType: declared, bytes });
    options.log?.({ event: 'command', type: 'profile.photo', ok: outcome.ok, ...(outcome.ok ? {} : { code: outcome.code }) });
    if (!outcome.ok) return sendJson(res, 422, outcome);
    await sendWithView(res, 200, { ok: true, profile: outcome.profile });
  }

  function discard(req: IncomingMessage, res: ServerResponse, uploadId: string): void {
    requireLocalCaller(req);
    const outcome = store.discardUpload(uploadId);
    options.log?.({ event: 'command', type: 'attachment.discard', ok: outcome.ok, ...(outcome.ok ? {} : { code: outcome.code }) });
    sendJson(res, outcome.ok ? 200 : 409, outcome);
  }

  async function command(req: IncomingMessage, res: ServerResponse): Promise<void> {
    requireLocalPost(req);
    const input = await readJson(req);
    refuseWhilePilot(decisionBody(input));
    let checkedEngine: EngineKind | null | undefined;
    if (input !== null && typeof input === 'object' && 'type' in input && input.type === 'bot.configure') {
      const checked = await checkConfigure(input);
      if (!checked.ok) {
        await sendWithView(res, REFUSAL_STATUS[checked.code] ?? 409, checked);
        return;
      }
      checkedEngine = checked.engine;
    }
    const parsed = CommandSchema.safeParse(input);
    const desktop = desktopTicket(req, parsed.success ? parsed.data : null);
    const outcome = store.dispatch(input, {
      activeWorkIds: worker.activeWorkIds, entry: 'pc',
      ...(checkedEngine === undefined ? {} : { checkedEngine }),
      ...(desktop.ticket ? { desktopMode: desktop.ticket } : {}),
    });
    if (outcome.ok && desktop.renewRef && options.desktopMode && pcSessions.fromDesktop(req)) {
      options.desktopMode.ticket(desktop.renewRef);
    }
    options.log?.({ event: 'command', type: parsed.success ? parsed.data.type : 'unknown', ok: outcome.ok, ...(outcome.ok ? {} : { code: outcome.code }) });
    if (outcome.ok) {
      worker.sync();
      await sendWithView(res, 200, outcome);
      return;
    }
    await sendWithView(res, REFUSAL_STATUS[outcome.code] ?? 409, outcome);
  }

  function desktopTicket(req: IncomingMessage, command: Command | null): { ticket?: DesktopModeTicket; renewRef?: string } {
    if (!command || command.type !== 'message.say' || command.desktopMode !== true) return {};
    const header = req.headers[DESKTOP_MODE_HEADER];
    const ref = typeof header === 'string' && DESKTOP_MODE_REF.test(header) ? header : null;
    if (!ref || !options.desktopMode || !pcSessions.fromDesktop(req)) return { ticket: { state: 'closed' } };
    const ticket = options.desktopMode.ticket(ref, { renew: false });
    return ticket.state === 'live' ? { ticket, renewRef: ref } : { ticket };
  }

  /** Checks the model against the catalog of the engine the character will have, and names that engine. */
  async function checkConfigure(input: object): Promise<Extract<DispatchOutcome, { ok: false }> | { ok: true; engine: EngineKind | null }> {
    const model = 'model' in input ? input.model : undefined;
    const effort = 'effort' in input ? input.effort : undefined;
    const speed = 'speed' in input ? input.speed : undefined;
    const botId = 'botId' in input ? input.botId : undefined;
    const pinned = 'engine' in input ? input.engine : undefined;
    const known = pinned === undefined || pinned === null || ENGINE_KINDS.some(kind => kind === pinned);
    if ((model !== null && typeof model !== 'string') || (effort !== null && typeof effort !== 'string') || typeof speed !== 'string' || typeof botId !== 'string' || !known) {
      return { ok: false, code: 'invalid_command', message: 'Cette commande est incomplète ou invalide.' };
    }
    const kind = pinned === undefined ? store.botEngine(botId) ?? null : ENGINE_KINDS.find(candidate => candidate === pinned) ?? null;
    const target = choiceEngine(engine, kind);
    if (!target) {
      return { ok: false, code: 'choice_unavailable', message: `Le moteur « ${kind} » n’est pas configuré sur ce serveur. Le réglage n’a pas été changé.` };
    }
    const status = await target.catalog();
    if (status.state !== 'ready') {
      return { ok: false, code: 'choice_unavailable', message: 'Le catalogue de ce moteur est indisponible. Le réglage n’a pas été changé.' };
    }
    const resolution = resolveChoice(status.models, { model, effort, speed });
    return resolution.ok ? { ok: true, engine: kind } : { ok: false, code: 'choice_unavailable', message: resolution.message };
  }

  /** Reads need the page token too: a skill's text is the person's. Manifest failures answer 409 and write nothing. */
  async function skillRoute(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const skills = options.skills;
    if (!skills) throw new HttpRefusal(503, 'Les compétences ne sont pas disponibles.');
    try {
      if (req.method === 'GET') {
        if (!sameSecret(typeof req.headers['x-mino-csrf'] === 'string' ? req.headers['x-mino-csrf'] : undefined, csrfToken)) throw new HttpRefusal(403, 'Session expirée. Rechargez la page.');
        if (path === '/api/skills') return sendJson(res, 200, { ok: true, skills: skills.listSkills() });
        const slug = path.slice('/api/skills/'.length);
        const review = SKILL_SLUG.test(slug) ? skills.reviewSkill(slug) : null;
        if (!review || (review.status === 'missing' && review.approval === null)) throw new HttpRefusal(404, 'Cette compétence n’existe pas.');
        return sendJson(res, 200, { ok: true, skill: review });
      }
      if (req.method !== 'POST') throw new HttpRefusal(405, 'Méthode refusée.');
      requireLocalPost(req);
      const action = path.slice('/api/skills/'.length);
      if (action === 'drafts/from-thread') return captureThread(res, await readJson(req));
      if (action !== 'approve' && action !== 'revoke' && action !== 'drafts') throw new HttpRefusal(404, 'Introuvable.');
      const body = await readJson(req);
      const outcome = (() => {
        if (action === 'approve') {
          const input = SKILL_COMMANDS.approve.safeParse(body);
          return input.success ? skills.approveSkill(input.data.slug, { actor: SKILL_ACTOR, allowedTools: input.data.allowedTools, sha256: input.data.sha256 }) : null;
        }
        if (action === 'revoke') {
          const input = SKILL_COMMANDS.revoke.safeParse(body);
          return input.success ? skills.revokeSkill(input.data.slug, { actor: SKILL_ACTOR, reason: '' }) : null;
        }
        const input = SKILL_COMMANDS.drafts.safeParse(body);
        return input.success ? skills.createDraft(input.data.slug, input.data.text) : null;
      })() ?? { ok: false as const, reason: 'Cette commande est incomplète ou invalide.' };
      options.log?.({ event: 'command', type: `skill.${action === 'drafts' ? 'draft' : action}`, ok: outcome.ok });
      if (!outcome.ok) return sendJson(res, 422, { ok: false, message: outcome.reason });
      return sendJson(res, 200, outcome);
    } catch (error) {
      if (error instanceof SkillManifestError || error instanceof SkillManifestTooLargeError) throw new HttpRefusal(409, error.message);
      throw error;
    }
  }

  /** A preview only: it writes nothing. The person edits the text, then `POST /api/skills/drafts` saves it as a draft. */
  function captureThread(res: ServerResponse, body: unknown): void {
    const input = ThreadCaptureSchema.safeParse(body);
    if (!input.success) return sendJson(res, 422, { ok: false, message: 'Cette commande est incomplète ou invalide.' });
    const { botId, threadId, slug, name, description } = input.data;
    const snapshot = store.view();
    const bot = snapshot.bots.find(b => b.id === botId);
    const thread = bot?.threads.find(t => t.id === threadId);
    const messages = snapshot.messages.filter(m => m.threadBotId === botId && (m.threadId ?? botId) === threadId);
    if (!bot || !thread) throw new HttpRefusal(404, 'Ce fil n’existe pas.');
    if (thread.room) throw new HttpRefusal(422, 'Un salon ne peut pas servir à créer une compétence personnelle.');
    if (!messages.length) throw new HttpRefusal(422, 'Ce fil n’a aucun message à capturer.');
    const draft = buildSkillDraftFromThread({ title: thread.title, botName: bot.name, messages, slug, name, description });
    options.log?.({ event: 'command', type: 'skill.capture', ok: true });
    sendJson(res, 200, { ok: true, ...draft });
  }

  /**
   * One visual block of a stored reply, as its own document. Only a frame of this same origin may ask, and only a chat
   * reply whose provenance allows visuals is served: being an assistant message is never enough.
   */
  async function sendInlineVisual(req: IncomingMessage, res: ServerResponse, url: URL, messageId: string, index: number): Promise<void> {
    if (req.headers['sec-fetch-dest'] !== 'iframe') throw new HttpRefusal(403, 'Ouvrez ce visuel depuis Mino.');
    if (req.headers['sec-fetch-site'] !== 'same-origin') throw new HttpRefusal(403, 'Visuel refusé depuis une autre origine.');
    const themes = url.searchParams.getAll('theme');
    // The renderer loads with the first visual served.
    const { VISUAL_THEMES, renderInlineVisualHtml } = await import('./visual-renderer.js');
    const theme = themes.length === 1 ? VISUAL_THEMES.find(name => name === themes[0]) : undefined;
    if (!theme) throw new HttpRefusal(400, 'Thème attendu : light ou dark.');
    const source = store.messageVisualSource(messageId);
    if (!source.found) throw new HttpRefusal(404, 'Ce message n’existe pas.');
    if (!source.verdict.allowed) throw new HttpRefusal(403, 'Les visuels de ce message ne s’affichent pas.');
    const block = inlineVisuals().parseInlineVisuals(source.text).blocks.find(candidate => candidate.index === index);
    if (!block) throw new HttpRefusal(404, 'Ce visuel n’existe pas.');
    if (block.status !== 'ready') throw new HttpRefusal(422, block.status === 'incomplete' ? 'Ce visuel est incomplet.' : 'Ce visuel dépasse les limites d’affichage.');
    send(res, 200, 'text/html; charset=utf-8', renderInlineVisualHtml({ block, theme, root }), FRAME_HEADERS);
  }

  async function openSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!origins.has(req.headers.origin ?? '')) throw new HttpRefusal(403, 'Origine refusée.');
    if ((req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase() !== 'application/json') throw new HttpRefusal(415, 'Format refusé.');
    const body = await readJson(req);
    const value = pcSessions.exchange(body !== null && typeof body === 'object' && 'secret' in body ? body.secret : undefined);
    if (!value) throw new HttpRefusal(403, LOGIN_REFUSED);
    res.writeHead(204, { ...SECURITY_HEADERS, 'set-cookie': pcSessions.setCookie(value) });
    res.end();
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!hosts.has(req.headers.host ?? '')) throw new HttpRefusal(421, 'Hôte refusé.');
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const path = url.pathname;
    const signingIn = req.method === 'POST' && path === '/api/session';
    if (req.method === 'GET' && path === '/login') return send(res, 200, 'text/html; charset=utf-8', readStatic(join(root, 'web/login.html')).bytes);
    if (req.method === 'GET' && path === '/login.js') return send(res, 200, LOGIN_SCRIPT.type, readStatic(join(root, LOGIN_SCRIPT.file)).bytes);
    if (!signingIn && !pcSessions.holds(req)) {
      if (req.method === 'GET' && PAGES.has(path)) return send(res, 401, 'text/html; charset=utf-8', readStatic(join(root, 'web/login.html')).bytes);
      // SameSite=Strict withholds the cookie on a return from OAuth. Only the signed-in app polls the link.
      if (req.method === 'GET' && path === '/api/tools/callback') return send(res, 401, 'text/html; charset=utf-8', CALLBACK_PAGE);
      throw new HttpRefusal(401, SESSION_REQUIRED);
    }
    if (!await samePcAccount(req.socket)) throw new HttpRefusal(403, 'Impossible de confirmer le compte Linux de cette connexion locale.');
    if (signingIn) return openSession(req, res);
    if (!path.startsWith(BROWSER_SESSIONS_PATH)) refuseWhilePilot(decisionRoute(req.method, path));
    if (path === '/api/session') throw new HttpRefusal(405, 'Méthode refusée.');
    if (path === '/devices' && req.method === 'GET') return send(res, 200, 'text/html; charset=utf-8', readFileSync(join(root, 'web/devices.html'), 'utf8').replace('__MINO_CSRF__', csrfToken));
    if (path.startsWith('/api/devices')) {
      const devices = resolveOpt(options.devices);
      const browserAdmission = resolveOpt(options.browserAdmission);
      if (!devices) return sendJson(res, 503, { ok: false, message: 'La connexion téléphone n’est pas configurée. Consultez le guide de démarrage mobile.' });
      if (req.method === 'GET' && path === '/api/devices') return sendJson(res, 200, { url: devices.publicUrl, devices: devices.list(), browserEnabled: Boolean(browserAdmission), browserWindowExpiresAt: browserAdmission?.expiresAt() ?? null, browserControlAvailable: Boolean(resolveOpt(options.browserSessions)) });
      if (req.method !== 'POST' || !origins.has(req.headers.origin ?? '') || !sameSecret(typeof req.headers['x-mino-csrf'] === 'string' ? req.headers['x-mino-csrf'] : undefined, csrfToken)) throw new HttpRefusal(403, 'Confirmation locale refusée.');
      const input = await readJson(req);
      if (path === '/api/devices/browser-window') {
        if (!browserAdmission) throw new HttpRefusal(503, 'La connexion Safari n’est pas configurée.');
        return sendJson(res, 200, browserAdmission.open());
      }
      if (path === '/api/devices/pairings') return sendJson(res, 200, devices.createGrant());
      if (path === '/api/devices/approve') {
        const c = z.strictObject({ pairingId: z.string().uuid(), deviceId: z.string().uuid(), confirmCode: z.string().regex(/^\d{6}$/) }).safeParse(input);
        if (!c.success) throw new HttpRefusal(422, 'Confirmation incomplète.');
        devices.approve(c.data.pairingId, c.data.deviceId, c.data.confirmCode);
        return sendJson(res, 200, { ok: true });
      }
      if (path === '/api/devices/revoke') {
        const c = z.strictObject({ deviceId: z.string().uuid() }).safeParse(input);
        if (!c.success) throw new HttpRefusal(422, 'Appareil invalide.');
        devices.revoke(c.data.deviceId); return sendJson(res, 200, { ok: true });
      }
      if (path === '/api/devices/browser-control') {
        const c = z.strictObject({ deviceId: z.uuid(), allowed: z.boolean() }).safeParse(input);
        if (!c.success) throw new HttpRefusal(422, 'Appareil ou choix invalide.');
        devices.setBrowserControl(c.data.deviceId, c.data.allowed); return sendJson(res, 200, { ok: true });
      }
      if (path === '/api/devices/access-key/validate') {
        const c = z.strictObject({ deviceId: z.uuid(), reference: z.string().min(1).max(32) }).safeParse(input);
        if (!c.success) throw new HttpRefusal(422, 'Appareil ou référence invalide.');
        devices.validateAccessKey(c.data.deviceId, c.data.reference); return sendJson(res, 200, { ok: true });
      }
      if (path === '/api/devices/access-key/remove') {
        const c = z.strictObject({ deviceId: z.uuid() }).safeParse(input);
        if (!c.success) throw new HttpRefusal(422, 'Appareil invalide.');
        devices.removeAccessKey(c.data.deviceId); return sendJson(res, 200, { ok: true });
      }
      throw new HttpRefusal(404, 'Introuvable.');
    }
    if (await handleChannelRoute({ req, res, path, runtime: options.channels, checkLocalGet: requireLocalRead, checkLocalPost: requireLocalPost, sendJson, readJson })) return;
    const sessions = resolveOpt(options.browserSessions);
    if (sessions && await (await browserSessions(sessions))(req, res, url)) return;
    if (path === BROWSER_SESSIONS_PATH || path.startsWith(`${BROWSER_SESSIONS_PATH}/`)) {
      // The same guards as a configured server, then a reply the panel can show.
      if (req.method === 'GET') requireLocalGet(req);
      else if (req.method === 'POST' || req.method === 'DELETE') requireLocalCaller(req);
      else throw new HttpRefusal(405, 'Méthode refusée.');
      const message = 'Le navigateur des Bots n’est pas configuré. Définissez MINO_BROWSER_IMAGE.';
      return sendJson(res, 503, { ok: false, code: 'failed', error: message, message });
    }
    if (path.startsWith('/api/agents/')) {
      if (!options.agents) throw new HttpRefusal(503, 'Les missions ne sont pas disponibles.');
      if (req.method === 'POST') requireLocalPost(req);
      else if (req.method !== 'GET') throw new HttpRefusal(405, 'Méthode refusée.');
      if (await options.agents.handle(req, res, url, 'pc', type => refuseWhilePilot(decisionCommand(type)))) return;
    }
    if (path.startsWith('/api/tools/')) {
      if (req.method === 'POST') requireLocalPost(req);
      else if (req.method !== 'GET') throw new HttpRefusal(405, 'Méthode refusée.');
      // These reads call the provider. Another site can send a plain GET here but cannot add this header.
      else if (path !== '/api/tools/callback' && !sameSecret(typeof req.headers['x-mino-csrf'] === 'string' ? req.headers['x-mino-csrf'] : undefined, csrfToken)) {
        throw new HttpRefusal(403, 'Session expirée. Rechargez la page.');
      }
      const body = req.method === 'POST' ? await readJson(req) : null;
      refuseWhilePilot(path === '/api/tools/commands' && decisionBody(body));
      const reply = await options.actions?.route({ method: req.method, route: path.slice('/api/tools/'.length), query: url.searchParams, body });
      if (!reply) throw new HttpRefusal(404, 'Introuvable.');
      if ('page' in reply) return send(res, reply.status, 'text/html; charset=utf-8', reply.page, { 'content-security-policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
      if ('outcome' in reply) return sendWithView(res, reply.status, reply.outcome);
      return sendJson(res, reply.status, reply.body);
    }
    if (path === '/api/providers/config' || path === '/api/providers/config/remove' || path === '/api/providers/config/refresh') {
      if (req.method === 'GET' && path === '/api/providers/config') requireLocalGet(req);
      else if (req.method === 'POST') requireLocalPost(req);
      else throw new HttpRefusal(405, 'Méthode refusée.');
      const desk = options.providerConfig;
      if (!desk) throw new HttpRefusal(503, 'La configuration des fournisseurs IA n’est pas disponible sur ce serveur.');
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, ...desk.view() });
      const body = await readJson(req);
      const reply = path === '/api/providers/config' ? await desk.save(body)
        : path === '/api/providers/config/remove' ? await desk.remove(body) : await desk.refresh(body);
      return sendJson(res, reply.status, reply.body);
    }
    if (path === '/api/providers/config/decision' || path === '/api/providers/config/decision/remove' || path === '/api/providers/config/decision/check') {
      if (req.method !== 'POST') throw new HttpRefusal(405, 'Méthode refusée.');
      requireLocalPost(req);
      const desk = options.providerConfig;
      if (!desk) throw new HttpRefusal(503, 'La configuration des fournisseurs IA n’est pas disponible sur ce serveur.');
      const body = await readJson(req);
      if (path === '/api/providers/config/decision/check') {
        const checked = await desk.checkDecision();
        return sendJson(res, checked.status, checked.body);
      }
      const reply = path === '/api/providers/config/decision' ? await desk.saveDecision(body) : await desk.removeDecision();
      return sendJson(res, reply.status, reply.body);
    }
    if (path.startsWith('/api/providers/oauth/xai/')) {
      const action = path.slice('/api/providers/oauth/xai/'.length);
      const method = action === 'status' ? 'GET' : action === 'start' || action === 'cancel' || action === 'disconnect' ? 'POST' : null;
      if (!method) throw new HttpRefusal(404, 'Introuvable.');
      if (req.method !== method) throw new HttpRefusal(405, 'Méthode refusée.');
      if (method === 'GET') requireLocalGet(req);
      else requireLocalPost(req);
      const oauth = options.xaiOAuth;
      if (!oauth) throw new HttpRefusal(503, 'La connexion xAI n’est pas disponible sur ce serveur.');
      if (req.method === 'POST') await readJson(req);
      const reply = action === 'status' ? oauth.status() : action === 'start' ? await oauth.start() : action === 'cancel' ? await oauth.cancel() : await oauth.disconnect();
      return sendJson(res, reply.status, reply.body);
    }
    if (path === '/api/integrations/config' || path === '/api/integrations/config/remove' || path === '/api/integrations/config/podman/check') {
      if (req.method === 'GET' && path === '/api/integrations/config') requireLocalGet(req);
      else if (req.method === 'POST') requireLocalPost(req);
      else throw new HttpRefusal(405, 'Méthode refusée.');
      const desk = options.integrationsConfig;
      if (!desk) throw new HttpRefusal(503, 'La configuration des intégrations n’est pas disponible sur ce serveur.');
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, ...desk.view() });
      const body = await readJson(req);
      const reply = path === '/api/integrations/config' ? await desk.save(body)
        : path === '/api/integrations/config/remove' ? await desk.remove(body) : await desk.checkPodman();
      return sendJson(res, reply.status, reply.body);
    }
    if (path === DESKTOP_GESTURES_PATH || path === DESKTOP_GESTURES_UNLOCK_PATH) return desktopGestures(req, res, path);
    if (path === DESKTOP_TRACE_PATH) return desktopTrace(req, res, url.searchParams);
    if (path === '/api/desktop/settings' || path === '/api/desktop/logs/open') {
      if (req.method === 'GET' && path === '/api/desktop/settings') requireLocalGet(req);
      else if (req.method === 'POST') requireLocalPost(req);
      else throw new HttpRefusal(405, 'Méthode refusée.');
      const bridge = options.desktopBridge;
      try {
        if (req.method === 'GET') return sendJson(res, 200, { ok: true, ...(bridge ? await bridge.getSettings() : DESKTOP_UNAVAILABLE) });
        const body = await readJson(req);
        const parsed = path === '/api/desktop/settings' ? DesktopSettingsPatchSchema.safeParse(body) : null;
        if (parsed && !parsed.success) throw new HttpRefusal(400, 'Ces réglages sont incomplets ou invalides. Rien n’a été modifié.');
        if (!bridge?.available) throw new HttpRefusal(503, 'L’application de bureau n’est pas lancée.');
        if (!parsed) {
          await bridge.openLogs();
          return sendJson(res, 200, { ok: true });
        }
        return sendJson(res, 200, { ok: true, ...(await bridge.updateSettings(parsed.data)) });
      } catch (error) {
        if (error instanceof DesktopBridgeError) throw new HttpRefusal(503, error.message);
        throw error;
      }
    }
    if (path === '/api/skills' || path.startsWith('/api/skills/')) return skillRoute(req, res, path);
    if (path === '/api/memory/commands' && req.method === 'POST') {
      requireLocalPost(req);
      const parsed = MemoryCommandSchema.safeParse(await readJson(req));
      refuseWhilePilot(parsed.success && decisionCommand(parsed.data.type));
      const outcome = parsed.success ? store.memory.apply(parsed.data)
        : { ok: false as const, code: 'invalid_command' as const, message: 'Cette commande est incomplète ou invalide.' };
      options.log?.({ event: 'command', type: parsed.success ? parsed.data.type : 'unknown', ok: outcome.ok, ...(outcome.ok ? {} : { code: outcome.code }) });
      if (outcome.ok) worker.sync();
      return sendWithView(res, outcome.ok ? 200 : MEMORY_STATUS[outcome.code] ?? 409, outcome);
    }
    if (path === '/api/events/commands' && req.method === 'POST') {
      requireLocalPost(req);
      const outcome = store.dispatchEvent(await readJson(req));
      options.log?.({ event: 'command', type: 'subscription.reads', ok: outcome.ok, ...(outcome.ok ? {} : { code: outcome.code }) });
      if (outcome.ok) worker.sync();
      return sendWithView(res, outcome.ok ? 200 : REFUSAL_STATUS[outcome.code] ?? 409, outcome);
    }
    if (path === '/api/memory/provenance' && req.method === 'GET') {
      const messageId = url.searchParams.get('messageId') ?? '';
      const found = /^[A-Za-z0-9_-]{1,80}$/.test(messageId) ? store.memory.provenance(messageId) : null;
      if (!found) throw new HttpRefusal(404, 'Cette réponse n’existe pas.');
      return sendJson(res, 200, { ok: true, ...found });
    }
    if (req.method === 'POST' && path === '/api/commands') return command(req, res);
    if (req.method === 'POST' && path === '/api/attachments') return upload(req, res);
    if (req.method === 'POST' && path === '/api/profile/photo') return profilePhotoUpload(req, res);
    const staged = req.method === 'DELETE' ? /^\/api\/attachments\/([A-Za-z0-9_-]{1,80})$/.exec(path) : null;
    if (staged?.[1]) return discard(req, res, staged[1]);
    if (req.method !== 'GET') throw new HttpRefusal(405, 'Méthode refusée.');
    if (path === '/advanced') return send(res, 200, 'text/html; charset=utf-8', readFileSync(join(root, 'web/index.html'), 'utf8').replace('__MINO_CSRF__', csrfToken));
    if (path === '/') return send(res, 200, 'text/html; charset=utf-8', indexHtml);
    const asset = STATIC_FILES[path];
    if (asset) return send(res, 200, asset.type, readStatic(join(root, asset.file)).bytes);
    const chunk = CHUNK_PATH.exec(path)?.[1];
    if (chunk) return send(res, 200, 'text/javascript; charset=utf-8', readChunk(join(root, 'dist/web/chunks', chunk)));
    if (path === STREAM_PATH && options.live) {
      if (options.live.full) throw new HttpRefusal(503, 'Trop de flux en direct sont ouverts. La page se met à jour sans eux.');
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/event-stream; charset=utf-8' });
      options.live.attach(res);
      return;
    }
    if (path === '/api/view') {
      const afterValue = url.searchParams.get('after');
      const after = Number(afterValue);
      if (afterValue !== null && Number.isInteger(after)) await waitForChange(after, req);
      const view = await viewJson();
      if (matchesEtag(req.headers['if-none-match'], view.etag)) {
        res.writeHead(304, { ...SECURITY_HEADERS, etag: view.etag });
        return void res.end();
      }
      return send(res, 200, 'application/json; charset=utf-8', view.json, { etag: view.etag });
    }
    if (path === '/api/diagnostics') {
      const afterValue = url.searchParams.get('after');
      const after = Number(afterValue);
      if (afterValue !== null && Number.isInteger(after)) await waitForChange(after, req);
      return sendJson(res, 200, { ...store.diagnostics(), engineState: engine.status().state,
        activeWorkIds: [...worker.activeWorkIds], providers: providersOf(engine), reads: typeof options.reads === 'function' ? options.reads() : options.reads ?? NO_READS });
    }
    if (path === '/api/catalog') {
      await engine.catalog();
      return sendJson(res, 200, engine.status());
    }
    if (path === '/api/export') return sendDownload(res, store.exportThread(url.searchParams.get('threadBotId') ?? undefined));
    if (path === '/api/profile/photo') {
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin' && site !== 'none') throw new HttpRefusal(403, 'Photo refusée depuis une autre origine.');
      const photo = store.profilePhoto();
      const wanted = url.searchParams.get('v');
      if (!photo || (wanted !== null && wanted !== photo.sha256)) throw new HttpRefusal(404, 'Aucune photo de profil.');
      return send(res, 200, photo.mediaType, photo.bytes, PHOTO_HEADERS);
    }
    const attachment = /^\/api\/attachments\/([A-Za-z0-9_-]{1,80})\/download$/.exec(path);
    if (attachment?.[1]) {
      // A page of another site cannot embed or fetch these bytes; a plain navigation from Mino still works.
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin' && site !== 'none') throw new HttpRefusal(403, 'Téléchargement refusé depuis une autre origine.');
      const file = store.attachmentFile(attachment[1]);
      if (!file) throw new HttpRefusal(404, 'Ce fichier n’existe pas.');
      const ascii = file.filename.replace(/[^A-Za-z0-9 ._-]/g, '_');
      return send(res, 200, file.mediaType, file.bytes, {
        'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
        'content-security-policy': "default-src 'none'; sandbox",
        'cross-origin-resource-policy': 'same-origin',
      });
    }
    const visual = /^\/api\/messages\/([A-Za-z0-9_-]{1,80})\/visuals\/([0-9]{1,3})$/.exec(path);
    if (visual?.[1] && visual[2]) return sendInlineVisual(req, res, url, visual[1], Number(visual[2]));
    const artifact = /^\/api\/(versions|publications|messages)\/([A-Za-z0-9_-]{1,80})\/(download|preview)$/.exec(path);
    if (artifact?.[2]) {
      const file = artifact[1] === 'versions' ? store.versionFile(artifact[2])
        : artifact[1] === 'publications' ? store.publicationFile(artifact[2]) : store.messageFile(artifact[2]);
      if (artifact[3] === 'download') return sendDownload(res, file);
      if (!file || file.mediaType !== 'text/html') throw new HttpRefusal(404, 'Cet aperçu HTML n’existe pas.');
      if (req.headers['sec-fetch-dest'] !== 'iframe') throw new HttpRefusal(403, 'Ouvrez cet aperçu depuis Mino.');
      return send(res, 200, 'text/html; charset=utf-8', file.content, FRAME_HEADERS);
    }
    throw new HttpRefusal(404, 'Introuvable.');
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof HttpRefusal) sendJson(res, error.status, { ok: false, message: error.message });
      else if (error instanceof DeviceError) sendJson(res, error.status, { ok: false, code: error.code, message: error.message });
      else sendJson(res, 500, { ok: false, message: 'Erreur interne de Mino. Rechargez la page pour voir l’état enregistré.' });
    });
  });
}
