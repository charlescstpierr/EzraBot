import { API_ENGINE_KINDS, ENGINE_KINDS, type ApiEngineKind, type EngineKind, type StoreDiagnostics } from './protocol.js';
import { int, oneOf, str, type Row } from './sql-rows.js';
import type { LedgerKit } from './tool-ledger.js';

const sqlList = (values: readonly string[]) => values.map(value => `'${value}'`).join(',');

/** The date of the rate table below. Each ledger row keeps the version its cost was computed with. */
export const PRICING_VERSION = '2026-12-01';

/** Microdollars per million tokens. `over` applies to the whole request once its input passes `inputTokens`. */
type Rate = { input: number; output: number; over?: { inputTokens: number; input: number; output: number } };

const usd = (dollars: number) => Math.round(dollars * 1_000_000);

/** Public list prices on the date above, in USD per million tokens. A model missing here has no known cost. */
export const RATES: Record<ApiEngineKind, Record<string, Rate>> = {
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
    'gemini-3-pro-preview': { input: usd(2), output: usd(12), over: { inputTokens: 200_000, input: usd(4), output: usd(18) } },
  },
};

const MILLION = 1_000_000n;
const ceilDiv = (value: bigint, by: bigint) => (value + by - 1n) / by;

/**
 * The cost of one request in microdollars, rounded up. Null when a token count or the model's rate is unknown:
 * an unknown cost is never zero. Cached input is charged at the full input rate, so the figure is a ceiling.
 */
export function costUsdMicros(provider: EngineKind, model: string, inputTokens: number | null, outputTokens: number | null): number | null {
  if (inputTokens === null || outputTokens === null) return null;
  const rate = (API_ENGINE_KINDS as readonly string[]).includes(provider) ? RATES[provider as ApiEngineKind][model] : undefined;
  if (!rate) return null;
  const tier = rate.over && inputTokens > rate.over.inputTokens ? rate.over : rate;
  const micros = ceilDiv(BigInt(inputTokens) * BigInt(tier.input), MILLION) + ceilDiv(BigInt(outputTokens) * BigInt(tier.output), MILLION);
  return micros <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(micros) : null;
}

/**
 * Schema v19: the engine of each character and of each call, and one append-only row per billed request.
 * A call's engine is frozen when it is claimed. A row names the call, its character and the engine that made it.
 */
export const USAGE_LEDGER_MIGRATION = `
ALTER TABLE bots ADD COLUMN engine TEXT CHECK(engine IS NULL OR engine IN (${sqlList(ENGINE_KINDS)}));
ALTER TABLE attempts ADD COLUMN engine TEXT CHECK(engine IS NULL OR engine IN (${sqlList(ENGINE_KINDS)}));
CREATE TRIGGER attempts_engine_frozen BEFORE UPDATE OF engine ON attempts WHEN NEW.engine IS NOT OLD.engine
  BEGIN SELECT RAISE(ABORT, 'an attempt engine is frozen'); END;
CREATE TABLE usage_ledger(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  attempt_id TEXT NOT NULL REFERENCES attempts(id),
  bot_id TEXT NOT NULL REFERENCES bots(id),
  provider TEXT NOT NULL CHECK(provider IN (${sqlList(ENGINE_KINDS)})),
  model TEXT NOT NULL,
  input_tokens INTEGER CHECK(input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK(output_tokens IS NULL OR output_tokens >= 0),
  cost_usd_micros INTEGER CHECK(cost_usd_micros IS NULL OR cost_usd_micros >= 0),
  pricing_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK(cost_usd_micros IS NULL OR (input_tokens IS NOT NULL AND output_tokens IS NOT NULL))
) STRICT;
CREATE INDEX usage_ledger_by_day ON usage_ledger(created_at);
CREATE INDEX usage_ledger_by_attempt ON usage_ledger(attempt_id);
CREATE TRIGGER usage_ledger_owner BEFORE INSERT ON usage_ledger
  WHEN NOT EXISTS(SELECT 1 FROM attempts a JOIN works w ON w.id = a.work_id
    WHERE a.id = NEW.attempt_id AND w.bot_id = NEW.bot_id AND a.engine = NEW.provider)
  BEGIN SELECT RAISE(ABORT, 'a usage row belongs to a call of its character and engine'); END;
CREATE TRIGGER usage_ledger_immutable BEFORE UPDATE ON usage_ledger BEGIN SELECT RAISE(ABORT, 'usage rows are append-only'); END;
CREATE TRIGGER usage_ledger_kept BEFORE DELETE ON usage_ledger
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'usage_ledger' AND t.id = OLD.id)
  BEGIN SELECT RAISE(ABORT, 'usage rows are kept'); END;
`;

/** Erased before the attempts they name. */
export const USAGE_PURGE_ORDER = [['usage_ledger', 'id']] as const;

/** One request a provider accepted. A count the provider did not report is null, never zero. */
export type BilledRequest = { provider: EngineKind; model: string; inputTokens: number | null; outputTokens: number | null };

export type UsageLedger = {
  /** Appends one row for a request of this call. False when the call is gone or was claimed for another engine. */
  record(attemptId: string, request: BilledRequest): boolean;
  today(): StoreDiagnostics['usageToday'];
  /** Lists the rows of the erased calls in `purge_target`. */
  markPurge(attemptTargets: string): void;
};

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
    markPurge(attemptTargets) {
      run(`INSERT OR IGNORE INTO purge_target(tbl, id) SELECT 'usage_ledger', id FROM usage_ledger WHERE attempt_id IN (${attemptTargets})`);
    },
  };
}
