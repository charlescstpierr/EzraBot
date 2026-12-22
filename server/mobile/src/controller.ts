import { z } from "zod";
import { MemoryCommandSchema } from "./generated/memory-protocol";
import {
  CommandSchema,
  DeviceSessionSchema,
  BrowserSessionSchema,
  MobileReplySchema,
  MobileSnapshotSchema,
  PairClaimSchema,
  PairGrantSchema,
  PairStatusSchema,
  phoneRefusal,
  type Command,
  type BrowserSession,
  type MobileEngine,
  type MobileSnapshot,
  type PairGrant,
} from "./generated/mobile-protocol";
import type { EngineKind } from "./generated/protocol";
import type { ProfilePhoto } from "./profile";

export type Connection =
  | { kind: "unpaired" }
  | { kind: "pairing"; confirmCode: string }
  | { kind: "online" }
  | { kind: "offline"; message: string }
  | { kind: "revoked"; message: string };
const DraftSchema = z.object({
  text: z.string(),
  mentions: z.array(
    z.object({ botId: z.string(), start: z.number(), end: z.number() }),
  ),
});
export type Draft = z.infer<typeof DraftSchema>;
const PendingSchema = z.object({
  bytes: z.string(),
  command: CommandSchema,
  state: z.enum(["queued", "unknown", "refused"]),
  message: z.string().optional(),
});
export type Pending = z.infer<typeof PendingSchema>;
const KnownCommand = z.discriminatedUnion("type", [...CommandSchema.options, ...MemoryCommandSchema.options]);
const contractTypes = new Set<string>(KnownCommand.options.map((option) => option.shape.type.value));
const StoredCommandSchema = KnownCommand.or(z.looseObject({
  type: z.string().min(1).refine((type) => !contractTypes.has(type)),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
}));
const StoredQueueSchema = PendingSchema.extend({ command: StoredCommandSchema })
  .refine(({ bytes, command }) => {
    const decoded = StoredCommandSchema.safeParse(readJson(bytes));
    return decoded.success && JSON.stringify(decoded.data) === JSON.stringify(command);
  }, "Commande locale corrompue.")
  .array()
  .default([]);
const CachedSnapshotSchema = MobileSnapshotSchema.extend({
  apiEngine: MobileSnapshotSchema.shape.engine
    .refine((engine) => engine.state === "ready" && engine.account === "api")
    .optional()
    .catch(undefined),
}).transform(({ apiEngine, ...snapshot }) =>
  apiEngine ? { ...snapshot, engine: apiEngine } : snapshot,
);
const CachedBot = MobileSnapshotSchema.shape.bots.element;
const CacheWithUnreadableEngine = MobileSnapshotSchema.extend({
  engine: z.unknown(),
  bots: CachedBot.extend({ engine: CachedBot.shape.engine.catch(undefined) }).array(),
}).transform((snapshot): MobileSnapshot => ({
  ...snapshot,
  engine: { state: "unavailable", message: "Reconnectez-vous au PC pour actualiser les modèles." },
}));
const LocalSchema = z.object({
  drafts: z.record(z.string(), DraftSchema),
  selected: z.string(),
  queue: z.array(PendingSchema),
  snapshot: CachedSnapshotSchema.or(CacheWithUnreadableEngine).nullable(),
  lastSeen: z.number().nullable(),
});
type Local = z.infer<typeof LocalSchema>;
type HeldUntilSpaceView = Pick<Local, "drafts" | "queue">;
const SecretSchema = z.object({
  session: z.union([DeviceSessionSchema, BrowserSessionSchema]),
  claim: PairClaimSchema.nullable(),
});
export type Secret = z.infer<typeof SecretSchema>;
export type Session = Secret['session'];
type PairingScope = Pick<Session, "spaceId" | "deviceId">;
export const PendingEraseSchema = z.strictObject({
  erase: BrowserSessionSchema.pick({ spaceId: true, deviceId: true }),
});
type Stored =
  | { kind: "identity"; secret: Secret }
  | { kind: "erase"; owner: PairingScope }
  | { kind: "invalid"; owner: PairingScope | null };
export type Erasure = { owner: PairingScope | null; instructionOnDisk: boolean };
type TabLocks = {
  request<T>(name: string, options: { ifAvailable?: boolean }, run: (lock: unknown) => Promise<T>): Promise<T>;
};
export type Storage = {
  /** Web Locks of the browser, `null` when it has none. Absent when a single process owns the data. */
  locks?: TabLocks | null;
  readSecret(mode?: "local"): Promise<string | null>;
  writeSecret(value: string | null, owner?: PairingScope | null): Promise<void>;
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
};
export type Transport = (
  session: Session,
  path: string,
  body?: string,
  signal?: AbortSignal,
) => Promise<unknown>;
/** Loads the profile photo as a `data:` URL, or `null` when the PC has none. */
export type PhotoLoader = (
  session: Session,
  photo: ProfilePhoto,
  signal: AbortSignal,
) => Promise<string | null>;
export class RemoteError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export function safeBase(raw: string, allowDevWeb = false): string {
  const url = new URL(raw);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw Error("Adresse PC invalide.");
  if (
    url.protocol !== "https:" &&
    !(
      allowDevWeb &&
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    )
  )
    throw Error("Une adresse HTTPS est obligatoire sur téléphone.");
  return url.toString().replace(/\/$/, "");
}
export function parseGrant(raw: string, allowDevWeb = false): PairGrant {
  const decoded = raw.trim().startsWith("{")
    ? raw
    : new URL(raw).searchParams.get("grant");
  if (!decoded)
    throw Error("Collez le JSON du QR ou une URI avec ?grant=JSON.");
  const grant = PairGrantSchema.parse(JSON.parse(decoded));
  if (
    !Number.isFinite(Date.parse(grant.expiresAt)) ||
    Date.parse(grant.expiresAt) <= Date.now()
  )
    throw Error("Association expirée. Recréez le QR sur le PC.");
  return { ...grant, url: safeBase(grant.url, allowDevWeb) };
}
const blank = (): Local => ({
  drafts: {},
  selected: "",
  queue: [],
  snapshot: null,
  lastSeen: null,
});
const UNREADABLE = "Accès aux données locales impossible. Relancez l’application.";
const INVALID = "Données locales invalides. Associez à nouveau.";
const ERASED = "Déconnexion terminée. Associez à nouveau cet appareil.";
const SIGNING_OUT = "Déconnexion en cours. Réessaie ensuite.";
const REQUESTING = "Demande d’accès en cours. Réessaie ensuite.";
const UNREACHABLE = "PC injoignable. Vérifie le réseau, puis réessaie.";
const NO_LOCKS = "Ce navigateur ne peut pas protéger tes envois entre plusieurs onglets. Mets-le à jour, puis réessaie.";
const LOCK_REFUSED = "Le navigateur refuse de protéger les données entre plusieurs onglets. Recharge la page, puis réessaie.";
const DRAFT_ELSEWHERE = "Un autre onglet garde un brouillon. Envoie-le ou efface-le avant d’approuver.";
const LEFT = "Cet appareil n’est plus associé. Associez-le à nouveau.";
const CACHE_ERASE_MARKER = "mino:effacement-a-terminer";

async function requestLock<T>(
  locks: TabLocks,
  name: string,
  options: { ifAvailable?: boolean },
  run: (lock: unknown) => Promise<T>,
): Promise<T> {
  let answered = false;
  try {
    return await locks.request(name, options, (lock) => {
      answered = true;
      return run(lock);
    });
  } catch (error) {
    throw answered ? error : new LockRefused(LOCK_REFUSED, { cause: error });
  }
}

export function withTabLock<T>({ locks }: Pick<Storage, "locks">, run: () => Promise<T>): Promise<T> {
  return locks ? requestLock(locks, "mino:local", {}, run) : run();
}

export async function erasePairing(
  cache: Pick<Storage, "write" | "remove">,
  erasure: Erasure,
  writeIdentity: (raw: string | null, owner: PairingScope | null) => Promise<void>,
) {
  const { owner } = erasure;
  if (owner) {
    const old = scope(owner);
    if (!erasure.instructionOnDisk) {
      try {
        await writeIdentity(JSON.stringify({ erase: { spaceId: owner.spaceId, deviceId: owner.deviceId } }), owner);
        erasure.instructionOnDisk = true;
      } catch {
        try {
          await writeIdentity(null, owner);
        } catch (error) {
          await cache.write(old, CACHE_ERASE_MARKER).catch(() => {});
          throw error;
        }
      }
    }
    await removePairingData(cache, owner);
  }
  await writeIdentity(null, owner);
}

export async function removePairingData(cache: Pick<Storage, "remove">, owner: PairingScope) {
  const old = scope(owner);
  await cache.remove(draftsOf(old));
  await cache.remove(old);
}

export const scope = (s: PairingScope) => `mino:${s.spaceId}:${s.deviceId}`;
const draftsOf = (key: string) => `${key}:drafts`;
export const draftsScope = (s: Session) => draftsOf(scope(s));
function targetsPurgedIds(command: Command, purged: MobileSnapshot["purged"]): boolean {
  const botIds = [
    "botId" in command && command.botId,
    "threadId" in command && command.threadId,
    "reviewerBotId" in command && command.reviewerBotId,
    "document" in command && command.document?.reviewerBotId,
    ...("mentions" in command ? (command.mentions ?? []).map((m) => m.botId) : []),
  ];
  return (
    botIds.some((id) => id && purged.botIds.includes(id)) ||
    ("workId" in command && purged.workIds.includes(command.workId))
  );
}
function targetsPurged(command: Command, snapshot: MobileSnapshot): boolean {
  if (targetsPurgedIds(command, snapshot.purged)) return true;
  const { bots, tasks, works, routines, events } = snapshot;
  const missing = (id: string | undefined, rows: readonly { id: string }[] | undefined) =>
    id !== undefined && rows !== undefined && !rows.some((row) => row.id === id);
  if ("taskId" in command) return missing(command.taskId, tasks);
  if ("proposalId" in command) return missing(command.proposalId, [...works, ...tasks].flatMap((owner): { id: string }[] => owner.proposals));
  if ("routineId" in command) return missing(command.routineId, routines);
  if ("subscriptionId" in command && events) {
    const subscription = events.subscriptions.find((row) => row.id === command.subscriptionId);
    return !subscription || snapshot.purged.botIds.includes(subscription.botId);
  }
  if ("threadId" in command)
    return bots.every((bot) => bot.threads) && missing(command.threadId, bots.flatMap((bot) => bot.threads ?? []));
  return false;
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const idOf = (value: unknown) =>
  isRecord(value) && typeof value.id === "string" ? value.id : undefined;
/**
 * Returns a value deeply equal to `next` that reuses every equal part of `prev`, so memoized rows
 * skip rendering. Array items with an `id` are matched by id, other items by position.
 */
function share<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return prev as T;
  if (typeof next !== "object" || next === null) return next;
  if (Array.isArray(next)) {
    if (!Array.isArray(prev)) return next;
    let byId: Map<string | undefined, unknown> | undefined;
    let same = prev.length === next.length;
    const out = next.map((item, i) => {
      const id = idOf(item);
      let match = prev[i];
      if (id !== undefined && idOf(match) !== id)
        match = (byId ??= new Map(prev.map((old) => [idOf(old), old]))).get(id);
      const kept = share(match, item);
      if (kept !== prev[i]) same = false;
      return kept;
    });
    return (same ? prev : out) as T;
  }
  if (!isRecord(next) || !isRecord(prev)) return next;
  let count = 0;
  let out: Record<string, unknown> | undefined;
  for (const key in next) {
    count++;
    const kept = share(prev[key], next[key]);
    if (!out && (kept !== prev[key] || !(key in prev))) {
      out = {};
      for (const done in next) {
        if (done === key) break;
        out[done] = prev[done];
      }
    }
    if (out) out[key] = kept;
  }
  if (!out) {
    if (count === Object.keys(prev).length) return prev as T;
    out = {};
    for (const key in next) out[key] = prev[key];
  }
  return out as T;
}
function refreshEngineSettings(previous: MobileSnapshot, incoming: MobileSnapshot): MobileSnapshot {
  const engine = share(previous.engine, incoming.engine);
  const pins = new Map(incoming.bots.map((bot) => [bot.id, bot.engine]));
  const bots = previous.bots.map((bot) => {
    const pin = pins.get(bot.id);
    return pin === bot.engine ? bot : { ...bot, engine: pin };
  });
  if (engine === previous.engine && bots.every((bot, i) => bot === previous.bots[i])) return previous;
  return { ...previous, engine, bots };
}
const rowText = new WeakMap<object, string>();
/** Snapshot rows are never mutated, so the text of a row kept by share() can be reused. */
function rowsJson(rows: readonly Record<string, unknown>[]) {
  return `[${rows
    .map((row) => {
      let text = rowText.get(row);
      if (text === undefined) rowText.set(row, (text = JSON.stringify(row)));
      return text;
    })
    .join(",")}]`;
}
function objectJson(
  value: Record<string, unknown>,
  json: (key: string, item: unknown) => string | undefined,
) {
  const fields: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    const text = json(key, item);
    if (text !== undefined) fields.push(`${JSON.stringify(key)}:${text}`);
  }
  return `{${fields.join(",")}}`;
}
function forStorage(local: Local) {
  const snapshot = local.snapshot;
  if (snapshot?.engine.state !== "ready" || snapshot.engine.account !== "api") return local;
  return {
    ...local,
    snapshot: {
      ...snapshot,
      apiEngine: snapshot.engine,
      engine: { state: "unavailable" as const, message: "Mettez à jour l’application pour utiliser ce moteur." },
    },
  };
}

/** The same text as `JSON.stringify(stored)`. */
function storedJson(stored: Local) {
  return objectJson(stored, (key, item) =>
    key === "snapshot" && isRecord(item)
      ? objectJson(item, (_, field) =>
          Array.isArray(field) && field.every(isRecord)
            ? rowsJson(field)
            : JSON.stringify(field),
        )
      : JSON.stringify(item),
  );
}
function readJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
function draftsRecord(raw: string | null) {
  const record = raw === null ? undefined : readJson(raw);
  return isRecord(record) ? record : undefined;
}
function restoreDrafts(mainCacheDrafts: unknown, draftsRecord: Record<string, unknown> | undefined) {
  const fallback = isRecord(mainCacheDrafts) ? mainCacheDrafts : {};
  const ids = Object.keys(draftsRecord ?? fallback);
  return Object.fromEntries(
    ids.flatMap((id) => {
      const draft = DraftSchema.safeParse(draftsRecord?.[id]).data ?? DraftSchema.safeParse(fallback[id]).data;
      return draft ? [[id, draft]] : [];
    }),
  );
}
function restoreQueue(stored: z.infer<typeof StoredQueueSchema>): Pending[] | null {
  const copies = new Map<string, (typeof stored)[number]>();
  for (const p of stored) {
    const kept = copies.get(p.command.requestId);
    if (kept && kept.bytes !== p.bytes) return null;
    if (!kept || (p.state === "refused" && kept.state !== "refused")) {
      copies.set(p.command.requestId, p);
    } else if (p.state === "refused" && p.message) {
      if (!kept.message) kept.message = p.message;
      else if (kept.message !== p.message) kept.message = "Le PC a refusé la commande. Les motifs enregistrés diffèrent.";
    }
  }
  return [...copies.values()].flatMap((p) => {
    const command = CommandSchema.safeParse(p.command).data;
    if (!command || phoneRefusal(command) !== null) return [];
    return [{ ...p, command }];
  });
}
type Restored =
  | { kind: "reset"; message: string }
  | { kind: "ready"; local: Local; dropDrafts: boolean; purgedOnDisk: string[] }
  | { kind: "held"; held: HeldUntilSpaceView; dropDrafts: boolean };
function restoreLocal(spaceId: string, cached: string | null, typed: string | null): Restored {
  if (cached === CACHE_ERASE_MARKER) return { kind: "reset", message: ERASED };
  const main = cached === null ? blank() : readJson(cached);
  const typedDrafts = draftsRecord(typed);
  const dropDrafts = typed !== null && !typedDrafts;
  const unverified = (): Restored => ({
    kind: "held",
    held: { drafts: restoreDrafts(undefined, typedDrafts), queue: [] },
    dropDrafts,
  });
  if (!isRecord(main)) return unverified();
  const { snapshot } = main;
  const view = isRecord(snapshot) ? snapshot : undefined;
  const space = snapshot === null ? spaceId : view?.spaceId;
  if (typeof space === "string" && space !== spaceId) return { kind: "reset", message: INVALID };
  const stored = StoredQueueSchema.safeParse(main.queue);
  const queue = stored.success ? restoreQueue(stored.data) : null;
  if (!queue) return { kind: "reset", message: INVALID };
  if (space !== spaceId) return unverified();
  const local: Local = {
    drafts: restoreDrafts(main.drafts, typedDrafts),
    selected: LocalSchema.shape.selected.catch("").parse(main.selected),
    queue,
    snapshot: LocalSchema.shape.snapshot.catch(null).parse(snapshot),
    lastSeen: LocalSchema.shape.lastSeen.catch(null).parse(main.lastSeen),
  };
  const purged = view ? MobileSnapshotSchema.shape.purged.safeParse(view.purged).data : { botIds: [], workIds: [] };
  if (!purged) return { kind: "held", held: { drafts: local.drafts, queue: local.queue }, dropDrafts };
  for (const id of purged.botIds) delete local.drafts[id];
  local.queue = queue.filter((p) => !targetsPurgedIds(p.command, purged));
  const purgedOnDisk = purged.botIds.filter((id) => typedDrafts && id in typedDrafts);
  return { kind: "ready", local, dropDrafts, purgedOnDisk };
}
export class InterruptedErase extends Error {}
class HeldBySignOut extends Error {}
class CacheAccessError extends Error {}
class LockRefused extends CacheAccessError {}
function cacheFailure(cause: unknown): never {
  throw new CacheAccessError(UNREADABLE, { cause });
}
type LiveSecret = Secret & { claimReceived?: true };
type BootFailure =
  | { kind: "secret"; transient: boolean; localOnly: boolean }
  | { kind: "cache"; owner: PairingScope; localOnly: boolean };
type RefreshFlight = {
  secret: LiveSecret;
  controller: AbortController;
  poll: AbortController | null;
  promise: Promise<void>;
};
export class Controller {
  newMessageIds = new Set<string>();
  connection: Connection = { kind: "unpaired" };
  local = blank();
  private held: HeldUntilSpaceView | null = null;
  private unsavedView = false;
  private secret: LiveSecret | null = null;
  private bootFailure: BootFailure | null = null;
  private wipe: (Erasure & { message: string }) | null = null;
  private savedDrafts = new WeakSet<Draft>();
  private seenCache: string | null = null;
  private unsavedDecisions = new Map<string, Pending | null>();
  private approvalsQueuedBeforeStart = new Set<string>();
  private listeners = new Set<() => void>();
  private writer: Promise<unknown> = Promise.resolve();
  private refreshFlight: RefreshFlight | null = null;
  private browserTask: { kind: "claim" | "logout"; done: Promise<void> } | null = null;
  /** Memory only: the bytes never reach the local cache. */
  private photo: { sha256: string; url: string | null; abort: AbortController } | null = null;
  constructor(
    private storage: Storage,
    private transport: Transport,
    private allowDevWeb = false,
    private loadPhoto?: PhotoLoader,
  ) {}
  /** The profile photo of the current snapshot, once loaded. */
  get profilePhoto(): string | null {
    return this.photo?.url ?? null;
  }
  private dropPhoto() {
    this.photo?.abort.abort();
    this.photo = null;
  }
  private syncPhoto() {
    const wanted = this.local.snapshot?.profile?.photo ?? null;
    if (this.photo && this.photo.sha256 === wanted?.sha256) return;
    this.dropPhoto();
    if (!wanted || !this.secret || !this.loadPhoto || this.browserTask?.kind === "logout") return;
    const entry = { sha256: wanted.sha256, url: null as string | null, abort: new AbortController() };
    this.photo = entry;
    this.loadPhoto(this.secret.session, wanted, entry.abort.signal).then(
      (url) => {
        if (this.photo !== entry) return;
        if (url === null) this.photo = null;
        else {
          entry.url = url;
          this.emit();
        }
      },
      () => {
        if (this.photo === entry) this.photo = null;
      },
    );
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private emit() {
    for (const fn of this.listeners) fn();
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writer.then(fn, fn);
    this.writer = next.catch(() => {});
    return next;
  }
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return this.serial(() => withTabLock(this.storage, fn));
  }
  private shared<T>(fn: () => Promise<T>): Promise<T> {
    return this.locked(async () => {
      if (this.storage.locks !== undefined) await this.adoptStored();
      return fn();
    });
  }
  private async adoptStored() {
    if (!this.secret) return;
    const { session } = this.secret;
    const raw = await this.storage.readSecret("local").catch(cacheFailure);
    const stored = raw ? this.parseStored(raw) : null;
    if (stored?.kind === "erase") return this.resetStored(stored);
    if (stored?.kind !== "identity" || scope(stored.secret.session) !== scope(session)) {
      this.clear();
      this.connection = { kind: "revoked", message: LEFT };
      this.emit();
      return;
    }
    const cached = await this.storage.read(scope(session)).catch(cacheFailure);
    if (cached === this.seenCache) return;
    const restored = restoreLocal(session.spaceId, cached, null);
    if (restored.kind === "reset") return this.reset(restored.message);
    if (restored.kind === "held" && !this.held) {
      this.held = { drafts: {}, queue: [] };
      this.local = { ...this.local, queue: [] };
      this.unsavedView = true;
      this.refreshFlight?.poll?.abort();
    }
    const disk = restored.kind === "ready" ? restored.local : { ...blank(), queue: restored.held.queue };
    const queue = disk.queue.flatMap((p): Pending | Pending[] => {
      const { requestId } = p.command;
      if (p.state !== "queued") this.approvalsQueuedBeforeStart.delete(requestId);
      const decision = this.unsavedDecisions.get(requestId);
      if (decision !== undefined) return decision ?? [];
      return this.approvalsQueuedBeforeStart.has(requestId) ? { ...p, state: "unknown" } : p;
    });
    if (this.held && !disk.snapshot) {
      this.held = { ...this.held, queue };
      this.seenCache = cached;
      this.emit();
      return;
    }
    await this.releaseHeld(session);
    const { snapshot: previous, lastSeen } = this.local;
    const newer = disk.snapshot && disk.snapshot.rev > (previous?.rev ?? -1) ? disk.snapshot : null;
    const snapshot = newer ? share(previous, newer) : previous;
    const drafts = { ...this.local.drafts };
    for (const id of newer?.purged.botIds ?? []) delete drafts[id];
    this.local = {
      ...this.local,
      snapshot,
      drafts,
      queue: snapshot ? queue.filter((p) => !targetsPurgedIds(p.command, snapshot.purged)) : queue,
      lastSeen: newer ? disk.lastSeen : lastSeen,
    };
    this.seenCache = cached;
    this.emit();
  }
  private async releaseHeld(session: Session) {
    if (!this.held) return;
    const latest = draftsRecord(await this.storage.read(draftsScope(session)).catch(cacheFailure));
    const drafts = restoreDrafts({ ...this.held.drafts, ...this.local.drafts }, latest);
    for (const [id, draft] of Object.entries(this.local.drafts))
      if (!this.savedDrafts.has(draft)) drafts[id] = draft;
    const purged = this.local.snapshot?.purged;
    for (const id of purged?.botIds ?? []) delete drafts[id];
    this.local = {
      ...this.local,
      drafts,
      queue: [...this.held.queue, ...this.local.queue].filter((p) => !purged || !targetsPurgedIds(p.command, purged)),
    };
    this.held = null;
  }
  private pending(requestId: string) {
    return this.local.queue.find((p) => p.command.requestId === requestId);
  }
  private decide(requestId: string, decision: Pending | null) {
    this.unsavedDecisions.set(requestId, decision);
    this.local.queue = this.local.queue.flatMap((p) => p.command.requestId === requestId ? decision ?? [] : p);
  }
  private async save() {
    if (this.held) throw Error("Reconnectez-vous au PC pour vérifier les données locales.");
    if (!this.secret) return;
    const queue = this.local.queue.map((p): Pending =>
      p.state === "unknown" && this.approvalsQueuedBeforeStart.has(p.command.requestId) ? { ...p, state: "queued" } : p);
    const text = storedJson(forStorage({ ...this.local, queue }));
    await this.storage.write(scope(this.secret.session), text).catch(cacheFailure);
    this.seenCache = text;
    this.unsavedDecisions.clear();
  }
  private async saveDrafts(changedBotIds: readonly string[]) {
    if (!this.secret || !changedBotIds.length) return;
    const key = draftsScope(this.secret.session);
    const base = draftsRecord(await this.storage.read(key));
    const merged: Record<string, unknown> = base
      ? { ...base }
      : { ...this.held?.drafts, ...this.local.drafts };
    let dirty = !base;
    const written: Draft[] = [];
    for (const id of changedBotIds) {
      const next = this.local.drafts[id];
      if (next === undefined) {
        if (id in merged) {
          delete merged[id];
          dirty = true;
        }
      } else {
        merged[id] = next;
        written.push(next);
        dirty = true;
      }
    }
    if (dirty) await this.storage.write(key, JSON.stringify(merged));
    for (const draft of written) this.savedDrafts.add(draft);
  }
  private pairingToErase(): PairingScope | null {
    if (this.secret) return this.secret.session;
    if (this.bootFailure?.kind === "cache") return this.bootFailure.owner;
    return this.wipe?.owner ?? null;
  }
  private clear() {
    this.refreshFlight?.controller.abort();
    this.dropPhoto();
    this.secret = null;
    this.newMessageIds = new Set();
    this.local = blank();
    this.held = null;
    this.seenCache = null;
    this.unsavedDecisions.clear();
    this.approvalsQueuedBeforeStart.clear();
    this.unsavedView = false;
    this.bootFailure = null;
  }
  private async reset(message: string, old = this.pairingToErase(), instructionOnDisk = false) {
    this.clear();
    this.wipe = { owner: old, instructionOnDisk, message };
    this.connection = { kind: "revoked", message: "Effacement en cours." };
    this.emit();
    try {
      await this.finishWipe();
    } catch (error) {
      this.connection = { kind: "revoked", message: UNREADABLE };
      this.emit();
      throw error;
    }
  }
  private async finishWipe() {
    const wipe = this.wipe;
    if (!wipe) return;
    try {
      await erasePairing(this.storage, wipe, (raw, owner) => this.storage.writeSecret(raw, owner));
    } catch {
      throw Error(UNREADABLE);
    }
    this.wipe = null;
    if (this.connection.kind === "revoked" && this.connection.message !== wipe.message) {
      this.connection = { kind: "revoked", message: wipe.message };
      this.emit();
    }
  }
  private async resetAfterRevocation(message: string) {
    try {
      await this.reset(message);
    } catch {
      this.connection = { kind: "revoked", message: `${message} L’effacement des données locales a été interrompu. Relancez l’application.` };
      this.emit();
    }
  }
  private refuseUnreadableSecret() {
    if (this.bootFailure?.kind === "secret") throw Error(UNREADABLE);
  }
  private async fail(error: unknown) {
    if (error instanceof RemoteError && this.secret?.claim && error.status >= 400 && error.status < 500 && error.status !== 429) {
      await this.resetAfterRevocation(error.message); return;
    }
    if (
      error instanceof RemoteError &&
      (error.status === 401 || error.code === "space_mismatch")
    ) {
      await this.resetAfterRevocation(
        error.code === "space_mismatch"
          ? "Base PC différente. Associez à nouveau cet appareil."
          : "Association révoquée ou expirée.",
      );
      return;
    }
    this.connection = {
      kind: "offline",
      message: error instanceof RemoteError || error instanceof CacheAccessError ? error.message : "PC injoignable. Les données affichées sont anciennes.",
    };
    this.emit();
  }
  boot() {
    return this.serial(async () => { await this.load(); });
  }
  recover(purpose: "cleanup" | "access" = "cleanup") {
    return this.serial(async () => {
      if (purpose === "cleanup") {
        if (this.bootFailure || this.wipe) await this.load(this.bootFailure?.localOnly ? "local" : undefined);
        return;
      }
      if (!this.bootFailure && !this.wipe && this.connection.kind !== "revoked") return;
      await withTabLock(this.storage, () => this.finishWipe());
      if (this.bootFailure?.localOnly) {
        const prior = await this.readStored("local");
        if (prior && prior.kind !== "identity") await withTabLock(this.storage, () => this.resetStored(prior));
      }
      let result = await this.load();
      if (result === "identityErased") result = await this.load();
      if (result === "cacheErased") result = await this.load();
      if (result !== "loaded" && result !== "unpaired") throw Error(INVALID);
    });
  }
  private async readStored(
    mode?: "local",
    read = () => mode ? withTabLock(this.storage, () => this.storage.readSecret(mode)) : this.storage.readSecret(),
  ): Promise<Stored | null> {
    let raw: string | null;
    try {
      raw = await read();
    } catch (error) {
      if (error instanceof LockRefused) throw error;
      const remote = error instanceof RemoteError;
      this.bootFailure = {
        kind: "secret",
        transient: remote && (error.status === 0 || error.status === 429 || error.status >= 500),
        localOnly: mode === "local" || error instanceof InterruptedErase,
      };
      if (error instanceof InterruptedErase) {
        this.connection = { kind: "revoked", message: UNREADABLE };
        this.emit();
        throw new InterruptedErase(UNREADABLE);
      }
      throw remote ? error : Error(UNREADABLE);
    }
    if (!raw) {
      if (this.connection.kind === "revoked" && this.connection.message === UNREADABLE) {
        this.connection = { kind: "revoked", message: ERASED };
        this.emit();
      } else if (this.connection.kind === "offline") {
        this.connection = { kind: "unpaired" };
        this.emit();
      }
      return null;
    }
    return this.parseStored(raw);
  }
  private parseStored(raw: string): Stored {
    const value = readJson(raw);
    const erase = PendingEraseSchema.safeParse(value);
    if (erase.success) return { kind: "erase", owner: erase.data.erase };
    const secret = SecretSchema.safeParse(value);
    if (!secret.success) return { kind: "invalid", owner: null };
    try {
      safeBase(secret.data.session.url, this.allowDevWeb);
    } catch {
      return { kind: "invalid", owner: secret.data.session };
    }
    return { kind: "identity", secret: secret.data };
  }
  private resetStored(stored: Exclude<Stored, { kind: "identity" }>) {
    return stored.kind === "erase" ? this.reset(ERASED, stored.owner, true) : this.reset(INVALID, stored.owner);
  }
  private async load(mode?: "local"): Promise<"unpaired" | "loaded" | "identityErased" | "cacheErased"> {
    const localOnly = this.wipe !== null || mode === "local";
    try {
      await withTabLock(this.storage, () => this.finishWipe());
      this.bootFailure = null;
      const stored = await this.readStored(localOnly ? "local" : undefined);
      if (!stored) return "unpaired";
      return await withTabLock(this.storage, async () => {
        const latest = this.storage.locks === undefined
          ? stored
          : await this.readStored("local", () => this.storage.readSecret("local"));
        return latest ? this.restore(latest, localOnly) : "unpaired";
      });
    } catch (error) {
      if (error instanceof LockRefused) this.bootFailure = { kind: "secret", transient: true, localOnly };
      throw error;
    }
  }
  private uncertainAtStart(queue: Pending[]) {
    return queue.map((p): Pending => {
      if (p.state !== "queued") return p;
      if (this.storage.locks && p.command.type === "publication.approve") this.approvalsQueuedBeforeStart.add(p.command.requestId);
      return { ...p, state: "unknown" };
    });
  }
  private async restore(stored: Stored, localOnly: boolean): Promise<"loaded" | "identityErased" | "cacheErased"> {
    if (stored.kind !== "identity") {
      await this.resetStored(stored);
      return "identityErased";
    }
    this.secret = stored.secret;
    this.approvalsQueuedBeforeStart.clear();
    const { session } = this.secret;
    let restored: Restored;
    try {
      this.seenCache = await this.storage.read(scope(session));
      restored = restoreLocal(session.spaceId, this.seenCache, await this.storage.read(draftsScope(session)));
      if (restored.kind !== "reset") {
        const kept = restored.kind === "ready" ? restored.local : restored.held;
        kept.queue = this.uncertainAtStart(kept.queue);
        this.local = restored.kind === "ready" ? restored.local : blank();
        this.held = restored.kind === "held" ? restored.held : null;
        if (restored.dropDrafts) await this.storage.remove(draftsScope(session));
        if (restored.kind === "ready") await this.saveDrafts(restored.purgedOnDisk);
      }
    } catch {
      this.bootFailure = { kind: "cache", owner: session, localOnly };
      this.secret = null;
      this.local = blank();
      this.held = null;
      throw Error(UNREADABLE);
    }
    if (restored.kind === "reset") {
      await this.reset(restored.message);
      return "cacheErased";
    }
    this.connection = this.secret.claim || 'kind' in session
      ? { kind: "pairing", confirmCode: "" }
      : { kind: "offline", message: "Connexion au PC…" };
    this.emit();
    return "loaded";
  }
  private async startPairing(secret: Secret) {
    await this.storage.writeSecret(JSON.stringify(secret)).catch(cacheFailure);
    this.secret = secret;
    this.connection = { kind: "pairing", confirmCode: "" };
    this.emit();
  }
  async pair(
    grant: PairGrant,
    device: { deviceId: string; deviceName: string; deviceToken: string },
  ) {
    return this.locked(async () => {
      this.refuseUnreadableSecret();
      await this.finishWipe();
      if (this.secret || this.bootFailure) await this.reset("Nouvelle association.");
      const claim = PairClaimSchema.parse({
        pairingId: grant.pairingId,
        secret: grant.secret,
        ...device,
      });
      await this.startPairing({
        session: {
          url: grant.url,
          spaceId: grant.spaceId,
          deviceId: device.deviceId,
          token: device.deviceToken,
        },
        claim,
      });
    });
  }
  async connectBrowser(session: BrowserSession) {
    return this.locked(async () => {
      if (this.browserTask?.kind === "logout") throw Error(SIGNING_OUT);
      if (this.bootFailure || this.wipe) throw Error(UNREADABLE);
      const parsed = BrowserSessionSchema.parse(session);
      safeBase(parsed.url);
      if (this.secret && scope(this.secret.session) !== scope(parsed))
        throw Error('Déconnecte cet appareil avant de changer de connexion.');
      this.refreshFlight?.controller.abort();
      await this.startPairing({ session: parsed, claim: null });
    });
  }
  pause() {
    this.refreshFlight?.controller.abort();
    if (this.photo && this.photo.url === null) this.dropPhoto();
    if (this.connection.kind === "online") {
      this.connection = {
        kind: "offline",
        message: "Dernière observation avant la mise en arrière-plan.",
      };
      this.emit();
    }
  }
  private exclusive(kind: "claim" | "logout", run: () => Promise<void>) {
    if (this.browserTask?.kind === kind) return this.browserTask.done;
    if (this.browserTask) return Promise.reject(Error(kind === "claim" ? SIGNING_OUT : REQUESTING));
    const done: Promise<void> = run().finally(() => {
      if (this.browserTask?.done === done) this.browserTask = null;
    });
    this.browserTask = { kind, done };
    return done;
  }
  requestBrowserAccess(claim: () => Promise<BrowserSession>) {
    return this.exclusive("claim", async () => {
      await this.recover("access");
      if (this.connection.kind !== "pairing" && this.connection.kind !== "online")
        await this.connectBrowser(await claim());
    });
  }
  disconnectBrowser(logout: () => Promise<void>) {
    return this.exclusive("logout", async () => {
      const reloadIfLogoutFails = await this.serial(async () => {
        await withTabLock(this.storage, () => this.finishWipe());
        if (this.bootFailure?.kind !== "secret") return false;
        const stored = await this.readStored(this.bootFailure.localOnly ? "local" : undefined);
        this.bootFailure = stored?.kind === "identity" ? { kind: "cache", owner: stored.secret.session, localOnly: false } : null;
        if (stored && stored.kind !== "identity") await withTabLock(this.storage, () => this.resetStored(stored));
        return stored?.kind === "identity";
      });
      try {
        await logout();
      } catch (error) {
        if (reloadIfLogoutFails) await this.serial(() => this.load()).catch(() => {});
        throw error instanceof RemoteError ? error : Error(UNREACHABLE);
      }
      await this.forget("Cet appareil est déconnecté.");
    });
  }
  async forget(message = "Appareil déconnecté. Révoquez aussi cet appareil sur le PC.") {
    return this.locked(() => {
      this.refuseUnreadableSecret();
      if (this.wipe) return this.finishWipe();
      return this.reset(message);
    });
  }
  setDraft(botId: string, draft: Draft) {
    this.local = {
      ...this.local,
      drafts: { ...this.local.drafts, [botId]: draft },
    };
    this.emit();
    return this.shared(() => this.saveDrafts([botId]));
  }
  select(botId: string) {
    this.local = { ...this.local, selected: botId };
    this.emit();
    return this.shared(() => this.save());
  }
  private get unsaved() {
    return this.unsavedView || this.unsavedDecisions.size > 0;
  }
  private async persistView(snapshot: MobileSnapshot) {
    this.unsavedView = true;
    const writes = await Promise.allSettled([this.save(), this.saveDrafts(snapshot.purged.botIds)]);
    for (const write of writes) if (write.status === "rejected") throw new CacheAccessError(UNREADABLE, { cause: write.reason });
    this.unsavedView = false;
  }
  private async apply(snapshot: MobileSnapshot) {
    const secret = this.secret;
    if (!secret || snapshot.spaceId !== secret.session.spaceId)
      throw new RemoteError(409, "space_mismatch", "Base différente");
    await this.releaseHeld(secret.session);
    const previous = this.local.snapshot;
    if (previous && snapshot.rev < previous.rev) {
      this.syncPhoto();
      return;
    }
    const queue = this.local.queue.filter((p) => !targetsPurged(p.command, snapshot));
    if (previous && snapshot.rev === previous.rev) {
      const next = refreshEngineSettings(previous, snapshot);
      if (next !== previous || queue.length !== this.local.queue.length || this.unsaved) {
        this.local = { ...this.local, snapshot: next, queue };
        await this.persistView(snapshot);
      }
      this.syncPhoto();
      return;
    }
    const known = new Set(previous?.messages.map((m) => m.id));
    this.newMessageIds = new Set(
      previous
        ? snapshot.messages.filter((m) => !known.has(m.id)).map((m) => m.id)
        : [],
    );
    const drafts = { ...this.local.drafts };
    for (const id of snapshot.purged.botIds) delete drafts[id];
    this.local = {
      ...this.local,
      snapshot: previous ? share(previous, snapshot) : snapshot,
      drafts,
      queue,
      lastSeen: Date.now(),
      selected: snapshot.bots.some((b) => b.id === this.local.selected)
        ? this.local.selected
        : (snapshot.bots[0]?.id ?? ""),
    };
    this.syncPhoto();
    await this.persistView(snapshot);
  }
  private current(flight: RefreshFlight) {
    return this.secret === flight.secret && !flight.controller.signal.aborted;
  }
  private request(
    flight: RefreshFlight,
    path: string,
    body?: string,
    signal = flight.controller.signal,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(new Error("Requête annulée."));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        signal.removeEventListener("abort", abort);
        abort();
        return;
      }
      Promise.resolve()
        .then(() => {
          if (signal.aborted) throw new Error("Requête annulée.");
          if (this.browserTask?.kind === "logout") throw new HeldBySignOut(SIGNING_OUT);
          return this.transport(flight.secret.session, path, body, signal);
        })
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    });
  }
  async refresh(signal?: AbortSignal) {
    const flight = await this.serial(async () => {
      if (this.browserTask?.kind === "logout" || signal?.aborted) return null;
      if (this.bootFailure?.kind === "secret" && this.bootFailure.transient) {
        try {
          await this.load();
        } catch (error) {
          this.connection = this.wipe || error instanceof InterruptedErase
            ? { kind: "revoked", message: UNREADABLE }
            : { kind: "offline", message: error instanceof Error ? error.message : UNREACHABLE };
          this.emit();
          return null;
        }
      }
      if (!this.secret) return null;
      if (this.refreshFlight && this.current(this.refreshFlight))
        return this.refreshFlight;
      const next: RefreshFlight = {
        secret: this.secret,
        controller: new AbortController(),
        poll: null,
        promise: Promise.resolve(),
      };
      const abort = () => next.controller.abort();
      signal?.addEventListener("abort", abort, { once: true });
      this.refreshFlight = next;
      next.promise = Promise.resolve()
        .then(() => this.runRefresh(next))
        .finally(() => {
          signal?.removeEventListener("abort", abort);
          if (this.refreshFlight === next) this.refreshFlight = null;
        });
      return next;
    });
    await flight?.promise;
  }
  private async runRefresh(flight: RefreshFlight) {
    const { secret } = flight;
    try {
      const pairing = await this.shared(async () =>
        this.current(flight) &&
        (secret.claim !== null || 'kind' in secret.session || this.connection.kind === "pairing"),
      );
      if (!this.current(flight)) return;
      if (secret.claim && !secret.claimReceived) {
        const status = PairStatusSchema.parse(
          await this.request(
            flight,
            "/m/pair/claim",
            JSON.stringify(secret.claim),
          ),
        );
        await this.serial(async () => {
          if (!this.current(flight)) return;
          if (
            status.deviceId !== secret.session.deviceId ||
            status.spaceId !== secret.session.spaceId
          )
            throw new RemoteError(409, "space_mismatch", "Association différente");
          secret.claimReceived = true;
          this.connection = { kind: "pairing", confirmCode: status.confirmCode };
          this.emit();
        });
      }
      if (pairing) {
        if (!this.current(flight)) return;
        const status = PairStatusSchema.parse(
          await this.request(flight, "/m/pair/status"),
        );
        const active = await this.locked(async () => {
          if (!this.current(flight)) return false;
          if (
            status.deviceId !== secret.session.deviceId ||
            status.spaceId !== secret.session.spaceId
          )
            throw new RemoteError(409, "space_mismatch", "Association différente");
          if (status.state === "revoked" || status.state === "expired") {
            await this.resetAfterRevocation("Association révoquée ou expirée.");
            return false;
          }
          if (status.state !== "active") {
            this.connection = { kind: "pairing", confirmCode: status.confirmCode };
            this.emit();
            return false;
          }
          if (secret.claim) {
            await this.storage.writeSecret(JSON.stringify({ session: secret.session, claim: null })).catch(cacheFailure);
            secret.claim = null;
          }
          return true;
        });
        if (!active) return;
      }
      while (this.current(flight)) {
        const poll = await this.shared(async () => {
          if (!this.current(flight)) return null;
          const controller = new AbortController();
          const abort = () => controller.abort();
          flight.controller.signal.addEventListener("abort", abort, { once: true });
          const waiting = this.local.queue.length === 0 && !this.unsaved;
          if (waiting) flight.poll = controller;
          return {
            controller,
            abort,
            waiting,
            path: waiting
              ? `/m/view?after=${this.local.snapshot?.rev ?? 0}`
              : "/m/view",
          };
        });
        if (!poll) return;
        try {
          const snapshot = MobileSnapshotSchema.parse(
            await this.request(flight, poll.path, undefined, poll.controller.signal),
          );
          await this.shared(async () => {
            if (!this.current(flight) || poll.controller.signal.aborted) return;
            await this.apply(snapshot);
            if (this.current(flight)) this.connection = { kind: "online" };
            this.emit();
          });
        } catch (error) {
          if (
            poll.waiting &&
            poll.controller.signal.aborted &&
            this.current(flight)
          )
            continue;
          throw error;
        } finally {
          flight.controller.signal.removeEventListener("abort", poll.abort);
          if (flight.poll === poll.controller) flight.poll = null;
        }
        if (poll.controller.signal.aborted && this.current(flight)) continue;
        await this.flushAlone(flight);
        return;
      }
    } catch (error) {
      const report = async (cause: unknown) => {
        if (!(cause instanceof HeldBySignOut) && this.current(flight)) await this.fail(cause);
      };
      await this.locked(() => report(error)).catch((refused: unknown) => this.serial(() => report(refused)));
    }
  }
  async pinnedCatalog(botId: string, engine: EngineKind, signal?: AbortSignal): Promise<MobileEngine> {
    const secret = this.secret;
    const current = () => {
      if (signal?.aborted) throw Error("Requête annulée.");
      if (!secret || this.secret !== secret) throw Error("L’association a changé.");
      if (this.local.snapshot?.bots.find((bot) => bot.id === botId)?.engine !== engine)
        throw Error("Le moteur de ce Bot a changé. Rouvrez ses réglages.");
      return secret;
    };
    if (this.browserTask?.kind === "logout") throw Error(SIGNING_OUT);
    const url = `/m/catalog/pinned?botId=${encodeURIComponent(botId)}&engine=${engine}`;
    const reply = await this.transport(current().session, url, undefined, signal);
    current();
    return MobileSnapshotSchema.shape.engine.parse(reply);
  }
  private async hasStoredDraft(session: Session) {
    if (!this.storage.locks) return false;
    const stored = draftsRecord(await this.storage.read(draftsScope(session)).catch(cacheFailure));
    return Object.values(restoreDrafts(undefined, stored)).some((draft) => draft.text.trim());
  }
  enqueue(command: Command, sentDraft?: Draft) {
    return this.shared(async () => {
      if (!this.secret || this.secret.claim || this.connection.kind === 'pairing')
        throw Error("Associez cet appareil avant l’envoi.");
      if (this.storage.locks === null) throw Error(NO_LOCKS);
      CommandSchema.parse(command);
      const refused = phoneRefusal(command);
      if (refused !== null) throw Error(refused);
      if (this.local.snapshot && targetsPurged(command, this.local.snapshot))
        throw Error("Cette commande vise des données effacées.");
      if (this.pending(command.requestId))
        throw Error("Identifiant déjà en attente.");
      const draftOnDisk = command.type === "publication.approve" && await this.hasStoredDraft(this.secret.session);
      if (
        command.type === "publication.approve" &&
        (this.connection.kind !== "online" ||
          this.local.queue.length ||
          Object.values(this.local.drafts).some((d) => d.text.trim()))
      )
        throw Error(
          "Approbation disponible en ligne, sans brouillon ni envoi en attente.",
        );
      if (draftOnDisk) throw Error(DRAFT_ELSEWHERE);
      const previousDraft =
        sentDraft && "botId" in command
          ? this.local.drafts[command.botId]
          : undefined;
      const clearedDraft: Draft = { text: "", mentions: [] };
      this.local.queue.push({
        command,
        bytes: JSON.stringify(command),
        state: "queued",
      });
      const cleared = Boolean(
        sentDraft &&
          "botId" in command &&
          JSON.stringify(this.local.drafts[command.botId]) ===
            JSON.stringify(sentDraft),
      );
      if (cleared && "botId" in command)
        this.local.drafts[command.botId] = clearedDraft;
      let savedMain = false;
      try {
        await this.save();
        savedMain = true;
        if (cleared && "botId" in command) await this.saveDrafts([command.botId]);
      } catch (error) {
        this.local.queue = this.local.queue.filter(
          (p) => p.command.requestId !== command.requestId,
        );
        if (
          "botId" in command &&
          previousDraft &&
          this.local.drafts[command.botId] === clearedDraft
        )
          this.local.drafts[command.botId] = previousDraft;
        if (savedMain) await this.save().catch(() => {});
        this.emit();
        throw error;
      }
      this.refreshFlight?.poll?.abort();
      this.emit();
    });
  }
  private async flushAlone(flight: RefreshFlight) {
    const { locks } = this.storage;
    if (locks === null) return;
    if (!locks) return this.flush(flight);
    let alone = true;
    while (alone && await this.shared(async () => this.sendable(flight) !== undefined))
      alone = await requestLock(locks, "mino:send", { ifAvailable: true }, async (lock) => {
        if (lock) await this.flush(flight);
        return Boolean(lock);
      });
  }
  private sendable(flight: RefreshFlight) {
    if (!this.current(flight) || this.browserTask?.kind === "logout") return undefined;
    const first = this.local.queue.at(0);
    const waitsForPerson = first?.state === "refused" ||
      (first?.state === "unknown" && first.command.type === "publication.approve");
    return waitsForPerson ? undefined : first;
  }
  private async flush(flight: RefreshFlight) {
    while (this.current(flight)) {
      let previous: Pending["state"] = "queued";
      const item = await this.shared(async () => {
        const first = this.sendable(flight);
        if (!first) return null;
        previous = first.state;
        first.state = "unknown";
        try { await this.save(); }
        catch (error) { first.state = previous; throw error; }
        this.emit();
        return { requestId: first.command.requestId, bytes: first.bytes };
      });
      if (!item || !this.current(flight)) return;
      const response = MobileReplySchema.parse(
        await this.request(flight, "/m/commands", item.bytes).catch(async (error: unknown) => {
          if (error instanceof HeldBySignOut)
            await this.shared(async () => {
              const held = this.pending(item.requestId);
              if (this.secret !== flight.secret || !held) return;
              held.state = previous;
              try { await this.save(); }
              catch { this.connection = { kind: "offline", message: UNREADABLE }; }
              this.emit();
            });
          throw error;
        }),
      );
      await this.serial(async () => {
        if (this.secret !== flight.secret) return;
        if (response.view && response.view.spaceId !== flight.secret.session.spaceId)
          throw new RemoteError(409, "space_mismatch", "Base différente");
        const sent = this.pending(item.requestId);
        if (sent) this.decide(item.requestId, response.ok ? null : { ...sent, state: "refused", message: response.message });
      });
      const accepted = await this.shared(async () => {
        if (!this.current(flight)) return false;
        if (response.view) await this.apply(response.view);
        await this.save();
        this.emit();
        return response.ok;
      });
      if (!accepted) return;
    }
  }
  private async replaceQueue(queue: Pending[]) {
    if (this.storage.locks === null) throw Error(NO_LOCKS);
    const previous = this.local.queue;
    this.local.queue = queue;
    try {
      await this.save();
    } catch (error) {
      this.local.queue = previous;
      throw error;
    }
  }
  retry(requestId: string) {
    return this.shared(async () => {
      if (!this.pending(requestId)) return;
      await this.replaceQueue(this.local.queue.map((p) => p.command.requestId === requestId ? { ...p, state: "queued" } : p));
      this.approvalsQueuedBeforeStart.delete(requestId);
      this.refreshFlight?.poll?.abort();
      this.emit();
    });
  }
  discard(requestId: string) {
    return this.shared(async () => {
      await this.replaceQueue(this.local.queue.filter((p) => p.command.requestId !== requestId));
      this.emit();
    });
  }
}
