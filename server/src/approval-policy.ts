import { z } from 'zod';
import type { SourceKind } from './admission-protocol.js';
import { TOOL_SLUG, isMetaTool } from './tools-protocol.js';

/** What an action does to the outside world. Only `read` can ever be approved by a rule; `unknown` is sensitive. */
export const ACTION_CLASSES = ['read', 'write', 'delete', 'send', 'pay', 'credentials', 'unknown'] as const;
export type ActionClass = (typeof ACTION_CLASSES)[number];

/**
 * `thread`: one bot in one of its threads. `always`: every bot that holds a grant for this exact action.
 * `legacy`: a v21 rule, archived and revoked by the v22 migration. It never approves anything.
 */
export const RULE_SCOPES = ['thread', 'always', 'legacy'] as const;
export type RuleScope = (typeof RULE_SCOPES)[number];
/** The scopes of a v21 rule, kept on its archived row. */
export const LEGACY_SCOPES = ['conversation', 'always'] as const;
export type LegacyScope = (typeof LEGACY_SCOPES)[number];

export const AUDIT_DECISIONS = ['approved_manual', 'approved_rule', 'refused_manual', 'blocked_policy'] as const;
export type AuditDecision = (typeof AUDIT_DECISIONS)[number];

/**
 * `mcp-policy`: an MCP read judged by the class pinned at discovery and the live listing.
 * `builtin-policy`: a web search or an isolated browser read. Neither has a proposal.
 */
export const AUDIT_ACTORS = ['pc', 'policy', 'mcp-policy', 'builtin-policy'] as const;
export type AuditActor = (typeof AUDIT_ACTORS)[number];

/** The exact action a rule is pinned to: one account, one version, one input schema. */
export type RulePin = { accountId: string; toolVersion: string; schemaSha256: string };

type RuleBase = {
  id: string;
  toolkit: string;
  toolSlug: string;
  allowedClass: 'read';
  /** The rule covers only proposals numbered above this one: never an action already waiting when it was made. */
  afterProposalSeq: number;
  createdAt: string;
  revokedAt: string | null;
};

export type ApprovalRule = RuleBase & (
  | ({ scope: 'thread'; botId: string; threadId: string; legacyScope: null } & RulePin)
  | ({ scope: 'always'; botId: null; threadId: null; legacyScope: null } & RulePin)
  | { scope: 'legacy'; botId: string | null; threadId: null; legacyScope: LegacyScope; accountId: null; toolVersion: null; schemaSha256: null }
);

export type AuditEntry = {
  id: string;
  /** Null for a read with no proposal: its `toolkit` is `mcp:<server>`, `builtin:web` or `builtin:browser`. */
  proposalId: string | null;
  executionId: string | null;
  toolkit: string;
  toolSlug: string;
  actionClass: ActionClass;
  decision: AuditDecision;
  actor: AuditActor;
  ruleId: string | null;
  reason: string;
  /** Who asked for the call: the origin of its request. Null on rows written before v22. */
  sourceKind: SourceKind | null;
  createdAt: string;
};

const READ_VERBS = new Set(['GET', 'LIST', 'SEARCH', 'FIND', 'FETCH', 'READ', 'VIEW', 'SHOW', 'CHECK', 'COUNT', 'DESCRIBE', 'INSPECT', 'QUERY']);

/** Words that join two operations into one action. Whatever the second one does, the action is not a plain read. */
const CONJUNCTIONS = new Set(['AND', 'THEN', 'OR', 'PLUS', 'ALSO', 'WITH']);

/** In order of precedence: the first class with a matching word wins. */
const SENSITIVE_TERMS: readonly (readonly [Exclude<ActionClass, 'read' | 'unknown'>, readonly string[]])[] = [
  ['credentials', ['TOKEN', 'TOKENS', 'SECRET', 'SECRETS', 'PASSWORD', 'PASSWORDS', 'AUTH', 'OAUTH', 'AUTHORIZE', 'CREDENTIAL', 'CREDENTIALS', 'GRANT', 'REVOKE', 'PERMISSION', 'PERMISSIONS', 'APIKEY', 'KEY', 'KEYS', 'LOGIN', 'SESSION']],
  ['pay', ['PAY', 'PAYMENT', 'PAYOUT', 'CHARGE', 'TRANSFER', 'REFUND', 'PURCHASE', 'BUY', 'CHECKOUT', 'SUBSCRIBE', 'INVOICE', 'WITHDRAW']],
  ['delete', ['DELETE', 'REMOVE', 'TRASH', 'PURGE', 'ERASE', 'DESTROY', 'DROP', 'CLEAR', 'ARCHIVE', 'TRUNCATE', 'UNSUBSCRIBE', 'BAN', 'KICK', 'UNLINK']],
  ['send', ['SEND', 'POST', 'PUBLISH', 'SHARE', 'REPLY', 'FORWARD', 'INVITE', 'NOTIFY', 'BROADCAST', 'TWEET', 'DM']],
  ['write', ['CREATE', 'UPDATE', 'PATCH', 'PUT', 'SET', 'WRITE', 'OVERWRITE', 'EXEC', 'EXECUTE', 'RUN', 'ADD', 'INSERT', 'EDIT', 'MODIFY', 'MOVE', 'COPY', 'UPLOAD',
    'MERGE', 'APPROVE', 'ASSIGN', 'START', 'STOP', 'ENABLE', 'DISABLE', 'MARK', 'STAR', 'LOCK', 'UNLOCK', 'RENAME', 'REPLACE', 'RESET', 'SYNC', 'IMPORT',
    'TRIGGER', 'INSTALL', 'ACCEPT', 'DECLINE', 'CANCEL', 'CLOSE', 'RESTORE', 'APPLY', 'SAVE', 'SCHEDULE', 'MUTE', 'PIN', 'FOLLOW', 'VOTE',
    'UNDO', 'FORBID', 'OVERRIDE', 'REBUILD', 'ACTIVATE']],
];

const words = (text: string): string[] => text.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);

/** Each suffix an English inflection adds, with the endings that give the base back: DELETES, DELETED, DELETING and DELETION all give DELETE. */
const INFLECTIONS: readonly (readonly [string, ...string[]])[] = [
  ['IES', 'Y'], ['IED', 'Y'], ['ES', ''], ['S', ''], ['ED', '', 'E'], ['ING', '', 'E'], ['ION', '', 'E'], ['MENT', ''],
];
const IRREGULAR: Readonly<Record<string, string>> = {
  SENT: 'SEND', WROTE: 'WRITE', WRITTEN: 'WRITE', PAID: 'PAY', RAN: 'RUN', BOUGHT: 'BUY', MODIFICATION: 'MODIFY', WITHDRAWN: 'WITHDRAW', WITHDREW: 'WITHDRAW',
  UNDONE: 'UNDO', FORBIDDEN: 'FORBID', OVERRIDDEN: 'OVERRIDE', OVERRODE: 'OVERRIDE', REBUILT: 'REBUILD', PREPAID: 'PAY',
};
/** A prefix that leaves the operation as it was: OVERWRITTEN still writes, RESENT still sends, UNDELETED still deletes. */
const PREFIXES = ['OVER', 'RE', 'UN', 'DE'] as const;

/** The word and every base it may inflect, with or without a prefix. Over-matching only makes an action sensitive, never a read. */
function bases(word: string): string[] {
  const unprefixed = PREFIXES.filter(prefix => word.length >= prefix.length + 3 && word.startsWith(prefix)).map(prefix => word.slice(prefix.length));
  return [word, ...unprefixed].flatMap(inflections);
}

function inflections(word: string): string[] {
  const forms = [word];
  for (const [suffix, ...endings] of INFLECTIONS) {
    if (word.length <= suffix.length + 1 || !word.endsWith(suffix)) continue;
    const stem = word.slice(0, -suffix.length);
    forms.push(...endings.map(ending => stem + ending));
    if (/(.)\1$/.test(stem)) forms.push(stem.slice(0, -1));
  }
  return forms.flatMap(form => (IRREGULAR[form] ? [form, IRREGULAR[form]] : [form]));
}

/**
 * Deterministic and fail-closed. A slug is `read` only when a read verb opens it (`LIST_…` or `TOOLKIT_LIST_…`),
 * nothing joins a second operation to it, and no word of the slug, its tags or its description names a sensitive operation, in any inflection.
 */
export function classifyToolAction(toolSlug: string, description = '', tags: readonly string[] = []): ActionClass {
  if (!TOOL_SLUG.test(toolSlug) || isMetaTool(toolSlug)) return 'unknown';
  const slug = words(toolSlug);
  const all = new Set([...slug, ...tags.flatMap(words), ...words(description)].flatMap(bases));
  for (const [actionClass, terms] of SENSITIVE_TERMS) {
    if (terms.some(term => all.has(term))) return actionClass;
  }
  if (slug.some(word => CONJUNCTIONS.has(word))) return 'unknown';
  return slug.slice(0, 2).some(word => READ_VERBS.has(word)) ? 'read' : 'unknown';
}

/** What the policy knows of one proposal. `threadId` is the thread of its request; `seq` its place in the proposal order. */
export type PolicyTarget = {
  toolkit: string;
  toolSlug: string;
  botId: string;
  threadId: string;
  accountId: string;
  toolVersion: string;
  schemaSha256: string;
  seq: number;
};

export type PolicyInput = { target: PolicyTarget; actionClass: ActionClass; rules: readonly ApprovalRule[] };

/** `rule`: the rule that covers the target, whether or not its class lets it approve. */
export type PolicyDecision =
  | { decision: 'auto_approve'; rule: ApprovalRule; actionClass: 'read'; reason: string }
  | { decision: 'require_pc_approval'; rule: ApprovalRule | null; actionClass: ActionClass; reason: string };

export function ruleCovers(rule: ApprovalRule, target: PolicyTarget): boolean {
  if (rule.scope === 'legacy' || rule.revokedAt !== null || rule.allowedClass !== 'read' || target.seq <= rule.afterProposalSeq) return false;
  const pinned = rule.toolkit === target.toolkit && rule.toolSlug === target.toolSlug && rule.accountId === target.accountId
    && rule.toolVersion === target.toolVersion && rule.schemaSha256 === target.schemaSha256;
  return pinned && (rule.scope === 'always' || (rule.botId === target.botId && rule.threadId === target.threadId));
}

/** The one evaluator of dispatch and of the what-if: a thread rule wins over an `always` rule, and only a read is ever approved. */
export function evaluateApprovalPolicy(input: PolicyInput): PolicyDecision {
  const { actionClass, target } = input;
  const covering = input.rules.filter(rule => ruleCovers(rule, target));
  const rule = covering.find(candidate => candidate.scope === 'thread') ?? covering[0] ?? null;
  if (actionClass !== 'read') {
    return { decision: 'require_pc_approval', rule, actionClass, reason: `Action de classe ${actionClass} : une confirmation sur le PC est toujours exigée.` };
  }
  if (!rule) return { decision: 'require_pc_approval', rule, actionClass, reason: 'Aucune règle active ne couvre cette lecture avec ce compte, cette version et ce schéma.' };
  const reason = rule.scope === 'thread' ? 'Lecture couverte par une règle de ce fil.' : 'Lecture couverte par une règle épinglée pour toujours.';
  return { decision: 'auto_approve', rule, actionClass, reason };
}

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const toolkit = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/);

const pin = { accountId: id, toolVersion: z.string().min(1).max(80), schemaSha256: z.string().regex(/^[0-9a-f]{64}$/) };

/** A rule is pinned to one account, one version and one schema. `once` stays the PC's `tools.approve` of one proposal. */
export const RuleCreateSchema = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('thread'), toolkit, toolSlug: z.string().regex(TOOL_SLUG), botId: id, threadId: id, ...pin }),
  z.strictObject({ scope: z.literal('always'), toolkit, toolSlug: z.string().regex(TOOL_SLUG), ...pin }),
]);
export type RuleCreate = z.infer<typeof RuleCreateSchema>;

export const RuleRevokeSchema = z.strictObject({ ruleId: id });

/**
 * `as-is`: what the policy decides now for this open proposal. `next-equivalent`: what it would decide for the next
 * proposal of the same action, bot, thread and pin, as if `draftRule` were created now. A draft is never retroactive.
 */
export const WHAT_IF_MODES = ['as-is', 'next-equivalent'] as const;
export type WhatIfMode = (typeof WHAT_IF_MODES)[number];

export const WhatIfSchema = z.strictObject({
  proposalId: id,
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  mode: z.enum(WHAT_IF_MODES),
  draftRule: RuleCreateSchema.optional(),
});
export type WhatIfRequest = z.infer<typeof WhatIfSchema>;

/** The checks the real dispatch still runs against the provider. A what-if never calls it, so it cannot settle them. */
export const LIVE_CHECKS = ['account_active', 'tool_listed', 'version_and_schema', 'live_class'] as const;
export type LiveCheck = (typeof LIVE_CHECKS)[number];

export type WhatIf = {
  mode: WhatIfMode;
  decision: PolicyDecision['decision'];
  reason: string;
  /** The rule that decides, the draft included. Null when none covers the action. */
  matchedRule: ApprovalRule | null;
  /** Empty when the decision does not depend on the provider. */
  pendingLiveChecks: LiveCheck[];
};

export const AUDIT_PAGE = { default: 100, max: 500 } as const;

export type PolicyReply =
  | { ok: true; kind: 'rules'; rules: ApprovalRule[] }
  | { ok: true; kind: 'rule'; rule: ApprovalRule }
  | { ok: true; kind: 'audit'; entries: AuditEntry[] }
  | { ok: true; kind: 'what-if'; whatIf: WhatIf };
