// docs/desktop.md#trace-des-gestes
import { DESKTOP_OUTCOMES, type DesktopMeasures, type DesktopOutcome, type DesktopStepView, type DesktopTurnTrace } from './desktop-trace-protocol.js';
import { code, RECEIPT_STATES, type ReceiptState } from './gesture-receipts.js';
import { int, intOrNull, oneOf, str, strOrNull, type Row } from './sql-rows.js';
import type { LedgerKit } from './tool-ledger.js';

/**
 * What a receipt does not know of a call: its duration, the person's time, the effect asked about, and the calls that sent nothing.
 * A gesture that left keeps its action and its end in its receipt only, so `action` and `outcome` are for the calls without one.
 * A row is written once, when its call ends. A receipt without a row is a call this server never saw end.
 */
export const DESKTOP_TRACE_MIGRATION = `
CREATE TABLE desktop_steps(
  attempt_id TEXT NOT NULL REFERENCES attempts(id),
  n INTEGER NOT NULL,
  receipt_id TEXT UNIQUE REFERENCES gesture_receipts(id),
  action TEXT CHECK(${code('action', 1, 16)}),
  outcome TEXT CHECK(outcome IN (${DESKTOP_OUTCOMES.map(outcome => `'${outcome}'`).join(',')})),
  effect TEXT CHECK(${code('effect', 1, 16)}),
  image INTEGER NOT NULL CHECK(image IN (0, 1)),
  ms INTEGER NOT NULL CHECK(ms >= 0),
  waited_ms INTEGER CHECK(waited_ms >= 0),
  PRIMARY KEY(attempt_id, n),
  CHECK((receipt_id IS NULL) = (action IS NOT NULL)),
  CHECK((action IS NULL) = (outcome IS NULL))
) STRICT;
ALTER TABLE attempts ADD COLUMN desktop_ms INTEGER CHECK(desktop_ms >= 0);
ALTER TABLE attempts ADD COLUMN desktop_closed INTEGER CHECK(desktop_closed IN (0, 1));
`;

/** Erased before the receipts and the attempts they name. */
export const DESKTOP_TRACE_PURGE_ORDER = [['desktop_steps', `attempt_id || ':' || n`]] as const;

export type TracedStep = {
  receiptId: string | null;
  action: string;
  outcome: DesktopOutcome;
  effect: string | null;
  image: boolean;
  ms: number;
  waitedMs: number | null;
};

/** Writes the trace of one turn. A write that fails is told to `onLost` and never thrown: a gesture never depends on its trace. */
export type TurnTrace = {
  /** `cut`: the turn was aborted during the call. Unless the person cancelled it, the server is closing and the duration means nothing. */
  step(step: TracedStep, cut: boolean): void;
  /** The end of the turn. `closed`: its session with GNOME is no longer open. */
  end(closed: boolean): void;
};

export type DesktopTraces = {
  turn(attemptId: string, onLost: () => void): TurnTrace;
  /** The turns of a conversation that used the desktop, oldest first. A turn that still runs is not one of them. */
  turns(botId: string, threadId: string): DesktopTurnTrace[];
  markPurge(attemptTargets: string): void;
};

/** The person took the mouse or the hand back: docs/desktop.md#arrêt-et-reprise-de-la-main. */
const BY_PERSON = new Set(['human', 'held']);

/** How a gesture that left ended, from its receipt. */
export function receiptOutcome(state: ReceiptState, reason: string): DesktopOutcome {
  if (state === 'unverified' || state === 'observed') return 'done';
  if (state !== 'refused') return 'unknown';
  if (reason === 'changed') return 'changed';
  return BY_PERSON.has(reason) ? 'stopped' : 'refused';
}

/** The nearest rank: a duration that was measured, never one between two. */
function percentile(sorted: readonly number[], share: number): number | null {
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? null;
}

const isGesture = (step: DesktopStepView): boolean => step.action !== 'look';

/** The numbers of one turn, from its steps and what its attempt keeps. */
export function measure(steps: readonly DesktopStepView[], turn: Pick<DesktopMeasures, 'totalMs' | 'images' | 'tokens' | 'costUsdMicros'>
  & { cancelled: boolean; closed: boolean }): DesktopMeasures {
  const { cancelled, closed, ...kept } = turn;
  const gestures = steps.filter(isGesture);
  const done = gestures.filter(step => step.outcome === 'done');
  const times = done.flatMap(step => step.ms ?? []).sort((a, b) => a - b);
  const byPerson = cancelled || steps.some(step => step.outcome === 'stopped');
  const ended = closed ? 'closed' : null;
  return {
    ...kept, gestures: gestures.length, done: done.length,
    waitedMs: steps.reduce((sum, step) => sum + (step.waitedMs ?? 0), 0), questions: steps.filter(step => step.waitedMs !== null).length,
    stop: byPerson ? 'person' : ended, p50Ms: percentile(times, 0.5), p95Ms: percentile(times, 0.95),
  };
}

type Reader = Pick<LedgerKit, 'all'>;

const receiptStep = (row: Row): Pick<DesktopStepView, 'action' | 'outcome'> => ({
  action: str(row, 'action'), outcome: receiptOutcome(oneOf(row, 'state', RECEIPT_STATES), str(row, 'reason')),
});

/** The steps of a turn, in order. A receipt that no step names takes its place among the others, without a duration. */
function stepsOf({ all }: Reader, attemptId: string): { steps: DesktopStepView[]; images: number } {
  const receipts = all(`SELECT id, action, state, reason FROM gesture_receipts WHERE surface = 'desktop' AND attempt_id = ? ORDER BY rowid`, attemptId);
  const rows = all('SELECT * FROM desktop_steps WHERE attempt_id = ? ORDER BY n', attemptId);
  const steps: DesktopStepView[] = [];
  const unseen = (until: string | null) => {
    while (receipts[0] && str(receipts[0], 'id') !== until) steps.push({ ...receiptStep(receipts.shift()!), effect: null, ms: null, waitedMs: null });
  };
  for (const row of rows) {
    const receiptId = strOrNull(row, 'receipt_id');
    if (receiptId) unseen(receiptId);
    const receipt = receiptId ? receipts.shift() : undefined;
    const what = receipt ? receiptStep(receipt) : { action: str(row, 'action'), outcome: oneOf(row, 'outcome', DESKTOP_OUTCOMES) };
    steps.push({ ...what, effect: strOrNull(row, 'effect'), ms: int(row, 'ms'), waitedMs: intOrNull(row, 'waited_ms') });
  }
  unseen(null);
  return { steps, images: rows.filter(row => int(row, 'image') === 1).length };
}

/** API engines bill each request: one count or cost missing leaves the sum unknown. The others report the tokens of the whole turn. */
const TURNS = `SELECT a.id, a.state, a.desktop_ms, a.desktop_closed, COALESCE(reply.id, request.id) AS message_id,
    CASE WHEN EXISTS(SELECT 1 FROM usage_ledger u WHERE u.attempt_id = a.id)
      THEN (SELECT CASE WHEN COUNT(*) = COUNT(u.input_tokens + u.output_tokens) THEN SUM(u.input_tokens + u.output_tokens) END
        FROM usage_ledger u WHERE u.attempt_id = a.id)
      ELSE json_extract(a.usage, '$.total.total') END AS tokens,
    (SELECT CASE WHEN COUNT(*) = COUNT(u.cost_usd_micros) THEN SUM(u.cost_usd_micros) END FROM usage_ledger u WHERE u.attempt_id = a.id) AS cost
  FROM attempts a JOIN works w ON w.id = a.work_id JOIN messages request ON request.id = w.request_message_id
    LEFT JOIN messages reply ON reply.attempt_id = a.id
  WHERE a.state <> 'running' AND (EXISTS(SELECT 1 FROM desktop_steps s WHERE s.attempt_id = a.id)
    OR EXISTS(SELECT 1 FROM gesture_receipts g WHERE g.work_id = w.id AND g.attempt_id = a.id AND g.surface = 'desktop'))`;

/** The turns that used the desktop, oldest first: of one conversation, or of the whole database. It only reads. */
export function readDesktopTurns(read: Reader, place?: { botId: string; threadId: string }): DesktopTurnTrace[] {
  const rows = place
    ? read.all(`${TURNS} AND request.bot_id = ? AND COALESCE(request.chat_thread_id, request.bot_id) = ? ORDER BY a.rowid`, place.botId, place.threadId)
    : read.all(`${TURNS} ORDER BY a.rowid`);
  return rows.map(row => {
    const attemptId = str(row, 'id');
    const { steps, images } = stepsOf(read, attemptId);
    return {
      attemptId, messageId: str(row, 'message_id'), steps,
      measures: measure(steps, {
        images, totalMs: intOrNull(row, 'desktop_ms'), tokens: intOrNull(row, 'tokens'), costUsdMicros: intOrNull(row, 'cost'),
        cancelled: str(row, 'state') === 'cancelled', closed: intOrNull(row, 'desktop_closed') === 1,
      }),
    };
  });
}

export function createDesktopTraces(kit: Pick<LedgerKit, 'get' | 'all' | 'run' | 'changed'>): DesktopTraces {
  const { get, run } = kit;
  /** Turns whose engine has not returned: a cancelled one keeps its end to come. */
  const open = new Set<string>();
  const running = (attemptId: string) => get(`SELECT 1 AS x FROM attempts WHERE id = ? AND state = 'running'`, attemptId) !== undefined;
  return {
    turn(attemptId, onLost) {
      const startedAt = performance.now();
      open.add(attemptId);
      const write = (body: () => void) => {
        try {
          body();
        } catch {
          onLost();
        }
      };
      return {
        step: (step, cut) => write(() => {
          if (cut && running(attemptId)) return;
          const { receiptId } = step;
          run(`INSERT INTO desktop_steps(attempt_id, n, receipt_id, action, outcome, effect, image, ms, waited_ms)
            SELECT ?, COALESCE(MAX(n), 0) + 1, ?, ?, ?, ?, ?, ?, ? FROM desktop_steps WHERE attempt_id = ?`,
          attemptId, receiptId, receiptId ? null : step.action, receiptId ? null : step.outcome, step.effect, Number(step.image), step.ms, step.waitedMs,
          attemptId);
        }),
        end: closed => write(() => {
          open.delete(attemptId);
          run('UPDATE attempts SET desktop_ms = ?, desktop_closed = ? WHERE id = ?', Math.round(performance.now() - startedAt), Number(closed), attemptId);
          if (!running(attemptId)) kit.changed();
        }),
      };
    },
    turns: (botId, threadId) => readDesktopTurns(kit, { botId, threadId }).filter(turn => !open.has(turn.attemptId)),
    markPurge(attemptTargets) {
      run(`INSERT OR IGNORE INTO purge_target(tbl, id) SELECT 'desktop_steps', attempt_id || ':' || n FROM desktop_steps
        WHERE attempt_id IN (${attemptTargets})`);
    },
  };
}
