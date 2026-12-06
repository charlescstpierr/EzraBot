import { AUDIT_TRIGGERS } from '../../src/tool-ledger.js';
import { UNDO_V23 } from './undo-v23.js';

/**
 * Takes a current database back to schema v21, for tests that rewind it to an older version by hand.
 * A thread rule becomes the v21 `conversation` rule of its bot; an archived rule gets its v21 scope back.
 */
export const UNDO_V22 = `${UNDO_V23}
PRAGMA foreign_keys=OFF;
DROP TRIGGER tool_audit_log_source;
DROP TRIGGER tool_audit_log_new;
DROP TRIGGER tool_audit_log_immutable;
DROP TRIGGER tool_audit_log_kept;
ALTER TABLE tool_audit_log DROP COLUMN source_kind;
CREATE TABLE tool_approval_rules_v21(
  id TEXT PRIMARY KEY,
  toolkit TEXT NOT NULL CHECK(length(toolkit) > 0),
  tool_slug TEXT NOT NULL CHECK(length(tool_slug) > 0 AND substr(upper(tool_slug), 1, 9) <> 'COMPOSIO_'),
  bot_id TEXT REFERENCES bots(id),
  scope TEXT NOT NULL CHECK(scope IN ('conversation','always')),
  allowed_class TEXT NOT NULL CHECK(allowed_class = 'read'),
  after_proposal_seq INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  CHECK((scope = 'conversation') = (bot_id IS NOT NULL))
) STRICT;
INSERT INTO tool_approval_rules_v21(rowid, id, toolkit, tool_slug, bot_id, scope, allowed_class, after_proposal_seq, created_at, revoked_at)
  SELECT rowid, id, toolkit, tool_slug, bot_id, CASE scope WHEN 'legacy' THEN legacy_scope WHEN 'thread' THEN 'conversation' ELSE 'always' END,
    allowed_class, after_proposal_seq, created_at, revoked_at FROM tool_approval_rules ORDER BY rowid;
DROP TABLE tool_approval_rules;
ALTER TABLE tool_approval_rules_v21 RENAME TO tool_approval_rules;
CREATE UNIQUE INDEX tool_approval_rules_active ON tool_approval_rules(toolkit, tool_slug, ifnull(bot_id, '')) WHERE revoked_at IS NULL;
CREATE TRIGGER tool_approval_rules_start BEFORE INSERT ON tool_approval_rules
  WHEN NEW.revoked_at IS NOT NULL OR EXISTS(SELECT 1 FROM bots WHERE id = NEW.bot_id AND deleted_at IS NOT NULL)
    OR NEW.after_proposal_seq < ifnull((SELECT seq FROM sqlite_sequence WHERE name = 'tool_proposal_order'), 0)
    OR EXISTS(SELECT 1 FROM tool_approval_rules r WHERE r.id = NEW.id OR r.rowid = NEW.rowid
      OR (r.revoked_at IS NULL AND r.toolkit = NEW.toolkit AND r.tool_slug = NEW.tool_slug AND r.bot_id IS NEW.bot_id))
  BEGIN SELECT RAISE(ABORT, 'a rule starts active, new, for a live bot and later proposals'); END;
CREATE TRIGGER tool_approval_rules_frozen BEFORE UPDATE ON tool_approval_rules
  WHEN OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.id IS NOT OLD.id OR NEW.toolkit IS NOT OLD.toolkit OR NEW.tool_slug IS NOT OLD.tool_slug
    OR NEW.bot_id IS NOT OLD.bot_id OR NEW.scope IS NOT OLD.scope OR NEW.allowed_class IS NOT OLD.allowed_class OR NEW.created_at IS NOT OLD.created_at
    OR NEW.after_proposal_seq IS NOT OLD.after_proposal_seq
  BEGIN SELECT RAISE(ABORT, 'a rule can only be revoked, once'); END;
CREATE TRIGGER tool_approval_rules_kept BEFORE DELETE ON tool_approval_rules
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'tool_approval_rules' AND t.id = OLD.id)
  BEGIN SELECT RAISE(ABORT, 'rules are kept'); END;
${AUDIT_TRIGGERS}
PRAGMA foreign_keys=ON;
`;
