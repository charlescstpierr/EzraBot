import { z } from 'zod';
import type { MemoryView } from './memory-protocol.js';
import type { AppView } from './protocol.js';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,80}$/);
const providerId = z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

/** A provider action name. It is also the name of the function the model may call. */
export const TOOL_SLUG = /^[A-Z][A-Z0-9_]{1,62}$/;
const toolSlug = z.string().regex(TOOL_SLUG);

/** Provider helpers that search, batch, proxy, run code or manage connections. The model never gets them. */
export const isMetaTool = (slug: string): boolean => slug.toUpperCase().startsWith('COMPOSIO_');

/** What an action does to the outside world. Only `read` can ever be approved by a rule; `unknown` is sensitive. */
export const ACTION_CLASSES = ['read', 'write', 'delete', 'send', 'pay', 'credentials', 'unknown'] as const;
export type ActionClass = (typeof ACTION_CLASSES)[number];

/** Governed reads one chat turn may run inline: MCP, web, browser and rule-approved service reads together. Proposals for the PC stay at one per turn. */
export const MAX_READ_TOOL_CALLS_PER_TURN = 5;

export const TOOL_LIMITS = {
  grantsPerBot: 20,
  argumentsBytes: 32 * 1024,
  schemaBytes: 64 * 1024,
  summaryBytes: 16 * 1024,
  descriptionChars: 1024,
  withdrawalsPerChoice: 100,
} as const;

/**
 * May the model still receive the old replies that can quote a withdrawn right? The choice names the rights it was made
 * for: any other right withdrawn at the same time waits for its own.
 */
const PriorRepliesSchema = z.strictObject({ reuse: z.enum(['keep', 'exclude']), grantIds: z.array(id).min(1).max(TOOL_LIMITS.withdrawalsPerChoice) });
export type PriorReplies = z.infer<typeof PriorRepliesSchema>;

export const ToolCommandSchema = z.discriminatedUnion('type', [
  /** The bot's rights on this service become exactly these actions of this account. */
  z.strictObject({
    type: z.literal('tools.grant'), requestId, botId: id, accountId: providerId,
    toolSlugs: z.array(toolSlug).min(1).max(TOOL_LIMITS.grantsPerBot),
    /** Enforced server-side against live tool facts: `read_only` accepts only reads, `known` refuses `unknown`. */
    grantScope: z.enum(['read_only', 'known']).optional(),
    /** Absent from an older client: the replies are held until the PC decides. */
    priorReplies: PriorRepliesSchema.optional(),
  }),
  z.strictObject({ type: z.literal('tools.revoke'), requestId, botId: id, grantId: id, priorReplies: PriorRepliesSchema.optional() }),
  z.strictObject({ type: z.literal('tools.replies.decide'), requestId, botId: id, ...PriorRepliesSchema.shape }),
  z.strictObject({ type: z.literal('tools.approve'), requestId, proposalId: id, fingerprint: sha256 }),
  z.strictObject({ type: z.literal('tools.refuse'), requestId, proposalId: id }),
  z.strictObject({ type: z.literal('tools.report.retry'), requestId, executionId: id }),
]);
export type ToolCommand = z.infer<typeof ToolCommandSchema>;
export type ToolCommandOf<T extends ToolCommand['type']> = Extract<ToolCommand, { type: T }>;

export const STALE_REASONS = ['turn_failed', 'grant_changed', 'account_inactive', 'schema_changed', 'source_changed'] as const;
export type StaleReason = (typeof STALE_REASONS)[number];

export const ToolResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('grants'), botId: z.string(), toolkit: z.string(), grantIds: z.array(z.string()) }),
  z.strictObject({ kind: z.literal('revoked'), botId: z.string(), grantId: z.string() }),
  z.strictObject({ kind: z.literal('replies'), botId: z.string(), grantIds: z.array(z.string()), reuse: PriorRepliesSchema.shape.reuse }),
  z.strictObject({
    kind: z.literal('decision'),
    proposalId: z.string(),
    /** `stale`: a check failed at approval, the proposal is closed and nothing was sent. */
    decision: z.enum(['approved', 'refused', 'stale']),
    executionId: z.string().nullable(),
    staleReason: z.enum(STALE_REASONS).nullable(),
  }),
  z.strictObject({ kind: z.literal('report'), executionId: z.string() }),
]);
export type ToolResult = z.infer<typeof ToolResultSchema>;

export const TOOL_REFUSALS = [
  'invalid_command', 'request_conflict', 'not_found', 'invalid_transition', 'proposal_closed', 'approval_mismatch',
  'limit_reached', 'busy', 'tool_unavailable', 'provider_unavailable',
] as const;
export type ToolRefusalCode = (typeof TOOL_REFUSALS)[number];

export type ToolOutcome =
  | { ok: true; replayed: boolean; result: ToolResult }
  | { ok: false; code: ToolRefusalCode; message: string };

export const PROVIDER_KEY_SOURCES = ['env', 'vault', 'session'] as const;
export type ProviderKeySource = (typeof PROVIDER_KEY_SOURCES)[number];

export const ToolsStatusSchema = z.discriminatedUnion('state', [
  /** `source`: where the key lives — server env, encrypted OS vault (desktop), or process RAM only (session). */
  z.strictObject({ state: z.literal('ready'), source: z.enum(PROVIDER_KEY_SOURCES).optional() }),
  /**
   * The server has no provider key: nothing can be connected and no bot gets a tool.
   * `configurable`: the PC page may activate a key for this server.
   * `persistent`: true only when an encrypted OS keyring vault will keep it across restarts.
   */
  z.strictObject({ state: z.literal('missing_key'), configurable: z.boolean().optional(), persistent: z.boolean().optional() }),
]);
export type ToolsStatus = z.infer<typeof ToolsStatusSchema>;

export const ACCOUNT_STATUSES = ['INITIALIZING', 'INITIATED', 'ACTIVE', 'FAILED', 'EXPIRED', 'INACTIVE', 'REVOKED'] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export const AccountViewSchema = z.strictObject({
  id: z.string(), toolkit: z.string(), alias: z.string(), status: z.enum(ACCOUNT_STATUSES), checkedAt: z.string(),
});

export const LinkViewSchema = z.strictObject({
  id: z.string(), toolkit: z.string(), accountId: z.string(), state: z.enum(['pending', 'active', 'failed']), createdAt: z.string(),
});
export type LinkView = z.infer<typeof LinkViewSchema>;

/**
 * A bot's proposal to connect a service, shown under its reply. It grants nothing and connects nothing by itself.
 * `toolkit` is the name the bot wrote: it is only compared with the server's catalogue when the person starts the connection.
 */
export const ConnectionViewSchema = z.strictObject({
  id: z.string(),
  botId: z.string(),
  /** The bot message that carries the proposal. */
  messageId: z.string(),
  toolkit: z.string(),
  /** The link the person started from this card, as the provider last reported it. Null until then. */
  link: LinkViewSchema.nullable(),
  createdAt: z.string(),
});
export type ConnectionView = z.infer<typeof ConnectionViewSchema>;

export const GrantViewSchema = z.strictObject({
  id: z.string(), botId: z.string(), toolkit: z.string(), accountId: z.string(), accountAlias: z.string(),
  toolSlug: z.string(), version: z.string(), schemaSha256: z.string(), description: z.string(), grantedAt: z.string(),
});
export type GrantView = z.infer<typeof GrantViewSchema>;

/** A withdrawn right whose old replies are held out of the model's requests until the person decides. */
export const WithdrawalViewSchema = z.strictObject({
  grantId: z.string(), botId: z.string(), toolkit: z.string(), accountAlias: z.string(), toolSlug: z.string(), withdrawnAt: z.string(),
  replies: z.number().int().positive(),
});
export type WithdrawalView = z.infer<typeof WithdrawalViewSchema>;

export const EXECUTION_STATES = ['approved', 'dispatching', 'completed', 'failed', 'blocked', 'unknown', 'voided'] as const;
export const REPORT_STATES = ['none', 'queued', 'running', 'done', 'failed', 'suppressed'] as const;

export const ExecutionViewSchema = z.strictObject({
  id: z.string(),
  state: z.enum(EXECUTION_STATES),
  /** A safe category for voided, blocked and unknown outcomes. Never a raw provider message. */
  category: z.string().nullable(),
  logId: z.string().nullable(),
  /** Bounded and redacted provider result. External data, shown as such. */
  summary: z.string().nullable(),
  report: z.enum(REPORT_STATES),
  grantWithdrawn: z.literal(true).optional(),
  updatedAt: z.string(),
});
export type ExecutionView = z.infer<typeof ExecutionViewSchema>;

/** The saved document version a request was prepared from, as the server froze it. */
export const SourceViewSchema = z.strictObject({
  /** The request of the person that cites this version. */
  messageId: z.string(),
  workId: z.string(),
  versionId: z.string(),
  versionN: z.number(),
  title: z.string(),
  contentSha256: z.string(),
  /** The newest version of the document when the request was sent. Greater than `versionN` when the person picked an older version. */
  headN: z.number(),
  /** `changed`: the document got a newer version since the request, or the frozen version is no longer readable as it was. */
  state: z.enum(['holds', 'changed']),
});
export type SourceView = z.infer<typeof SourceViewSchema>;

export const ToolProposalViewSchema = z.strictObject({
  id: z.string(),
  botId: z.string(),
  threadBotId: z.string(),
  /** The conversation the request was written in: the id of one of `threadBotId`'s threads. */
  threadId: z.string(),
  workId: z.string(),
  /** The bot message of the turn that proposed the action. */
  messageId: z.string(),
  toolkit: z.string(),
  accountId: z.string(),
  accountAlias: z.string(),
  toolSlug: z.string(),
  version: z.string(),
  schemaSha256: z.string(),
  arguments: z.record(z.string(), z.unknown()),
  fingerprint: z.string(),
  /** What the action does once approved, as the server classifies it. `unknown` means the server cannot tell. */
  actionClass: z.enum(ACTION_CLASSES),
  state: z.enum(['open', 'approved', 'refused', 'stale']),
  staleReason: z.enum(STALE_REASONS).nullable(),
  createdAt: z.string(),
  execution: ExecutionViewSchema.nullable(),
  /** Null when the request cited no document version. */
  source: SourceViewSchema.nullable(),
});
export type ToolProposalView = z.infer<typeof ToolProposalViewSchema>;

export const ToolsViewSchema = z.strictObject({
  status: ToolsStatusSchema,
  accounts: z.array(AccountViewSchema),
  links: z.array(LinkViewSchema),
  /** Active rights by bot. A bot without an entry has no right. */
  grants: z.record(z.string(), z.array(GrantViewSchema)),
  /** Absent when no withdrawal waits for a choice. */
  withdrawals: z.array(WithdrawalViewSchema).optional(),
  proposals: z.array(ToolProposalViewSchema),
  /** Every request prepared from a document version, with or without a proposal. */
  sources: z.array(SourceViewSchema),
  /** Connection requests of live bots. Empty without a provider key. */
  connections: z.array(ConnectionViewSchema),
});
export type ToolsView = z.infer<typeof ToolsViewSchema>;

export type PcView = AppView & { tools: ToolsView; memory: MemoryView };

export const ServiceOptionSchema = z.strictObject({
  id: z.string(),
  toolkit: z.string(),
  name: z.string(),
  connectable: z.boolean(),
  reason: z.string().nullable(),
});
export type ServiceOption = z.infer<typeof ServiceOptionSchema>;

export const AvailableToolSchema = z.strictObject({
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  version: z.string().nullable(),
  grantable: z.boolean(),
  reason: z.string().nullable(),
  /** What the approval policy reads in this action. A hint for quick choices only: every action still waits for its own confirmation. */
  actionClass: z.enum(['read', 'write', 'unknown']).optional(),
});
export type AvailableTool = z.infer<typeof AvailableToolSchema>;

/** `alias` is the name the person gives this account. It is what an approval card later shows. */
export const LinkRequestSchema = z.strictObject({ serviceId: providerId, alias: z.string().trim().min(1).max(40) });
export const AvailableQuerySchema = z.strictObject({ accountId: providerId });
/** `after` is the link the card shows, or null: a start that no longer matches it is a stale repeat and starts nothing. */
/** A Composio key: printable ASCII without spaces. */
export const PROVIDER_KEY_PATTERN = /^[\x21-\x7e]{8,256}$/;
/** A Composio key typed on the PC. Validated before any provider call, and never sent back. */
export const ProviderKeySchema = z.strictObject({ apiKey: z.string().trim().regex(PROVIDER_KEY_PATTERN) });
export const ConnectionLinkSchema = z.strictObject({ alias: LinkRequestSchema.shape.alias, after: id.nullable() });

export const ToolsReplySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('catalog'), services: z.array(ServiceOptionSchema) }),
  /** The only place the connection address ever appears. It is not stored and not shown again. */
  z.strictObject({ kind: z.literal('link'), linkId: z.string(), redirectUrl: z.string() }),
  z.strictObject({ kind: z.literal('checked'), link: LinkViewSchema }),
  z.strictObject({ kind: z.literal('available'), tools: z.array(AvailableToolSchema) }),
  /** The state of the server's Composio key after a save or a removal. Never the key itself. */
  z.strictObject({ kind: z.literal('provider-key'), configured: z.boolean(), source: z.enum(PROVIDER_KEY_SOURCES).nullable(), services: z.array(ServiceOptionSchema).optional() }),
]);
export type ToolsReply = z.infer<typeof ToolsReplySchema>;
export type ToolsReplyOf<K extends ToolsReply['kind']> = Extract<ToolsReply, { kind: K }>;
