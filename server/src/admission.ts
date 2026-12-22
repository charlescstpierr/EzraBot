import {
  BudgetsSchema,
  type Budgets,
  RESERVATION_STATES,
  SOURCE_KINDS,
  TARGET_KINDS,
  type AdmissionPolicy,
  type Cost,
  type ReservationState,
  type SourceKind,
  type TargetKind,
} from './admission-protocol.js';
import { API_ENGINE_KINDS, type ApiEngineKind, type EngineKind } from './protocol.js';
import { int, oneOf, str, strOrNull, type Row } from './sql-rows.js';
import type { LedgerKit } from './tool-ledger.js';
import { withMemoryCapabilities } from './memory-ledger.js';

const sqlList = (values: readonly string[]) => values.map(value => `'${value}'`).join(',');

/**
 * One row per call that asked to leave. It holds the budget slot and the one-use permit, nothing else:
 * works, missions and service receipts stay in their own registries.
 */
export const ADMISSION_MIGRATION = `
CREATE TABLE reservations(
  id TEXT PRIMARY KEY,
  capability TEXT NOT NULL,
  budget TEXT NOT NULL,
  day TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK(source_kind IN (${sqlList(SOURCE_KINDS)})),
  source_id TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK(target_kind IN (${sqlList(TARGET_KINDS)})),
  target_id TEXT NOT NULL,
  target_revision TEXT,
  state TEXT NOT NULL CHECK(state IN (${sqlList(RESERVATION_STATES)})),
  cost_kind TEXT NOT NULL CHECK(cost_kind IN ('known','estimated','unavailable')),
  cost_micros INTEGER CHECK(cost_micros IS NULL OR cost_micros >= 0),
  cost_currency TEXT,
  cost_note TEXT NOT NULL,
  reserved_at TEXT NOT NULL,
  started_at TEXT,
  closed_at TEXT,
  CHECK((target_kind = 'chat') = (target_revision IS NULL)),
  CHECK((cost_kind = 'unavailable') = (cost_micros IS NULL)),
  CHECK((cost_micros IS NULL) = (cost_currency IS NULL))
) STRICT;
CREATE UNIQUE INDEX reservations_one_live_target ON reservations(capability, target_kind, target_id) WHERE state <> 'released';
CREATE INDEX reservations_by_budget ON reservations(budget, day) WHERE state <> 'released';
CREATE TRIGGER reservations_insert_reserved BEFORE INSERT ON reservations WHEN NEW.state IS NOT 'reserved'
  BEGIN SELECT RAISE(ABORT, 'a reservation starts reserved'); END;
CREATE TRIGGER reservations_forward BEFORE UPDATE ON reservations
  WHEN NEW.id IS NOT OLD.id OR NEW.capability IS NOT OLD.capability OR NEW.budget IS NOT OLD.budget OR NEW.day IS NOT OLD.day
    OR NEW.source_kind IS NOT OLD.source_kind OR NEW.source_id IS NOT OLD.source_id
    OR NEW.target_kind IS NOT OLD.target_kind OR NEW.target_id IS NOT OLD.target_id OR NEW.target_revision IS NOT OLD.target_revision
    OR NEW.cost_kind IS NOT OLD.cost_kind OR NEW.cost_micros IS NOT OLD.cost_micros OR NEW.cost_currency IS NOT OLD.cost_currency
    OR NEW.reserved_at IS NOT OLD.reserved_at
    OR (NEW.state IS NOT OLD.state AND NOT (
      (OLD.state = 'reserved' AND NEW.state IN ('started','released','unknown'))
      OR (OLD.state = 'started' AND NEW.state IN ('settled','unknown'))))
  BEGIN SELECT RAISE(ABORT, 'a reservation only moves forward and its permit is used once'); END;
CREATE TRIGGER reservations_kept BEFORE DELETE ON reservations BEGIN SELECT RAISE(ABORT, 'reservations are kept'); END;
`;

/**
 * What the missions registry alone cannot prove once an older copy of it is restored: the coordinated mission a step belongs to,
 * NULL for a reservation made before this column, and each final check that left. A check is no model turn, so it reserves nothing.
 */
export const MISSION_DEPARTURE_MIGRATION = `
ALTER TABLE reservations ADD COLUMN source_root_id TEXT;
CREATE TABLE mission_checks(attempt_id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, departed_at TEXT NOT NULL) STRICT;
CREATE TRIGGER mission_checks_kept BEFORE DELETE ON mission_checks BEGIN SELECT RAISE(ABORT, 'mission checks are kept'); END;
`;

/**
 * Where a mission call works and whether its sandbox may write there. A restored missions registry can lose the whole mission,
 * and this is then the only trace of its write. NULL in the rows made before these columns. The folder is a digest, never a path.
 */
export const MISSION_FOLDER_MIGRATION = `
ALTER TABLE reservations ADD COLUMN source_folder TEXT;
ALTER TABLE reservations ADD COLUMN source_writes INTEGER CHECK(source_writes IN (0,1));
ALTER TABLE mission_checks ADD COLUMN folder TEXT;
CREATE TRIGGER reservation_mission_evidence BEFORE UPDATE OF source_root_id, source_folder, source_writes ON reservations
  WHEN NEW.source_root_id IS NOT OLD.source_root_id OR NEW.source_folder IS NOT OLD.source_folder OR NEW.source_writes IS NOT OLD.source_writes
  BEGIN SELECT RAISE(ABORT, 'mission evidence cannot change'); END;
CREATE TRIGGER mission_check_evidence BEFORE UPDATE ON mission_checks
  BEGIN SELECT RAISE(ABORT, 'mission evidence cannot change'); END;
`;

/** One read on a declared MCP server. It shares the ceiling of the service actions. */
export const MCP_READ = 'mcp.read';

/** One sourced web search, and one page read by the isolated browser. Each has its own budget, declared only when the tool is configured. */
export const WEB_SEARCH = 'web.search';
export const BROWSER_READ = 'browser.read';
/**
 * One gesture of a « Navigateur des Bots » session after the PC approved it: a click, a typing or a scroll. It is a right
 * of its own, never a read, and it takes a slot of the same `browser` budget as the reads.
 */
export const BROWSER_ACT = 'browser.act';
const READ_BUDGETS = { web: { callsPerDay: 100 }, browser: { callsPerDay: 50 } } as const;
/**
 * One gesture of the GNOME desktop pilot, in the session the person approved in GNOME: a pointer move, a click, a scroll,
 * a key combination or a typing. A right of its own with its own ceiling, declared only beside the desktop app.
 */
export const DESKTOP_ACT = 'desktop.act';
const DESKTOP_BUDGET = { callsPerDay: 2000 } as const;

const NO_PRICE = 'Abonnement ChatGPT : Codex n’annonce aucun prix par appel.';

/**
 * The calls Mino already made before this registry existed keep an explicit daily ceiling.
 * Any other capability admits nothing until the server declares it with a budget.
 */
export const DEFAULT_POLICY: AdmissionPolicy = {
  budgets: { codex: { callsPerDay: 1000 }, composio: { callsPerDay: 200 } },
  capabilities: {
    'codex.chat': { budget: 'codex', cost: { kind: 'unavailable', reason: NO_PRICE } },
    'codex.document': { budget: 'codex', cost: { kind: 'unavailable', reason: NO_PRICE } },
    'codex.mission': { budget: 'codex', cost: { kind: 'unavailable', reason: NO_PRICE } },
    'composio.action': { budget: 'composio', cost: { kind: 'unavailable', reason: 'Composio n’annonce aucun prix par action.' } },
    [MCP_READ]: { budget: 'composio', cost: { kind: 'unavailable', reason: 'Un serveur MCP n’annonce aucun prix par lecture.' } },
  },
};

/**
 * Declares the built-in reads this server offers. A budget that `MINO_BUDGETS` already names keeps its ceiling;
 * otherwise it gets the shipped one.
 */
export function withReadCapabilities(policy: AdmissionPolicy, offered: { webSearch: boolean; browser: boolean }): AdmissionPolicy {
  const declared = [
    ...(offered.webSearch ? [{ capability: WEB_SEARCH, budget: 'web', reason: 'Le moteur de recherche n’annonce aucun prix à ce serveur.' } as const] : []),
    ...(offered.browser ? [
      { capability: BROWSER_READ, budget: 'browser', reason: 'Le navigateur isolé tourne sur ce PC, sans prix par page.' } as const,
      { capability: BROWSER_ACT, budget: 'browser', reason: 'Le navigateur isolé tourne sur ce PC, sans prix par geste.' } as const,
    ] : []),
  ];
  if (!declared.length) return policy;
  return {
    budgets: { ...Object.fromEntries(declared.map(({ budget }) => [budget, READ_BUDGETS[budget]])), ...policy.budgets },
    capabilities: {
      ...policy.capabilities,
      ...Object.fromEntries(declared.map(({ capability, budget, reason }) => [capability, { budget, cost: { kind: 'unavailable' as const, reason } }])),
    },
  };
}

/** Declares the desktop pilot's right to act when `available`. A `desktop` budget that `MINO_BUDGETS` already names keeps its ceiling. */
export function withDesktopCapability(policy: AdmissionPolicy, available = true): AdmissionPolicy {
  if (!available) return policy;
  return {
    budgets: { desktop: DESKTOP_BUDGET, ...policy.budgets },
    capabilities: {
      ...policy.capabilities,
      [DESKTOP_ACT]: { budget: 'desktop', cost: { kind: 'unavailable', reason: 'Le pilote du bureau tourne sur ce PC, sans prix par geste.' } },
    },
  };
}

export function chatCapability(engine: EngineKind): string {
  return engine === 'codex' || engine === 'claude' ? 'codex.chat' : `${engine}.chat`;
}

export function docCapability(engine: EngineKind): string {
  return engine === 'codex' || engine === 'claude' ? 'codex.document' : `${engine}.document`;
}

const API_BUDGET = { callsPerDay: 200 } as const;
const LOCAL_COST = { currency: 'USD', micros: 0 } as const;

export function withApiCapabilities(policy: AdmissionPolicy, providers: readonly ApiEngineKind[]): AdmissionPolicy {
  if (!providers.length) return policy;
  const budgets = { ...Object.fromEntries(providers.map(provider => [provider, API_BUDGET])), ...policy.budgets };
  return {
    // A local call costs zero, a known price: its budget gets the zero spend ceiling that a priced capability needs.
    budgets: providers.includes('local') ? { ...budgets, local: { ...API_BUDGET, ...budgets.local, spendPerDay: LOCAL_COST } } : budgets,
    capabilities: {
      ...policy.capabilities,
      ...Object.fromEntries(providers.flatMap(provider => {
        const declared = {
          budget: provider,
          cost: provider === 'local' ? { kind: 'known' as const, ...LOCAL_COST }
            : { kind: 'unavailable' as const, reason: 'Le prix dépend des jetons de la réponse : il est inscrit après coup dans le registre d’usage.' },
        };
        return [[chatCapability(provider), declared], [docCapability(provider), declared]];
      })),
    },
  };
}

export class BudgetConfigError extends Error {
  constructor() {
    super('MINO_BUDGETS doit être un objet JSON de plafonds par budget, par exemple {"codex":{"callsPerDay":300}}.');
  }
}

/** The server's ceilings: the defaults, with the budgets of `MINO_BUDGETS` replacing or adding theirs. */
export function policyFromEnv(raw: string | undefined): AdmissionPolicy {
  if (raw === undefined || raw.trim() === '') return DEFAULT_POLICY;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new BudgetConfigError();
  }
  const parsed = BudgetsSchema.safeParse(value);
  if (!parsed.success) throw new BudgetConfigError();
  return { ...DEFAULT_POLICY, budgets: { ...DEFAULT_POLICY.budgets, ...parsed.data } };
}

/** The budgets `MINO_BUDGETS` names. The environment wins over the page: these ceilings stay locked. */
export function envBudgetNames(raw: string | undefined): Set<string> {
  if (raw === undefined || raw.trim() === '') return new Set();
  try {
    const parsed = BudgetsSchema.safeParse(JSON.parse(raw));
    return new Set(parsed.success ? Object.keys(parsed.data) : []);
  } catch {
    return new Set();
  }
}

type Budget = Budgets[string];

/** The ceiling EzraBot ships for a budget, or null for a budget only a person declares (such as `honcho`). */
export function shippedBudget(budget: string): Budget | null {
  const shipped = DEFAULT_POLICY.budgets[budget];
  if (shipped) return shipped;
  if (budget === 'web' || budget === 'browser') return READ_BUDGETS[budget];
  if (budget === 'desktop') return DESKTOP_BUDGET;
  if (budget === 'local') return { ...API_BUDGET, spendPerDay: LOCAL_COST };
  return API_ENGINE_KINDS.some(kind => kind === budget) ? API_BUDGET : null;
}

/** What will be called. `id` is the only identity a departure has; `revision` is what the call was reserved against. */
export type Target = { kind: 'chat'; id: string } | { kind: Exclude<TargetKind, 'chat'>; id: string; revision: string };

export type ReservationRequest = {
  capability: string;
  /** Who asked: the origin of a work, or a lead's decision. Context only, never a right. */
  source: { kind: SourceKind; id: string; rootId?: string; folder?: string; writes?: boolean };
  target: Target;
};

export type DenialCode = 'not_configured' | 'calls_exhausted' | 'spend_exhausted' | 'already_departed' | 'conflict';
export type Reserved = { ok: true; reservationId: string };
export type Denied = { ok: false; code: DenialCode; message: string };
export type Departure = { ok: true } | { ok: false; reason: string };

/** What the registry that owns a target can testify about a call after a restart. */
export type Evidence = 'not_departed' | 'ended' | 'unknown';

/**
 * A mission turn or final check that left. `rootId` is the coordinated mission, or the mission itself.
 * `rootId`, `folder` and `writes` are null when an earlier version did not record them.
 */
export type MissionDeparture = {
  attemptId: string; missionId: string; rootId: string | null; folder: string | null; writes: boolean | null; kind: 'turn' | 'check'; at: string;
};

export type BudgetUsage = {
  budget: string;
  day: string;
  calls: number;
  callsPerDay: number;
  /** Micros of the budget's currency. Calls without a price are counted in `unpricedCalls`, never as zero spend. */
  knownMicros: number;
  estimatedMicros: number;
  unpricedCalls: number;
};

export type Admission = {
  /** Reserves the shared ceilings of one call in one transaction. Asked again unchanged, an unused reservation is returned as is. */
  reserve(request: ReservationRequest): Reserved | Denied;
  /** The one-use permit of a reserved call. Refused once used, and when the target moved from the reserved revision. */
  depart(capability: string, target: Target): Departure;
  /** Records how the call ended. An unused permit frees its slot; a used one never does. Null when nothing was reserved. */
  settle(capability: string, target: Pick<Target, 'kind' | 'id'>, end: 'ended' | 'unknown'): ReservationState | null;
  reservationState(capability: string, target: Pick<Target, 'kind' | 'id'>): ReservationState | null;
  /** After a restart, for targets recorded in this database: an unused permit is released, a used one stays unknown. */
  recover(): { released: number; unknown: number };
  /**
   * After a restart, for mission targets: only the missions registry can say whether a call left or ended.
   * An unused permit is released when the registry says the turn never left, a used one is settled when it says the turn ended.
   * Every other case stays unknown and keeps its slot. Null leaves a turn that runs now untouched.
   */
  reconcileMissions(evidence: (attemptId: string) => Evidence | null): { released: number; settled: number; unknown: number };
  /** Recorded before the final check of a mission starts. The same check never leaves twice. */
  departCheck(attemptId: string, missionId: string, folder: string): void;
  checkDeparted(attemptId: string): boolean;
  missionDepartures(): MissionDeparture[];
  usage(): BudgetUsage[];
  /**
   * Calls asked by this source kind whose permit was used after `since`, ended, failed or unknown alike: the departures
   * a rolling ceiling such as the check-ins' counts. `first`: the earliest of them.
   */
  departedSince(source: SourceKind, since: string): { calls: number; first: string | null };
  /** The ceilings in force now. */
  policy(): AdmissionPolicy;
  /**
   * Declares the chat and document calls of a direct API provider configured while the server runs, with the shipped budget
   * unless the policy already names one. Declaring it again changes nothing. A removed provider keeps its declaration:
   * its calls are refused before any reservation because no engine runs them.
   */
  enableApiProvider(provider: ApiEngineKind): void;
  /** Replaces the ceilings of one budget, declared or not, while the server runs. */
  setBudget(budget: string, ceiling: Budget): void;
  /** Puts back the given ceiling, or removes the budget when there is none: its calls are then refused again. */
  resetBudget(budget: string, fallback: Budget | null): void;
  /** Declares a built-in read configured while the server runs, and for the browser its gestures. A budget already set keeps its ceiling. */
  enableReadCapability(kind: 'web' | 'browser'): void;
  /** Declares the Honcho capabilities. Their budget stays absent until a person names it: no call is admitted by default. */
  enableMemoryCapabilities(): void;
};

const revisionOf = (target: Target): string | null => (target.kind === 'chat' ? null : target.revision);
const dayOf = (instant: string): string => instant.slice(0, 10);

function dollars(micros: bigint): string {
  const whole = micros / 1_000_000n;
  const frac = (micros % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${whole},${frac.padEnd(2, '0')} $ US`;
}

const costColumns = (cost: Cost): [kind: Cost['kind'], micros: number | null, currency: string | null, note: string] =>
  cost.kind === 'unavailable' ? [cost.kind, null, null, cost.reason] : [cost.kind, cost.micros, cost.currency, cost.kind === 'estimated' ? cost.method : ''];

export type UsdMicrosOnUtcDay = (budget: string, utcDay: string) => bigint | null;

export function createAdmission(
  kit: Pick<LedgerKit, 'get' | 'all' | 'run' | 'transaction' | 'now' | 'newId'>,
  initial: AdmissionPolicy,
  usdMicrosOnUtcDay: UsdMicrosOnUtcDay,
): Admission {
  const { get, all, run, now, newId } = kit;
  let policy = initial;
  const denied = (code: DenialCode, message: string): Denied => ({ ok: false, code, message });
  const live = (capability: string, target: Pick<Target, 'kind' | 'id'>): Row | undefined =>
    get(`SELECT * FROM reservations WHERE capability = ? AND target_kind = ? AND target_id = ? AND state <> 'released'`, capability, target.kind, target.id);
  const stateOf = (row: Row) => oneOf(row, 'state', RESERVATION_STATES);
  const close = (id: string, from: ReservationState, to: ReservationState): number =>
    run('UPDATE reservations SET state = ?, closed_at = ? WHERE id = ? AND state = ?', to, now(), id, from);

  function used(budget: string, day: string): Row {
    return get(`SELECT COUNT(*) AS calls,
        COALESCE(SUM(CASE WHEN cost_kind = 'known' THEN cost_micros END), 0) AS known,
        COALESCE(SUM(CASE WHEN cost_kind = 'estimated' THEN cost_micros END), 0) AS estimated,
        COALESCE(SUM(cost_kind = 'unavailable'), 0) AS unpriced
      FROM reservations WHERE budget = ? AND day = ? AND state <> 'released'`, budget, day) ?? {};
  }

  function reserve(request: ReservationRequest): Reserved | Denied {
    return kit.transaction((): Reserved | Denied => {
      const { capability, source, target } = request;
      const writes = source.writes === undefined ? null : Number(source.writes);
      const existing = live(capability, target);
      if (existing) {
        if (stateOf(existing) !== 'reserved') return denied('already_departed', 'Cet appel est déjà parti une fois. Son permis ne se redonne pas.');
        const same = str(existing, 'source_kind') === source.kind && str(existing, 'source_id') === source.id
          && existing.source_root_id === (source.rootId ?? null) && existing.source_folder === (source.folder ?? null)
          && existing.source_writes === writes && strOrNull(existing, 'target_revision') === revisionOf(target);
        return same ? { ok: true, reservationId: str(existing, 'id') }
          : denied('conflict', 'Cet appel est déjà réservé pour une autre demande ou une autre révision. Aucun appel n’est parti.');
      }
      const declared = policy.capabilities[capability];
      const budget = declared ? policy.budgets[declared.budget] : undefined;
      if (!declared || !budget) {
        return denied('not_configured', `La capacité « ${capability} » n’a aucun plafond configuré sur ce serveur. Aucun appel n’est parti.`);
      }
      const day = dayOf(now());
      const spent = used(declared.budget, day);
      if (int(spent, 'calls') >= budget.callsPerDay) {
        return denied('calls_exhausted', `Plafond d’appels du jour atteint pour « ${declared.budget} » : ${int(spent, 'calls')} sur ${budget.callsPerDay}. Aucun appel n’est parti. Le compteur repart à minuit UTC ; le plafond se règle avec MINO_BUDGETS.`);
      }
      const cost = declared.cost;
      const ceiling = budget.spendPerDay;
      const ledgerSpend = ceiling?.currency === 'USD' ? usdMicrosOnUtcDay(declared.budget, day) : null;
      const daySpend = BigInt(int(spent, 'known')) + BigInt(int(spent, 'estimated')) + (ledgerSpend ?? 0n);
      if (cost.kind !== 'unavailable') {
        if (!ceiling || ceiling.currency !== cost.currency) {
          return denied('not_configured', `La capacité « ${capability} » a un prix en ${cost.currency}, mais le budget « ${declared.budget} » n’a aucun plafond de dépense dans cette devise. Aucun appel n’est parti.`);
        }
        if (daySpend + BigInt(cost.micros) > BigInt(ceiling.micros)) {
          return denied('spend_exhausted', `Plafond de dépense du jour atteint pour « ${declared.budget} ». Aucun appel n’est parti. Le compteur repart à minuit UTC ; le plafond se règle avec MINO_BUDGETS.`);
        }
      } else if (ceiling && declared.budget === 'compatible') {
        return denied('not_configured', 'Le budget « compatible » n’a pas de grille de prix connue : retirez spendPerDay et utilisez uniquement callsPerDay.');
      } else if (ledgerSpend !== null && ceiling?.currency === 'USD' && daySpend >= BigInt(ceiling.micros)) {
        return denied('spend_exhausted', `Plafond de dépense du jour atteint pour « ${declared.budget} » : ${dollars(daySpend)} dépensés sur ${dollars(BigInt(ceiling.micros))}. Aucun appel n’est parti. Le compteur repart à minuit UTC ; le plafond se règle avec MINO_BUDGETS.`);
      }
      const reservationId = newId('res');
      run(`INSERT INTO reservations(id, capability, budget, day, source_kind, source_id, source_root_id, source_folder, source_writes,
          target_kind, target_id, target_revision, state, cost_kind, cost_micros, cost_currency, cost_note, reserved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?)`,
      reservationId, capability, declared.budget, day, source.kind, source.id, source.rootId ?? null,
      source.folder ?? null, writes,
      target.kind, target.id, revisionOf(target), ...costColumns(cost), now());
      return { ok: true, reservationId };
    });
  }

  function depart(capability: string, target: Target): Departure {
    return kit.transaction((): Departure => {
      const row = live(capability, target);
      if (!row) return { ok: false, reason: 'Cet appel n’a aucune réservation. Mino ne l’a pas lancé.' };
      if (stateOf(row) !== 'reserved') return { ok: false, reason: 'Le permis de cet appel a déjà servi. Mino ne l’a pas relancé.' };
      const departedAt = now();
      if (str(row, 'day') !== dayOf(departedAt)) {
        close(str(row, 'id'), 'reserved', 'released');
        return { ok: false, reason: 'Le jour UTC a changé depuis la réservation. Mino n’a pas lancé l’appel. Relancez le travail pour réserver dans le budget du jour.' };
      }
      if (strOrNull(row, 'target_revision') !== revisionOf(target)) {
        return { ok: false, reason: 'L’objectif a changé entre la réservation et le départ. Mino n’a pas lancé l’appel sur l’ancienne version.' };
      }
      run(`UPDATE reservations SET state = 'started', started_at = ? WHERE id = ? AND state = 'reserved'`, departedAt, str(row, 'id'));
      return { ok: true };
    });
  }

  function settle(capability: string, target: Pick<Target, 'kind' | 'id'>, end: 'ended' | 'unknown'): ReservationState | null {
    return kit.transaction((): ReservationState | null => {
      const row = live(capability, target);
      if (!row) return null;
      const state = stateOf(row);
      const next: ReservationState = state === 'reserved' ? 'released' : state === 'started' ? (end === 'ended' ? 'settled' : 'unknown') : state;
      if (next !== state) close(str(row, 'id'), state, next);
      return next;
    });
  }

  return {
    reserve,
    depart,
    settle,
    reservationState(capability, target) {
      const row = get(`SELECT state FROM reservations WHERE capability = ? AND target_kind = ? AND target_id = ?
        ORDER BY state = 'released' LIMIT 1`, capability, target.kind, target.id);
      return row ? stateOf(row) : null;
    },
    recover() {
      return kit.transaction(() => ({
        released: run(`UPDATE reservations SET state = 'released', closed_at = ? WHERE state = 'reserved' AND target_kind <> 'mission'`, now()),
        unknown: run(`UPDATE reservations SET state = 'unknown', closed_at = ? WHERE state = 'started' AND target_kind <> 'mission'`, now()),
      }));
    },
    reconcileMissions(evidence) {
      return kit.transaction(() => {
        const counts = { released: 0, settled: 0, unknown: 0 };
        for (const row of all(`SELECT id, state, target_id FROM reservations WHERE target_kind = 'mission' AND state IN ('reserved','started')`)) {
          const state = stateOf(row);
          const seen = evidence(str(row, 'target_id'));
          if (seen === null) continue;
          const next = state === 'reserved' && seen === 'not_departed' ? 'released' : state === 'started' && seen === 'ended' ? 'settled' : 'unknown';
          counts[next] += close(str(row, 'id'), state, next);
        }
        return counts;
      });
    },
    departCheck(attemptId, missionId, folder) {
      run('INSERT INTO mission_checks(attempt_id, mission_id, folder, departed_at) VALUES (?, ?, ?, ?)', attemptId, missionId, folder, now());
    },
    checkDeparted: attemptId => get('SELECT 1 AS x FROM mission_checks WHERE attempt_id = ?', attemptId) !== undefined,
    missionDepartures() {
      return all(`SELECT target_id AS attempt_id, source_id AS mission_id, source_root_id AS root_id, source_folder AS folder, source_writes AS writes,
          'turn' AS kind, started_at AS at
          FROM reservations WHERE target_kind = 'mission' AND started_at IS NOT NULL
        UNION ALL SELECT attempt_id, mission_id, mission_id, folder, 1, 'check', departed_at FROM mission_checks ORDER BY at`).map(row => ({
        attemptId: str(row, 'attempt_id'), missionId: str(row, 'mission_id'), rootId: strOrNull(row, 'root_id'),
        folder: strOrNull(row, 'folder'), writes: row.writes === null ? null : int(row, 'writes') === 1,
        kind: oneOf(row, 'kind', ['turn', 'check'] as const), at: str(row, 'at'),
      }));
    },
    departedSince(source, since) {
      const row = get(`SELECT COUNT(*) AS n, MIN(started_at) AS first FROM reservations
        WHERE source_kind = ? AND state IN ('started','settled','unknown') AND started_at > ?`, source, since) ?? {};
      return { calls: int(row, 'n'), first: strOrNull(row, 'first') };
    },
    policy: () => policy,
    enableApiProvider(provider) {
      if (policy.capabilities[chatCapability(provider)] && policy.capabilities[docCapability(provider)]) return;
      policy = withApiCapabilities(policy, [provider]);
    },
    setBudget(budget, ceiling) {
      policy = { ...policy, budgets: { ...policy.budgets, [budget]: ceiling } };
    },
    resetBudget(budget, fallback) {
      const { [budget]: _removed, ...rest } = policy.budgets;
      policy = { ...policy, budgets: fallback ? { ...rest, [budget]: fallback } : rest };
    },
    enableReadCapability(kind) {
      if (kind === 'web' ? policy.capabilities[WEB_SEARCH] : policy.capabilities[BROWSER_READ] && policy.capabilities[BROWSER_ACT]) return;
      policy = withReadCapabilities(policy, { webSearch: kind === 'web', browser: kind === 'browser' });
    },
    enableMemoryCapabilities() {
      if (Object.keys(policy.capabilities).some(name => name.startsWith('honcho.'))) return;
      policy = withMemoryCapabilities(policy);
    },
    usage() {
      const day = dayOf(now());
      return Object.entries(policy.budgets).map(([budget, ceiling]) => {
        const spent = used(budget, day);
        return {
          budget, day, calls: int(spent, 'calls'), callsPerDay: ceiling.callsPerDay,
          knownMicros: int(spent, 'known'), estimatedMicros: int(spent, 'estimated'), unpricedCalls: int(spent, 'unpriced'),
        };
      });
    },
  };
}
