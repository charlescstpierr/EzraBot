import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Ajv as AjvClass } from 'ajv';
import type { Admission } from './admission.js';
import { ORIGIN_KINDS, SOURCE_KINDS, type OriginKind, type SourceKind } from './admission-protocol.js';
import {
  AUDIT_ACTORS,
  AUDIT_DECISIONS,
  LEGACY_SCOPES,
  RULE_SCOPES,
  LIVE_CHECKS,
  classifyToolAction,
  evaluateApprovalPolicy,
  ruleCovers,
  type ApprovalRule,
  type AuditActor,
  type AuditDecision,
  type AuditEntry,
  type PolicyTarget,
  type RuleCreate,
  type WhatIf,
  type WhatIfRequest,
} from './approval-policy.js';
import type { Connections } from './connection.js';
import type { ReceiptContext } from './context.js';
import type { ToolCall, ToolReply } from './engine.js';
import type { MemoryLedger } from './memory-ledger.js';
import type { WorkState } from './protocol.js';
import type { ReplyReuse } from './reply-reuse.js';
import type { FrozenSource, Sources } from './source.js';
import { int, oneOf, oneOfOrNull, str, strOrNull, type Row } from './sql-rows.js';
import {
  ACCOUNT_STATUSES,
  ACTION_CLASSES,
  EXECUTION_STATES,
  REPORT_STATES,
  STALE_REASONS,
  TOOL_LIMITS,
  TOOL_SLUG,
  ToolResultSchema,
  isMetaTool,
  type AccountStatus,
  type ActionClass,
  type ConnectionView,
  type ExecutionView,
  type GrantView,
  type LinkView,
  type SourceView,
  type StaleReason,
  type ToolCommand,
  type PriorReplies,
  type ToolCommandOf,
  type ToolOutcome,
  type ToolProposalView,
  type ToolRefusalCode,
  type ToolResult,
  type ToolsStatus,
  type ToolsView,
} from './tools-protocol.js';

export type AccountFacts = { id: string; toolkit: string; alias: string; status: AccountStatus };

export type RawToolFacts = { slug: string; toolkit: string; name: string; description: string; tags?: readonly string[]; version: string | null; inputSchema: unknown };

export type LiveFacts = { account: AccountFacts | null; tools: readonly RawToolFacts[] };

export type AccountReading = { kind: 'found'; account: AccountFacts } | { kind: 'absent' } | { kind: 'unreachable' };

export type GrantSnapshot = {
  grantId: string;
  toolkit: string;
  accountId: string;
  toolSlug: string;
  version: string;
  schemaSha256: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type Pin = { proposalId: string; toolkit: string; accountId: string; toolSlug: string; version: string; schemaSha256: string };

/** The single right to send one approved action. Its row is already `dispatching`. `readOnly`: a rule approved it as a read. */
export type DispatchPermit = { executionId: string; pin: Pin; arguments: Record<string, unknown>; readOnly: boolean };

/** One MCP read decision, written to the audit log without a proposal. `sourceKind`: the origin of the request that asked for it. */
export type McpAudit = { serverId: string; toolName: string; decision: 'approved_rule' | 'blocked_policy'; actionClass: ActionClass; reason: string; sourceKind: SourceKind };
/** A built-in read is always of class `read`. */
export type BuiltinAudit = { toolkit: 'builtin:web' | 'builtin:browser'; toolName: string; decision: 'approved_rule' | 'blocked_policy'; reason: string; sourceKind: SourceKind };

export type SendResult =
  /** Certain: the provider never received the action. */
  | { kind: 'not_sent'; reason: 'session' | 'tool_absent' | 'version_missing' | 'schema_changed' }
  | { kind: 'completed' | 'failed' | 'blocked'; data: unknown; error: string | null; logId: string }
  | { kind: 'input_required' }
  /** The request left, or may have left, and no trustworthy answer came back. Never resent. */
  | { kind: 'unknown'; category: 'timeout' | 'transport' | 'response' };

export type InlineStep = { kind: 'reply'; reply: ToolReply } | { kind: 'dispatch'; permit: DispatchPermit };

export type TurnIdentity = { workId: string; attemptId: string; botId: string; toolGrants: readonly GrantSnapshot[] };

export type ReportClaim = {
  executionId: string;
  workId: string;
  botId: string;
  threadBotId: string;
  requestMessageId: string;
  requestSeq: number;
  requestText: string;
  /** The turn whose reply the receipt repeats. Null when that reply is withheld. */
  repliedBy: string | null;
  receipt: ReceiptContext;
};

type SqlValue = string | number | null;

export type LedgerKit = {
  get(text: string, ...params: SqlValue[]): Row | undefined;
  all(text: string, ...params: SqlValue[]): Row[];
  run(text: string, ...params: SqlValue[]): number;
  transaction<T>(body: () => T): T;
  now(): string;
  newId(prefix: string): string;
  changed(): void;
  sign(payload: unknown): string;
};

export type RuleFailure = { ok: false; code: 'invalid_command' | 'not_found' | 'invalid_transition' | 'approval_mismatch'; message: string };
export type RuleOutcome = { ok: true; rule: ApprovalRule } | RuleFailure;
export type WhatIfOutcome = { ok: true; whatIf: WhatIf } | RuleFailure;

export type ToolLedger = {
  readonly ownerId: string;
  view(status: ToolsStatus): ToolsView;
  /** Applies one PC command. The same `requestId` with the same content returns the first receipt. */
  apply(command: ToolCommand, live: LiveFacts | null): ToolOutcome;
  /** `connectionId`: the request whose card started this link. It shows this link from now on. */
  recordLink(link: { linkId: string; toolkit: string; accountId: string; connectionId?: string }): void;
  connection(connectionId: string): ConnectionView | null;
  link(linkId: string): LinkView | null;
  observeAccount(account: AccountFacts): void;
  account(accountId: string): AccountFacts | null;
  grantsFor(botId: string): GrantSnapshot[];
  isGrantActive(grantId: string): boolean;
  /** This turn's reply may quote a withdrawn right, and the person has not kept it. */
  repliesWithheld(attemptId: string): boolean;
  isProposalGrantActive(proposalId: string): boolean;
  isReceiptGrantActive(executionId: string): boolean;
  propose(turn: TurnIdentity, call: ToolCall): ToolReply;
  /** True when an active rule may let this read run inside its own turn. False sends the call the ordinary way, to `propose`. */
  inlineRule(turn: TurnIdentity, call: ToolCall): boolean;
  /**
   * Records the call and judges it at once, inside its running turn, with the same checks as `approveByRule`.
   * Approved, it comes back already `dispatching`; blocked, it stays a draft that waits for the PC like any proposal.
   */
  proposeByRule(turn: TurnIdentity, call: ToolCall, live: LiveFacts | null): InlineStep;
  /** The origin of this work's request. Null when it cannot be read. */
  originOf(workId: string): OriginKind | null;
  peek(proposalId: string): Pin | null;
  nextApproved(): { executionId: string; pin: Pin } | null;
  /** Consumes the approval durably before any network call, or voids it when a check fails. */
  claimDispatch(executionId: string, reading: AccountReading): DispatchPermit | null;
  /** `inTurn`: the result went back to the model in the turn that asked for it. Its report waits for that turn's end. */
  settle(permit: DispatchPermit, result: SendResult, inTurn?: boolean): void;
  /** The turn saved its reply: that reply is the report of the reads it ran inline. A turn without a reply leaves them unreported and visible. */
  reportInlineReads(attemptId: string): void;
  recordMcpAudit(entry: McpAudit): AuditEntry;
  recordBuiltinAudit(entry: BuiltinAudit): AuditEntry;

  nextReport(): ReportClaim | null;
  beginReport(executionId: string): void;
  endReport(executionId: string, report: 'done' | 'failed' | 'suppressed'): WorkState;
  cancelReport(workId: string): WorkState | null;
  hasLiveExecution(workId: string): boolean;
  /** This document got a new version: every action prepared from it that has not left is closed, and nothing is sent. */
  sourceMoved(workId: string): void;
  /** A memory source was corrected, excluded or forgotten: every action prepared by a turn whose memory no longer holds, and that has not left, is closed. */
  memoryMoved(): void;
  syncDrafts(): void;
  recover(): number;
  blocksPurge(botId: string, erasedWorks: string): boolean;
  markPurge(botId: string, erasedWorks: string): void;

  listRules(): ApprovalRule[];
  /** Only a read pinned to an active grant is ever accepted. The same active rule asked twice returns the first one. */
  createRule(input: RuleCreate): RuleOutcome;
  /** What the policy decides for a proposal, or for the next equivalent one under a draft rule. Reads only: it writes nothing and calls no provider. */
  whatIf(request: WhatIfRequest): WhatIfOutcome;
  revokeRule(ruleId: string): RuleOutcome;
  /** Newest first. */
  listAudit(limit: number): AuditEntry[];
  /** Open proposals that an active rule may cover and that the policy has not judged yet. */
  ruleCandidates(): Pin[];
  /** Judges one proposal once: approves it by rule with the same checks as a PC click, or records why it waits for the PC. */
  approveByRule(proposalId: string, live: LiveFacts | null): AuditEntry | null;
  /** Open proposals shown on the PC that no rule is left to judge: each one waits for a person. */
  awaitingPerson(): Array<{ proposalId: string; toolSlug: string }>;
};

export const TOOL_MIGRATION = `
ALTER TABLE attempts ADD COLUMN tool_execution_id TEXT;
CREATE TABLE tool_accounts(
  id TEXT PRIMARY KEY,
  toolkit TEXT NOT NULL,
  alias TEXT NOT NULL,
  status TEXT NOT NULL,
  checked_at TEXT NOT NULL
) STRICT;
CREATE TABLE tool_links(
  id TEXT PRIMARY KEY,
  toolkit TEXT NOT NULL,
  account_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','active','failed')),
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE tool_grants(
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  toolkit TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES tool_accounts(id),
  tool_slug TEXT NOT NULL,
  version TEXT NOT NULL CHECK(length(version) > 0),
  schema_sha256 TEXT NOT NULL,
  input_schema TEXT NOT NULL CHECK(json_valid(input_schema)),
  description TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;
CREATE UNIQUE INDEX tool_grants_active ON tool_grants(bot_id, tool_slug) WHERE revoked_at IS NULL;
CREATE TRIGGER tool_grants_one_account BEFORE INSERT ON tool_grants
  WHEN EXISTS(SELECT 1 FROM tool_grants g WHERE g.bot_id = NEW.bot_id AND g.toolkit = NEW.toolkit AND g.revoked_at IS NULL AND g.account_id IS NOT NEW.account_id)
  BEGIN SELECT RAISE(ABORT, 'one account per bot and service'); END;
CREATE TRIGGER tool_grants_no_meta BEFORE INSERT ON tool_grants WHEN substr(upper(NEW.tool_slug), 1, 9) = 'COMPOSIO_'
  BEGIN SELECT RAISE(ABORT, 'provider meta tools are never granted'); END;
CREATE TRIGGER tool_grants_live_bot BEFORE INSERT ON tool_grants
  WHEN EXISTS(SELECT 1 FROM bots WHERE id = NEW.bot_id AND deleted_at IS NOT NULL)
  BEGIN SELECT RAISE(ABORT, 'bot is deleted'); END;
CREATE TRIGGER tool_grants_frozen BEFORE UPDATE ON tool_grants
  WHEN OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.id IS NOT OLD.id OR NEW.bot_id IS NOT OLD.bot_id OR NEW.toolkit IS NOT OLD.toolkit
    OR NEW.account_id IS NOT OLD.account_id OR NEW.tool_slug IS NOT OLD.tool_slug OR NEW.version IS NOT OLD.version
    OR NEW.schema_sha256 IS NOT OLD.schema_sha256 OR NEW.input_schema IS NOT OLD.input_schema OR NEW.description IS NOT OLD.description
    OR NEW.granted_at IS NOT OLD.granted_at
  BEGIN SELECT RAISE(ABORT, 'a grant can only be revoked, once'); END;
CREATE TRIGGER tool_grants_kept BEFORE DELETE ON tool_grants
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'tool_grants' AND t.id = OLD.id)
  BEGIN SELECT RAISE(ABORT, 'grants are kept'); END;

CREATE TABLE tool_proposals(
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  work_id TEXT NOT NULL REFERENCES works(id),
  attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id),
  call_id TEXT NOT NULL,
  grant_id TEXT NOT NULL REFERENCES tool_grants(id),
  toolkit TEXT NOT NULL,
  account_id TEXT NOT NULL,
  tool_slug TEXT NOT NULL,
  version TEXT NOT NULL,
  schema_sha256 TEXT NOT NULL,
  arguments TEXT NOT NULL CHECK(json_valid(arguments)),
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('drafted','open','approved','refused','stale')),
  stale_reason TEXT CHECK(stale_reason IS NULL OR stale_reason IN ('turn_failed','grant_changed','account_inactive','schema_changed')),
  created_at TEXT NOT NULL,
  closed_at TEXT,
  CHECK((state = 'stale') = (stale_reason IS NOT NULL))
) STRICT;
CREATE INDEX tool_proposals_by_work ON tool_proposals(work_id);
CREATE TRIGGER tool_proposals_source BEFORE INSERT ON tool_proposals
  WHEN NEW.state IS NOT 'drafted' OR NOT EXISTS(SELECT 1 FROM attempts a JOIN works w ON w.id = a.work_id
    WHERE a.id = NEW.attempt_id AND a.state = 'running' AND a.lane = 'chat' AND a.tool_execution_id IS NULL AND w.id = NEW.work_id AND w.bot_id = NEW.bot_id)
    OR NOT EXISTS(SELECT 1 FROM tool_grants g WHERE g.id = NEW.grant_id AND g.revoked_at IS NULL AND g.bot_id = NEW.bot_id AND g.toolkit = NEW.toolkit
      AND g.account_id = NEW.account_id AND g.tool_slug = NEW.tool_slug AND g.version = NEW.version AND g.schema_sha256 = NEW.schema_sha256)
  BEGIN SELECT RAISE(ABORT, 'a proposal comes from a running chat turn and an active grant'); END;
CREATE TRIGGER tool_proposals_frozen BEFORE UPDATE ON tool_proposals
  WHEN OLD.state IN ('approved','refused','stale')
    OR (OLD.state = 'drafted' AND NEW.state NOT IN ('open','stale'))
    OR (OLD.state = 'open' AND NEW.state NOT IN ('approved','refused','stale'))
    OR NEW.id IS NOT OLD.id OR NEW.bot_id IS NOT OLD.bot_id OR NEW.work_id IS NOT OLD.work_id OR NEW.attempt_id IS NOT OLD.attempt_id
    OR NEW.call_id IS NOT OLD.call_id OR NEW.grant_id IS NOT OLD.grant_id OR NEW.toolkit IS NOT OLD.toolkit OR NEW.account_id IS NOT OLD.account_id
    OR NEW.tool_slug IS NOT OLD.tool_slug OR NEW.version IS NOT OLD.version OR NEW.schema_sha256 IS NOT OLD.schema_sha256
    OR NEW.arguments IS NOT OLD.arguments OR NEW.fingerprint IS NOT OLD.fingerprint OR NEW.created_at IS NOT OLD.created_at
  BEGIN SELECT RAISE(ABORT, 'a proposal is immutable and closes once'); END;
CREATE TRIGGER tool_proposals_kept BEFORE DELETE ON tool_proposals
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'tool_proposals' AND t.id = OLD.id)
  BEGIN SELECT RAISE(ABORT, 'proposals are kept'); END;

CREATE TABLE tool_executions(
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL UNIQUE REFERENCES tool_proposals(id),
  state TEXT NOT NULL CHECK(state IN ('approved','dispatching','completed','failed','blocked','unknown','voided')),
  category TEXT,
  log_id TEXT,
  summary TEXT,
  report TEXT NOT NULL DEFAULT 'none' CHECK(report IN ('none','queued','running','done','failed','suppressed')),
  report_from TEXT CHECK(report_from IS NULL OR report_from IN ('review','done')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(report = 'none' OR state IN ('completed','failed','blocked','unknown'))
) STRICT;
CREATE TRIGGER tool_executions_approved BEFORE INSERT ON tool_executions
  WHEN NEW.state IS NOT 'approved' OR NEW.report IS NOT 'none'
    OR NOT EXISTS(SELECT 1 FROM tool_proposals p WHERE p.id = NEW.proposal_id AND p.state = 'approved')
  BEGIN SELECT RAISE(ABORT, 'an execution starts from an approved proposal'); END;
CREATE TRIGGER tool_executions_forward BEFORE UPDATE ON tool_executions
  WHEN NEW.id IS NOT OLD.id OR NEW.proposal_id IS NOT OLD.proposal_id OR NEW.created_at IS NOT OLD.created_at
    OR (NEW.state IS NOT OLD.state AND NOT (
      (OLD.state = 'approved' AND NEW.state IN ('dispatching','voided'))
      OR (OLD.state = 'dispatching' AND NEW.state IN ('completed','failed','blocked','unknown','voided'))))
  BEGIN SELECT RAISE(ABORT, 'an execution only moves forward and is sent at most once'); END;
CREATE TRIGGER tool_executions_kept BEFORE DELETE ON tool_executions
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'tool_executions' AND t.id = OLD.id)
  BEGIN SELECT RAISE(ABORT, 'executions are kept'); END;

CREATE TRIGGER attempts_report_source BEFORE INSERT ON attempts
  WHEN NEW.tool_execution_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id
    WHERE e.id = NEW.tool_execution_id AND e.report = 'queued' AND p.work_id = NEW.work_id)
  BEGIN SELECT RAISE(ABORT, 'a report turn belongs to a queued receipt of its work'); END;
`;

/**
 * A proposal now points at the document version its request was prepared from, and can go stale because of it.
 * SQLite cannot widen a CHECK in place, so the table is rebuilt; this runs with foreign keys off.
 * SQLite refuses the rename while a trigger of another table names the dropped table, so those two are dropped and written back unchanged.
 */
export const TOOL_SOURCE_MIGRATION = `
DROP TRIGGER tool_proposals_source;
DROP TRIGGER tool_proposals_frozen;
DROP TRIGGER tool_proposals_kept;
DROP TRIGGER tool_executions_approved;
DROP TRIGGER attempts_report_source;
CREATE TABLE tool_proposals_v2(
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  work_id TEXT NOT NULL REFERENCES works(id),
  attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(id),
  call_id TEXT NOT NULL,
  grant_id TEXT NOT NULL REFERENCES tool_grants(id),
  toolkit TEXT NOT NULL,
  account_id TEXT NOT NULL,
  tool_slug TEXT NOT NULL,
  version TEXT NOT NULL,
  schema_sha256 TEXT NOT NULL,
  arguments TEXT NOT NULL CHECK(json_valid(arguments)),
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('drafted','open','approved','refused','stale')),
  stale_reason TEXT CHECK(stale_reason IS NULL OR stale_reason IN ('turn_failed','grant_changed','account_inactive','schema_changed','source_changed')),
  created_at TEXT NOT NULL,
  closed_at TEXT,
  source_message_id TEXT REFERENCES message_sources(message_id),
  CHECK((state = 'stale') = (stale_reason IS NOT NULL))
) STRICT;
INSERT INTO tool_proposals_v2(id, bot_id, work_id, attempt_id, call_id, grant_id, toolkit, account_id, tool_slug, version, schema_sha256, arguments, fingerprint, state, stale_reason, created_at, closed_at)
  SELECT id, bot_id, work_id, attempt_id, call_id, grant_id, toolkit, account_id, tool_slug, version, schema_sha256, arguments, fingerprint, state, stale_reason, created_at, closed_at
  FROM tool_proposals ORDER BY rowid;
DROP TABLE tool_proposals;
ALTER TABLE tool_proposals_v2 RENAME TO tool_proposals;
CREATE INDEX tool_proposals_by_work ON tool_proposals(work_id);
CREATE TRIGGER tool_proposals_source BEFORE INSERT ON tool_proposals
  WHEN NEW.state IS NOT 'drafted' OR NOT EXISTS(SELECT 1 FROM attempts a JOIN works w ON w.id = a.work_id
    WHERE a.id = NEW.attempt_id AND a.state = 'running' AND a.lane = 'chat' AND a.tool_execution_id IS NULL AND w.id = NEW.work_id AND w.bot_id = NEW.bot_id)
    OR NOT EXISTS(SELECT 1 FROM tool_grants g WHERE g.id = NEW.grant_id AND g.revoked_at IS NULL AND g.bot_id = NEW.bot_id AND g.toolkit = NEW.toolkit
      AND g.account_id = NEW.account_id AND g.tool_slug = NEW.tool_slug AND g.version = NEW.version AND g.schema_sha256 = NEW.schema_sha256)
    OR NEW.source_message_id IS NOT (SELECT s.message_id FROM works w JOIN message_sources s ON s.message_id = w.request_message_id WHERE w.id = NEW.work_id)
  BEGIN SELECT RAISE(ABORT, 'a proposal comes from a running chat turn, an active grant and the source of its request'); END;
CREATE TRIGGER tool_proposals_frozen BEFORE UPDATE ON tool_proposals
  WHEN OLD.state IN ('approved','refused','stale')
    OR (OLD.state = 'drafted' AND NEW.state NOT IN ('open','stale'))
    OR (OLD.state = 'open' AND NEW.state NOT IN ('approved','refused','stale'))
    OR NEW.id IS NOT OLD.id OR NEW.bot_id IS NOT OLD.bot_id OR NEW.work_id IS NOT OLD.work_id OR NEW.attempt_id IS NOT OLD.attempt_id
    OR NEW.call_id IS NOT OLD.call_id OR NEW.grant_id IS NOT OLD.grant_id OR NEW.toolkit IS NOT OLD.toolkit OR NEW.account_id IS NOT OLD.account_id
    OR NEW.tool_slug IS NOT OLD.tool_slug OR NEW.version IS NOT OLD.version OR NEW.schema_sha256 IS NOT OLD.schema_sha256
    OR NEW.arguments IS NOT OLD.arguments OR NEW.fingerprint IS NOT OLD.fingerprint OR NEW.created_at IS NOT OLD.created_at
    OR NEW.source_message_id IS NOT OLD.source_message_id
  BEGIN SELECT RAISE(ABORT, 'a proposal is immutable and closes once'); END;
CREATE TRIGGER tool_proposals_kept BEFORE DELETE ON tool_proposals
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'tool_proposals' AND t.id = OLD.id)
  BEGIN SELECT RAISE(ABORT, 'proposals are kept'); END;
CREATE TRIGGER tool_executions_approved BEFORE INSERT ON tool_executions
  WHEN NEW.state IS NOT 'approved' OR NEW.report IS NOT 'none'
    OR NOT EXISTS(SELECT 1 FROM tool_proposals p WHERE p.id = NEW.proposal_id AND p.state = 'approved')
  BEGIN SELECT RAISE(ABORT, 'an execution starts from an approved proposal'); END;
CREATE TRIGGER attempts_report_source BEFORE INSERT ON attempts
  WHEN NEW.tool_execution_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id
    WHERE e.id = NEW.tool_execution_id AND e.report = 'queued' AND p.work_id = NEW.work_id)
  BEGIN SELECT RAISE(ABORT, 'a report turn belongs to a queued receipt of its work'); END;
`;

const sqlList = (values: readonly string[]) => values.map(value => `'${value}'`).join(',');

/** The last sequence number given to a proposal. AUTOINCREMENT never gives one twice, even after a bot erasure or a VACUUM. */
const LAST_PROPOSAL_SEQ = `ifnull((SELECT seq FROM sqlite_sequence WHERE name = 'tool_proposal_order'), 0)`;
/** The sequence number of proposal `p` in the query around it. */
const P_SEQ = `(SELECT o.seq FROM tool_proposal_order o WHERE o.proposal_id = p.id)`;

/**
 * A rule can only approve a read, and only change once, to revoked. The audit log only grows: a row leaves only with its proposal, when a bot is erased.
 * Each proposal gets a sequence number that is never reused. A rule covers only proposals numbered above `after_proposal_seq`,
 * the last number when it was made: no clock tie and no erased proposal can reach back.
 * The insert triggers refuse a row whose key or rowid is taken, so `INSERT OR REPLACE` cannot delete one, whatever `recursive_triggers` says.
 */
export const APPROVAL_POLICY_MIGRATION = `
CREATE TABLE tool_proposal_order(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  proposal_id TEXT NOT NULL UNIQUE
) STRICT;
INSERT INTO tool_proposal_order(proposal_id) SELECT id FROM tool_proposals ORDER BY rowid;
CREATE TRIGGER tool_proposals_ordered AFTER INSERT ON tool_proposals
  BEGIN INSERT INTO tool_proposal_order(proposal_id) VALUES (NEW.id); END;
CREATE TRIGGER tool_proposals_unordered AFTER DELETE ON tool_proposals
  BEGIN DELETE FROM tool_proposal_order WHERE proposal_id = OLD.id; END;
CREATE TRIGGER tool_proposal_order_new BEFORE INSERT ON tool_proposal_order
  WHEN NOT EXISTS(SELECT 1 FROM tool_proposals WHERE id = NEW.proposal_id)
    OR EXISTS(SELECT 1 FROM tool_proposal_order WHERE seq = NEW.seq OR proposal_id = NEW.proposal_id)
  BEGIN SELECT RAISE(ABORT, 'a proposal gets one sequence number, once'); END;
CREATE TRIGGER tool_proposal_order_frozen BEFORE UPDATE ON tool_proposal_order
  BEGIN SELECT RAISE(ABORT, 'a proposal gets one sequence number, once'); END;
CREATE TRIGGER tool_proposal_order_kept BEFORE DELETE ON tool_proposal_order
  WHEN EXISTS(SELECT 1 FROM tool_proposals WHERE id = OLD.proposal_id)
  BEGIN SELECT RAISE(ABORT, 'a proposal gets one sequence number, once'); END;

CREATE TABLE tool_approval_rules(
  id TEXT PRIMARY KEY,
  toolkit TEXT NOT NULL CHECK(length(toolkit) > 0),
  tool_slug TEXT NOT NULL CHECK(length(tool_slug) > 0 AND substr(upper(tool_slug), 1, 9) <> 'COMPOSIO_'),
  bot_id TEXT REFERENCES bots(id),
  scope TEXT NOT NULL CHECK(scope IN (${sqlList(LEGACY_SCOPES)})),
  allowed_class TEXT NOT NULL CHECK(allowed_class = 'read'),
  after_proposal_seq INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  CHECK((scope = 'conversation') = (bot_id IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX tool_approval_rules_active ON tool_approval_rules(toolkit, tool_slug, ifnull(bot_id, '')) WHERE revoked_at IS NULL;
CREATE TRIGGER tool_approval_rules_start BEFORE INSERT ON tool_approval_rules
  WHEN NEW.revoked_at IS NOT NULL OR EXISTS(SELECT 1 FROM bots WHERE id = NEW.bot_id AND deleted_at IS NOT NULL)
    OR NEW.after_proposal_seq < ${LAST_PROPOSAL_SEQ}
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

CREATE TABLE tool_audit_log(
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES tool_proposals(id),
  execution_id TEXT REFERENCES tool_executions(id),
  toolkit TEXT NOT NULL,
  tool_slug TEXT NOT NULL,
  action_class TEXT NOT NULL CHECK(action_class IN (${sqlList(ACTION_CLASSES)})),
  decision TEXT NOT NULL CHECK(decision IN (${sqlList(AUDIT_DECISIONS)})),
  actor TEXT NOT NULL CHECK(actor IN ('pc','policy')),
  rule_id TEXT REFERENCES tool_approval_rules(id),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(proposal_id, decision),
  CHECK((decision IN ('approved_manual','approved_rule')) = (execution_id IS NOT NULL)),
  CHECK((actor = 'policy') = (decision IN ('approved_rule','blocked_policy'))),
  CHECK(decision IS NOT 'approved_rule' OR (rule_id IS NOT NULL AND action_class = 'read'))
) STRICT;
CREATE TRIGGER tool_audit_log_source BEFORE INSERT ON tool_audit_log
  WHEN NOT EXISTS(SELECT 1 FROM tool_proposals p WHERE p.id = NEW.proposal_id AND p.toolkit = NEW.toolkit AND p.tool_slug = NEW.tool_slug
      AND (NEW.decision = 'blocked_policy' OR p.state = CASE NEW.decision WHEN 'refused_manual' THEN 'refused' ELSE 'approved' END))
    OR (NEW.execution_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM tool_executions e WHERE e.id = NEW.execution_id AND e.proposal_id = NEW.proposal_id))
    OR (NEW.rule_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM tool_approval_rules r JOIN tool_proposals p ON p.id = NEW.proposal_id
      WHERE r.id = NEW.rule_id AND r.toolkit = p.toolkit AND r.tool_slug = p.tool_slug AND (r.bot_id IS NULL OR r.bot_id = p.bot_id) AND ${P_SEQ} > r.after_proposal_seq))
    OR (NEW.decision = 'approved_rule' AND NOT EXISTS(SELECT 1 FROM tool_approval_rules r WHERE r.id = NEW.rule_id AND r.revoked_at IS NULL))
  BEGIN SELECT RAISE(ABORT, 'an audit entry records a real decision on its proposal'); END;
CREATE TRIGGER tool_audit_log_new BEFORE INSERT ON tool_audit_log
  WHEN EXISTS(SELECT 1 FROM tool_audit_log a WHERE a.id = NEW.id OR a.rowid = NEW.rowid OR (a.proposal_id = NEW.proposal_id AND a.decision = NEW.decision))
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER tool_audit_log_immutable BEFORE UPDATE ON tool_audit_log
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER tool_audit_log_kept BEFORE DELETE ON tool_audit_log
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'tool_audit_log' AND t.id = OLD.id)
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
`;

/** The append-only guards of the audit log, as the MCP and built-in read migrations both rebuild them. v22 replaced them. */
export const AUDIT_TRIGGERS = `
CREATE TRIGGER tool_audit_log_source BEFORE INSERT ON tool_audit_log
  WHEN NEW.proposal_id IS NOT NULL AND (
    NOT EXISTS(SELECT 1 FROM tool_proposals p WHERE p.id = NEW.proposal_id AND p.toolkit = NEW.toolkit AND p.tool_slug = NEW.tool_slug
      AND (NEW.decision = 'blocked_policy' OR p.state = CASE NEW.decision WHEN 'refused_manual' THEN 'refused' ELSE 'approved' END))
    OR (NEW.execution_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM tool_executions e WHERE e.id = NEW.execution_id AND e.proposal_id = NEW.proposal_id))
    OR (NEW.rule_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM tool_approval_rules r JOIN tool_proposals p ON p.id = NEW.proposal_id
      WHERE r.id = NEW.rule_id AND r.toolkit = p.toolkit AND r.tool_slug = p.tool_slug AND (r.bot_id IS NULL OR r.bot_id = p.bot_id) AND ${P_SEQ} > r.after_proposal_seq))
    OR (NEW.decision = 'approved_rule' AND NOT EXISTS(SELECT 1 FROM tool_approval_rules r WHERE r.id = NEW.rule_id AND r.revoked_at IS NULL)))
  BEGIN SELECT RAISE(ABORT, 'an audit entry records a real decision on its proposal'); END;
CREATE TRIGGER tool_audit_log_new BEFORE INSERT ON tool_audit_log
  WHEN EXISTS(SELECT 1 FROM tool_audit_log a WHERE a.id = NEW.id OR a.rowid = NEW.rowid OR (a.proposal_id = NEW.proposal_id AND a.decision = NEW.decision))
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER tool_audit_log_immutable BEFORE UPDATE ON tool_audit_log
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER tool_audit_log_kept BEFORE DELETE ON tool_audit_log
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'tool_audit_log' AND t.id = OLD.id)
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
`;

/**
 * The audit log also records MCP reads. Such a row has no proposal, execution or rule, and its toolkit is `mcp:<server>`;
 * every proposal row keeps the checks it had. Rows, rowids and append-only triggers are carried over unchanged.
 */
export const MCP_AUDIT_MIGRATION = `
CREATE TABLE tool_audit_log_next(
  id TEXT PRIMARY KEY,
  proposal_id TEXT REFERENCES tool_proposals(id),
  execution_id TEXT REFERENCES tool_executions(id),
  toolkit TEXT NOT NULL,
  tool_slug TEXT NOT NULL,
  action_class TEXT NOT NULL CHECK(action_class IN (${sqlList(ACTION_CLASSES)})),
  decision TEXT NOT NULL CHECK(decision IN (${sqlList(AUDIT_DECISIONS)})),
  actor TEXT NOT NULL CHECK(actor IN ('pc','policy','mcp-policy')),
  rule_id TEXT REFERENCES tool_approval_rules(id),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(proposal_id, decision),
  CHECK((proposal_id IS NULL) = (actor = 'mcp-policy')),
  CHECK((actor = 'pc') = (decision IN ('approved_manual','refused_manual'))),
  CHECK(decision IS NOT 'approved_rule' OR action_class = 'read'),
  CHECK(proposal_id IS NULL OR ((decision IN ('approved_manual','approved_rule')) = (execution_id IS NOT NULL)
    AND (decision IS NOT 'approved_rule' OR rule_id IS NOT NULL))),
  CHECK(proposal_id IS NOT NULL OR (execution_id IS NULL AND rule_id IS NULL AND substr(toolkit, 1, 4) = 'mcp:'))
) STRICT;
INSERT INTO tool_audit_log_next(rowid, id, proposal_id, execution_id, toolkit, tool_slug, action_class, decision, actor, rule_id, reason, created_at)
  SELECT rowid, id, proposal_id, execution_id, toolkit, tool_slug, action_class, decision, actor, rule_id, reason, created_at FROM tool_audit_log ORDER BY rowid;
DROP TABLE tool_audit_log;
ALTER TABLE tool_audit_log_next RENAME TO tool_audit_log;
${AUDIT_TRIGGERS}
`;

/**
 * The audit log also records the built-in reads: a web search (`builtin:web`) or an isolated browser page (`builtin:browser`).
 * Like an MCP row, such a row has no proposal, execution or rule. Rows, rowids and guards are carried over unchanged.
 */
export const BUILTIN_AUDIT_MIGRATION = `
CREATE TABLE tool_audit_log_next(
  id TEXT PRIMARY KEY,
  proposal_id TEXT REFERENCES tool_proposals(id),
  execution_id TEXT REFERENCES tool_executions(id),
  toolkit TEXT NOT NULL,
  tool_slug TEXT NOT NULL,
  action_class TEXT NOT NULL CHECK(action_class IN (${sqlList(ACTION_CLASSES)})),
  decision TEXT NOT NULL CHECK(decision IN (${sqlList(AUDIT_DECISIONS)})),
  actor TEXT NOT NULL CHECK(actor IN (${sqlList(AUDIT_ACTORS)})),
  rule_id TEXT REFERENCES tool_approval_rules(id),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(proposal_id, decision),
  CHECK((proposal_id IS NULL) = (actor IN ('mcp-policy','builtin-policy'))),
  CHECK((actor = 'pc') = (decision IN ('approved_manual','refused_manual'))),
  CHECK(decision IS NOT 'approved_rule' OR action_class = 'read'),
  CHECK(proposal_id IS NULL OR ((decision IN ('approved_manual','approved_rule')) = (execution_id IS NOT NULL)
    AND (decision IS NOT 'approved_rule' OR rule_id IS NOT NULL))),
  CHECK(proposal_id IS NOT NULL OR (execution_id IS NULL AND rule_id IS NULL
    AND CASE actor WHEN 'mcp-policy' THEN substr(toolkit, 1, 4) = 'mcp:' ELSE toolkit IN ('builtin:web','builtin:browser') AND action_class = 'read' END))
) STRICT;
INSERT INTO tool_audit_log_next(rowid, id, proposal_id, execution_id, toolkit, tool_slug, action_class, decision, actor, rule_id, reason, created_at)
  SELECT rowid, id, proposal_id, execution_id, toolkit, tool_slug, action_class, decision, actor, rule_id, reason, created_at FROM tool_audit_log ORDER BY rowid;
DROP TABLE tool_audit_log;
ALTER TABLE tool_audit_log_next RENAME TO tool_audit_log;
${AUDIT_TRIGGERS}
`;

/** The thread of proposal `p`: the conversation its request was written in. */
const P_THREAD = `(SELECT COALESCE(m.chat_thread_id, m.bot_id) FROM works w JOIN messages m ON m.id = w.request_message_id WHERE w.id = p.work_id)`;

/**
 * v22: a rule is pinned to one account, one version and one input schema, for one thread of one bot or for every bot.
 * v21 rules named no pin, so each one is archived as `legacy`: revoked at migration time, with its id, rowid and
 * timestamps kept, so the audit rows that name it stay valid. The audit triggers name this table, so they are dropped
 * before the rebuild and written again, checking the pin. Each new audit row now states the origin of its request.
 */
export const SCOPED_RULES_MIGRATION = `
DROP TRIGGER tool_audit_log_source;
DROP TRIGGER tool_audit_log_new;
DROP TRIGGER tool_audit_log_immutable;
DROP TRIGGER tool_audit_log_kept;
CREATE TABLE tool_approval_rules_next(
  id TEXT PRIMARY KEY,
  toolkit TEXT NOT NULL CHECK(length(toolkit) > 0),
  tool_slug TEXT NOT NULL CHECK(length(tool_slug) > 0 AND substr(upper(tool_slug), 1, 9) <> 'COMPOSIO_'),
  bot_id TEXT REFERENCES bots(id),
  scope TEXT NOT NULL CHECK(scope IN (${sqlList(RULE_SCOPES)})),
  allowed_class TEXT NOT NULL CHECK(allowed_class = 'read'),
  after_proposal_seq INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  thread_id TEXT REFERENCES threads(id),
  account_id TEXT REFERENCES tool_accounts(id),
  tool_version TEXT CHECK(tool_version IS NULL OR length(tool_version) > 0),
  schema_sha256 TEXT CHECK(schema_sha256 IS NULL OR (length(schema_sha256) = 64 AND schema_sha256 NOT GLOB '*[^0-9a-f]*')),
  legacy_scope TEXT CHECK(legacy_scope IS NULL OR legacy_scope IN (${sqlList(LEGACY_SCOPES)})),
  CHECK(CASE scope
    WHEN 'legacy' THEN legacy_scope IS NOT NULL AND revoked_at IS NOT NULL AND thread_id IS NULL AND account_id IS NULL AND tool_version IS NULL
      AND schema_sha256 IS NULL AND (legacy_scope = 'conversation') = (bot_id IS NOT NULL)
    ELSE legacy_scope IS NULL AND account_id IS NOT NULL AND tool_version IS NOT NULL AND schema_sha256 IS NOT NULL
      AND (scope = 'thread') = (thread_id IS NOT NULL) AND (thread_id IS NULL) = (bot_id IS NULL)
  END)
) STRICT;
INSERT INTO tool_approval_rules_next(rowid, id, toolkit, tool_slug, bot_id, scope, allowed_class, after_proposal_seq, created_at, revoked_at, legacy_scope)
  SELECT rowid, id, toolkit, tool_slug, bot_id, 'legacy', allowed_class, after_proposal_seq, created_at,
    COALESCE(revoked_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), scope FROM tool_approval_rules ORDER BY rowid;
DROP TABLE tool_approval_rules;
ALTER TABLE tool_approval_rules_next RENAME TO tool_approval_rules;
CREATE UNIQUE INDEX tool_approval_rules_active ON tool_approval_rules(toolkit, tool_slug, account_id, tool_version, schema_sha256, ifnull(thread_id, ''), ifnull(bot_id, ''))
  WHERE revoked_at IS NULL;
CREATE TRIGGER tool_approval_rules_start BEFORE INSERT ON tool_approval_rules
  WHEN NEW.revoked_at IS NOT NULL OR NEW.scope = 'legacy' OR EXISTS(SELECT 1 FROM bots WHERE id = NEW.bot_id AND deleted_at IS NOT NULL)
    OR NOT EXISTS(SELECT 1 FROM tool_accounts a WHERE a.id = NEW.account_id AND a.toolkit = NEW.toolkit)
    OR (NEW.scope = 'thread' AND NOT EXISTS(SELECT 1 FROM threads t WHERE t.id = NEW.thread_id AND t.bot_id = NEW.bot_id AND t.archived_at IS NULL))
    OR NEW.after_proposal_seq < ${LAST_PROPOSAL_SEQ}
    OR EXISTS(SELECT 1 FROM tool_approval_rules r WHERE r.id = NEW.id OR r.rowid = NEW.rowid
      OR (r.revoked_at IS NULL AND r.toolkit = NEW.toolkit AND r.tool_slug = NEW.tool_slug AND r.account_id IS NEW.account_id
        AND r.tool_version IS NEW.tool_version AND r.schema_sha256 IS NEW.schema_sha256 AND r.thread_id IS NEW.thread_id AND r.bot_id IS NEW.bot_id))
  BEGIN SELECT RAISE(ABORT, 'a rule starts active, new, pinned, for a live bot, its own thread and later proposals'); END;
CREATE TRIGGER tool_approval_rules_frozen BEFORE UPDATE ON tool_approval_rules
  WHEN OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.id IS NOT OLD.id OR NEW.toolkit IS NOT OLD.toolkit OR NEW.tool_slug IS NOT OLD.tool_slug
    OR NEW.bot_id IS NOT OLD.bot_id OR NEW.scope IS NOT OLD.scope OR NEW.allowed_class IS NOT OLD.allowed_class OR NEW.created_at IS NOT OLD.created_at
    OR NEW.after_proposal_seq IS NOT OLD.after_proposal_seq OR NEW.thread_id IS NOT OLD.thread_id OR NEW.account_id IS NOT OLD.account_id
    OR NEW.tool_version IS NOT OLD.tool_version OR NEW.schema_sha256 IS NOT OLD.schema_sha256 OR NEW.legacy_scope IS NOT OLD.legacy_scope
  BEGIN SELECT RAISE(ABORT, 'a rule can only be revoked, once'); END;
CREATE TRIGGER tool_approval_rules_kept BEFORE DELETE ON tool_approval_rules
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'tool_approval_rules' AND t.id = OLD.id)
  BEGIN SELECT RAISE(ABORT, 'rules are kept'); END;
ALTER TABLE tool_audit_log ADD COLUMN source_kind TEXT CHECK(source_kind IS NULL OR source_kind IN (${sqlList(SOURCE_KINDS)}));
CREATE TRIGGER tool_audit_log_source BEFORE INSERT ON tool_audit_log
  WHEN NEW.source_kind IS NULL OR (NEW.proposal_id IS NOT NULL AND (
    NOT EXISTS(SELECT 1 FROM tool_proposals p WHERE p.id = NEW.proposal_id AND p.toolkit = NEW.toolkit AND p.tool_slug = NEW.tool_slug
      AND (NEW.decision = 'blocked_policy' OR p.state = CASE NEW.decision WHEN 'refused_manual' THEN 'refused' ELSE 'approved' END))
    OR (NEW.execution_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM tool_executions e WHERE e.id = NEW.execution_id AND e.proposal_id = NEW.proposal_id))
    OR (NEW.rule_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM tool_approval_rules r JOIN tool_proposals p ON p.id = NEW.proposal_id
      WHERE r.id = NEW.rule_id AND r.scope IN ('thread','always') AND r.toolkit = p.toolkit AND r.tool_slug = p.tool_slug AND r.account_id = p.account_id
        AND r.tool_version = p.version AND r.schema_sha256 = p.schema_sha256 AND (r.scope = 'always' OR (r.bot_id = p.bot_id AND r.thread_id = ${P_THREAD}))
        AND ${P_SEQ} > r.after_proposal_seq))
    OR (NEW.decision = 'approved_rule' AND NOT EXISTS(SELECT 1 FROM tool_approval_rules r WHERE r.id = NEW.rule_id AND r.revoked_at IS NULL))
    OR NEW.source_kind IS NOT (SELECT o.kind FROM tool_proposals p JOIN works w ON w.id = p.work_id JOIN origins o ON o.message_id = w.request_message_id
      WHERE p.id = NEW.proposal_id)))
  BEGIN SELECT RAISE(ABORT, 'an audit entry records a real decision on its proposal, with the origin of its request'); END;
CREATE TRIGGER tool_audit_log_new BEFORE INSERT ON tool_audit_log
  WHEN EXISTS(SELECT 1 FROM tool_audit_log a WHERE a.id = NEW.id OR a.rowid = NEW.rowid OR (a.proposal_id = NEW.proposal_id AND a.decision = NEW.decision))
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER tool_audit_log_immutable BEFORE UPDATE ON tool_audit_log
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER tool_audit_log_kept BEFORE DELETE ON tool_audit_log
  WHEN NOT EXISTS(SELECT 1 FROM purge_target t WHERE t.tbl = 'tool_audit_log' AND t.id = OLD.id)
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
`;

export const TOOL_PURGE_ORDER = [
  ['tool_audit_log', 'id'],
  ['tool_executions', 'id'],
  ['tool_proposals', 'id'],
  ['tool_grants', 'id'],
  ['tool_approval_rules', 'id'],
] as const;

const WITHHELD_FROM_RECEIPT = '(non transmis : ce texte peut citer un droit retiré)';

class ToolRefusal extends Error {
  constructor(readonly code: ToolRefusalCode, message: string) {
    super(message);
  }
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v)).join(',') + '}';
  }
  return JSON.stringify(value);
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

export const schemaSha256 = (schema: unknown): string => sha256(canonicalJson(schema));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export type Validator = (value: unknown) => string | null;

/** Loaded on the first schema: a server without connected services never loads it. */
let Ajv: typeof AjvClass | undefined;

/**
 * Real JSON Schema validation that never changes the value: no coercion, no defaults, no removal.
 * A schema that needs anything outside itself does not compile, so nothing is ever fetched.
 */
export function compileValidator(schema: Record<string, unknown>): Validator | null {
  Ajv ??= (createRequire(import.meta.url)('ajv') as { Ajv: typeof AjvClass }).Ajv;
  try {
    const validate = new Ajv({ strict: false, validateFormats: false, coerceTypes: false, useDefaults: false, removeAdditional: false }).compile(schema);
    return value => {
      if (validate(value) === true) return null;
      const first = validate.errors?.[0];
      return `${first?.instancePath || '/'} : ${first?.message ?? 'valeur refusée'}`.slice(0, 300);
    };
  } catch {
    return null;
  }
}

type ToolAssessment =
  | { ok: true; version: string; schemaSha256: string; inputSchema: Record<string, unknown>; description: string }
  | { ok: false; reason: string };

export function assessTool(tool: RawToolFacts, toolkit: string): ToolAssessment {
  if (isMetaTool(tool.slug)) return { ok: false, reason: 'Outil interne du fournisseur : il n’est jamais donné à un Bot.' };
  if (!TOOL_SLUG.test(tool.slug)) return { ok: false, reason: 'Le nom de cet outil n’est pas pris en charge.' };
  if (tool.toolkit !== toolkit) return { ok: false, reason: 'Cet outil appartient à un autre service.' };
  if (!tool.version) return { ok: false, reason: 'Le fournisseur n’annonce pas de version pour cet outil : une confirmation exacte est impossible.' };
  const schema = tool.inputSchema;
  if (!isRecord(schema) || schema.type !== 'object' || Buffer.byteLength(canonicalJson(schema), 'utf8') > TOOL_LIMITS.schemaBytes || !compileValidator(schema)) {
    return { ok: false, reason: 'Le schéma des arguments de cet outil est illisible, incomplet ou trop grand.' };
  }
  return {
    ok: true, version: tool.version, schemaSha256: schemaSha256(schema), inputSchema: schema,
    description: Array.from(tool.description).slice(0, TOOL_LIMITS.descriptionChars).join(''),
  };
}

const SENSITIVE_KEY = /token|secret|password|passwd|authorization|api[_-]?key|cookie|credential|session|signature|private[_-]?key/i;

function redact(value: unknown, depth = 0): unknown {
  if (depth > 12) return '[…]';
  if (Array.isArray(value)) return value.map(item => redact(item, depth + 1));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SENSITIVE_KEY.test(key) ? '[retiré]' : redact(item, depth + 1)]));
}

export function summarize(data: unknown, error: string | null): string {
  const text = canonicalJson(redact({ data, error }));
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= TOOL_LIMITS.summaryBytes) return text;
  const kept = bytes.subarray(0, TOOL_LIMITS.summaryBytes).toString('utf8').replace(/�+$/, '');
  return `${kept}\n[… résultat tronqué : ${bytes.length - TOOL_LIMITS.summaryBytes} octets omis …]`;
}

/**
 * The class the PC shows for a proposal: the one of its grant, unless the policy judged the live action otherwise since.
 * A read gives way to any other class. Two other classes that disagree make it unknown.
 */
function shownClass(granted: ActionClass, judged: readonly ActionClass[]): ActionClass {
  const others = new Set([granted, ...judged].filter(actionClass => actionClass !== 'read'));
  // A stored grant lacks provider tags. Only an automatic approval verifies a read against live tags.
  const [only = judged.includes('read') ? 'read' : 'unknown'] = others;
  return others.size > 1 ? 'unknown' : only;
}
const judgedClasses = (row: Row): ActionClass[] => (strOrNull(row, 'judged_classes') ?? '').split(',')
  .filter((value): value is ActionClass => ACTION_CLASSES.some(known => known === value));

const LINK_STATE: Record<AccountStatus, 'pending' | 'active' | 'failed'> = {
  INITIALIZING: 'pending', INITIATED: 'pending', ACTIVE: 'active', FAILED: 'failed', EXPIRED: 'failed', INACTIVE: 'failed', REVOKED: 'failed',
};

const REPORTABLE = ['completed', 'failed', 'blocked', 'unknown'] as const;
const WORK_STATES_AFTER_TURN = ['review', 'done'] as const;

const CAPABILITY = 'composio.action';

export function createToolLedger(kit: LedgerKit, receipts: {
  find(requestId: string): { type: string; fingerprint: string; result: string } | null;
  save(requestId: string, type: string, fingerprint: string, result: string): void;
}, admission: Admission, sources: Sources, connections: Connections, memory: Pick<MemoryLedger, 'holds'>, replies: ReplyReuse): ToolLedger {
  const { get, all, run, now, newId } = kit;

  kit.transaction(() => {
    if (!get('SELECT value FROM meta WHERE key = ?', 'composio_owner')) run('INSERT INTO meta(key, value) VALUES (?, ?)', 'composio_owner', randomUUID());
  });
  const ownerId = str(get('SELECT value FROM meta WHERE key = ?', 'composio_owner') ?? {}, 'value');

  /** Without a source the fingerprint is the one proposals always had, so the ones recorded before sources still match. */
  const fingerprintOf = (pin: Omit<Pin, 'proposalId'>, args: unknown, source: FrozenSource | null) => sha256(canonicalJson({
    v: 1, owner: ownerId, accountId: pin.accountId, toolkit: pin.toolkit, version: pin.version, slug: pin.toolSlug, schemaSha256: pin.schemaSha256, arguments: args,
    source: source ? { workId: source.workId, versionId: source.versionId, contentSha256: source.contentSha256, headVersionId: source.headVersionId } : undefined,
  }));

  const sourceOf = (proposal: Row): FrozenSource | null => {
    const messageId = strOrNull(proposal, 'source_message_id');
    return messageId === null ? null : sources.of(messageId);
  };
  const sourceChanged = (proposal: Row): boolean => {
    if (proposal.source_message_id === null) return false;
    const source = sourceOf(proposal);
    return !source || !sources.holds(source);
  };
  const memoryChanged = (proposal: Row): boolean => !memory.holds(str(proposal, 'attempt_id')).ok;

  const liveBot = (botId: string) => get('SELECT 1 AS x FROM bots WHERE id = ? AND deleted_at IS NULL', botId) !== undefined;
  const originOf = (workId: string): OriginKind | null => {
    const row = get('SELECT o.kind FROM works w JOIN origins o ON o.message_id = w.request_message_id WHERE w.id = ?', workId);
    return row ? oneOf(row, 'kind', ORIGIN_KINDS) : null;
  };
  /** Every work is admitted with its origin: a work without one is a broken database, not a person. */
  const sourceOfWork = (workId: string): OriginKind => {
    const origin = originOf(workId);
    if (!origin) throw new Error('Origine de la demande absente');
    return origin;
  };
  const pinOf = (proposal: Row): Pin => ({
    proposalId: str(proposal, 'id'), toolkit: str(proposal, 'toolkit'), accountId: str(proposal, 'account_id'),
    toolSlug: str(proposal, 'tool_slug'), version: str(proposal, 'version'), schemaSha256: str(proposal, 'schema_sha256'),
  });
  const parseArguments = (proposal: Row): Record<string, unknown> => {
    const value: unknown = JSON.parse(str(proposal, 'arguments'));
    if (!isRecord(value)) throw new Error('Arguments enregistrés invalides');
    return value;
  };
  const accountOf = (row: Row): AccountFacts => ({ id: str(row, 'id'), toolkit: str(row, 'toolkit'), alias: str(row, 'alias'), status: oneOf(row, 'status', ACCOUNT_STATUSES) });

  const closeProposals = (where: string, reason: StaleReason, ...params: SqlValue[]) =>
    run(`UPDATE tool_proposals SET state = 'stale', stale_reason = ?, closed_at = ? WHERE ${where}`, reason, now(), ...params);
  const voidApproved = (where: string, category: string, ...params: SqlValue[]) =>
    run(`UPDATE tool_executions SET state = 'voided', category = ?, updated_at = ? WHERE state = 'approved' AND ${where}`, category, now(), ...params);

  function observe(account: AccountFacts): void {
    run(`INSERT INTO tool_accounts(id, toolkit, alias, status, checked_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET alias = excluded.alias, status = excluded.status, checked_at = excluded.checked_at`,
    account.id, account.toolkit, account.alias, account.status, now());
    run(`UPDATE tool_links SET state = ? WHERE account_id = ? AND state IS NOT ?`, LINK_STATE[account.status], account.id, LINK_STATE[account.status]);
    if (account.status === 'ACTIVE') return;
    closeProposals(`state IN ('drafted','open') AND account_id = ?`, 'account_inactive', account.id);
    voidApproved('proposal_id IN (SELECT id FROM tool_proposals WHERE account_id = ?)', 'account_inactive', account.id);
  }

  const isGrantActive = (grantId: string): boolean => get('SELECT 1 AS x FROM tool_grants WHERE id = ? AND revoked_at IS NULL', grantId) !== undefined;

  const suppressRevokedReports = () => run(`UPDATE tool_executions SET report = 'suppressed' WHERE report IN ('queued','failed')
    AND proposal_id IN (SELECT p.id FROM tool_proposals p JOIN tool_grants g ON g.id = p.grant_id WHERE g.revoked_at IS NOT NULL)`);

  function revokeGrant(grantId: string): void {
    run('UPDATE tool_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', now(), grantId);
    closeProposals(`state IN ('drafted','open') AND grant_id = ?`, 'grant_changed', grantId);
    voidApproved('proposal_id IN (SELECT id FROM tool_proposals WHERE grant_id = ?)', 'grant_changed', grantId);
    suppressRevokedReports();
    replies.withdraw(grantId);
  }

  /** Another client may have withdrawn a named right first: the choice still counts. */
  function choosePriorReplies(botId: string, choice: PriorReplies | undefined): void {
    if (!choice) return;
    for (const grantId of choice.grantIds) {
      const withdrawn = get('SELECT 1 AS x FROM tool_grants WHERE id = ? AND bot_id = ? AND revoked_at IS NOT NULL', grantId, botId);
      if (withdrawn) replies.decide(grantId, choice.reuse);
    }
  }

  function decidePriorReplies(command: ToolCommandOf<'tools.replies.decide'>): ToolResult {
    for (const grantId of command.grantIds) {
      const row = get('SELECT revoked_at FROM tool_grants WHERE id = ? AND bot_id = ?', grantId, command.botId);
      if (!row) throw new ToolRefusal('not_found', 'Ce droit n’existe pas pour ce Bot. Rien n’a changé.');
      if (row.revoked_at === null) throw new ToolRefusal('invalid_transition', 'Ce droit est encore actif. Rien n’a changé.');
      const decided = replies.decide(grantId, command.reuse);
      if (!decided) throw new ToolRefusal('invalid_transition', 'Ces anciennes réponses sont déjà écartées. Rien n’a changé.');
    }
    return { kind: 'replies', botId: command.botId, grantIds: command.grantIds, reuse: command.reuse };
  }

  const grantMatches = (proposal: Row): boolean => get(
    `SELECT 1 AS x FROM tool_grants WHERE id = ? AND revoked_at IS NULL AND bot_id = ? AND account_id = ? AND tool_slug = ? AND version = ? AND schema_sha256 = ?`,
    str(proposal, 'grant_id'), str(proposal, 'bot_id'), str(proposal, 'account_id'), str(proposal, 'tool_slug'), str(proposal, 'version'), str(proposal, 'schema_sha256'),
  ) !== undefined;

  /** The bot holds an active grant with this exact pin, whatever its id: the grant the next real proposal would receive. */
  const pinGranted = (proposal: Row): boolean => get(
    `SELECT 1 AS x FROM tool_grants WHERE revoked_at IS NULL AND bot_id = ? AND toolkit = ? AND account_id = ? AND tool_slug = ? AND version = ? AND schema_sha256 = ?`,
    str(proposal, 'bot_id'), str(proposal, 'toolkit'), str(proposal, 'account_id'), str(proposal, 'tool_slug'), str(proposal, 'version'), str(proposal, 'schema_sha256'),
  ) !== undefined;

  function grant(command: ToolCommandOf<'tools.grant'>, live: LiveFacts | null): ToolResult {
    if (!live) throw new ToolRefusal('provider_unavailable', 'Le fournisseur ne répond pas. Aucun droit n’a été changé.');
    if (!liveBot(command.botId)) throw new ToolRefusal('not_found', 'Ce Bot n’existe pas ou a été supprimé.');
    const account = live.account;
    if (!account || account.id !== command.accountId) throw new ToolRefusal('not_found', 'Ce compte n’existe pas chez le fournisseur pour cet espace.');
    observe(account);
    if (account.status !== 'ACTIVE') throw new ToolRefusal('tool_unavailable', 'Ce compte n’est pas actif. Vérifiez sa connexion avant de donner des droits.');
    const wanted = [...new Set(command.toolSlugs)].map(slug => {
      const tool = live.tools.find(candidate => candidate.slug === slug);
      if (!tool) throw new ToolRefusal('tool_unavailable', `L’outil ${slug} n’est pas proposé pour ce compte. Aucun droit n’a été changé.`);
      const assessment = assessTool(tool, account.toolkit);
      if (!assessment.ok) throw new ToolRefusal('tool_unavailable', `${slug} : ${assessment.reason} Aucun droit n’a été changé.`);
      if (command.grantScope) {
        const cls = classifyToolAction(tool.slug, tool.description, tool.tags);
        if (command.grantScope === 'read_only' && cls !== 'read') {
          throw new ToolRefusal('tool_unavailable', `${slug} n’est pas une lecture seule. Aucun droit n’a été changé.`);
        }
        if (command.grantScope === 'known' && cls === 'unknown') {
          throw new ToolRefusal('tool_unavailable', `${slug} a une classe d’action inconnue. Aucun droit n’a été changé.`);
        }
      }
      return { slug, ...assessment };
    });
    const elsewhere = int(get('SELECT COUNT(*) AS n FROM tool_grants WHERE bot_id = ? AND revoked_at IS NULL AND toolkit IS NOT ?', command.botId, account.toolkit) ?? {}, 'n');
    if (elsewhere + wanted.length > TOOL_LIMITS.grantsPerBot) {
      throw new ToolRefusal('limit_reached', `Un Bot peut recevoir au plus ${TOOL_LIMITS.grantsPerBot} outils. Aucun droit n’a été changé.`);
    }
    const kept = new Set<string>();
    for (const current of all('SELECT * FROM tool_grants WHERE bot_id = ? AND toolkit = ? AND revoked_at IS NULL', command.botId, account.toolkit)) {
      const same = wanted.find(tool => tool.slug === str(current, 'tool_slug') && tool.version === str(current, 'version') && tool.schemaSha256 === str(current, 'schema_sha256'));
      if (same && str(current, 'account_id') === account.id) kept.add(same.slug);
      else revokeGrant(str(current, 'id'));
    }
    choosePriorReplies(command.botId, command.priorReplies);
    for (const tool of wanted) {
      if (kept.has(tool.slug)) continue;
      run(`INSERT INTO tool_grants(id, bot_id, toolkit, account_id, tool_slug, version, schema_sha256, input_schema, description, granted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newId('tg'), command.botId, account.toolkit, account.id, tool.slug, tool.version, tool.schemaSha256, canonicalJson(tool.inputSchema), tool.description, now());
    }
    const grantIds = all('SELECT id FROM tool_grants WHERE bot_id = ? AND toolkit = ? AND revoked_at IS NULL ORDER BY tool_slug', command.botId, account.toolkit).map(row => str(row, 'id'));
    return { kind: 'grants', botId: command.botId, toolkit: account.toolkit, grantIds };
  }

  function requireProposal(proposalId: string): Row {
    const proposal = get('SELECT * FROM tool_proposals WHERE id = ?', proposalId);
    if (!proposal || str(proposal, 'state') === 'drafted') throw new ToolRefusal('not_found', 'Cette proposition n’existe pas.');
    const state = str(proposal, 'state');
    if (state === 'stale') throw new ToolRefusal('proposal_closed', 'Cette proposition est périmée. Rien n’a été envoyé.');
    if (state !== 'open') throw new ToolRefusal('proposal_closed', 'Cette proposition a déjà été décidée.');
    return proposal;
  }

  /** The checks a PC click and a rule both pass before an action is approved. Null when the action may go. */
  function staleReason(proposal: Row, live: LiveFacts): StaleReason | null {
    const pin = pinOf(proposal);
    if (live.account) observe(live.account);
    const tool = live.tools.find(candidate => candidate.slug === pin.toolSlug);
    const assessment = tool ? assessTool(tool, pin.toolkit) : null;
    return localStaleReason(proposal)
      ?? (!live.account || live.account.id !== pin.accountId || live.account.toolkit !== pin.toolkit || live.account.status !== 'ACTIVE' ? 'account_inactive'
        : !assessment?.ok || assessment.version !== pin.version || assessment.schemaSha256 !== pin.schemaSha256
          || fingerprintOf(pin, parseArguments(proposal), sourceOf(proposal)) !== str(proposal, 'fingerprint') ? 'schema_changed'
          : null);
  }

  const workAfterTurn = (proposal: Row): boolean => {
    const work = get('SELECT state FROM works WHERE id = ?', str(proposal, 'work_id'));
    return work !== undefined && WORK_STATES_AFTER_TURN.some(state => state === str(work, 'state'));
  };

  function openExecution(proposalId: string): string {
    const at = now();
    run(`UPDATE tool_proposals SET state = 'approved', closed_at = ? WHERE id = ?`, at, proposalId);
    const executionId = newId('tx');
    run(`INSERT INTO tool_executions(id, proposal_id, state, created_at, updated_at) VALUES (?, ?, 'approved', ?, ?)`, executionId, proposalId, at, at);
    return executionId;
  }

  const actionClassOf = (proposal: Row): ActionClass => {
    const grantRow = get('SELECT description FROM tool_grants WHERE id = ?', str(proposal, 'grant_id'));
    return classifyToolAction(str(proposal, 'tool_slug'), grantRow ? str(grantRow, 'description') : '');
  };

  const auditOf = (row: Row): AuditEntry => ({
    id: str(row, 'id'), proposalId: strOrNull(row, 'proposal_id'), executionId: strOrNull(row, 'execution_id'), toolkit: str(row, 'toolkit'),
    toolSlug: str(row, 'tool_slug'), actionClass: oneOf(row, 'action_class', ACTION_CLASSES), decision: oneOf(row, 'decision', AUDIT_DECISIONS),
    actor: oneOf(row, 'actor', AUDIT_ACTORS), ruleId: strOrNull(row, 'rule_id'), reason: str(row, 'reason'),
    sourceKind: oneOfOrNull(row, 'source_kind', SOURCE_KINDS), createdAt: str(row, 'created_at'),
  });

  function recordAudit(proposal: Row, entry: { decision: AuditDecision; actor: AuditActor; actionClass: ActionClass; executionId: string | null; ruleId: string | null; reason: string }): AuditEntry {
    const auditId = newId('ta');
    run(`INSERT INTO tool_audit_log(id, proposal_id, execution_id, toolkit, tool_slug, action_class, decision, actor, rule_id, reason, source_kind, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    auditId, str(proposal, 'id'), entry.executionId, str(proposal, 'toolkit'), str(proposal, 'tool_slug'), entry.actionClass, entry.decision, entry.actor,
    entry.ruleId, entry.reason.slice(0, 300), sourceOfWork(str(proposal, 'work_id')), now());
    return auditOf(get('SELECT * FROM tool_audit_log WHERE id = ?', auditId) ?? {});
  }

  /** A read with no proposal: an MCP read or a built-in one. */
  function recordRead(actor: 'mcp-policy' | 'builtin-policy', toolkit: string, toolName: string, actionClass: ActionClass, decision: McpAudit['decision'], reason: string, sourceKind: SourceKind): AuditEntry {
    const auditId = newId('ta');
    run(`INSERT INTO tool_audit_log(id, proposal_id, execution_id, toolkit, tool_slug, action_class, decision, actor, rule_id, reason, source_kind, created_at)
      VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    auditId, toolkit, toolName, actionClass, decision, actor, reason.slice(0, 300), sourceKind, now());
    kit.changed();
    return auditOf(get('SELECT * FROM tool_audit_log WHERE id = ?', auditId) ?? {});
  }

  function approve(command: ToolCommandOf<'tools.approve'>, live: LiveFacts | null): ToolResult {
    const proposal = requireProposal(command.proposalId);
    if (command.fingerprint !== str(proposal, 'fingerprint')) {
      throw new ToolRefusal('approval_mismatch', 'Cette approbation ne correspond pas exactement à la proposition affichée. Rien n’a été envoyé.');
    }
    if (!live) throw new ToolRefusal('provider_unavailable', 'Le fournisseur ne répond pas : le compte et l’outil n’ont pas pu être revérifiés. Rien n’a été envoyé.');
    const reason = staleReason(proposal, live);
    if (reason) {
      closeProposals(`id = ? AND state = 'open'`, reason, command.proposalId);
      const closed = oneOf(get('SELECT stale_reason FROM tool_proposals WHERE id = ?', command.proposalId) ?? {}, 'stale_reason', STALE_REASONS);
      return { kind: 'decision', proposalId: command.proposalId, decision: 'stale', executionId: null, staleReason: closed };
    }
    if (!workAfterTurn(proposal)) {
      throw new ToolRefusal('invalid_transition', 'Le travail de cette proposition est en cours ou arrêté. Attendez sa fin avant d’approuver.');
    }
    const executionId = openExecution(command.proposalId);
    recordAudit(proposal, { decision: 'approved_manual', actor: 'pc', actionClass: actionClassOf(proposal), executionId, ruleId: null, reason: 'Approuvée sur le PC.' });
    return { kind: 'decision', proposalId: command.proposalId, decision: 'approved', executionId, staleReason: null };
  }

  function ruleOf(row: Row): ApprovalRule {
    const base = {
      id: str(row, 'id'), toolkit: str(row, 'toolkit'), toolSlug: str(row, 'tool_slug'), allowedClass: oneOf(row, 'allowed_class', ['read'] as const),
      afterProposalSeq: int(row, 'after_proposal_seq'), createdAt: str(row, 'created_at'), revokedAt: strOrNull(row, 'revoked_at'),
    };
    const scope = oneOf(row, 'scope', RULE_SCOPES);
    if (scope === 'legacy') {
      return { ...base, scope, botId: strOrNull(row, 'bot_id'), threadId: null, legacyScope: oneOf(row, 'legacy_scope', LEGACY_SCOPES), accountId: null, toolVersion: null, schemaSha256: null };
    }
    const pin = { accountId: str(row, 'account_id'), toolVersion: str(row, 'tool_version'), schemaSha256: str(row, 'schema_sha256') };
    return scope === 'thread'
      ? { ...base, ...pin, scope, botId: str(row, 'bot_id'), threadId: str(row, 'thread_id'), legacyScope: null }
      : { ...base, ...pin, scope, botId: null, threadId: null, legacyScope: null };
  }

  const activeRules = (toolkit: string, toolSlug: string): ApprovalRule[] =>
    all(`SELECT * FROM tool_approval_rules WHERE revoked_at IS NULL AND toolkit = ? AND tool_slug = ? ORDER BY rowid`, toolkit, toolSlug).map(ruleOf);

  const lastProposalSeq = (): number => int(get(`SELECT ${LAST_PROPOSAL_SEQ} AS seq`) ?? {}, 'seq');
  const threadOfWork = (workId: string): string =>
    str(get('SELECT COALESCE(m.chat_thread_id, m.bot_id) AS thread FROM works w JOIN messages m ON m.id = w.request_message_id WHERE w.id = ?', workId) ?? {}, 'thread');

  /** The facts the policy reads of a proposal. `seq` defaults to its own place in the order. */
  const targetOf = (proposal: Row, seq?: number): PolicyTarget => ({
    toolkit: str(proposal, 'toolkit'), toolSlug: str(proposal, 'tool_slug'), botId: str(proposal, 'bot_id'), threadId: threadOfWork(str(proposal, 'work_id')),
    accountId: str(proposal, 'account_id'), toolVersion: str(proposal, 'version'), schemaSha256: str(proposal, 'schema_sha256'),
    seq: seq ?? int(get('SELECT seq FROM tool_proposal_order WHERE proposal_id = ?', str(proposal, 'id')) ?? {}, 'seq'),
  });

  type Verdict = { approved: true; ruleId: string } | { approved: false; actionClass: ActionClass; ruleId: string | null; reason: string };

  /** The checks of a PC click that read only this database: no provider call, no write. */
  const localStaleReason = (proposal: Row): StaleReason | null =>
    !grantMatches(proposal) || !liveBot(str(proposal, 'bot_id')) ? 'grant_changed' : sourceChanged(proposal) || memoryChanged(proposal) ? 'source_changed' : null;

  /** What a rule decides for this proposal, written nowhere: the same checks as a PC click, plus the live class of the action. */
  function ruleVerdict(proposal: Row, live: LiveFacts | null): Verdict {
    const target = targetOf(proposal);
    const actionClass = actionClassOf(proposal);
    const policy = evaluateApprovalPolicy({ target, actionClass, rules: activeRules(target.toolkit, target.toolSlug) });
    const ruleId = policy.rule?.id ?? null;
    const blocked = (reason: string, judged = actionClass): Verdict => ({ approved: false, actionClass: judged, ruleId, reason });
    if (policy.decision === 'require_pc_approval') return blocked(policy.reason);
    if (!live) return blocked('Le fournisseur ne répond pas : la règle ne s’applique pas. L’action attend le PC.');
    const reason = staleReason(proposal, live);
    if (reason) return blocked(`Revérification refusée (${reason}). L’action attend le PC.`);
    // Same version and schema do not mean the same action: the provider can describe or tag it anew.
    const tool = live.tools.find(candidate => candidate.slug === target.toolSlug);
    const liveClass = tool ? classifyToolAction(tool.slug, tool.description, tool.tags) : 'unknown';
    if (liveClass !== 'read') return blocked(`Le fournisseur décrit maintenant cette action comme ${liveClass}. L’action attend le PC.`, liveClass);
    return { approved: true, ruleId: policy.rule.id };
  }

  const blockedEntry = (proposal: Row, verdict: Extract<Verdict, { approved: false }>) =>
    recordAudit(proposal, { decision: 'blocked_policy', actor: 'policy', actionClass: verdict.actionClass, executionId: null, ruleId: verdict.ruleId, reason: verdict.reason });

  function approveByRule(proposalId: string, live: LiveFacts | null): AuditEntry | null {
    const entry = kit.transaction((): AuditEntry | null => {
      const proposal = get(`SELECT * FROM tool_proposals WHERE id = ? AND state = 'open'`, proposalId);
      if (!proposal || !workAfterTurn(proposal) || get('SELECT 1 AS x FROM tool_audit_log WHERE proposal_id = ?', proposalId)) return null;
      const verdict = ruleVerdict(proposal, live);
      if (!verdict.approved) return blockedEntry(proposal, verdict);
      const executionId = openExecution(proposalId);
      return recordAudit(proposal, { decision: 'approved_rule', actor: 'policy', actionClass: 'read', executionId, ruleId: verdict.ruleId, reason: 'Lecture approuvée par une règle active.' });
    });
    if (entry) kit.changed();
    return entry;
  }

  function ruleCandidates(): Pin[] {
    return all(`SELECT p.* FROM tool_proposals p JOIN works w ON w.id = p.work_id JOIN tool_proposal_order o ON o.proposal_id = p.id
      WHERE p.state = 'open' AND w.state IN ('review','done') AND NOT EXISTS(SELECT 1 FROM tool_audit_log a WHERE a.proposal_id = p.id)
        AND EXISTS(SELECT 1 FROM tool_approval_rules r WHERE r.revoked_at IS NULL AND r.toolkit = p.toolkit AND r.tool_slug = p.tool_slug
          AND r.account_id = p.account_id AND r.tool_version = p.version AND r.schema_sha256 = p.schema_sha256 AND o.seq > r.after_proposal_seq)
      ORDER BY o.seq`).filter(proposal => {
      const target = targetOf(proposal);
      return activeRules(target.toolkit, target.toolSlug).some(rule => ruleCovers(rule, target));
    }).map(pinOf);
  }

  function inlineRule(turn: TurnIdentity, call: ToolCall): boolean {
    const snapshot = turn.toolGrants.find(candidate => candidate.toolSlug === call.tool);
    if (!snapshot || classifyToolAction(snapshot.toolSlug, snapshot.description) !== 'read') return false;
    if (get('SELECT 1 AS x FROM tool_proposals WHERE attempt_id = ?', turn.attemptId)) return false;
    // The proposal this call would draft takes the next number.
    const target: PolicyTarget = {
      toolkit: snapshot.toolkit, toolSlug: snapshot.toolSlug, botId: turn.botId, threadId: threadOfWork(turn.workId),
      accountId: snapshot.accountId, toolVersion: snapshot.version, schemaSha256: snapshot.schemaSha256, seq: lastProposalSeq() + 1,
    };
    return evaluateApprovalPolicy({ target, actionClass: 'read', rules: activeRules(target.toolkit, target.toolSlug) }).decision === 'auto_approve';
  }

  function proposeByRule(turn: TurnIdentity, call: ToolCall, live: LiveFacts | null): InlineStep {
    let changed = false;
    const step = kit.transaction((): InlineStep => {
      const drafted = draft(turn, call);
      if (!drafted.ok) return { kind: 'reply', reply: drafted.reply };
      changed = true;
      const proposal = drafted.proposal;
      const proposalId = str(proposal, 'id');
      const verdict = ruleVerdict(proposal, live);
      if (!verdict.approved) {
        blockedEntry(proposal, verdict);
        const waits = get(`SELECT 1 AS x FROM tool_proposals WHERE id = ? AND state = 'drafted'`, proposalId) !== undefined;
        return { kind: 'reply', reply: waits ? recorded(proposalId) : { success: false, text: `Action refusée : ${verdict.reason} Rien n’a été exécuté.` } };
      }
      // A read the rule approves never waits for the PC: it opens and is approved in this same transaction.
      run(`UPDATE tool_proposals SET state = 'open' WHERE id = ?`, proposalId);
      const executionId = openExecution(proposalId);
      recordAudit(proposal, { decision: 'approved_rule', actor: 'policy', actionClass: 'read', executionId, ruleId: verdict.ruleId, reason: 'Lecture approuvée par une règle active, dans son tour.' });
      const target = { kind: 'service', id: executionId, revision: str(proposal, 'fingerprint') } as const;
      const reserved = admission.reserve({ capability: CAPABILITY, source: { kind: sourceOfWork(str(proposal, 'work_id')), id: proposalId }, target });
      if (!reserved.ok || !admission.depart(CAPABILITY, target).ok) {
        voidApproved('id = ?', 'budget', executionId);
        return { kind: 'reply', reply: { success: false, text: 'Action refusée : le budget des actions de service est atteint. Rien n’a été envoyé.' } };
      }
      run(`UPDATE tool_executions SET state = 'dispatching', updated_at = ? WHERE id = ? AND state = 'approved'`, now(), executionId);
      return { kind: 'dispatch', permit: { executionId, pin: pinOf(proposal), arguments: parseArguments(proposal), readOnly: true } };
    });
    if (changed) kit.changed();
    return step;
  }

  /** Why this rule cannot be made, or null. Creation and the what-if draft share it, so a draft is a rule the PC could really create. */
  function ruleProblem(input: RuleCreate): RuleFailure | null {
    const actionClass = classifyToolAction(input.toolSlug);
    if (actionClass !== 'read') {
      return { ok: false, code: 'invalid_command', message: `${input.toolSlug} est classée ${actionClass} : une règle ne peut approuver qu’une lecture.` };
    }
    const botId = input.scope === 'thread' ? input.botId : null;
    if (botId !== null && !liveBot(botId)) return { ok: false, code: 'not_found', message: 'Ce Bot n’existe pas ou a été supprimé.' };
    if (input.scope === 'thread' && !get('SELECT 1 AS x FROM threads WHERE id = ? AND bot_id = ? AND archived_at IS NULL AND channel_room IS NULL',
      input.threadId, input.botId)) {
      return { ok: false, code: 'not_found', message: 'Choisissez un fil personnel ouvert de ce Bot.' };
    }
    const granted = get(`SELECT 1 AS x FROM tool_grants g JOIN bots b ON b.id = g.bot_id AND b.deleted_at IS NULL WHERE g.revoked_at IS NULL AND g.toolkit = ?
      AND g.account_id = ? AND g.tool_slug = ? AND g.version = ? AND g.schema_sha256 = ? AND (? IS NULL OR g.bot_id = ?)`,
    input.toolkit, input.accountId, input.toolSlug, input.toolVersion, input.schemaSha256, botId, botId);
    if (!granted) {
      return { ok: false, code: 'not_found', message: 'Aucun droit actif ne donne cette lecture avec ce compte, cette version et ce schéma. Rien n’a été créé.' };
    }
    return null;
  }

  const pinColumns = (input: RuleCreate) => [input.accountId, input.toolVersion, input.schemaSha256, input.scope === 'thread' ? input.threadId : null, input.scope === 'thread' ? input.botId : null] as const;

  function createRule(input: RuleCreate): RuleOutcome {
    const problem = ruleProblem(input);
    if (problem) return problem;
    const rule = kit.transaction(() => {
      const existing = get(`SELECT * FROM tool_approval_rules WHERE revoked_at IS NULL AND toolkit = ? AND tool_slug = ? AND account_id = ? AND tool_version = ?
        AND schema_sha256 = ? AND thread_id IS ? AND bot_id IS ?`, input.toolkit, input.toolSlug, ...pinColumns(input));
      if (existing) return ruleOf(existing);
      const ruleId = newId('tr');
      run(`INSERT INTO tool_approval_rules(id, toolkit, tool_slug, account_id, tool_version, schema_sha256, thread_id, bot_id, scope, allowed_class, after_proposal_seq, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'read', ${LAST_PROPOSAL_SEQ}, ?)`, ruleId, input.toolkit, input.toolSlug, ...pinColumns(input), input.scope, now());
      return ruleOf(get('SELECT * FROM tool_approval_rules WHERE id = ?', ruleId) ?? {});
    });
    kit.changed();
    return { ok: true, rule };
  }

  /** A draft as the rule it would become if it were created now: it covers only proposals numbered after `afterProposalSeq`. */
  const draftOf = (input: RuleCreate, afterProposalSeq: number): ApprovalRule => {
    const base = { id: 'draft', toolkit: input.toolkit, toolSlug: input.toolSlug, allowedClass: 'read' as const, afterProposalSeq, createdAt: now(), revokedAt: null, legacyScope: null };
    const pin = { accountId: input.accountId, toolVersion: input.toolVersion, schemaSha256: input.schemaSha256 };
    return input.scope === 'thread'
      ? { ...base, ...pin, scope: 'thread', botId: input.botId, threadId: input.threadId }
      : { ...base, ...pin, scope: 'always', botId: null, threadId: null };
  };

  function whatIf(request: WhatIfRequest): WhatIfOutcome {
    const proposal = get(`SELECT * FROM tool_proposals WHERE id = ? AND state IS NOT 'drafted'`, request.proposalId);
    if (!proposal) return { ok: false, code: 'not_found', message: 'Cette proposition n’existe pas.' };
    if (request.fingerprint !== str(proposal, 'fingerprint')) {
      return { ok: false, code: 'approval_mismatch', message: 'Cette simulation ne correspond pas exactement à la proposition affichée.' };
    }
    const asIs = request.mode === 'as-is';
    if (asIs && str(proposal, 'state') !== 'open') {
      return { ok: false, code: 'invalid_transition', message: 'Cette proposition est déjà décidée ou périmée. Simulez plutôt la prochaine proposition équivalente.' };
    }
    const problem = request.draftRule ? ruleProblem(request.draftRule) : null;
    if (problem) return problem;
    const last = lastProposalSeq();
    const target = targetOf(proposal, asIs ? undefined : last + 1);
    const rules = [...activeRules(target.toolkit, target.toolSlug), ...(request.draftRule ? [draftOf(request.draftRule, last)] : [])];
    const policy = evaluateApprovalPolicy({ target, actionClass: actionClassOf(proposal), rules });
    const result = (decision: WhatIf['decision'], reason: string, pendingLiveChecks: WhatIf['pendingLiveChecks'] = []): WhatIfOutcome =>
      ({ ok: true, whatIf: { mode: request.mode, decision, reason, matchedRule: policy.rule, pendingLiveChecks } });
    if (asIs && get('SELECT 1 AS x FROM tool_audit_log WHERE proposal_id = ?', request.proposalId)) {
      return result('require_pc_approval', 'La politique a déjà jugé cette proposition une fois : elle attend le PC.');
    }
    if (policy.decision === 'require_pc_approval') return result(policy.decision, policy.reason);
    const local = asIs ? localStaleReason(proposal) : pinGranted(proposal) && liveBot(str(proposal, 'bot_id')) ? null : 'grant_changed';
    if (local) return result('require_pc_approval', `Revérification refusée (${local}). L’action attend le PC.`);
    return result(policy.decision, `${policy.reason} Le départ réel revérifie encore le compte, l’outil, sa version, son schéma et sa classe auprès du fournisseur.`, [...LIVE_CHECKS]);
  }

  function revokeRule(ruleId: string): RuleOutcome {
    const outcome = kit.transaction((): RuleOutcome => {
      const row = get('SELECT * FROM tool_approval_rules WHERE id = ?', ruleId);
      if (!row) return { ok: false, code: 'not_found', message: 'Cette règle n’existe pas.' };
      if (row.revoked_at !== null) return { ok: false, code: 'invalid_transition', message: 'Cette règle est déjà retirée.' };
      run('UPDATE tool_approval_rules SET revoked_at = ? WHERE id = ?', now(), ruleId);
      return { ok: true, rule: ruleOf(get('SELECT * FROM tool_approval_rules WHERE id = ?', ruleId) ?? {}) };
    });
    if (outcome.ok) kit.changed();
    return outcome;
  }

  const reportEligible = (proposal: Row): boolean => isGrantActive(str(proposal, 'grant_id')) && liveBot(str(proposal, 'bot_id')) && workAfterTurn(proposal);

  function execute(command: ToolCommand, live: LiveFacts | null): ToolResult {
    switch (command.type) {
      case 'tools.grant': return grant(command, live);
      case 'tools.revoke': {
        const row = get('SELECT * FROM tool_grants WHERE id = ? AND bot_id = ?', command.grantId, command.botId);
        if (!row) throw new ToolRefusal('not_found', 'Ce droit n’existe pas pour ce Bot.');
        if (row.revoked_at === null) revokeGrant(command.grantId);
        else if (!command.priorReplies) throw new ToolRefusal('invalid_transition', 'Ce droit est déjà retiré.');
        choosePriorReplies(command.botId, command.priorReplies);
        return { kind: 'revoked', botId: command.botId, grantId: command.grantId };
      }
      case 'tools.replies.decide': return decidePriorReplies(command);
      case 'tools.approve': return approve(command, live);
      case 'tools.refuse': {
        const proposal = requireProposal(command.proposalId);
        run(`UPDATE tool_proposals SET state = 'refused', closed_at = ? WHERE id = ?`, now(), command.proposalId);
        recordAudit(proposal, { decision: 'refused_manual', actor: 'pc', actionClass: actionClassOf(proposal), executionId: null, ruleId: null, reason: 'Refusée sur le PC.' });
        return { kind: 'decision', proposalId: command.proposalId, decision: 'refused', executionId: null, staleReason: null };
      }
      case 'tools.report.retry': {
        const execution = get(`SELECT e.*, p.work_id, p.bot_id, p.grant_id FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id
          WHERE e.id = ?`, command.executionId);
        if (!execution) throw new ToolRefusal('not_found', 'Ce reçu n’existe pas.');
        if (!isGrantActive(str(execution, 'grant_id'))) {
          throw new ToolRefusal('invalid_transition', 'Le droit de cette action a été retiré. Son résultat n’est plus transmis au Bot. Rien n’a été relancé.');
        }
        if (str(execution, 'report') !== 'failed') throw new ToolRefusal('invalid_transition', 'Ce compte rendu n’est pas en échec. Rien n’a été relancé.');
        if (!reportEligible(execution)) throw new ToolRefusal('invalid_transition', 'Ce travail ne peut pas recevoir de compte rendu maintenant.');
        run(`UPDATE tool_executions SET report = 'queued', updated_at = ? WHERE id = ?`, now(), command.executionId);
        return { kind: 'report', executionId: command.executionId };
      }
      default: {
        const _exhaustive: never = command;
        return _exhaustive;
      }
    }
  }

  function apply(command: ToolCommand, live: LiveFacts | null): ToolOutcome {
    try {
      const outcome = kit.transaction((): Extract<ToolOutcome, { ok: true }> => {
        const { requestId, ...payload } = command;
        const print = kit.sign(payload);
        const prior = receipts.find(requestId);
        if (prior) {
          if (prior.type !== command.type || prior.fingerprint !== print) {
            throw new ToolRefusal('request_conflict', 'Cette identité de commande a déjà servi pour un autre contenu.');
          }
          return { ok: true, replayed: true, result: ToolResultSchema.parse(JSON.parse(prior.result)) };
        }
        const result = execute(command, live);
        receipts.save(requestId, command.type, print, JSON.stringify(result));
        return { ok: true, replayed: false, result };
      });
      if (!outcome.replayed) kit.changed();
      return outcome;
    } catch (error) {
      if (error instanceof ToolRefusal) return { ok: false, code: error.code, message: error.message };
      throw error;
    }
  }

  const recorded = (proposalId: string): ToolReply => ({
    success: true,
    text: `Proposition ${proposalId} enregistrée. Rien n’est exécuté : la personne doit l’approuver sur son PC. Termine ta réponse en décrivant l’action proposée et en disant qu’elle attend son approbation ; n’affirme pas qu’elle est faite.`,
  });

  /** Runs inside a transaction. A refusal, or the replay of this turn's draft, comes back as the reply. */
  function draft(turn: TurnIdentity, call: ToolCall): { ok: true; proposal: Row } | { ok: false; reply: ToolReply } {
    const refused = (text: string) => ({ ok: false as const, reply: { success: false, text } });
    const snapshot = turn.toolGrants.find(candidate => candidate.toolSlug === call.tool);
    if (!snapshot) return refused('Action refusée : cet outil ne fait pas partie des droits de ce Bot.');
    if (!get(`SELECT 1 AS x FROM attempts WHERE id = ? AND work_id = ? AND state = 'running'`, turn.attemptId, turn.workId)) {
      return refused('Action refusée : ce tour n’est plus en cours.');
    }
    if (!isRecord(call.arguments)) return refused('Action refusée : les arguments doivent être un objet JSON.');
    const canonical = canonicalJson(call.arguments);
    const existing = get('SELECT * FROM tool_proposals WHERE attempt_id = ?', turn.attemptId);
    if (existing) {
      const same = str(existing, 'call_id') === call.callId && str(existing, 'tool_slug') === call.tool && str(existing, 'arguments') === canonical
        && str(existing, 'state') === 'drafted';
      return same ? { ok: false, reply: recorded(str(existing, 'id')) } : refused('Action refusée : une seule proposition est possible par tour. La première reste enregistrée telle quelle.');
    }
    if (Buffer.byteLength(canonical, 'utf8') > TOOL_LIMITS.argumentsBytes) return refused('Action refusée : les arguments sont trop volumineux.');
    const invalid = compileValidator(snapshot.inputSchema)?.(call.arguments);
    if (invalid === undefined) return refused('Action refusée : le schéma de cet outil est illisible.');
    if (invalid !== null) return refused(`Action refusée : arguments invalides (${invalid}). Rien n’a été enregistré.`);
    const current = get('SELECT * FROM tool_grants WHERE id = ? AND revoked_at IS NULL', snapshot.grantId);
    const account = get('SELECT status FROM tool_accounts WHERE id = ?', snapshot.accountId);
    if (!current || !account || str(account, 'status') !== 'ACTIVE') return refused('Action refusée : ce droit ou ce compte n’est plus actif.');
    const request = get('SELECT request_message_id FROM works WHERE id = ?', turn.workId);
    const source = request ? sources.of(str(request, 'request_message_id')) : null;
    if (source && !sources.holds(source)) {
      return refused('Action refusée : le document source a changé depuis la demande. Rien n’a été enregistré. Dis à la personne de préparer de nouveau l’action depuis le lecteur du document.');
    }
    const pin = { toolkit: snapshot.toolkit, accountId: snapshot.accountId, toolSlug: snapshot.toolSlug, version: snapshot.version, schemaSha256: snapshot.schemaSha256 };
    const proposalId = newId('tp');
    run(`INSERT INTO tool_proposals(id, bot_id, work_id, attempt_id, call_id, grant_id, toolkit, account_id, tool_slug, version, schema_sha256, arguments, fingerprint, state, created_at, source_message_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'drafted', ?, ?)`,
    proposalId, turn.botId, turn.workId, turn.attemptId, call.callId, snapshot.grantId, pin.toolkit, pin.accountId, pin.toolSlug, pin.version, pin.schemaSha256,
    canonical, fingerprintOf(pin, call.arguments, source), now(), source?.messageId ?? null);
    return { ok: true, proposal: get('SELECT * FROM tool_proposals WHERE id = ?', proposalId) ?? {} };
  }

  function propose(turn: TurnIdentity, call: ToolCall): ToolReply {
    return kit.transaction((): ToolReply => {
      const drafted = draft(turn, call);
      return drafted.ok ? recorded(str(drafted.proposal, 'id')) : drafted.reply;
    });
  }

  function claimDispatch(executionId: string, reading: AccountReading): DispatchPermit | null {
    let found = false;
    const permit = kit.transaction((): DispatchPermit | null => {
      const row = get(`SELECT p.*, e.id AS execution_id FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id WHERE e.id = ? AND e.state = 'approved'`, executionId);
      if (!row) return null;
      found = true;
      if (reading.kind === 'found') observe(reading.account);
      const pin = pinOf(row);
      const args = parseArguments(row);
      const work = get('SELECT state FROM works WHERE id = ?', str(row, 'work_id'));
      const category =
        reading.kind === 'unreachable' ? 'provider_unavailable'
          : !grantMatches(row) ? 'grant_changed'
            : !liveBot(str(row, 'bot_id')) ? 'bot_deleted'
              : !work || !WORK_STATES_AFTER_TURN.some(state => state === str(work, 'state')) ? 'work_changed'
                : sourceChanged(row) ? 'source_changed'
                  : memoryChanged(row) ? 'memory_changed'
                    : reading.kind !== 'found' || reading.account.id !== pin.accountId || reading.account.toolkit !== pin.toolkit || reading.account.status !== 'ACTIVE' ? 'account_inactive'
                      : fingerprintOf(pin, args, sourceOf(row)) !== str(row, 'fingerprint') ? 'schema_changed'
                        : null;
      if (category) {
        voidApproved('id = ?', category, executionId);
        return null;
      }
      const target = { kind: 'service', id: executionId, revision: str(row, 'fingerprint') } as const;
      const reserved = admission.reserve({ capability: CAPABILITY, source: { kind: sourceOfWork(str(row, 'work_id')), id: str(row, 'id') }, target });
      if (!reserved.ok || !admission.depart(CAPABILITY, target).ok) {
        voidApproved('id = ?', 'budget', executionId);
        return null;
      }
      run(`UPDATE tool_executions SET state = 'dispatching', updated_at = ? WHERE id = ? AND state = 'approved'`, now(), executionId);
      const readOnly = get(`SELECT 1 AS x FROM tool_audit_log WHERE execution_id = ? AND decision = 'approved_rule'`, executionId) !== undefined;
      return { executionId, pin, arguments: args, readOnly };
    });
    if (found) kit.changed();
    return permit;
  }

  function settle(permit: DispatchPermit, result: SendResult, inTurn = false): void {
    kit.transaction(() => {
      const row = get(`SELECT p.work_id, p.bot_id, p.grant_id FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id
        WHERE e.id = ? AND e.state = 'dispatching'`, permit.executionId);
      if (!row) return;
      admission.settle(CAPABILITY, { kind: 'service', id: permit.executionId }, result.kind === 'unknown' ? 'unknown' : 'ended');
      const at = now();
      if (result.kind === 'not_sent') {
        run(`UPDATE tool_executions SET state = 'voided', category = ?, updated_at = ? WHERE id = ?`,
          result.reason === 'session' && !isGrantActive(str(row, 'grant_id')) ? 'grant_changed' : result.reason, at, permit.executionId);
        return;
      }
      const report = inTurn ? 'none' : reportEligible(row) ? 'queued' : 'suppressed';
      if (result.kind === 'unknown') {
        run(`UPDATE tool_executions SET state = 'unknown', category = ?, report = ?, updated_at = ? WHERE id = ?`, result.category, report, at, permit.executionId);
      } else if (result.kind === 'input_required') {
        run(`UPDATE tool_executions SET state = 'blocked', category = 'input_required', report = ?, updated_at = ? WHERE id = ?`, report, at, permit.executionId);
      } else {
        run(`UPDATE tool_executions SET state = ?, log_id = ?, summary = ?, report = ?, updated_at = ? WHERE id = ?`,
          result.kind, result.logId.slice(0, 200), summarize(result.data, result.error), report, at, permit.executionId);
      }
    });
    kit.changed();
  }

  function nextReport(): ReportClaim | null {
    const row = get(`SELECT e.id AS execution_id, e.state AS execution_state, e.category, e.log_id, e.summary,
        p.work_id, p.bot_id, p.toolkit, p.tool_slug, p.version, p.arguments, p.account_id, p.attempt_id,
        request.id AS request_id, request.bot_id AS thread_bot_id, request.seq, request.text AS request_text, reply.text AS prior_reply, account.alias
      FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id JOIN works w ON w.id = p.work_id
        JOIN bots b ON b.id = p.bot_id AND b.deleted_at IS NULL
        JOIN messages request ON request.id = w.request_message_id JOIN messages reply ON reply.attempt_id = p.attempt_id
        LEFT JOIN tool_accounts account ON account.id = p.account_id
      WHERE e.report = 'queued' AND w.state IN ('review','done') ORDER BY e.rowid LIMIT 1`);
    if (!row) return null;
    const withheld = replies.withheld(str(row, 'attempt_id'));
    return {
      repliedBy: withheld ? null : str(row, 'attempt_id'),
      executionId: str(row, 'execution_id'), workId: str(row, 'work_id'), botId: str(row, 'bot_id'), threadBotId: str(row, 'thread_bot_id'),
      requestMessageId: str(row, 'request_id'), requestSeq: int(row, 'seq'), requestText: str(row, 'request_text'),
      receipt: {
        priorReply: withheld ? WITHHELD_FROM_RECEIPT : str(row, 'prior_reply'),
        toolkit: str(row, 'toolkit'), accountAlias: strOrNull(row, 'alias') ?? str(row, 'account_id'),
        toolSlug: str(row, 'tool_slug'), version: str(row, 'version'), arguments: withheld ? WITHHELD_FROM_RECEIPT : str(row, 'arguments'),
        state: oneOf(row, 'execution_state', REPORTABLE), category: strOrNull(row, 'category'), logId: strOrNull(row, 'log_id'), summary: strOrNull(row, 'summary'),
      },
    };
  }

  const workOf = (executionId: string): Row => {
    const row = get(`SELECT e.report, e.report_from, p.work_id, p.grant_id FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id
      WHERE e.id = ?`, executionId);
    if (!row) throw new Error('Reçu absent');
    return row;
  };

  function beginReport(executionId: string): void {
    const row = workOf(executionId);
    const work = get('SELECT state FROM works WHERE id = ?', str(row, 'work_id')) ?? {};
    const from = oneOf(work, 'state', WORK_STATES_AFTER_TURN);
    if (run(`UPDATE tool_executions SET report = 'running', report_from = ?, updated_at = ? WHERE id = ? AND report = 'queued'`, from, now(), executionId) !== 1
      || run(`UPDATE works SET state = 'running', updated_at = ? WHERE id = ? AND state = ?`, now(), str(row, 'work_id'), from) !== 1) {
      throw new Error('Compte rendu non réclamable');
    }
  }

  function endReport(executionId: string, report: 'done' | 'failed' | 'suppressed'): WorkState {
    const row = workOf(executionId);
    const from = oneOf(row, 'report_from', WORK_STATES_AFTER_TURN);
    if (run(`UPDATE tool_executions SET report = ?, updated_at = ? WHERE id = ? AND report = 'running'`, report, now(), executionId) !== 1
      || run(`UPDATE works SET state = ?, updated_at = ? WHERE id = ? AND state = 'running'`, from, now(), str(row, 'work_id')) !== 1) {
      throw new Error('Compte rendu non terminable');
    }
    suppressRevokedReports();
    return from;
  }

  const runningReport = (workId: string): string | null => {
    const row = get(`SELECT e.id FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id WHERE p.work_id = ? AND e.report = 'running'`, workId);
    return row ? str(row, 'id') : null;
  };

  function view(status: ToolsStatus): ToolsView {
    const grants: Record<string, GrantView[]> = {};
    for (const row of all(`SELECT g.*, a.alias FROM tool_grants g JOIN bots b ON b.id = g.bot_id AND b.deleted_at IS NULL JOIN tool_accounts a ON a.id = g.account_id
      WHERE g.revoked_at IS NULL ORDER BY g.toolkit, g.tool_slug`)) {
      (grants[str(row, 'bot_id')] ??= []).push({
        id: str(row, 'id'), botId: str(row, 'bot_id'), toolkit: str(row, 'toolkit'), accountId: str(row, 'account_id'), accountAlias: str(row, 'alias'),
        toolSlug: str(row, 'tool_slug'), version: str(row, 'version'), schemaSha256: str(row, 'schema_sha256'), description: str(row, 'description'),
        grantedAt: str(row, 'granted_at'),
      });
    }
    const sourceView = (source: FrozenSource): SourceView => ({
      messageId: source.messageId, workId: source.workId, versionId: source.versionId, versionN: source.versionN, title: source.title,
      contentSha256: source.contentSha256, headN: source.headN, state: sources.holds(source) ? 'holds' : 'changed',
    });
    const frozen = new Map(sources.list().map(source => [source.messageId, sourceView(source)]));
    // A read run inside a turn that ended without a reply stays visible, on the request it answered.
    const proposals: ToolProposalView[] = all(`SELECT p.*, COALESCE(reply.id, request.id) AS message_id, request.bot_id AS thread_bot_id,
        COALESCE(request.chat_thread_id, request.bot_id) AS thread_id, a.alias, g.description AS grant_description, g.revoked_at AS grant_revoked_at,
        (SELECT group_concat(DISTINCT l.action_class) FROM tool_audit_log l WHERE l.proposal_id = p.id
          AND (l.action_class <> 'read' OR l.decision = 'approved_rule')) AS judged_classes,
        e.id AS execution_id, e.state AS execution_state, e.category, e.log_id, e.summary, e.report, e.updated_at AS execution_updated_at
      FROM tool_proposals p LEFT JOIN messages reply ON reply.attempt_id = p.attempt_id JOIN works w ON w.id = p.work_id
        JOIN messages request ON request.id = w.request_message_id LEFT JOIN tool_accounts a ON a.id = p.account_id
        LEFT JOIN tool_grants g ON g.id = p.grant_id
        LEFT JOIN tool_executions e ON e.proposal_id = p.id
      WHERE p.state IS NOT 'drafted' AND (reply.id IS NOT NULL OR e.id IS NOT NULL) ORDER BY p.rowid`).map(row => {
      const execution: ExecutionView | null = row.execution_id === null ? null : {
        id: str(row, 'execution_id'), state: oneOf(row, 'execution_state', EXECUTION_STATES), category: strOrNull(row, 'category'),
        logId: strOrNull(row, 'log_id'), summary: strOrNull(row, 'summary'), report: oneOf(row, 'report', REPORT_STATES), updatedAt: str(row, 'execution_updated_at'),
        ...(row.grant_revoked_at !== null ? { grantWithdrawn: true as const } : {}),
      };
      return {
        id: str(row, 'id'), botId: str(row, 'bot_id'), threadBotId: str(row, 'thread_bot_id'), threadId: str(row, 'thread_id'), workId: str(row, 'work_id'),
        messageId: str(row, 'message_id'),
        toolkit: str(row, 'toolkit'), accountId: str(row, 'account_id'), accountAlias: strOrNull(row, 'alias') ?? str(row, 'account_id'),
        toolSlug: str(row, 'tool_slug'), version: str(row, 'version'), schemaSha256: str(row, 'schema_sha256'), arguments: parseArguments(row),
        fingerprint: str(row, 'fingerprint'),
        actionClass: shownClass(classifyToolAction(str(row, 'tool_slug'), strOrNull(row, 'grant_description') ?? ''), judgedClasses(row)),
        state: oneOf(row, 'state', ['open', 'approved', 'refused', 'stale'] as const), staleReason: oneOfOrNull(row, 'stale_reason', STALE_REASONS),
        createdAt: str(row, 'created_at'), execution, source: frozen.get(strOrNull(row, 'source_message_id') ?? '') ?? null,
      };
    });
    const withdrawals = replies.pending();
    return {
      status,
      ...(withdrawals.length ? { withdrawals } : {}),
      accounts: all('SELECT * FROM tool_accounts ORDER BY toolkit, alias, id').map(row => ({ ...accountOf(row), checkedAt: str(row, 'checked_at') })),
      links: all(`SELECT * FROM tool_links WHERE state IS NOT 'active' ORDER BY created_at DESC, rowid DESC LIMIT 10`).map(linkOf),
      grants,
      proposals,
      sources: [...frozen.values()],
      connections: status.state === 'ready' ? connections.list() : [],
    };
  }

  const purgeScope = (erasedWorks: string) => `bot_id = ? OR work_id IN (${erasedWorks})`;
  const linkOf = (row: Row): LinkView => ({
    id: str(row, 'id'), toolkit: str(row, 'toolkit'), accountId: str(row, 'account_id'), state: oneOf(row, 'state', ['pending', 'active', 'failed'] as const), createdAt: str(row, 'created_at'),
  });

  return {
    ownerId,
    view,
    apply,
    recordLink(link) {
      kit.transaction(() => {
        run(`INSERT INTO tool_links(id, toolkit, account_id, state, created_at) VALUES (?, ?, ?, 'pending', ?)`, link.linkId, link.toolkit, link.accountId, now());
        if (link.connectionId !== undefined) connections.attach(link.connectionId, link.linkId);
      });
      kit.changed();
    },
    connection: connections.of,
    link(linkId) {
      const row = get('SELECT * FROM tool_links WHERE id = ?', linkId);
      return row ? linkOf(row) : null;
    },
    observeAccount(account) {
      kit.transaction(() => observe(account));
      kit.changed();
    },
    account(accountId) {
      const row = get('SELECT * FROM tool_accounts WHERE id = ?', accountId);
      return row ? accountOf(row) : null;
    },
    isGrantActive,
    repliesWithheld: replies.withheld,
    isProposalGrantActive(proposalId) {
      return get(`SELECT 1 AS x FROM tool_proposals p JOIN tool_grants g ON g.id = p.grant_id
        WHERE p.id = ? AND g.revoked_at IS NULL`, proposalId) !== undefined;
    },
    isReceiptGrantActive(executionId) {
      return isGrantActive(str(workOf(executionId), 'grant_id'));
    },
    grantsFor(botId) {
      return all(`SELECT g.* FROM tool_grants g JOIN tool_accounts a ON a.id = g.account_id AND a.status = 'ACTIVE'
        WHERE g.bot_id = ? AND g.revoked_at IS NULL ORDER BY g.tool_slug`, botId).map(row => {
        const inputSchema: unknown = JSON.parse(str(row, 'input_schema'));
        if (!isRecord(inputSchema)) throw new Error('Schéma enregistré invalide');
        return {
          grantId: str(row, 'id'), toolkit: str(row, 'toolkit'), accountId: str(row, 'account_id'), toolSlug: str(row, 'tool_slug'),
          version: str(row, 'version'), schemaSha256: str(row, 'schema_sha256'), description: str(row, 'description'), inputSchema,
        };
      });
    },
    propose,
    inlineRule,
    proposeByRule,
    originOf,
    peek(proposalId) {
      const row = get(`SELECT * FROM tool_proposals WHERE id = ? AND state IS NOT 'drafted'`, proposalId);
      return row ? pinOf(row) : null;
    },
    nextApproved() {
      const row = get(`SELECT p.*, e.id AS execution_id FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id WHERE e.state = 'approved' ORDER BY e.rowid LIMIT 1`);
      return row ? { executionId: str(row, 'execution_id'), pin: pinOf(row) } : null;
    },
    claimDispatch,
    settle,
    reportInlineReads(attemptId) {
      run(`UPDATE tool_executions SET report = 'done', updated_at = ? WHERE report = 'none' AND state IN (${sqlList(REPORTABLE)})
        AND proposal_id IN (SELECT id FROM tool_proposals WHERE attempt_id = ?)`, now(), attemptId);
    },
    recordMcpAudit(entry) {
      return recordRead('mcp-policy', `mcp:${entry.serverId}`, entry.toolName, entry.actionClass, entry.decision, entry.reason, entry.sourceKind);
    },
    recordBuiltinAudit(entry) {
      return recordRead('builtin-policy', entry.toolkit, entry.toolName, 'read', entry.decision, entry.reason, entry.sourceKind);
    },
    nextReport,
    beginReport,
    endReport,
    cancelReport(workId) {
      const executionId = runningReport(workId);
      return executionId === null ? null : endReport(executionId, 'suppressed');
    },
    hasLiveExecution(workId) {
      return get(`SELECT 1 AS x FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id WHERE p.work_id = ? AND e.state IS NOT 'voided'`, workId) !== undefined;
    },
    sourceMoved(workId) {
      const cited = 'source_message_id IN (SELECT message_id FROM message_sources WHERE work_id = ?)';
      closeProposals(`state IN ('drafted','open') AND ${cited}`, 'source_changed', workId);
      voidApproved(`proposal_id IN (SELECT id FROM tool_proposals WHERE ${cited})`, 'source_changed', workId);
    },
    memoryMoved() {
      const pending = all(`SELECT p.id, p.attempt_id FROM tool_proposals p LEFT JOIN tool_executions e ON e.proposal_id = p.id
        WHERE p.state IN ('drafted','open') OR e.state = 'approved'`);
      for (const proposal of pending.filter(memoryChanged)) {
        closeProposals(`id = ? AND state IN ('drafted','open')`, 'source_changed', str(proposal, 'id'));
        voidApproved('proposal_id = ?', 'memory_changed', str(proposal, 'id'));
      }
    },
    syncDrafts() {
      run(`UPDATE tool_proposals SET state = 'open' WHERE state = 'drafted'
        AND EXISTS(SELECT 1 FROM attempts a JOIN messages m ON m.attempt_id = a.id WHERE a.id = tool_proposals.attempt_id AND a.state = 'succeeded')`);
      closeProposals(`state = 'drafted' AND EXISTS(SELECT 1 FROM attempts a WHERE a.id = tool_proposals.attempt_id AND a.state IS NOT 'running')`, 'turn_failed');
    },
    recover() {
      const at = now();
      for (const row of all(`SELECT e.id, e.report_from, p.work_id FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id WHERE e.report = 'running'`)) {
        run(`UPDATE works SET state = ?, updated_at = ? WHERE id = ? AND state = 'running'`, oneOf(row, 'report_from', WORK_STATES_AFTER_TURN), at, str(row, 'work_id'));
        run(`UPDATE tool_executions SET report = 'failed', updated_at = ? WHERE id = ?`, at, str(row, 'id'));
      }
      let unknown = 0;
      for (const row of all(`SELECT e.id, p.work_id, p.bot_id, p.grant_id FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id
        WHERE e.state = 'dispatching'`)) {
        unknown += run(`UPDATE tool_executions SET state = 'unknown', category = 'interrupted', report = ?, updated_at = ? WHERE id = ?`,
          reportEligible(row) ? 'queued' : 'suppressed', at, str(row, 'id'));
      }
      suppressRevokedReports();
      return unknown;
    },
    blocksPurge(botId, erasedWorks) {
      return get(`SELECT 1 AS x FROM tool_executions e JOIN tool_proposals p ON p.id = e.proposal_id
        WHERE e.state IN ('approved','dispatching') AND (p.bot_id = ? OR p.work_id IN (${erasedWorks}))`, botId) !== undefined;
    },
    markPurge(botId, erasedWorks) {
      run(`INSERT OR IGNORE INTO purge_target(tbl, id) SELECT 'tool_proposals', id FROM tool_proposals WHERE ${purgeScope(erasedWorks)}`, botId);
      run(`INSERT OR IGNORE INTO purge_target(tbl, id) SELECT 'tool_executions', id FROM tool_executions
        WHERE proposal_id IN (SELECT id FROM purge_target WHERE tbl = 'tool_proposals')`);
      run(`INSERT OR IGNORE INTO purge_target(tbl, id) SELECT 'tool_grants', id FROM tool_grants WHERE bot_id = ?`, botId);
      run(`INSERT OR IGNORE INTO purge_target(tbl, id) SELECT 'tool_audit_log', id FROM tool_audit_log
        WHERE proposal_id IN (SELECT id FROM purge_target WHERE tbl = 'tool_proposals')`);
      run(`INSERT OR IGNORE INTO purge_target(tbl, id) SELECT 'tool_approval_rules', id FROM tool_approval_rules WHERE bot_id = ?`, botId);
      run(`UPDATE attempts SET tool_execution_id = NULL WHERE tool_execution_id IN (SELECT id FROM purge_target WHERE tbl = 'tool_executions')`);
      run(`UPDATE commands SET fingerprint = '' WHERE type LIKE 'tools.%' AND (
        json_extract(result, '$.botId') = ?
        OR json_extract(result, '$.proposalId') IN (SELECT id FROM purge_target WHERE tbl = 'tool_proposals')
        OR json_extract(result, '$.executionId') IN (SELECT id FROM purge_target WHERE tbl = 'tool_executions'))`, botId);
    },
    listRules() {
      return all('SELECT * FROM tool_approval_rules ORDER BY rowid').map(ruleOf);
    },
    createRule,
    revokeRule,
    listAudit(limit) {
      return all('SELECT * FROM tool_audit_log ORDER BY rowid DESC LIMIT ?', limit).map(auditOf);
    },
    ruleCandidates,
    whatIf,
    approveByRule,
    awaitingPerson() {
      const judged = new Set(ruleCandidates().map(pin => pin.proposalId));
      return all(`SELECT p.id, p.tool_slug FROM tool_proposals p JOIN works w ON w.id = p.work_id
        WHERE p.state = 'open' AND w.state IN ('review','done') ORDER BY p.rowid`)
        .filter(row => !judged.has(str(row, 'id'))).map(row => ({ proposalId: str(row, 'id'), toolSlug: str(row, 'tool_slug') }));
    },
  };
}
