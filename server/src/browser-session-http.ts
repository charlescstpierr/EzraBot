import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { SESSION_ID, type BrowserSessionRegistry, type Frame, type SessionCode, type SessionInfo, type SessionOwner } from './browser-session.js';
import {
  BROWSER_SESSIONS_PATH, MAX_STREAM_VIEWERS, type BrowserSessionErrorCode, type BrowserSessionFrameEvent, type BrowserSessionReceipt, type BrowserSessionReply,
  type BrowserSessionStreamState, type BrowserSessionView,
} from './browser-session-protocol.js';
import {
  BROWSER_PATCH_MAX_RANGES, BROWSER_STREAM_BINARY, BROWSER_STREAM_HEADER_MAX_BYTES, BROWSER_STREAM_PATCH, type BrowserStreamHeader,
} from './browser-session-transport.js';

const INPUT_BODY_BYTES = 64 * 1024;
const PATCH_MIN_BYTES = 768 * 1024;
const PATCH_BLOCK_BYTES = 16 * 1024;
const PATCH_MAX_CHANGED_SHARE = 0.75;
const HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' };

/**
 * A guard from `http.ts`: it returns when the caller is the local page and may decide, and throws, with an optional `status`, when
 * not. A `code` of `pilot_busy` says the desktop pilot may click (#443); any other refusal answers `forbidden`.
 */
export type LocalCheck = (req: IncomingMessage) => void;

/** Server-side only. `detail` carries the registry's own message for a `failed` refusal; it never reaches the page. */
export type BrowserSessionLogEntry = { event: 'browser-session'; route: string; sessionId: string | null; status: number; code?: BrowserSessionErrorCode; detail?: string };

export type BrowserSessionHttpOptions = {
  registry: BrowserSessionRegistry;
  checkLocalGet: LocalCheck;
  checkLocalPost: LocalCheck;
  /** The open conversation `threadId` of the Bot `botId` in this data space, or null when there is none. */
  conversation: (botId: string, threadId: string) => SessionOwner | null;
  /** The gesture receipts of the sessions. Without it no view carries a receipt and nothing can be unlocked. */
  receipts?: {
    /** The receipt that locks the session, else the last one of this instance. */
    latest(sessionId: string, instance: string): BrowserSessionReceipt | null;
    /** The person checked the page: lifts the lock of one unknown receipt. False when it locks nothing. */
    clear(sessionId: string, receiptId: string): boolean;
  };
  logger?: (entry: BrowserSessionLogEntry) => void;
};

const STATUS: Record<BrowserSessionErrorCode, number> = {
  not_found: 404, closed: 409, busy: 409, exists: 409, observe_only: 403, forbidden: 403, bad_input: 400, bad_url: 400, other_host: 409, limit: 429,
  viewers: 429, failed: 502, timeout: 504, unsupported: 415, method: 405, takeover_pending: 409, human_control: 409, conflict: 409, pause_timeout: 504,
  pause_failed: 409, stale_lease: 409, stale_session: 409, clipboard_disabled: 403, denied: 403, bad_target: 422, stale_target: 409,
  pilot_busy: 409,
};

/** A `failed` message from the registry names the container. The page gets this fixed text instead. */
export const FAILED_MESSAGE = 'Échec de l’opération sur la session de navigateur isolée.';

const Proof = { leaseId: z.string().min(1).max(64).optional(), generation: z.number().int().optional() };
const HumanInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('mouse'), x: z.number().finite(), y: z.number().finite(), type: z.enum(['down', 'up', 'move', 'click']), ...Proof }),
  z.strictObject({ kind: z.literal('keyboard'), key: z.string().min(1).max(64), type: z.enum(['down', 'up', 'press']), ...Proof }),
  z.strictObject({ kind: z.literal('text'), text: z.string().min(1).max(10_000), ...Proof }),
  z.strictObject({ kind: z.literal('clipboard'), text: z.string().max(10_000), ...Proof }),
]);
const TakeoverSchema = z.strictObject({ controllerId: z.string().regex(SESSION_ID) });
const ReleaseSchema = z.strictObject({ leaseId: z.string().min(1).max(64).optional() });
const OpenSchema = z.strictObject({ url: z.string().min(1).max(2048), sessionId: z.string().regex(SESSION_ID).optional() });
const ApprovalSchema = z.strictObject({ approvalId: z.string().min(1).max(64), approve: z.boolean() });
const AttachSchema = z.strictObject({ botId: z.string().min(1).max(200), threadId: z.string().min(1).max(200), instance: z.string().min(1).max(64) });
const UnlockSchema = z.strictObject({ receiptId: z.string().min(1).max(64) });
/** The routes that read a JSON body. */
const JSON_ACTIONS: ReadonlySet<string> = new Set(['input', 'takeover', 'release', 'approval', 'attach', 'unlock']);

/** The exact media type, so `application/jsonx` is refused while `application/json; charset=utf-8` passes. */
const isJson = (req: IncomingMessage) => (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase() === 'application/json';
const sessionView = (info: SessionInfo, receipt: BrowserSessionReceipt | null): BrowserSessionView => ({
  id: info.sessionId, mode: info.mode, generation: info.generation, url: info.url, viewerCount: info.viewers.length, lastActivityAt: info.lastActivityAt,
  hasFrame: info.frameSeq > 0, frameSeq: info.frameSeq, approval: info.approval, origin: info.origin,
  thread: info.owner && { botId: info.owner.botId, threadId: info.owner.threadId }, instance: info.instance, receipt,
});

const frameMeta = (frame: Frame) => ({ frameSeq: frame.seq, width: frame.width, height: frame.height, capturedAt: frame.at });
const frameEvent = (frame: Frame): BrowserSessionFrameEvent => ({ ...frameMeta(frame), png: frame.png.toString('base64') });

const sse = (event: 'session' | 'frame', data: BrowserSessionStreamState | BrowserSessionFrameEvent) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const binaryEvent = (header: BrowserStreamHeader, body: Buffer[] = []) => {
  const json = Buffer.from(JSON.stringify(header));
  if (json.length > BROWSER_STREAM_HEADER_MAX_BYTES) return null;
  const size = Buffer.alloc(4);
  size.writeUInt32BE(json.length);
  return [size, json, ...body];
};

function changedRanges(base: Frame, next: Frame): [number, number][] | null {
  if (base.width !== next.width || base.height !== next.height || Math.min(base.png.length, next.png.length) < PATCH_MIN_BYTES) return null;
  const ranges: [number, number][] = [];
  let changed = 0;
  for (let at = 0; at < next.png.length; at += PATCH_BLOCK_BYTES) {
    const end = Math.min(at + PATCH_BLOCK_BYTES, next.png.length);
    if (base.png.subarray(at, end).equals(next.png.subarray(at, end))) continue;
    changed += end - at;
    const last = ranges.at(-1);
    if (last && last[0] + last[1] === at) last[1] += end - at;
    else if (ranges.push([at, end - at]) > BROWSER_PATCH_MAX_RANGES) return null;
    if (changed > next.png.length * PATCH_MAX_CHANGED_SHARE) return null;
  }
  return ranges;
}

const binaryFrame = (frame: Frame) => binaryEvent({ event: 'frame', data: frameMeta(frame), length: frame.png.length }, [frame.png]);
const binarySession = (state: BrowserSessionStreamState) => binaryEvent({ event: 'session', data: state });
function patchOrFrame(frame: Frame, base: Frame | null) {
  const ranges = base && changedRanges(base, frame);
  if (!base || !ranges) return binaryFrame(frame);
  const length = ranges.reduce((sum, [, size]) => sum + size, 0);
  const header: BrowserStreamHeader = { event: 'patch', data: frameMeta(frame), base: base.seq, size: frame.png.length, ranges, length };
  return binaryEvent(header, ranges.map(([at, size]) => frame.png.subarray(at, at + size)));
}

type Chunk = string | Buffer;
type Encoding = { type: string; session(state: BrowserSessionStreamState): Chunk[] | null; frame(frame: Frame, written: Frame | null): Chunk[] | null };
const BINARY_ENCODINGS_BY_PREFERENCE: Encoding[] = [
  { type: BROWSER_STREAM_PATCH, session: binarySession, frame: patchOrFrame },
  { type: BROWSER_STREAM_BINARY, session: binarySession, frame: binaryFrame },
];
const SSE: Encoding = {
  type: 'text/event-stream; charset=utf-8',
  session: state => [sse('session', state)],
  frame: frame => [sse('frame', frameEvent(frame))],
};
const accepts = (req: IncomingMessage, type: string) =>
  (req.headers.accept ?? '').toLowerCase().split(',').some(range => {
    const [media, ...params] = range.split(';');
    if (media?.trim() !== type) return false;
    return params.every(param => {
      const [name, value] = param.split('=');
      return name?.trim() !== 'q' || (Number(value) > 0 && Number(value) <= 1);
    });
  });

function writeEvent(res: ServerResponse, chunks: Chunk[] | null) {
  if (!chunks) return false;
  res.cork();
  try {
    for (const chunk of chunks) res.write(chunk);
    return true;
  } catch {
    return false;
  } finally {
    res.uncork();
  }
}

async function readInput(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > INPUT_BODY_BYTES) return undefined;
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return undefined; }
}

/**
 * Serves `/api/browser-sessions*`. Returns false for any other path, so the caller keeps its own 404.
 * The page can open a session on a public address, watch it, wake, suspend or close it, take and give back the control lease,
 * answer the agent's click or typing that waits for the PC, and attach a session it opened to one conversation.
 * Keyboard and mouse input reach the page only with the current lease; otherwise `403 observe_only` or `409 stale_lease`.
 */
export function createBrowserSessionHttpHandler(options: BrowserSessionHttpOptions) {
  const { registry, checkLocalGet, checkLocalPost, conversation, logger, receipts } = options;
  const view = (info: SessionInfo) => sessionView(info, receipts?.latest(info.sessionId, info.instance) ?? null);

  return async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    if (path !== BROWSER_SESSIONS_PATH && !path.startsWith(`${BROWSER_SESSIONS_PATH}/`)) return false;
    const [id, action, ...extra] = path === BROWSER_SESSIONS_PATH ? [] : path.slice(BROWSER_SESSIONS_PATH.length + 1).split('/');
    const route = `${req.method ?? ''} ${id === undefined ? '' : ':id'}${action === undefined ? '' : `/${action}`}`;
    const log = (status: number, code?: BrowserSessionErrorCode, detail?: string) =>
      logger?.({ event: 'browser-session', route, sessionId: id ?? null, status, ...(code ? { code } : {}), ...(detail ? { detail } : {}) });

    const reply = (status: number, body: BrowserSessionReply) => {
      log(status, body.ok ? undefined : body.code);
      res.writeHead(status, { ...HEADERS, 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
      return true;
    };
    const refuse = (code: BrowserSessionErrorCode, error: string, status = STATUS[code]) => reply(status, { ok: false, code, error });
    const refuseResult = (result: { code: SessionCode; message: string }) => {
      if (result.code !== 'failed') return refuse(result.code, result.message);
      log(STATUS.failed, 'failed', result.message);
      res.writeHead(STATUS.failed, { ...HEADERS, 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, code: 'failed', error: FAILED_MESSAGE } satisfies BrowserSessionReply));
      return true;
    };
    const outcome = (result: { ok: true; value: SessionInfo } | { ok: false; code: SessionCode; message: string }) =>
      result.ok ? reply(200, { ok: true, session: view(result.value) }) : refuseResult(result);

    const check = req.method === 'GET' ? checkLocalGet : req.method === 'POST' || req.method === 'DELETE' ? checkLocalPost : null;
    if (!check) return refuse('method', 'Méthode refusée.');
    try {
      check(req);
    } catch (error) {
      const status = error instanceof Error && 'status' in error && typeof error.status === 'number' ? error.status : 403;
      // The desktop pilot may click (#443): the panel shows why, with a code of its own.
      const code = error instanceof Error && 'code' in error && error.code === 'pilot_busy' ? 'pilot_busy' : 'forbidden';
      return refuse(code, error instanceof Error ? error.message : 'Appel local refusé.', status);
    }

    if (id === undefined) {
      if (req.method === 'GET') return reply(200, { ok: true, sessions: registry.list().map(view) });
      if (req.method !== 'POST') return refuse('method', 'Méthode refusée.');
      if (!isJson(req)) return refuse('unsupported', 'Format refusé.');
      const parsed = OpenSchema.safeParse(await readInput(req));
      if (!parsed.success) return refuse('bad_input', 'Donnez « url » (adresse http ou https publique) et, au besoin, « sessionId » (1 à 64 lettres, chiffres, « _ » ou « - »).');
      const opened = await registry.open(parsed.data.sessionId ?? `pc-${randomUUID().slice(0, 8)}`, parsed.data.url);
      return opened.ok ? reply(201, { ok: true, session: view(opened.value) }) : refuseResult(opened);
    }
    if (!SESSION_ID.test(id) || extra.length > 0) return refuse('bad_input', 'Identifiant de session invalide.');
    const unknown = () => refuse('not_found', `Aucune session de navigateur « ${id} ».`);

    if (action === undefined) {
      if (req.method !== 'DELETE') return refuse('method', 'Méthode refusée.');
      const closed = await registry.close(id);
      return closed.ok ? reply(200, { ok: true }) : refuseResult(closed);
    }
    if (req.method === 'GET' && action === 'frame') {
      if (!registry.info(id)) return unknown();
      const frame = registry.frame(id);
      log(frame ? 200 : 204);
      res.writeHead(frame ? 200 : 204, { ...HEADERS, ...(frame ? { 'content-type': 'image/png', 'x-frame-seq': String(frame.seq) } : {}) });
      res.end(frame?.png);
      return true;
    }
    if (req.method === 'GET' && action === 'stream') {
      const found = registry.info(id);
      if (!found) return unknown();
      if (found.mode === 'closed') return refuse('closed', 'La session de navigateur est fermée.');
      if (found.viewers.length >= MAX_STREAM_VIEWERS) return refuse('viewers', `${MAX_STREAM_VIEWERS} spectateurs regardent déjà cette session.`);
      if (url.searchParams.get('preview') === '1') {
        if (found.mode === 'paused') return refuse('busy', 'La session est en veille.');
        if (found.viewers.length >= MAX_STREAM_VIEWERS - 1) return refuse('viewers', 'La dernière place est réservée au panneau du navigateur.');
      }
      const controllerId = url.searchParams.get('controllerId');
      if (controllerId !== null && !SESSION_ID.test(controllerId)) return refuse('bad_input', 'Identifiant de contrôleur invalide.');
      const added = await stream(id, req, res, controllerId);
      if (added === 'gone') return true;
      if (!added.ok) return refuseResult(added);
      log(200);
      return true;
    }
    const json = req.method === 'POST' && JSON_ACTIONS.has(action);
    if (json && !isJson(req)) return refuse('unsupported', 'Format refusé.');
    if (json && action === 'input') {
      const parsed = HumanInputSchema.safeParse(await readInput(req));
      if (!parsed.success) return refuse('bad_input', 'Entrée clavier, souris ou presse-papiers invalide.');
      const { leaseId, generation, ...input } = parsed.data;
      const sent = await registry.dispatchInput(id, input, leaseId === undefined || generation === undefined ? undefined : { leaseId, generation });
      return sent.ok ? reply(200, { ok: true }) : refuseResult(sent);
    }
    if (json && action === 'takeover') {
      const parsed = TakeoverSchema.safeParse(await readInput(req));
      if (!parsed.success) return refuse('bad_input', 'Identifiant de contrôleur invalide.');
      const taken = await registry.requestTakeover(id, { controllerId: parsed.data.controllerId });
      if (!taken.ok) return refuseResult(taken);
      const { leaseId, generation, acquiredAt } = taken.value;
      const found = registry.info(id);
      return reply(200, { ok: true, lease: { leaseId, generation, acquiredAt }, ...(found ? { session: view(found) } : {}) });
    }
    if (json && action === 'release') {
      const parsed = ReleaseSchema.safeParse(await readInput(req));
      if (!parsed.success) return refuse('bad_input', 'Bail invalide.');
      const { leaseId } = parsed.data;
      const released = await registry.releaseTakeover(id, leaseId === undefined ? { reason: 'revoke' } : { reason: 'release', leaseId });
      if (!released.ok) return refuseResult(released);
      const { session, snapshot, uncertain } = released.value;
      return reply(200, { ok: true, session: view(session), snapshot, uncertainActions: uncertain });
    }
    if (json && action === 'approval') {
      const parsed = ApprovalSchema.safeParse(await readInput(req));
      if (!parsed.success) return refuse('bad_input', 'Réponse d’approbation invalide.');
      return outcome(registry.decideApproval(id, parsed.data.approvalId, parsed.data.approve));
    }
    if (json && action === 'attach') {
      const parsed = AttachSchema.safeParse(await readInput(req));
      if (!parsed.success) return refuse('bad_input', 'Donnez « botId » et « threadId » du fil, et « instance » de la session vue.');
      const owner = conversation(parsed.data.botId, parsed.data.threadId);
      if (!owner) return refuse('not_found', 'Ce fil n’existe pas, est archivé ou son Bot a été supprimé.');
      return outcome(registry.attach(id, parsed.data.instance, owner));
    }
    if (json && action === 'unlock') {
      const parsed = UnlockSchema.safeParse(await readInput(req));
      if (!parsed.success) return refuse('bad_input', 'Donnez « receiptId », le reçu du geste à débloquer.');
      const found = registry.info(id);
      if (!found || !receipts?.clear(id, parsed.data.receiptId)) return refuse('not_found', 'Ce reçu ne bloque aucun geste de cette session.');
      registry.touch(id);
      return reply(200, { ok: true, session: view(found) });
    }
    if (req.method === 'POST' && action === 'suspend') return outcome(await registry.suspend(id));
    if (req.method === 'POST' && action === 'resume') return outcome(await registry.resume(id));
    return refuse('not_found', 'Route de session inconnue.');
  };

  /**
   * Adds the viewer and waits for a paused session to wake before any byte is written.
   * A refusal, or a close that lands during the wake, comes back as a result so the caller answers JSON, never `200`.
   * `'gone'` means the page left during the wake: nothing is written.
   * When the stream of `controllerId` ends, its claim on the session ends too, and the session goes back to `observing`.
   */
  async function stream(id: string, req: IncomingMessage, res: ServerResponse, controllerId: string | null): Promise<'gone' | { ok: true } | { ok: false; code: SessionCode; message: string }> {
    const viewerId = `http-${randomUUID()}`;
    let ended = false;
    let ready = false;
    let pending: Frame | null = null;
    let written: Frame | null = null;
    let last = '';
    const encoding = BINARY_ENCODINGS_BY_PREFERENCE.find(({ type }) => accepts(req, type)) ?? SSE;
    let settle: (result: 'gone' | { ok: false; code: SessionCode; message: string }) => void = () => {};
    const interrupted = new Promise<'gone' | { ok: false; code: SessionCode; message: string }>(resolve => { settle = resolve; });
    const write = (chunks: Chunk[] | null) => {
      if (!ended && !writeEvent(res, chunks)) end();
    };
    const flush = () => {
      if (!pending || !ready || res.writableNeedDrain) return;
      const frame = pending;
      pending = null;
      write(encoding.frame(frame, written));
      if (!ended && encoding.type === BROWSER_STREAM_PATCH) written = frame;
    };
    const sendSession = () => {
      const info = registry.info(id);
      const next = info ? view(info) : null;
      const text = JSON.stringify(next);
      if (text !== last) {
        last = text;
        write(encoding.session(next ?? { id, mode: 'closed' }));
      }
      if (!info || info.mode === 'closed') end();
    };
    const unsubscribe = registry.onChange(changedId => {
      if (changedId !== id) return;
      if (ready) return sendSession();
      const mode = registry.info(id)?.mode;
      if (!mode || mode === 'closed') settle({ ok: false, code: 'closed', message: 'La session de navigateur est fermée.' });
    });
    /** Detaches the viewer. Before `ready` no header went out, so the caller still owns the response. */
    function detach() {
      if (ended) return;
      ended = true;
      pending = written = null;
      unsubscribe();
      registry.removeViewer(id, viewerId);
      if (controllerId) void registry.releaseTakeover(id, { reason: 'disconnect', controllerId });
    }
    function end() {
      if (!ready) return settle('gone');
      if (ended) return;
      detach();
      res.end();
    }
    req.on('close', end);
    res.on('close', end);
    res.on('error', end);
    res.on('drain', flush);

    const added = await Promise.race([
      registry.addViewer(id, viewerId, frame => {
        pending = frame;
        flush();
      }),
      interrupted,
    ]);
    if (added === 'gone' || !added.ok) {
      detach();
      return added === 'gone' || res.destroyed ? 'gone' : added;
    }
    ready = true;
    res.writeHead(200, { ...HEADERS, 'content-type': encoding.type, 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no', vary: 'accept' });
    res.flushHeaders();
    sendSession();
    pending ??= registry.frame(id);
    flush();
    return { ok: true };
  }
}
