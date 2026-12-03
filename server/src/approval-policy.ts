import { z } from 'zod';
import { TOOL_SLUG, isMetaTool } from './tools-protocol.js';

/** What an action does to the outside world. Only `read` can ever be approved by a rule; `unknown` is sensitive. */
export const ACTION_CLASSES = ['read', 'write', 'delete', 'send', 'pay', 'credentials', 'unknown'] as const;
export type ActionClass = (typeof ACTION_CLASSES)[number];

/** `conversation`: one bot's thread only. `always`: every bot that holds a grant for this action. */
export const RULE_SCOPES = ['conversation', 'always'] as const;
export type RuleScope = (typeof RULE_SCOPES)[number];

export const AUDIT_DECISIONS = ['approved_manual', 'approved_rule', 'refused_manual', 'blocked_policy'] as const;
export type AuditDecision = (typeof AUDIT_DECISIONS)[number];

export const AUDIT_ACTORS = ['pc', 'policy'] as const;
export type AuditActor = (typeof AUDIT_ACTORS)[number];

export type ApprovalRule = {
  id: string;
  toolkit: string;
  toolSlug: string;
  botId: string | null;
  scope: RuleScope;
  allowedClass: 'read';
  createdAt: string;
  revokedAt: string | null;
};

export type AuditEntry = {
  id: string;
  proposalId: string;
  executionId: string | null;
  toolkit: string;
  toolSlug: string;
  actionClass: ActionClass;
  decision: AuditDecision;
  actor: AuditActor;
  ruleId: string | null;
  reason: string;
  createdAt: string;
};

const READ_VERBS = new Set(['GET', 'LIST', 'SEARCH', 'FIND', 'FETCH', 'READ', 'VIEW', 'SHOW', 'CHECK', 'COUNT', 'DESCRIBE', 'INSPECT', 'QUERY']);

/** Words that join two operations into one action. Whatever the second one does, the action is not a plain read. */
const CONJUNCTIONS = new Set(['AND', 'THEN', 'OR', 'PLUS', 'ALSO', 'WITH']);

/** In order of precedence: the first class with a matching word wins. */
const SENSITIVE_TERMS: readonly (readonly [Exclude<ActionClass, 'read' | 'unknown'>, readonly string[]])[] = [
  ['credentials', ['TOKEN', 'TOKENS', 'SECRET', 'SECRETS', 'PASSWORD', 'PASSWORDS', 'AUTH', 'OAUTH', 'AUTHORIZE', 'CREDENTIAL', 'CREDENTIALS', 'GRANT', 'REVOKE', 'PERMISSION', 'PERMISSIONS', 'APIKEY', 'KEY', 'KEYS', 'LOGIN', 'SESSION']],
  ['pay', ['PAY', 'PAYMENT', 'PAYOUT', 'CHARGE', 'TRANSFER', 'REFUND', 'PURCHASE', 'BUY', 'CHECKOUT', 'SUBSCRIBE', 'INVOICE']],
  ['delete', ['DELETE', 'REMOVE', 'TRASH', 'PURGE', 'ERASE', 'DESTROY', 'DROP', 'CLEAR', 'ARCHIVE', 'UNSUBSCRIBE', 'BAN', 'KICK']],
  ['send', ['SEND', 'POST', 'PUBLISH', 'SHARE', 'REPLY', 'FORWARD', 'INVITE', 'NOTIFY', 'BROADCAST', 'TWEET', 'DM']],
  ['write', ['CREATE', 'UPDATE', 'PATCH', 'PUT', 'SET', 'WRITE', 'EXEC', 'EXECUTE', 'RUN', 'ADD', 'INSERT', 'EDIT', 'MODIFY', 'MOVE', 'COPY', 'UPLOAD',
    'MERGE', 'APPROVE', 'ASSIGN', 'START', 'STOP', 'ENABLE', 'DISABLE', 'MARK', 'STAR', 'LOCK', 'UNLOCK', 'RENAME', 'REPLACE', 'RESET', 'SYNC', 'IMPORT',
    'TRIGGER', 'INSTALL', 'ACCEPT', 'DECLINE', 'CANCEL', 'CLOSE', 'RESTORE', 'APPLY', 'SAVE', 'SCHEDULE', 'MUTE', 'PIN', 'FOLLOW', 'VOTE']],
];

const words = (text: string): string[] => text.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);

/**
 * Deterministic and fail-closed. A slug is `read` only when a read verb opens it (`LIST_…` or `TOOLKIT_LIST_…`),
 * nothing joins a second operation to it, and no word of the slug, its tags or its description names a sensitive operation.
 */
export function classifyToolAction(toolSlug: string, description = '', tags: readonly string[] = []): ActionClass {
  if (!TOOL_SLUG.test(toolSlug) || isMetaTool(toolSlug)) return 'unknown';
  const slug = words(toolSlug);
  const all = new Set([...slug, ...tags.flatMap(words), ...words(description)]);
  for (const [actionClass, terms] of SENSITIVE_TERMS) {
    if (terms.some(term => all.has(term))) return actionClass;
  }
  if (slug.some(word => CONJUNCTIONS.has(word))) return 'unknown';
  return slug.slice(0, 2).some(word => READ_VERBS.has(word)) ? 'read' : 'unknown';
}

export type PolicyInput = { toolkit: string; toolSlug: string; botId: string; actionClass: ActionClass; rules: readonly ApprovalRule[] };

export type PolicyDecision =
  | { decision: 'auto_approve'; ruleId: string; actionClass: 'read' }
  | { decision: 'require_pc_approval'; actionClass: ActionClass; reason: string };

export const ruleCovers = (rule: ApprovalRule, target: { toolkit: string; toolSlug: string; botId: string }): boolean =>
  rule.revokedAt === null && rule.allowedClass === 'read' && rule.toolkit === target.toolkit && rule.toolSlug === target.toolSlug
  && (rule.scope === 'always' ? rule.botId === null : rule.botId === target.botId);

export function evaluateApprovalPolicy(input: PolicyInput): PolicyDecision {
  const { actionClass } = input;
  if (actionClass !== 'read') {
    return { decision: 'require_pc_approval', actionClass, reason: `Action de classe ${actionClass} : une confirmation sur le PC est toujours exigée.` };
  }
  const rule = input.rules.find(candidate => ruleCovers(candidate, input));
  if (!rule) return { decision: 'require_pc_approval', actionClass, reason: 'Aucune règle active ne couvre cette lecture.' };
  return { decision: 'auto_approve', ruleId: rule.id, actionClass };
}

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const toolkit = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/);

export const RuleCreateSchema = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('conversation'), toolkit, toolSlug: z.string().regex(TOOL_SLUG), botId: id }),
  z.strictObject({ scope: z.literal('always'), toolkit, toolSlug: z.string().regex(TOOL_SLUG) }),
]);
export type RuleCreate = z.infer<typeof RuleCreateSchema>;

export const RuleRevokeSchema = z.strictObject({ ruleId: id });

export const AUDIT_PAGE = { default: 100, max: 500 } as const;

export type PolicyReply =
  | { ok: true; kind: 'rules'; rules: ApprovalRule[] }
  | { ok: true; kind: 'rule'; rule: ApprovalRule }
  | { ok: true; kind: 'audit'; entries: AuditEntry[] };
