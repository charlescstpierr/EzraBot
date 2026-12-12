import { ENGINE_KINDS, type ApiEngineKind, type EngineKind, type StoreDiagnostics } from './protocol.js';
import { int, oneOf, str, type Row } from './sql-rows.js';
import type { LedgerKit } from './tool-ledger.js';

const sqlList = (values: readonly string[]) => values.map(value => `'${value}'`).join(',');

/** The date of the rate table below. Each ledger row keeps the version its cost was computed with. */
export const PRICING_VERSION = '2026-12-11';

/** Microdollars per million tokens. `over` applies to the whole request once its input passes `inputTokens`. */
type Rate = { input: number; output: number; over?: { inputTokens: number; input: number; output: number } };

const usd = (dollars: number) => Math.round(dollars * 1_000_000);

/**
 * The API providers with a price list. `local` runs on this computer and costs nothing per request.
 * A `compatible` gateway sets its own prices: its cost stays unknown, never zero.
 */
export type PricedEngineKind = Exclude<ApiEngineKind, 'local' | 'compatible'>;

/** Public list prices on the date above, in USD per million tokens. A model missing here has no known cost. */
export const RATES: Record<PricedEngineKind, Record<string, Rate>> = {
  openai: {
    'gpt-5.1': { input: usd(1.25), output: usd(10) },
    'gpt-5': { input: usd(1.25), output: usd(10) },
    'gpt-5-mini': { input: usd(0.25), output: usd(2) },
    'gpt-5-nano': { input: usd(0.05), output: usd(0.4) },
  },
  anthropic: {
    'claude-sonnet-5-5': { input: usd(2), output: usd(10) },
    'claude-opus-5-5': { input: usd(4), output: usd(20) },
    'claude-haiku-5-5': { input: usd(0.1), output: usd(0.5), over: { inputTokens: 100_000, input: usd(0.5), output: usd(2.5) } },
    'claude-fable-5-2': { input: usd(8), output: usd(40) },
  },
  gemini: {
    'gemini-2.5-flash': { input: usd(0.3), output: usd(2.5) },
    'gemini-2.5-pro': { input: usd(1.25), output: usd(10), over: { inputTokens: 200_000, input: usd(2.5), output: usd(15) } },
    'gemini-2.5-flash-lite': { input: usd(0.1), output: usd(0.4) },
    'gemini-3.8-flash': { input: usd(0.75), output: usd(3.75) },
  },
  xai: {
    'grok-4.7': { input: usd(2), output: usd(6), over: { inputTokens: 200_000, input: usd(4), output: usd(12) } },
  },
};

const MILLION = 1_000_000n;
const ceilDiv = (value: bigint, by: bigint) => (value + by - 1n) / by;

/**
 * The cost of one request in microdollars, rounded up. Null when a token count or the model's rate is unknown:
 * an unknown cost is never zero. A local model costs zero. Cached input is charged at the full input rate, so the figure is a ceiling.
 */
export function costUsdMicros(provider: EngineKind, model: string, inputTokens: number | null, outputTokens: number | null): number | null {
  if (inputTokens === null || outputTokens === null) return null;
  if (provider === 'local') return 0;
  const rates = Object.hasOwn(RATES, provider) ? RATES[provider as PricedEngineKind] : undefined;
  const rate = rates && Object.hasOwn(rates, model) ? rates[model] : undefined;
  if (!rate) return null;
  const tier = rate.over && inputTokens > rate.over.inputTokens ? rate.over : rate;
  const micros = ceilDiv(BigInt(inputTokens) * BigInt(tier.input), MILLION) + ceilDiv(BigInt(outputTokens) * BigInt(tier.output), MILLION);
  return micros <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(micros) : null;
}

/** The engines schema v19 knew. Its migration keeps this list, so a new database replays the same history as an old one. */
export const V19_ENGINE_KINDS = ['codex', 'claude', 'openai', 'anthropic', 'gemini'] as const;

const ENGINE_FROZEN = `CREATE TRIGGER attempts_engine_frozen BEFORE UPDATE OF engine ON attempts WHEN NEW.engine IS NOT OLD.engine
  BEGIN SELECT RAISE(ABORT, 'an attempt engine is frozen'); END;`;

const usageLedgerTable = (name: string, engines: readonly string[]) => `CREATE TABLE ${name}(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  attempt_id TEXT NOT NULL REFERENCES attempts(id),
  bot_id TEXT NOT NULL REFERENCES bots(id),
  provider TEXT NOT NULL CHECK(provider IN (${sqlList(engines)})),
  model TEXT NOT NULL,
  input_tokens INTEGER CHECK(input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK(output_tokens IS NULL OR output_tokens >= 0),
  cost_usd_micros INTEGER CHECK(cost_usd_micros IS NULL OR cost_usd_micros >= 0),
  pricing_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK(cost_usd_micros IS NULL OR (input_tokens IS NOT NULL AND output_tokens IS NOT NULL))
) STRICT;`;

const USAGE_LEDGER_GUARDS = `CREATE INDEX usage_ledger_by_day ON usage_ledger(created_at);
CREATE INDEX usage_ledger_by_attempt ON usage_ledger(attempt_id);
CREATE TRIGGER usage_ledger_owner BEFORE INSERT ON usage_ledger
  WHEN NOT EXISTS(SELECT 1 FROM attempts a JOIN works w ON w.id = a.work_id
    WHERE a.id = NEW.attempt_id AND w.bot_id = NEW.bot_id AND a.engine = NEW.provider)
  BEGIN SELECT RAISE(ABORT, 'a usage row belongs to a call of its character and engine'); END;
CREATE TRIGGER usage_ledger_immutable BEFORE UPDATE ON usage_ledger BEGIN SELECT RAISE(ABORT, 'usage rows are append-only'); END;
CREATE TRIGGER usage_ledger_kept BEFORE DELETE ON usage_ledger
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'usage_ledger' AND t.id = OLD.id)
  BEGIN SELECT RAISE(ABORT, 'usage rows are kept'); END;`;

/**
 * Schema v19: the engine of each character and of each call, and one append-only row per billed request.
 * A call's engine is frozen when it is claimed. A row names the call, its character and the engine that made it.
 */
export const USAGE_LEDGER_MIGRATION = `
ALTER TABLE bots ADD COLUMN engine TEXT CHECK(engine IS NULL OR engine IN (${sqlList(V19_ENGINE_KINDS)}));
ALTER TABLE attempts ADD COLUMN engine TEXT CHECK(engine IS NULL OR engine IN (${sqlList(V19_ENGINE_KINDS)}));
${ENGINE_FROZEN}
${usageLedgerTable('usage_ledger', V19_ENGINE_KINDS)}
${USAGE_LEDGER_GUARDS}
`;

/**
 * Sets the engines that `bots.engine`, `attempts.engine` and `usage_ledger.provider` accept. Each engine column is swapped
 * for a new one with the new check; the ledger is copied whole, keeping its sequence. A deleted character holds no engine,
 * so the copy never meets its guard. The rows keep their ids and links.
 */
export const engineListMigration = (engines: readonly string[]) => `
DROP TRIGGER usage_ledger_owner;
DROP TRIGGER usage_ledger_immutable;
DROP TRIGGER usage_ledger_kept;
DROP TRIGGER attempts_engine_frozen;
${['bots', 'attempts'].map(table => `ALTER TABLE ${table} ADD COLUMN engine_next TEXT CHECK(engine_next IS NULL OR engine_next IN (${sqlList(engines)}));
UPDATE ${table} SET engine_next = engine WHERE engine IS NOT NULL;
ALTER TABLE ${table} DROP COLUMN engine;
ALTER TABLE ${table} RENAME COLUMN engine_next TO engine;`).join('\n')}
${ENGINE_FROZEN}
${usageLedgerTable('usage_ledger_next', engines)}
INSERT INTO usage_ledger_next SELECT seq, id, attempt_id, bot_id, provider, model, input_tokens, output_tokens, cost_usd_micros, pricing_version, created_at
  FROM usage_ledger ORDER BY seq;
DELETE FROM sqlite_sequence WHERE name = 'usage_ledger_next';
INSERT INTO sqlite_sequence(name, seq) SELECT 'usage_ledger_next', seq FROM sqlite_sequence WHERE name = 'usage_ledger';
DROP TABLE usage_ledger;
ALTER TABLE usage_ledger_next RENAME TO usage_ledger;
${USAGE_LEDGER_GUARDS}
`;

/** The engines schema v25 knew. Its migration keeps this list, so a new database replays the same history as an old one. */
export const V25_ENGINE_KINDS = ['codex', 'claude', 'openai', 'anthropic', 'gemini', 'local'] as const;

/** Schema v25: the `local` engine, an OpenAI-compatible server on this computer. */
export const LOCAL_ENGINE_MIGRATION = engineListMigration(V25_ENGINE_KINDS);

/** Schema v28: the `xai` engine (Grok) and the `compatible` engine, an OpenAI-compatible gateway. */
export const OPENBOT_PROVIDERS_MIGRATION = engineListMigration(ENGINE_KINDS);

/** Erased before the attempts they name. */
export const USAGE_PURGE_ORDER = [['usage_ledger', 'id']] as const;

/** One request a provider accepted. A count the provider did not report is null, never zero. */
export type BilledRequest = { provider: EngineKind; model: string; inputTokens: number | null; outputTokens: number | null };

export type UsageLedger = {
  /** Appends one row for a request of this call. False when the call is gone or was claimed for another engine. */
  record(attemptId: string, request: BilledRequest): boolean;
  today(): StoreDiagnostics['usageToday'];
  usdMicrosOnUtcDay(provider: PricedEngineKind, utcDay: string): bigint;
  /** Lists the rows of the erased calls in `purge_target`. */
  markPurge(attemptTargets: string): void;
};

const nextUtcDay = (utcDay: string): string =>
  new Date(Date.parse(`${utcDay}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);

export function createUsageLedger(kit: Pick<LedgerKit, 'get' | 'all' | 'run' | 'now' | 'newId'>): UsageLedger {
  const { get, all, run, now, newId } = kit;
  return {
    record(attemptId, request) {
      const owner = get(`SELECT w.bot_id FROM attempts a JOIN works w ON w.id = a.work_id WHERE a.id = ? AND a.engine = ?`, attemptId, request.provider);
      if (!owner) return false;
      run(`INSERT INTO usage_ledger(id, attempt_id, bot_id, provider, model, input_tokens, output_tokens, cost_usd_micros, pricing_version, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newId('use'), attemptId, str(owner, 'bot_id'), request.provider, request.model, request.inputTokens, request.outputTokens,
      costUsdMicros(request.provider, request.model, request.inputTokens, request.outputTokens), PRICING_VERSION, now());
      return true;
    },
    today() {
      const day = now().slice(0, 10);
      const providers = all(`SELECT provider, COUNT(*) AS requests,
          COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(input_tokens IS NULL OR output_tokens IS NULL), 0) AS unknown_usage,
          COALESCE(SUM(cost_usd_micros), 0) AS known_cost, COALESCE(SUM(cost_usd_micros IS NULL), 0) AS unknown_cost
        FROM usage_ledger WHERE substr(created_at, 1, 10) = ? GROUP BY provider ORDER BY provider`, day).map((row: Row) => ({
        provider: oneOf(row, 'provider', ENGINE_KINDS),
        requests: int(row, 'requests'),
        inputTokens: int(row, 'input_tokens'),
        outputTokens: int(row, 'output_tokens'),
        unknownUsageCount: int(row, 'unknown_usage'),
        knownCostUsdMicros: int(row, 'known_cost'),
        unknownCostCount: int(row, 'unknown_cost'),
      }));
      return { day, pricingVersion: PRICING_VERSION, providers };
    },
    usdMicrosOnUtcDay(provider, utcDay) {
      const start = `${utcDay}T00:00:00`;
      const end = `${nextUtcDay(utcDay)}T00:00:00`;
      let total = 0n;
      for (const row of all(
        `SELECT cost_usd_micros FROM usage_ledger WHERE created_at >= ? AND created_at < ? AND provider = ? AND cost_usd_micros IS NOT NULL`,
        start, end, provider,
      )) {
        total += BigInt(int(row, 'cost_usd_micros'));
      }
      return total;
    },
    markPurge(attemptTargets) {
      run(`INSERT OR IGNORE INTO purge_target(tbl, id) SELECT 'usage_ledger', id FROM usage_ledger WHERE attempt_id IN (${attemptTargets})`);
    },
  };
}
