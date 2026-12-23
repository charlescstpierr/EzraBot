import { RESERVATION_STATES } from './admission-protocol.js';
import type { Admission } from './admission.js';
import { oneOf, str, strOrNull, type Row } from './sql-rows.js';
import type { LedgerKit } from './tool-ledger.js';

/**
 * Where a gesture acts: the « Navigateur des Bots » or the GNOME desktop (#392). Both share this table and its lock.
 * - `browser`: `session_id` is the « Navigateur des Bots » session id; `instance`, its opening (new at each open, even under the same id).
 *   `read_id` is the `browser.read` permit of the inspection before the PC card, always set.
 * - `desktop`: `session_id` names the shared desktop, stable across GNOME portal sessions, so a lock outlives a new portal session;
 *   `instance` is the portal session the person approved (new at each approval). `read_id` is null: no separate read permit.
 */
export const GESTURE_SURFACES = ['browser', 'desktop'] as const;
export type GestureSurface = (typeof GESTURE_SURFACES)[number];

/**
 * What a receipt knows of one gesture that left. The read before it, if any, and the approval are named by `read_id` and
 * `approval_id`; a gesture stopped before its departure has no receipt, only a released reservation.
 * - `sent`: written with the departure, before the command leaves. No answer yet.
 * - `refused`: the page check refused it after the departure. Nothing acted, and the debit stays.
 * - `unverified`: it acted, and nothing on the page shows an effect. The person checks the page (« à vérifier »).
 * - `observed`: the page changed after it. This never proves a success outside the page.
 * - `unknown`: no reliable answer, or a restart before one. It locks the gestures of its work on its session until the PC clears it.
 */
export const RECEIPT_STATES = ['sent', 'refused', 'unverified', 'observed', 'unknown'] as const;
export type ReceiptState = (typeof RECEIPT_STATES)[number];
export type ReceiptEnd = Exclude<ReceiptState, 'sent'>;

const sqlList = (values: readonly string[]) => values.map(value => `'${value}'`).join(',');
/** A bounded code: lowercase letters and `_` only. No text, address or selector of a page fits in it. */
export const code = (column: string, min: number, max: number) => `length(${column}) BETWEEN ${min} AND ${max} AND NOT ${column} GLOB '*[^a-z_]*'`;
const LOCKING = `(state = 'sent' OR (state = 'unknown' AND cleared_at IS NULL))`;
const LOCK_REASONS: Record<GestureLock, string> = {
  sent: 'Un geste précédent de ce travail dans cette session n’est pas encore terminé.',
  unknown: 'Un geste précédent de ce travail dans cette session n’a pas de réponse fiable.',
};

/**
 * One row per gesture that left: internal ids, state, times and a bounded reason. Never a text, an address or a selector.
 * The lock index lets one gesture with no reliable end per surface, session and work: a new call id cannot pass it.
 */
export const GESTURE_RECEIPTS_MIGRATION = `
CREATE TABLE gesture_receipts(
  id TEXT PRIMARY KEY,
  surface TEXT NOT NULL CHECK(surface IN (${sqlList(GESTURE_SURFACES)})),
  reservation_id TEXT NOT NULL UNIQUE REFERENCES reservations(id),
  read_id TEXT REFERENCES reservations(id),
  approval_id TEXT NOT NULL CHECK(length(approval_id) BETWEEN 1 AND 64),
  bot_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  work_id TEXT NOT NULL REFERENCES works(id),
  attempt_id TEXT NOT NULL REFERENCES attempts(id),
  session_id TEXT NOT NULL CHECK(length(session_id) BETWEEN 1 AND 64),
  instance TEXT NOT NULL CHECK(length(instance) BETWEEN 1 AND 64),
  action TEXT NOT NULL CHECK(${code('action', 1, 16)}),
  state TEXT NOT NULL CHECK(state IN (${sqlList(RECEIPT_STATES)})),
  reason TEXT NOT NULL CHECK(${code('reason', 0, 32)}),
  sent_at TEXT NOT NULL,
  ended_at TEXT,
  cleared_at TEXT,
  CHECK(surface <> 'browser' OR read_id IS NOT NULL),
  CHECK((state = 'sent') = (ended_at IS NULL)),
  CHECK(cleared_at IS NULL OR state = 'unknown')
) STRICT;
CREATE UNIQUE INDEX gesture_receipts_lock ON gesture_receipts(surface, session_id, work_id) WHERE ${LOCKING};
CREATE INDEX gesture_receipts_by_session ON gesture_receipts(surface, session_id);
CREATE INDEX gesture_receipts_by_work ON gesture_receipts(work_id);
CREATE TRIGGER gesture_receipts_insert_sent BEFORE INSERT ON gesture_receipts
  WHEN NEW.state IS NOT 'sent' OR NEW.reason IS NOT '' OR NEW.cleared_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a receipt starts sent'); END;
CREATE TRIGGER gesture_receipts_forward BEFORE UPDATE ON gesture_receipts
  WHEN NEW.id IS NOT OLD.id OR NEW.surface IS NOT OLD.surface OR NEW.reservation_id IS NOT OLD.reservation_id OR NEW.read_id IS NOT OLD.read_id
    OR NEW.approval_id IS NOT OLD.approval_id OR NEW.bot_id IS NOT OLD.bot_id OR NEW.thread_id IS NOT OLD.thread_id OR NEW.work_id IS NOT OLD.work_id
    OR NEW.attempt_id IS NOT OLD.attempt_id OR NEW.session_id IS NOT OLD.session_id OR NEW.instance IS NOT OLD.instance OR NEW.action IS NOT OLD.action
    OR NEW.sent_at IS NOT OLD.sent_at
    OR (NEW.state IS NOT OLD.state AND NOT (OLD.state = 'sent' AND NEW.state <> 'sent'))
    OR (NEW.state IS OLD.state AND (NEW.reason IS NOT OLD.reason OR NEW.ended_at IS NOT OLD.ended_at))
    OR (NEW.cleared_at IS NOT OLD.cleared_at AND NOT (OLD.cleared_at IS NULL AND OLD.state = 'unknown' AND NEW.state = 'unknown'))
  BEGIN SELECT RAISE(ABORT, 'a receipt only moves forward, and only the PC clears an unknown one'); END;
CREATE TRIGGER gesture_receipts_kept BEFORE DELETE ON gesture_receipts
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'gesture_receipts' AND t.id = OLD.id)
  BEGIN SELECT RAISE(ABORT, 'a receipt is erased only with its conversation'); END;
`;

/**
 * One gesture the PC approved, as the desk departs it. `reservationId` holds its right to act; `readId`, the read before the approval,
 * which a browser gesture always has.
 */
export type GestureTicket = ({ surface: 'browser'; readId: string } | { surface: 'desktop'; readId: string | null }) & {
  reservationId: string;
  approvalId: string;
  botId: string;
  threadId: string;
  workId: string;
  attemptId: string;
  sessionId: string;
  instance: string;
  action: string;
};

/** What holds the gestures of a work on a session: one still finishing (`sent`), or one with no reliable end the PC has not cleared. */
export type GestureLock = 'sent' | 'unknown';
export type GestureDeparture = { ok: true; receiptId: string } | { ok: false; locked: boolean; reason: string };

/** What the PC sees of a session's receipt: no page text, address or selector. `locked`: no new gesture of its work leaves there. */
export type ReceiptView = { id: string; surface: GestureSurface; action: string; state: ReceiptState; sentAt: string; endedAt: string | null; locked: boolean };
/** A receipt with the work it belongs to: the PC finds its conversation from the work. */
export type WorkReceiptView = ReceiptView & { workId: string };

export type GestureReceipts = {
  /** What locks the gestures of this work on this session, or null when nothing does. */
  lock(surface: GestureSurface, sessionId: string, workId: string): GestureLock | null;
  /**
   * The departure, in one synchronous transaction: the lock, the one-use permit of the reservation and the receipt `sent`.
   * Nothing waits inside it. The caller sends its command right after, with no wait.
   */
  depart(ticket: GestureTicket): GestureDeparture;
  /** Ends a `sent` receipt and settles its permit in one transaction. A receipt that already ended keeps its end. */
  end(receiptId: string, state: ReceiptEnd, reason: string): ReceiptState | null;
  /** After a restart: each receipt still `sent` becomes `unknown`, and keeps its lock. */
  recover(): number;
  /** The receipt that locks this session, else the last one of this instance. */
  latest(surface: GestureSurface, sessionId: string, instance: string): ReceiptView | null;
  /** The unknown receipts of this session that still lock their work, oldest first. */
  locks(surface: GestureSurface, sessionId: string): WorkReceiptView[];
  /** One receipt of this session, kept as it is after its lock is lifted. */
  find(surface: GestureSurface, sessionId: string, receiptId: string): WorkReceiptView | null;
  /** The person checked the page on the PC: lifts the lock of one unknown receipt of this session. */
  clear(surface: GestureSurface, sessionId: string, receiptId: string): boolean;
  /** Lists the receipts of erased works in `purge_target`. */
  markPurge(erasedWorks: string): void;
};

const viewOf = (row: Row): ReceiptView => {
  const state = oneOf(row, 'state', RECEIPT_STATES);
  const cleared = strOrNull(row, 'cleared_at');
  return {
    id: str(row, 'id'), surface: oneOf(row, 'surface', GESTURE_SURFACES), action: str(row, 'action'), state,
    sentAt: str(row, 'sent_at'), endedAt: strOrNull(row, 'ended_at'), locked: state === 'sent' || (state === 'unknown' && cleared === null),
  };
};

const workViewOf = (row: Row): WorkReceiptView => ({ ...viewOf(row), workId: str(row, 'work_id') });

export function createGestureReceipts(
  kit: Pick<LedgerKit, 'get' | 'all' | 'run' | 'transaction' | 'now' | 'newId'>, admission: Pick<Admission, 'depart' | 'settle'>,
): GestureReceipts {
  const { get, all, run, now } = kit;
  const reservation = (id: string) => get('SELECT capability, target_kind, target_id, target_revision, state FROM reservations WHERE id = ?', id);
  const lock = (surface: GestureSurface, sessionId: string, workId: string): GestureLock | null => {
    const row = get(`SELECT state FROM gesture_receipts WHERE surface = ? AND session_id = ? AND work_id = ? AND ${LOCKING}`, surface, sessionId, workId);
    if (!row) return null;
    return str(row, 'state') === 'sent' ? 'sent' : 'unknown';
  };

  return {
    lock,
    depart(ticket) {
      return kit.transaction((): GestureDeparture => {
        const held = lock(ticket.surface, ticket.sessionId, ticket.workId);
        if (held) return { ok: false, locked: true, reason: LOCK_REASONS[held] };
        const row = reservation(ticket.reservationId);
        if (!row || oneOf(row, 'state', RESERVATION_STATES) !== 'reserved') {
          return { ok: false, locked: false, reason: 'Le droit d’agir de ce geste n’est plus réservé.' };
        }
        const revision = strOrNull(row, 'target_revision');
        if (revision === null) return { ok: false, locked: false, reason: 'Le droit d’agir de ce geste n’est pas lié à un outil.' };
        const departure = admission.depart(str(row, 'capability'), { kind: 'service', id: str(row, 'target_id'), revision });
        if (!departure.ok) return { ok: false, locked: false, reason: departure.reason };
        const receiptId = kit.newId('rcp');
        run(`INSERT INTO gesture_receipts(id, surface, reservation_id, read_id, approval_id, bot_id, thread_id, work_id, attempt_id, session_id, instance,
            action, state, reason, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', '', ?)`,
        receiptId, ticket.surface, ticket.reservationId, ticket.readId, ticket.approvalId, ticket.botId, ticket.threadId, ticket.workId, ticket.attemptId,
        ticket.sessionId, ticket.instance, ticket.action, now());
        return { ok: true, receiptId };
      });
    },
    end(receiptId, state, reason) {
      return kit.transaction((): ReceiptState | null => {
        const row = get('SELECT state, reservation_id FROM gesture_receipts WHERE id = ?', receiptId);
        if (!row) return null;
        const current = oneOf(row, 'state', RECEIPT_STATES);
        if (current !== 'sent') return current;
        run(`UPDATE gesture_receipts SET state = ?, reason = ?, ended_at = ? WHERE id = ? AND state = 'sent'`, state, reason, now(), receiptId);
        const permit = reservation(str(row, 'reservation_id'));
        if (permit) admission.settle(str(permit, 'capability'), { kind: 'service', id: str(permit, 'target_id') }, state === 'unknown' ? 'unknown' : 'ended');
        return state;
      });
    },
    recover() {
      return run(`UPDATE gesture_receipts SET state = 'unknown', reason = 'restart', ended_at = ? WHERE state = 'sent'`, now());
    },
    latest(surface, sessionId, instance) {
      const row = get(`SELECT * FROM gesture_receipts WHERE surface = ? AND session_id = ? AND (${LOCKING} OR instance = ?)
        ORDER BY ${LOCKING} DESC, rowid DESC LIMIT 1`, surface, sessionId, instance);
      return row ? viewOf(row) : null;
    },
    locks(surface, sessionId) {
      return all(`SELECT * FROM gesture_receipts WHERE surface = ? AND session_id = ? AND state = 'unknown' AND cleared_at IS NULL ORDER BY rowid`,
        surface, sessionId).map(workViewOf);
    },
    find(surface, sessionId, receiptId) {
      const row = get('SELECT * FROM gesture_receipts WHERE id = ? AND surface = ? AND session_id = ?', receiptId, surface, sessionId);
      return row ? workViewOf(row) : null;
    },
    clear(surface, sessionId, receiptId) {
      return run(`UPDATE gesture_receipts SET cleared_at = ? WHERE id = ? AND surface = ? AND session_id = ? AND state = 'unknown' AND cleared_at IS NULL`,
        now(), receiptId, surface, sessionId) === 1;
    },
    markPurge(erasedWorks) {
      run(`INSERT OR IGNORE INTO purge_target(tbl, id) SELECT 'gesture_receipts', id FROM gesture_receipts WHERE work_id IN (${erasedWorks})`);
    },
  };
}
