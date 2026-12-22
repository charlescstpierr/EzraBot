import { int, oneOf, str, strOrNull, type Row } from './sql-rows.js';
import type { PriorReplies, WithdrawalView } from './tools-protocol.js';

// docs/composio.md#reprise-des-anciennes-réponses

type SqlValue = string | number | null;

export type ReplyReuseKit = {
  get: (text: string, ...params: SqlValue[]) => Row | undefined;
  all: (text: string, ...params: SqlValue[]) => Row[];
  run: (text: string, ...params: SqlValue[]) => number;
  now: () => string;
};

export type ReplyReuse = {
  /** Runs with the withdrawal: freezes the replies that may quote the right, and holds them until the person decides. */
  withdraw: (grantId: string) => void;
  /** Records the person's choice on a withdrawn right. False when it would bring back replies already excluded. */
  decide: (grantId: string, reuse: PriorReplies['reuse']) => boolean;
  /** This reply may not reach a model: one of the rights in its range is undecided or excluded. */
  withheld: (attemptId: string) => boolean;
  /** This running turn itself received a read of a right whose replies are withheld. */
  readWithheld: (attemptId: string) => boolean;
  /** The turns whose text this saved version may carry. A version written by hand carries those before it. */
  authorsOf: (versionId: string) => string[];
  /** Withdrawn rights of live bots whose replies wait for a choice, oldest first. */
  pending: () => WithdrawalView[];
  markPurge: (erasedAttempts: string) => void;
};

export const REPLY_REUSE_MIGRATION = `
CREATE TABLE grant_withdrawals(
  grant_id TEXT PRIMARY KEY,
  reuse TEXT NOT NULL CHECK(reuse IN ('pending','keep','exclude')),
  withdrawn_at TEXT NOT NULL,
  decided_at TEXT,
  CHECK((reuse = 'pending') = (decided_at IS NULL))
) STRICT;
CREATE TABLE withdrawn_replies(
  grant_id TEXT NOT NULL REFERENCES grant_withdrawals(grant_id),
  attempt_id TEXT NOT NULL REFERENCES attempts(id),
  PRIMARY KEY(grant_id, attempt_id)
) STRICT;
CREATE INDEX withdrawn_replies_by_attempt ON withdrawn_replies(attempt_id);
CREATE TRIGGER grant_withdrawals_revoked BEFORE INSERT ON grant_withdrawals
  WHEN NOT EXISTS(SELECT 1 FROM tool_grants g WHERE g.id = NEW.grant_id AND g.revoked_at IS NOT NULL)
  BEGIN SELECT RAISE(ABORT, 'only a withdrawn grant holds replies'); END;
CREATE TRIGGER grant_withdrawals_forward BEFORE UPDATE ON grant_withdrawals
  WHEN NEW.grant_id IS NOT OLD.grant_id OR NEW.withdrawn_at IS NOT OLD.withdrawn_at OR NEW.reuse = 'pending' OR OLD.reuse = 'exclude'
  BEGIN SELECT RAISE(ABORT, 'an exclusion is final and a choice is never undone'); END;
CREATE TRIGGER grant_withdrawals_kept BEFORE DELETE ON grant_withdrawals
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'grant_withdrawals' AND t.id = OLD.grant_id)
  BEGIN SELECT RAISE(ABORT, 'withdrawals are kept'); END;
CREATE TRIGGER withdrawn_replies_frozen BEFORE UPDATE ON withdrawn_replies BEGIN SELECT RAISE(ABORT, 'a range is frozen'); END;
CREATE TRIGGER withdrawn_replies_kept BEFORE DELETE ON withdrawn_replies
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'withdrawn_replies' AND t.id = OLD.grant_id || ':' || OLD.attempt_id)
  BEGIN SELECT RAISE(ABORT, 'a range is frozen'); END;
`;

export const REPLY_REUSE_PURGE_ORDER = [
  ['withdrawn_replies', `grant_id || ':' || attempt_id`],
  ['grant_withdrawals', 'grant_id'],
] as const;

const PLACED = `SELECT a.id, a.rowid AS position, COALESCE(m.chat_thread_id, m.bot_id) AS thread, s.version_id
  FROM attempts a JOIN works w ON w.id = a.work_id JOIN messages m ON m.id = w.request_message_id
    LEFT JOIN message_sources s ON s.message_id = m.id`;
/** A failed or stopped turn left no reply, so it carries nothing further. */
const LEAVES_REPLY = `a.state IN ('succeeded','running')`;
/** A result the provider returned inside its own turn, by a rule. One approved by hand reaches a later report turn instead. */
const READ_IN_TURN = `e.summary IS NOT NULL AND e.report IN ('none','done')
  AND NOT EXISTS(SELECT 1 FROM attempts r WHERE r.tool_execution_id = e.id)`;
const WITHHELD = `SELECT 1 AS x FROM withdrawn_replies r JOIN grant_withdrawals g ON g.grant_id = r.grant_id WHERE r.attempt_id = ? AND g.reuse <> 'keep'`;

export function createReplyReuse({ get, all, run, now }: ReplyReuseKit): ReplyReuse {
  const reuseOf = (grantId: string) => {
    const row = get('SELECT reuse FROM grant_withdrawals WHERE grant_id = ?', grantId);
    return row ? oneOf(row, 'reuse', ['pending', 'keep', 'exclude'] as const) : null;
  };

  function authorsOf(versionId: string): string[] {
    const version = get('SELECT work_id, n, attempt_id FROM versions WHERE id = ?', versionId);
    if (!version) return [];
    const author = strOrNull(version, 'attempt_id');
    return author !== null ? [author] : all('SELECT DISTINCT attempt_id FROM versions WHERE work_id = ? AND n < ? AND attempt_id IS NOT NULL',
      str(version, 'work_id'), int(version, 'n')).map(row => str(row, 'attempt_id'));
  }

  /**
   * In each thread a read of this right reached, every turn from that one on. A request that cites a saved version of the
   * range carries it into its own thread, from that request on.
   */
  function rangeOf(grantId: string): Set<string> {
    const citations = all(`${PLACED} WHERE s.version_id IS NOT NULL AND ${LEAVES_REPLY}`)
      .map(row => ({ row, authors: authorsOf(str(row, 'version_id')) }));
    const range = new Set<string>();
    const starts = new Map<string, number>();
    let reached = all(`${PLACED} WHERE ${LEAVES_REPLY} AND (
      a.tool_execution_id IN (SELECT e.id FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id
        WHERE p.grant_id = ?1 AND e.summary IS NOT NULL)
      OR a.id IN (SELECT p.attempt_id FROM tool_proposals p JOIN tool_executions e ON e.proposal_id = p.id
        WHERE p.grant_id = ?1 AND ${READ_IN_TURN}))`, grantId);
    while (reached.length) {
      for (const row of reached) starts.set(str(row, 'thread'), Math.min(int(row, 'position'), starts.get(str(row, 'thread')) ?? Infinity));
      for (const [thread, start] of starts) {
        const turns = all(`${PLACED} WHERE ${LEAVES_REPLY} AND COALESCE(m.chat_thread_id, m.bot_id) = ? AND a.rowid >= ?`, thread, start);
        for (const row of turns) range.add(str(row, 'id'));
      }
      reached = citations.filter(({ row, authors }) => !range.has(str(row, 'id')) && authors.some(author => range.has(author))).map(({ row }) => row);
    }
    return range;
  }

  function hold(grantId: string): void {
    const range = rangeOf(grantId);
    if (!range.size) return;
    run(`INSERT OR IGNORE INTO grant_withdrawals(grant_id, reuse, withdrawn_at) VALUES (?, 'pending', ?)`, grantId, now());
    for (const attemptId of range) run('INSERT OR IGNORE INTO withdrawn_replies(grant_id, attempt_id) VALUES (?, ?)', grantId, attemptId);
  }

  return {
    withdraw: hold,
    decide(grantId, reuse) {
      const current = reuseOf(grantId);
      if (current === reuse) return true;
      if (current === 'exclude') return false;
      // Replies written while the old ones were reused may quote them too.
      if (current !== 'pending') hold(grantId);
      run('UPDATE grant_withdrawals SET reuse = ?, decided_at = ? WHERE grant_id = ?', reuse, now(), grantId);
      return true;
    },
    withheld: attemptId => get(WITHHELD, attemptId) !== undefined,
    readWithheld: attemptId => get(`${WITHHELD} AND EXISTS(SELECT 1 FROM tool_proposals p JOIN tool_executions e ON e.proposal_id = p.id
      WHERE p.attempt_id = r.attempt_id AND p.grant_id = r.grant_id AND ${READ_IN_TURN})`, attemptId) !== undefined,
    authorsOf,
    pending: () => all(`SELECT w.grant_id, w.withdrawn_at, g.bot_id, g.toolkit, g.tool_slug, a.alias,
        (SELECT COUNT(*) FROM withdrawn_replies r JOIN messages m ON m.attempt_id = r.attempt_id WHERE r.grant_id = w.grant_id) AS replies
      FROM grant_withdrawals w JOIN tool_grants g ON g.id = w.grant_id JOIN tool_accounts a ON a.id = g.account_id
        JOIN bots b ON b.id = g.bot_id AND b.deleted_at IS NULL
      WHERE w.reuse = 'pending' ORDER BY w.rowid`).filter(row => int(row, 'replies') > 0).map(row => ({
      grantId: str(row, 'grant_id'), botId: str(row, 'bot_id'), toolkit: str(row, 'toolkit'), accountAlias: str(row, 'alias'), toolSlug: str(row, 'tool_slug'),
      withdrawnAt: str(row, 'withdrawn_at'), replies: int(row, 'replies'),
    })),
    markPurge(erasedAttempts) {
      run(`INSERT OR IGNORE INTO purge_target(tbl, id) SELECT 'withdrawn_replies', grant_id || ':' || attempt_id
        FROM withdrawn_replies WHERE attempt_id IN (${erasedAttempts})`);
      run(`INSERT OR IGNORE INTO purge_target(tbl, id) SELECT 'grant_withdrawals', grant_id FROM grant_withdrawals w
        WHERE NOT EXISTS(SELECT 1 FROM withdrawn_replies r WHERE r.grant_id = w.grant_id AND r.attempt_id NOT IN (${erasedAttempts}))`);
    },
  };
}
