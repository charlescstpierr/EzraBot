// docs/desktop.md#trace-des-gestes
import { randomUUID } from 'node:crypto';
import { byPerson, meaningOf } from './desktop-reasons.js';
import { DESKTOP_OUTCOMES, type DesktopMeasures, type DesktopOutcome, type DesktopStepView, type DesktopTurnTrace } from './desktop-trace-protocol.js';
import { code, RECEIPT_STATES, type ReceiptState } from './gesture-receipts.js';
import { int, intOrNull, oneOf, str, strOrNull, type Row } from './sql-rows.js';
import type { LedgerKit } from './tool-ledger.js';

/**
 * What a receipt does not know of a call: its duration, the person's time, the effect, and the calls that sent nothing.
 * A gesture that left keeps its action and its end in its receipt only, so `action`, `outcome` and `reason` are for the calls without one.
 * A row is written once, when its call ends. A receipt without a row is a call this server never saw end, or whose row was lost.
 * `n` counts the calls, also those whose row was lost: a gap shows them. `receipts` counts the desktop receipts the turn had by then, so
 * a receipt without a row still finds its place. `desktop_calls` is the last `n`, known at the end of the turn.
 * `stop_cause` is the code of what stopped the attempt (desktop-reasons.ts), or `closed` when its session with GNOME ended unexplained.
 */
export const DESKTOP_TRACE_MIGRATION = `
CREATE TABLE desktop_steps(
  attempt_id TEXT NOT NULL REFERENCES attempts(id),
  n INTEGER NOT NULL CHECK(n > 0),
  receipts INTEGER NOT NULL CHECK(receipts >= 0),
  receipt_id TEXT UNIQUE REFERENCES gesture_receipts(id),
  action TEXT CHECK(${code('action', 1, 16)}),
  outcome TEXT CHECK(outcome IN (${DESKTOP_OUTCOMES.map(outcome => `'${outcome}'`).join(',')})),
  reason TEXT CHECK(${code('reason', 1, 32)}),
  effect TEXT CHECK(${code('effect', 1, 16)}),
  image INTEGER NOT NULL CHECK(image IN (0, 1)),
  ms INTEGER NOT NULL CHECK(ms >= 0),
  waited_ms INTEGER CHECK(waited_ms >= 0),
  PRIMARY KEY(attempt_id, n),
  CHECK((receipt_id IS NULL) = (action IS NOT NULL)),
  CHECK((action IS NULL) = (outcome IS NULL)),
  CHECK(receipt_id IS NULL OR (reason IS NULL AND receipts > 0))
) STRICT;
CREATE INDEX gesture_receipts_by_attempt ON gesture_receipts(attempt_id);
ALTER TABLE attempts ADD COLUMN desktop_ms INTEGER CHECK(desktop_ms >= 0);
ALTER TABLE attempts ADD COLUMN desktop_calls INTEGER CHECK(desktop_calls >= 0);
ALTER TABLE attempts ADD COLUMN stop_cause TEXT CHECK(${code('stop_cause', 1, 16)});
`;

/** Erased before the receipts and the attempts they name. */
export const DESKTOP_TRACE_PURGE_ORDER = [['desktop_steps', `attempt_id || ':' || n`]] as const;

export type TracedStep = {
  receiptId: string | null;
  action: string;
  outcome: DesktopOutcome;
  /** Why a question ended without a yes. */
  reason: string | null;
  effect: string | null;
  image: boolean;
  ms: number;
  waitedMs: number | null;
};

/** Writes the trace of one turn. A write that fails is told to `onLost` and never thrown: a gesture never depends on its trace. */
export type TurnTrace = {
  /** `cut`: the turn was aborted during the call. If the server is closing, no end follows, and the duration means nothing. */
  step(step: TracedStep, cut: boolean): void;
  /** The end of the turn. `cause`: the code of what ended its session with GNOME, or null while that session is open. */
  end(cause: string | null): void;
};

export type DesktopTraces = {
  turn(attemptId: string, onLost: () => void): TurnTrace;
  /** The turns of a conversation that used the desktop, oldest first. A turn that still runs is not one of them. */
  turns(botId: string, threadId: string): DesktopTurnTrace[];
  /** Names what `turns` answers now, for every conversation: the same version, the same answer. It reads nothing. */
  version(): string;
  /** The attempt, its reply or its usage changed. Only a turn of the desktop changes the version. */
  moved(attemptId: string): void;
  markPurge(attemptTargets: string): void;
};

/** How a gesture that left ended, from its receipt. */
export function receiptOutcome(state: ReceiptState, reason: string): DesktopOutcome {
  if (state === 'unverified' || state === 'observed') return 'done';
  if (state !== 'refused') return 'unknown';
  const { outcome } = meaningOf(reason);
  return outcome === 'changed' || outcome === 'stopped' ? outcome : 'refused';
}

/** The nearest rank: a duration that was measured, never one between two. */
function percentile(sorted: readonly number[], share: number): number | null {
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? null;
}

const isGesture = (step: DesktopStepView): boolean => step.action !== 'look';

type Kept = Pick<DesktopMeasures, 'totalMs' | 'images' | 'missing' | 'tokens' | 'costUsdMicros'>;
/** `reasons`: those of its steps. `cause`: what stopped its attempt. */
type Stops = { cancelled: boolean; reasons: readonly string[]; cause: string | null };

function stopOf({ cancelled, reasons, cause }: Stops): Pick<DesktopMeasures, 'stop' | 'stopCause'> {
  const act = [...reasons, ...(cause === null ? [] : [cause])].find(byPerson);
  if (act !== undefined) return { stop: 'person', stopCause: act };
  return { stop: cancelled || cause !== null ? 'closed' : null, stopCause: cause };
}

/** The numbers of one turn, from its steps and what its attempt keeps. */
export function measure(steps: readonly DesktopStepView[], kept: Kept, stops: Stops): DesktopMeasures {
  const gestures = steps.filter(isGesture);
  const done = gestures.filter(step => step.outcome === 'done');
  const times = done.flatMap(step => step.ms ?? []).sort((a, b) => a - b);
  return {
    ...kept, gestures: gestures.length, done: done.length,
    waitedMs: steps.reduce((sum, step) => sum + (step.waitedMs ?? 0), 0), questions: steps.filter(step => step.waitedMs !== null).length,
    ...stopOf(stops), p50Ms: percentile(times, 0.5), p95Ms: percentile(times, 0.95),
  };
}

type Reader = Pick<LedgerKit, 'all'>;

const receiptStep = (row: Row): Pick<DesktopStepView, 'action' | 'outcome'> => ({
  action: str(row, 'action'), outcome: receiptOutcome(oneOf(row, 'state', RECEIPT_STATES), str(row, 'reason')),
});

type Steps = { steps: DesktopStepView[]; images: number; missing: number; reasons: string[] };

/** The steps of a turn, in order. A receipt that no row names takes its place among the others, without a duration. */
function stepsOf({ all }: Reader, attemptId: string, calls: number | null): Steps {
  const receipts = all(`SELECT action, state, reason FROM gesture_receipts WHERE surface = 'desktop' AND attempt_id = ? ORDER BY rowid`, attemptId);
  const rows = all('SELECT * FROM desktop_steps WHERE attempt_id = ? ORDER BY n', attemptId);
  const steps: DesktopStepView[] = [];
  let missing = 0;
  let placed = 0;
  let last = 0;
  /** What happened between two rows: the receipts up to `until`, then the calls before `n` that left none. */
  const between = (until: number, n: number) => {
    const alone = receipts.slice(placed, until);
    for (const receipt of alone) steps.push({ ...receiptStep(receipt), effect: null, ms: null, waitedMs: null });
    missing += Math.max(0, n - last - 1 - alone.length);
  };
  for (const row of rows) {
    const [n, count] = [int(row, 'n'), int(row, 'receipts')];
    const receipt = strOrNull(row, 'receipt_id') === null ? undefined : receipts[count - 1];
    between(receipt ? count - 1 : count, n);
    [placed, last] = [count, n];
    const what = receipt ? receiptStep(receipt) : { action: str(row, 'action'), outcome: oneOf(row, 'outcome', DESKTOP_OUTCOMES) };
    steps.push({ ...what, effect: strOrNull(row, 'effect'), ms: int(row, 'ms'), waitedMs: intOrNull(row, 'waited_ms') });
  }
  between(receipts.length, (calls ?? last) + 1);
  const reasons = [...receipts, ...rows].flatMap(row => strOrNull(row, 'reason') ?? []);
  return { steps, missing, reasons, images: rows.filter(row => int(row, 'image') === 1).length };
}

/** API engines bill each request: one count or cost missing leaves the sum unknown. The others report the tokens of the whole turn. */
const TURNS = `SELECT a.id, a.state, a.desktop_ms, a.desktop_calls, a.stop_cause, COALESCE(reply.id, request.id) AS message_id,
    CASE WHEN EXISTS(SELECT 1 FROM usage_ledger u WHERE u.attempt_id = a.id)
      THEN (SELECT CASE WHEN COUNT(*) = COUNT(u.input_tokens + u.output_tokens) THEN SUM(u.input_tokens + u.output_tokens) END
        FROM usage_ledger u WHERE u.attempt_id = a.id)
      ELSE json_extract(a.usage, '$.total.total') END AS tokens,
    (SELECT CASE WHEN COUNT(*) = COUNT(u.cost_usd_micros) THEN SUM(u.cost_usd_micros) END FROM usage_ledger u WHERE u.attempt_id = a.id) AS cost
  FROM attempts a JOIN works w ON w.id = a.work_id JOIN messages request ON request.id = w.request_message_id
    LEFT JOIN messages reply ON reply.attempt_id = a.id
  WHERE a.state <> 'running' AND (a.desktop_calls > 0 OR EXISTS(SELECT 1 FROM desktop_steps s WHERE s.attempt_id = a.id)
    OR EXISTS(SELECT 1 FROM gesture_receipts g WHERE g.attempt_id = a.id AND g.surface = 'desktop'))`;

/** The turns that used the desktop, oldest first: of one conversation, or of the whole database. It only reads. */
export function readDesktopTurns(read: Reader, place?: { botId: string; threadId: string }): DesktopTurnTrace[] {
  const rows = place
    ? read.all(`${TURNS} AND request.bot_id = ? AND COALESCE(request.chat_thread_id, request.bot_id) = ? ORDER BY a.rowid`, place.botId, place.threadId)
    : read.all(`${TURNS} ORDER BY a.rowid`);
  return rows.map(row => {
    const attemptId = str(row, 'id');
    const { steps, images, missing, reasons } = stepsOf(read, attemptId, intOrNull(row, 'desktop_calls'));
    return {
      attemptId, messageId: str(row, 'message_id'), steps,
      measures: measure(steps, {
        images, missing, totalMs: intOrNull(row, 'desktop_ms'), tokens: intOrNull(row, 'tokens'), costUsdMicros: intOrNull(row, 'cost'),
      }, { cancelled: str(row, 'state') === 'cancelled', reasons, cause: strOrNull(row, 'stop_cause') }),
    };
  });
}

export function createDesktopTraces(kit: Pick<LedgerKit, 'get' | 'all' | 'run' | 'changed'>): DesktopTraces {
  const { get, run } = kit;
  /** The turns of this process. One whose engine has not returned is `open`: a cancelled one keeps its end to come. */
  const known = new Map<string, 'open' | 'ended'>();
  const boot = randomUUID();
  let revision = 0;
  const running = (attemptId: string) => get(`SELECT 1 AS x FROM attempts WHERE id = ? AND state = 'running'`, attemptId) !== undefined;
  return {
    turn(attemptId, onLost) {
      const startedAt = performance.now();
      known.set(attemptId, 'open');
      let calls = 0;
      /** Steps cut while the attempt still ran: out of time, or a server that stops. Only a turn that ends keeps them. */
      const cutShort: (() => void)[] = [];
      const write = (body: () => void) => {
        try {
          body();
        } catch {
          try {
            onLost();
          } catch { /* The gesture and its answer do not depend on the log either. */ }
        }
      };
      const tell = () => {
        revision += 1;
        write(() => {
          if (!running(attemptId)) kit.changed();
        });
      };
      return {
        step(step, cut) {
          const n = ++calls;
          const { receiptId } = step;
          const keep = () => write(() => {
            run(`INSERT INTO desktop_steps(attempt_id, n, receipts, receipt_id, action, outcome, reason, effect, image, ms, waited_ms)
              SELECT ?, ?, COUNT(*), ?, ?, ?, ?, ?, ?, ?, ? FROM gesture_receipts WHERE surface = 'desktop' AND attempt_id = ?`,
            attemptId, n, receiptId, receiptId ? null : step.action, receiptId ? null : step.outcome, step.reason, step.effect, Number(step.image),
            step.ms, step.waitedMs, attemptId);
          });
          if (known.get(attemptId) === 'ended') {
            // Its engine did not wait for this answer, and the page may already show the turn without it.
            keep();
            write(() => { run('UPDATE attempts SET desktop_calls = ? WHERE id = ?', calls, attemptId); });
            tell();
          } else {
            write(() => {
              if (cut && running(attemptId)) cutShort.push(keep);
              else keep();
            });
          }
        },
        end(cause) {
          for (const keep of cutShort.splice(0)) keep();
          known.set(attemptId, 'ended');
          write(() => {
            run('UPDATE attempts SET desktop_ms = ?, desktop_calls = ?, stop_cause = COALESCE(?, stop_cause, ?) WHERE id = ?',
              Math.round(performance.now() - startedAt), calls, cause !== null && byPerson(cause) ? cause : null, cause, attemptId);
          });
          tell();
        },
      };
    },
    turns: (botId, threadId) => readDesktopTurns(kit, { botId, threadId }).filter(turn => known.get(turn.attemptId) !== 'open'),
    version: () => `${boot}.${revision}`,
    moved(attemptId) {
      if (known.has(attemptId)) revision += 1;
    },
    markPurge(attemptTargets) {
      revision += 1;
      run(`INSERT OR IGNORE INTO purge_target(tbl, id) SELECT 'desktop_steps', attempt_id || ':' || n FROM desktop_steps
        WHERE attempt_id IN (${attemptTargets})`);
    },
  };
}
