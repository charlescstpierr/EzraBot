import { z } from 'zod';
import { CONTEXT_SIZES, LIMITS, REPLY_STYLES, type ContextSize, type ReplyStyle } from './constants.js';

export * from './constants.js';

export const WORK_STATES = ['pending', 'running', 'review', 'done', 'failed', 'cancelled'] as const;
export type WorkState = (typeof WORK_STATES)[number];

export const RUN_STAGES = ['starting', 'thinking', 'writing'] as const;
export type RunStage = (typeof RUN_STAGES)[number];

export const LANES = ['chat', 'doc'] as const;
export type Lane = (typeof LANES)[number];

/** Who answers a chat turn: a local CLI signed in by the person, or a provider's HTTP API with a server key. */
export const ENGINE_KINDS = ['codex', 'claude', 'openai', 'anthropic', 'gemini', 'local', 'xai', 'compatible'] as const;
export type EngineKind = (typeof ENGINE_KINDS)[number];
/**
 * `local` is an OpenAI-compatible server on this computer (Ollama, vLLM): no key required, no price.
 * `xai` is Grok, by an API key or an xAI sign-in. `compatible` is an OpenAI-compatible gateway (OpenRouter, LiteLLM, Bedrock…).
 */
export const API_ENGINE_KINDS = ['openai', 'anthropic', 'gemini', 'local', 'xai', 'compatible'] as const;
export type ApiEngineKind = (typeof API_ENGINE_KINDS)[number];

export const TASK_PLANS = ['solo', 'relay'] as const;
export type TaskPlan = (typeof TASK_PLANS)[number];
export const TASK_STEPS = ['draft', 'review', 'synthesis', 'revise'] as const;
export type TaskStep = (typeof TASK_STEPS)[number];
export const PLAN_STEPS: Record<TaskPlan, readonly TaskStep[]> = { solo: ['draft'], relay: ['draft', 'review', 'synthesis'] };
export const MAX_CONTINUATIONS = 2;
export const TASK_INTENTS = ['add_info', 'change_goal', 'cancel'] as const;
export type TaskIntentKind = (typeof TASK_INTENTS)[number];

export const PUBLISH_ACTION = 'publish';
export const CARNET_DESTINATION = 'carnet';
export const STANDARD_SPEED = 'standard';


const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const token = z.string().regex(/^[A-Za-z0-9._-]{1,80}$/);
/** A model id as providers write it, `qwen2.5:14b` or `meta-llama/Llama-3.3-70B`: no space, no control character, no `..`. */
export const MODEL_ID = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,80}$/);
/** Opaque ephemeral proof of a desktop mode session, sent in `x-mino-desktop-mode`. */
export const DESKTOP_MODE_REF = /^[A-Za-z0-9_-]{43}$/;
export const DESKTOP_MODE_HEADER = 'x-mino-desktop-mode';
const color = z.string().regex(/^#[0-9a-f]{6}$/);
const text = (max: number) => z.string().trim().min(1).max(max);

const attachment = z.strictObject({
  name: text(LIMITS.attachmentNameChars),
  text: z.string().max(LIMITS.attachmentChars),
});

export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];
/** Binary files a request may carry besides plain text. Their bytes decide their type; the declared type must agree. */
export const RICH_MEDIA_TYPES = [...IMAGE_MEDIA_TYPES, 'application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'] as const;
export type RichMediaType = (typeof RICH_MEDIA_TYPES)[number];
const MiB = 1024 * 1024;
export const ATTACHMENT_LIMITS = {
  imageBytes: 4 * MiB,
  /** Images of one request together. */
  imagesPerRequestBytes: 8 * MiB,
  documentBytes: 10 * MiB,
  /** Decompressed PDF streams of one file together: past it the file is refused as a decompression bomb. */
  inflatedBytes: 4 * MiB,
  pdfObjects: 200_000,
  pdfPages: 2000,
  zipEntries: 2000,
  zipEntryBytes: 4 * MiB,
  /** Decompressed size over compressed size of one ZIP entry. */
  zipRatio: 100,
  docxInflatedBytes: 16 * MiB,
  /** Extracted text kept per file; the rest is cut and the file is marked truncated. */
  extractedChars: 60_000,
  /** Uploads not yet attached to a request. Older ones are erased. */
  stagedFiles: 32,
  stagedBytes: 64 * MiB,
  stagedHours: 24,
} as const;

/** Conversations of one character. Its first one, whose id is the character's id, always stays active. */
export const THREAD_LIMITS = { titleChars: 80, activePerBot: 50 } as const;
const files = z.array(id).max(LIMITS.attachments).refine(ids => new Set(ids).size === ids.length);

/** What deleting a bot removes, and what stays elsewhere signed « Bot supprimé ». Shown before confirmation and checked again on the server. */
export const DeletionCountsSchema = z.strictObject({
  messages: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
  deliverables: z.number().int().nonnegative(),
  publications: z.number().int().nonnegative(),
  memories: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  keptReplies: z.number().int().nonnegative(),
  keptDeliverables: z.number().int().nonnegative(),
  keptMentions: z.number().int().nonnegative(),
  tasks: z.number().int().nonnegative(),
  routines: z.number().int().nonnegative(),
  subscriptions: z.number().int().nonnegative(),
});
export type DeletionCounts = z.infer<typeof DeletionCountsSchema>;

export const MentionSpanSchema = z.strictObject({ botId: id, start: z.number().int().nonnegative(), end: z.number().int().positive() });
export type MentionSpan = z.infer<typeof MentionSpanSchema>;

export const ROUTINE_STATES = ['inactive', 'active', 'paused', 'held', 'ended'] as const;
export type RoutineState = (typeof ROUTINE_STATES)[number];
/**
 * Product rules of a routine, chosen and shown to the person. None is a measured capacity, and none raises a budget:
 * every admitted request still goes through the shared ceilings.
 */
export const ROUTINE_LIMITS = {
  /** Admissions over the life of one routine. */
  cap: 366,
  /** The end date is at most this many days after today, in the routine's zone. */
  horizonDays: 366,
  /** A running server still admits a slot this late. Later, or while the PC was off, the date is skipped. */
  lateMinutes: 5,
  /** Real time between two admitted slots of one routine, whatever its edits, zones and repeat. Also the shortest interval or cron gap. */
  cooldownMinutes: 60,
  /** The longest interval: one week. */
  maxEveryMinutes: 7 * 24 * 60,
  previewSlots: 5,
  tickSeconds: 30,
} as const;

/**
 * What a routine asks and when, as the person sets it. The zone, the end date and the remaining checks are validated
 * again on the server with the real formatter: these shapes only bound the input.
 */
/**
 * How a routine repeats beyond its daily time. Absent: once a day at `time`. `interval`: every N real minutes from
 * `time`. `cron`: a five-field expression in the routine's zone, `time` unused. Both keep only `weekdays`. The server
 * refuses a cron whose times come closer than `cooldownMinutes`.
 */
export const RoutineRepeatSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('interval'), everyMinutes: z.number().int().min(ROUTINE_LIMITS.cooldownMinutes).max(ROUTINE_LIMITS.maxEveryMinutes) }),
  z.strictObject({ kind: z.literal('cron'), expression: z.string().min(9).max(120) }),
]);
export type RoutineRepeat = z.infer<typeof RoutineRepeatSchema>;

const routineSchedule = {
  text: text(LIMITS.messageChars),
  /** Local wall-clock time, HH:MM. */
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  /** ISO weekdays, 1 is Monday. */
  weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).refine(days => new Set(days).size === days.length),
  zone: z.string().min(1).max(64),
  /** Last local date with a slot, YYYY-MM-DD. */
  endsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Admissions over the whole life of the routine, edits included. */
  cap: z.number().int().min(1).max(ROUTINE_LIMITS.cap),
  repeat: RoutineRepeatSchema.optional(),
};
const revision = z.number().int().positive();

export const SUBSCRIPTION_STATES = ['inactive', 'active', 'paused', 'revoked'] as const;
export type SubscriptionState = (typeof SUBSCRIPTION_STATES)[number];
/** Why a received event created no work. Kept with its receipt: the same event later gets the same answer. */
export const EVENT_REFUSALS = ['inactive', 'paused', 'revoked', 'bot_deleted', 'trigger_mismatch', 'account_mismatch', 'account_inactive', 'per_day', 'backlog', 'admission_refused'] as const;
export type EventRefusal = (typeof EVENT_REFUSALS)[number];
/**
 * Product rules of service events, chosen and shown to the person. None is a measured capacity, and none raises a
 * budget: every admitted request still goes through the shared ceilings.
 */
export const EVENT_LIMITS = {
  bodyBytes: 64 * 1024,
  /** Distance allowed between the signed timestamp and this server's clock, the provider SDK's default. */
  skewSeconds: 300,
  /** Headers and body of one delivery must arrive within this time. */
  deadlineMs: 10_000,
  /** Registered subscriptions per transport, revoked ones included. */
  subscriptions: 20,
  /** Event identities kept per transport. They are never evicted: a provider retry has no documented end. */
  receipts: 10_000,
  /** Pending, running or waiting-for-review works of one subscription. */
  openWorks: 3,
  perDay: { min: 1, max: 50, initial: 20 },
  instructionChars: 1000,
  fields: 8,
  fieldChars: 500,
  fieldsTotalChars: 4000,
} as const;
const providerId = z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/);
/**
 * What a subscription asks and which top-level fields of an event it may copy into the request.
 * Field names only, no paths: nested values are never imported.
 */
const subscriptionScope = {
  text: text(EVENT_LIMITS.instructionChars),
  fields: z.array(z.string().regex(/^[A-Za-z0-9_]{1,40}$/)).max(EVENT_LIMITS.fields).refine(names => new Set(names).size === names.length),
  perDay: z.number().int().min(EVENT_LIMITS.perDay.min).max(EVENT_LIMITS.perDay.max),
};

export const CHECKIN_STATES = ['off', 'active', 'paused'] as const;
export type CheckinState = (typeof CHECKIN_STATES)[number];
/**
 * Product rules of Mino's check-ins, chosen and shown to the person. None is a measured capacity, and none raises a
 * budget: every check-in call still goes through the shared ceilings of Mino's chat engine.
 */
export const CHECKIN_LIMITS = {
  /** No check-in while the person sent a message this recently, in any conversation of any character. */
  quietMinutes: 15,
  initialMinutes: 30,
  maxMinutes: 480,
  /** Each run of this many checks without a fact doubles the interval, up to `maxMinutes`. Only a publication resets it. */
  silentPerDoubling: 3,
  factsPerCheckin: 3,
  /** Real model departures of check-ins over a rolling day, unknown and failed ones included. */
  departuresPerDay: 2,
  recent: 5,
} as const;
/** What a check-in can report. Metadata only: the model never receives a title, a request, a reply or a file. */
export const CHECKIN_FACT_KINDS = ['reply', 'version', 'stopped', 'publication', 'docproposal', 'action', 'call', 'execution', 'mission', 'review', 'automatic_done', 'automatic_stopped'] as const;
export type CheckinFactKind = (typeof CHECKIN_FACT_KINDS)[number];
/** `quiet`: the person spoke recently or a conversation is still answering; `silent`: no new fact. Neither calls a model. */
export const CHECKIN_OUTCOMES = ['silent', 'quiet', 'deferred', 'admitted', 'refused'] as const;
export type CheckinOutcome = (typeof CHECKIN_OUTCOMES)[number];
/** What became of an admitted check-in. `held` waits for the person on the PC; `waived`: they gave up its facts without delivery. */
export const CHECKIN_DELIVERIES = ['pending', 'published', 'released', 'held', 'waived'] as const;
export type CheckinDelivery = (typeof CHECKIN_DELIVERIES)[number];
const windowKey = z.string().regex(/^w[1-9]\d{0,9}$/);

/** The local identity of the person who owns the space. The photo never reaches a model. */
export const PROFILE_LIMITS = { nameChars: 60, photoBytes: 512 * 1024, photoMaxDimension: 1024, clientSelectBytes: 4 * 1024 * 1024, clientTargetPx: 256 } as const;
export const ProfilePhotoSchema = z.strictObject({ sha256: z.string().regex(/^[0-9a-f]{64}$/), mediaType: z.enum(IMAGE_MEDIA_TYPES) });
export const ProfileViewSchema = z.strictObject({ name: z.string().nullable(), photo: ProfilePhotoSchema.nullable() });
export type ProfileView = z.infer<typeof ProfileViewSchema>;

/** Settings of the person that change how replies are written. `autoVisuals`: chat replies may draw inline visuals. */
export const PreferencesViewSchema = z.strictObject({ autoVisuals: z.boolean() });
export type PreferencesView = z.infer<typeof PreferencesViewSchema>;
export const DEFAULT_PREFERENCES: PreferencesView = { autoVisuals: true };
/** Line breaks and control characters, refused in a profile name. */
export const PROFILE_NAME_FORBIDDEN = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
/** One line of at most 60 characters, without control characters. Blank means no name. */
const profileName = z.string().max(PROFILE_LIMITS.nameChars).refine(name => !PROFILE_NAME_FORBIDDEN.test(name), 'Le nom tient sur une ligne, sans caractère de contrôle.')
  .transform(name => name.trim() || null);

export const CommandSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('message.say'), requestId, botId: id, text: text(LIMITS.messageChars),
    attachments: z.array(attachment).max(LIMITS.attachments),
    /** A conversation of the character `botId`. Absent: its first conversation. */
    threadId: id.optional(),
    /** Uploads from `POST /api/attachments`, attached in this order. */
    files: files.optional(),
    mentions: z.array(MentionSpanSchema).max(LIMITS.bots).optional(),
    reviewerBotId: id.optional(),
    /** Marks a message sent from desktop mode; the ephemeral proof travels in `x-mino-desktop-mode`. */
    desktopMode: z.literal(true).optional(),
    /** The person dictated this text in the desktop-mode widget, read it and sent it. Only with `desktopMode`: it grants nothing. */
    dictated: z.literal(true).optional(),
  }),
  z.strictObject({
    type: z.literal('message.send'),
    mentions: z.array(MentionSpanSchema).max(LIMITS.bots).optional(),
    requestId,
    botId: id,
    text: text(LIMITS.messageChars),
    attachments: z.array(attachment).max(LIMITS.attachments),
    threadId: id.optional(),
    files: files.optional(),
    /** A durable document task: written by the thread bot, optionally reviewed once by another selected bot. */
    document: z.strictObject({ reviewerBotId: id.nullable() }).optional(),
    /**
     * A saved document version the person picked in the reader of the PC, to prepare a service action from it.
     * Identities only: the server reads the version again and freezes it with the request.
     */
    source: z.strictObject({ workId: id, versionId: id }).optional(),
  }),
  z.strictObject({
    type: z.literal('task.intent'),
    requestId,
    taskId: id,
    intent: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('add_info'), text: text(LIMITS.messageChars) }),
      z.strictObject({ kind: z.literal('change_goal'), text: text(LIMITS.messageChars) }),
      z.strictObject({ kind: z.literal('cancel') }),
    ]),
  }),
  z.strictObject({ type: z.literal('task.continue'), requestId, taskId: id }),
  z.strictObject({
    type: z.literal('task.edit'),
    requestId,
    taskId: id,
    /** null only while the document has no version yet. */
    baseVersionId: id.nullable(),
    title: text(LIMITS.versionTitleChars),
    body: text(LIMITS.versionBodyChars),
  }),
  z.strictObject({
    type: z.literal('doc.adopt'),
    requestId,
    proposalId: id,
    seenVersionId: id.nullable(),
    seenRevision: z.number().int().positive(),
  }),
  z.strictObject({ type: z.literal('doc.dismiss'), requestId, proposalId: id }),
  z.strictObject({ type: z.literal('work.cancel'), requestId, workId: id }),
  z.strictObject({ type: z.literal('work.retry'), requestId, workId: id }),
  z.strictObject({ type: z.literal('work.accept'), requestId, workId: id }),
  z.strictObject({
    type: z.literal('version.edit'),
    requestId,
    workId: id,
    baseVersionId: id,
    title: text(LIMITS.versionTitleChars),
    body: text(LIMITS.versionBodyChars),
  }),
  z.strictObject({ type: z.literal('version.restore'), requestId, workId: id, versionId: id }),
  z.strictObject({
    type: z.literal('publication.propose'),
    requestId,
    workId: id,
    versionId: id,
    destination: z.literal(CARNET_DESTINATION),
  }),
  z.strictObject({
    type: z.literal('publication.approve'),
    requestId,
    proposalId: id,
    action: z.string().max(40),
    destination: z.string().max(40),
    versionId: id,
    payloadSha256: z.string().max(64),
  }),
  z.strictObject({ type: z.literal('publication.reject'), requestId, proposalId: id }),
  z.strictObject({
    type: z.literal('bot.create'),
    requestId,
    name: text(24),
    title: z.string().trim().max(60),
    shape: id,
    color,
    instructions: z.string().trim().max(LIMITS.botInstructionsChars).optional(),
    replyStyle: z.enum(REPLY_STYLES).optional(),
    contextSize: z.enum(CONTEXT_SIZES).optional(),
  }),
  z.strictObject({
    type: z.literal('bot.update'),
    requestId,
    botId: id,
    name: text(24).optional(),
    title: z.string().trim().max(60).optional(),
    shape: id.optional(),
    color: color.optional(),
    reset: z.literal(true).optional(),
    instructions: z.string().trim().max(LIMITS.botInstructionsChars).optional(),
    replyStyle: z.enum(REPLY_STYLES).optional(),
    contextSize: z.enum(CONTEXT_SIZES).optional(),
  }),
  z.strictObject({ type: z.literal('bot.select'), requestId, botId: id }),
  z.strictObject({ type: z.literal('thread.create'), requestId, botId: id, title: text(THREAD_LIMITS.titleChars).optional() }),
  z.strictObject({ type: z.literal('thread.rename'), requestId, threadId: id, title: text(THREAD_LIMITS.titleChars) }),
  /** The first conversation of a character cannot be archived. */
  z.strictObject({ type: z.literal('thread.archive'), requestId, threadId: id, archived: z.boolean() }),
  z.strictObject({ type: z.literal('bot.delete'), requestId, botId: id, confirmName: z.string().trim().max(60), expected: DeletionCountsSchema }),
  z.strictObject({ type: z.literal('storage.purge'), requestId }),
  z.strictObject({
    type: z.literal('bot.configure'),
    requestId,
    botId: id,
    model: z.string().regex(MODEL_ID).nullable(),
    effort: token.nullable(),
    speed: token,
    /** Absent: the character keeps its engine. Null: the server default. A pinned engine is never replaced by another. */
    engine: z.enum(ENGINE_KINDS).nullable().optional(),
  }),
  z.strictObject({ type: z.literal('memory.create'), requestId, botId: id, text: text(LIMITS.memoryChars) }),
  z.strictObject({
    type: z.literal('memory.update'),
    requestId,
    botId: id,
    memoryId: id,
    text: text(LIMITS.memoryChars),
    /** The memory's `updatedAt` when its editor opened it: any other current value refuses with `stale_base`. Absent, the last write wins. */
    baseUpdatedAt: z.iso.datetime({ precision: 3 }).optional(),
  }),
  z.strictObject({ type: z.literal('memory.delete'), requestId, botId: id, memoryId: id }),
  /** A new routine is inactive: nothing is asked before `routine.activate`. */
  z.strictObject({ type: z.literal('routine.create'), requestId, botId: id, ...routineSchedule }),
  z.strictObject({ type: z.literal('routine.update'), requestId, routineId: id, expectedRevision: revision, ...routineSchedule }),
  z.strictObject({ type: z.literal('routine.activate'), requestId, routineId: id, expectedRevision: revision }),
  z.strictObject({ type: z.literal('routine.pause'), requestId, routineId: id }),
  /** From `held`, `confirmBlocker` must name the uncertain effect the routine waits on. */
  z.strictObject({ type: z.literal('routine.resume'), requestId, routineId: id, confirmBlocker: z.string().min(1).max(200).optional() }),
  z.strictObject({ type: z.literal('routine.delete'), requestId, routineId: id }),
  /** PC only. The first check comes one interval later, never at the click. */
  z.strictObject({ type: z.literal('checkin.activate'), requestId, expectedRevision: revision }),
  z.strictObject({ type: z.literal('checkin.pause'), requestId }),
  /** PC only. A held check-in resumes only by naming its exact window: nothing is sent again. */
  z.strictObject({ type: z.literal('checkin.resume'), requestId, expectedRevision: revision, confirmWindow: windowKey.optional() }),
  /**
   * A new subscription is inactive. Its bot, account, trigger and transport never change; a different one is a new
   * subscription on a trigger configured for it. `expectedRevision` is the revision shown when the editor opened.
   */
  z.strictObject({ type: z.literal('subscription.create'), requestId, botId: id, accountId: providerId, triggerId: providerId, triggerSlug: z.string().regex(/^[A-Z0-9_]{1,120}$/), ...subscriptionScope }),
  z.strictObject({ type: z.literal('subscription.update'), requestId, subscriptionId: id, expectedRevision: revision, ...subscriptionScope }),
  z.strictObject({ type: z.literal('subscription.activate'), requestId, subscriptionId: id, expectedRevision: revision }),
  z.strictObject({ type: z.literal('subscription.pause'), requestId, subscriptionId: id }),
  z.strictObject({ type: z.literal('subscription.resume'), requestId, subscriptionId: id, expectedRevision: revision }),
  /** Terminal. The trigger stays bound to this subscription, so the same authority cannot come back under another bot. */
  z.strictObject({ type: z.literal('subscription.revoke'), requestId, subscriptionId: id }),
  /** PC only. A new photo goes through `POST /api/profile/photo`; this command renames or removes it. */
  z.strictObject({ type: z.literal('profile.update'), requestId, name: profileName.nullable().optional(), removePhoto: z.boolean().optional() })
    .refine(command => command.name !== undefined || command.removePhoto === true, 'Rien à changer dans le profil.'),
  z.strictObject({ type: z.literal('preferences.update'), requestId, autoVisuals: z.boolean() }),
]);

export type Command = z.infer<typeof CommandSchema>;
export type CommandType = Command['type'];
export type CommandOf<T extends CommandType> = Extract<Command, { type: T }>;

export const DeliverableSchema = z.strictObject({
  title: text(LIMITS.versionTitleChars),
  body: text(LIMITS.versionBodyChars),
});

/** Mino's proposal to hand work to an executor. Recorded with the reply; only the person's tap creates a mission. */
export const HandoffSchema = z.strictObject({
  goal: text(6000),
  coordinated: z.boolean(),
  why: text(500),
});
export type Handoff = z.infer<typeof HandoffSchema>;

/** A bot's proposal to connect a service it cannot use. Recorded with the reply; it connects nothing and grants nothing. */
export const ConnectionOfferSchema = z.strictObject({ service: z.string().max(200) });

export const EngineReplySchema = z.strictObject({
  reply: text(20000),
  deliverable: DeliverableSchema.nullable(),
  handoff: HandoffSchema.nullable().optional(),
  connection: ConnectionOfferSchema.nullable().optional(),
});
export type EngineReply = z.infer<typeof EngineReplySchema>;

export type BotChoice = { model: string | null; effort: string | null; speed: string };
export type ResolvedChoice = { model: string; effort: string; speed: string };

const workStateSchema = z.enum(WORK_STATES);

export const CommandResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('message'), messageId: z.string(), workId: z.string(), taskId: z.string().optional() }),
  z.strictObject({ kind: z.literal('task'), taskId: z.string(), revision: z.number(), eventId: z.string().nullable() }),
  z.strictObject({ kind: z.literal('docProposal'), proposalId: z.string(), state: z.enum(['adopted', 'dismissed']), versionId: z.string().nullable() }),
  z.strictObject({ kind: z.literal('work'), workId: z.string(), state: workStateSchema }),
  z.strictObject({ kind: z.literal('version'), versionId: z.string(), n: z.number() }),
  z.strictObject({ kind: z.literal('proposal'), proposalId: z.string(), payloadSha256: z.string() }),
  z.strictObject({
    kind: z.literal('decision'),
    proposalId: z.string(),
    decision: z.enum(['approved', 'rejected']),
    publicationId: z.string().nullable(),
  }),
  z.strictObject({ kind: z.literal('bot'), botId: z.string() }),
  z.strictObject({ kind: z.literal('thread'), threadId: z.string(), botId: z.string() }),
  z.strictObject({ kind: z.literal('memory'), memoryId: z.string() }),
  z.strictObject({ kind: z.literal('botDeleted'), botId: z.string(), nextBotId: z.string().nullable(), erased: z.boolean() }),
  z.strictObject({ kind: z.literal('purge'), erased: z.boolean() }),
  z.strictObject({ kind: z.literal('routine'), routineId: z.string(), revision: z.number(), state: z.enum(ROUTINE_STATES) }),
  z.strictObject({ kind: z.literal('checkin'), revision: z.number(), state: z.enum(CHECKIN_STATES), held: z.boolean() }),
  z.strictObject({ kind: z.literal('subscription'), subscriptionId: z.string(), revision: z.number(), state: z.enum(SUBSCRIPTION_STATES) }),
  z.strictObject({ kind: z.literal('profile'), profile: ProfileViewSchema }),
  z.strictObject({ kind: z.literal('preferences'), preferences: PreferencesViewSchema }),
]);
export type CommandResult = z.infer<typeof CommandResultSchema>;

export type RefusalCode =
  | 'invalid_command'
  | 'request_conflict'
  | 'not_found'
  | 'invalid_transition'
  | 'stale_base'
  | 'cross_work'
  | 'not_current'
  | 'proposal_closed'
  | 'approval_mismatch'
  | 'limit_reached'
  | 'unknown_shape'
  | 'choice_unavailable'
  | 'busy';

export type DispatchOutcome =
  | { ok: true; replayed: boolean; result: CommandResult }
  | { ok: false; code: RefusalCode; message: string };

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const TokenCountsSchema = z.strictObject({
  input: count,
  cachedInput: count,
  cacheWriteInput: count,
  output: count,
  reasoningOutput: count,
  total: count,
});
export type TokenCounts = z.infer<typeof TokenCountsSchema>;

/** Counters exactly as Codex reported them for one turn. `total` is cumulative for the thread, `last` is the latest request. */
export const UsageSnapshotSchema = z.strictObject({
  last: TokenCountsSchema,
  total: TokenCountsSchema,
  modelContextWindow: count.nullable(),
  receivedAt: z.string(),
});
export type UsageSnapshot = z.infer<typeof UsageSnapshotSchema>;

/** What the context policy put in the text sent for one attempt. Sizes are characters, never tokens. */
const LegacyContextPlanSchema = z.strictObject({
  policyVersion: z.number().int().max(11),
  contextSize: z.enum(CONTEXT_SIZES),
  replyStyle: z.enum(REPLY_STYLES),
  exchanges: z.strictObject({ full: count, brief: count, omitted: count }),
  clippedChars: count,
  deliverable: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('none') }),
    z.strictObject({ kind: z.literal('complete'), chars: count }),
    z.strictObject({ kind: z.literal('excerpt'), chars: count, omittedChars: count }),
  ]),
  memory: z.strictObject({
    count, chars: count, overBudget: z.boolean(),
    /** Absent when the turn had no Honcho recall to make: a character without a project, a document step, a report or a guest. */
    recall: z.strictObject({
      state: z.enum(['used', 'empty', 'unavailable', 'suspended']), items: count, chars: count, truncated: count, omitted: count,
    }).optional(),
  }),
  attachments: z.strictObject({ count, chars: count }),
  instructionsChars: count,
  baseChars: count,
  inputChars: count,
  utf8Bytes: count,
});
export const HistoryCoverageSchema = z.strictObject({
  budgetChars: count, usedChars: count,
  entries: z.array(z.strictObject({
    requestMessageId: z.string().nullable(),
    kind: z.enum(['recent', 'older']),
    components: z.array(z.strictObject({ by: z.string(), sourceChars: count, omittedChars: count })),
  })),
});
export const ContextPlanSchema = z.union([
  LegacyContextPlanSchema,
  LegacyContextPlanSchema.extend({ policyVersion: z.literal(12), history: HistoryCoverageSchema, checkinFacts: count.optional() }),
  /**
   * `profileChars`: the line naming the person, absent when the turn had none. A check-in never has one. Policy 14 has the
   * same fields; its instructions also describe inline visuals.
   */
  LegacyContextPlanSchema.extend({ policyVersion: z.union([z.literal(13), z.literal(14), z.literal(15), z.literal(16), z.literal(17)]), history: HistoryCoverageSchema, checkinFacts: count.optional(), profileChars: count.optional() }),
]);
export type ContextPlan = z.infer<typeof ContextPlanSchema>;

export type AttemptView = {
  n: number;
  lane: Lane;
  step: TaskStep | null;
  state: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  stage: RunStage | null;
  requested: BotChoice;
  /** The engine frozen when the call was claimed. Null for calls recorded before engines were chosen per character. */
  engine: EngineKind | null;
  used: ResolvedChoice | null;
  threadId: string | null;
  turnId: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** null for attempts recorded before context plans existed. */
  plan: ContextPlan | null;
  /** null when Codex reported nothing for this attempt. Never a zero or an estimate. */
  usage: UsageSnapshot | null;
};

export const DiagnosticsSchema = z.strictObject({
  schemaVersion: z.literal(1), spaceId: z.string(), rev: z.number().int().nonnegative(),
  engineState: z.string(), activeWorkIds: z.array(z.string()),
  works: z.array(z.strictObject({
    id: z.string(), requestMessageId: z.string(), actorBotId: z.string(), threadBotId: z.string(), state: workStateSchema,
    createdAt: z.string(), updatedAt: z.string(),
  })),
  attempts: z.array(z.strictObject({
    id: z.string(), workId: z.string(), actorBotId: z.string(), threadBotId: z.string(), n: z.number().int().positive(),
    state: z.enum(['running','succeeded','failed','cancelled','interrupted']),
    stage: z.enum(['starting','thinking','writing']).nullable(),
    threadId: z.string().nullable(), turnId: z.string().nullable(), errorCode: z.string().nullable(),
    requested: z.strictObject({model:z.string().nullable(),effort:z.string().nullable(),speed:z.string()}),
    engine: z.enum(ENGINE_KINDS).nullable(),
    used: z.strictObject({model:z.string(),effort:z.string(),speed:z.string()}).nullable(),
    plan: ContextPlanSchema.nullable(),
    startedAt: z.string(), finishedAt: z.string().nullable(), usage: UsageSnapshotSchema.nullable(),
  })),
  /** Every engine kind, configured or not. Never a key, a base URL or an account. */
  providers: z.array(z.strictObject({
    engine: z.enum(ENGINE_KINDS), configured: z.boolean(), isDefault: z.boolean(),
    state: z.enum(['starting', 'ready', 'unavailable']).nullable(), models: z.array(z.string()),
  })),
  /** Today's admission counters, per budget. A call without a price is counted in `unpricedCalls`, never as zero spend. */
  budgets: z.array(z.strictObject({
    budget: z.string(), day: z.string(), capabilities: z.array(z.string()),
    calls: count, callsPerDay: count, remaining: count, knownMicros: count, estimatedMicros: count, unpricedCalls: count,
  })),
  /** Today's billed requests, per provider. Tokens and costs a provider did not report are counted apart, never as zero. */
  usageToday: z.strictObject({
    day: z.string(), pricingVersion: z.string(),
    providers: z.array(z.strictObject({
      provider: z.enum(ENGINE_KINDS), requests: count, inputTokens: count, outputTokens: count, unknownUsageCount: count,
      knownCostUsdMicros: count, unknownCostCount: count,
    })),
  }),
  /** Which governed reads and services this server offers. */
  reads: z.strictObject({ mcp: z.boolean(), webSearch: z.boolean(), browser: z.boolean(), composio: z.boolean() }),
});
export type DiagnosticsSnapshot = z.infer<typeof DiagnosticsSchema>;
export type StoreDiagnostics = Omit<DiagnosticsSnapshot, 'engineState' | 'activeWorkIds' | 'providers' | 'reads'>;
export type ProviderView = DiagnosticsSnapshot['providers'][number];
export type ReadsView = DiagnosticsSnapshot['reads'];

export type VersionView = {
  id: string;
  n: number;
  title: string;
  body: string;
  source: 'result' | 'edit' | 'restore';
  restoredFromN: number | null;
  createdAt: string;
};

export type ProposalView = {
  id: string;
  versionId: string;
  versionN: number;
  action: typeof PUBLISH_ACTION;
  destination: typeof CARNET_DESTINATION;
  payloadSha256: string;
  state: 'open' | 'approved' | 'rejected' | 'stale';
  staleReason: 'edited' | 'restored' | 'replaced' | null;
  title: string;
  body: string;
  createdAt: string;
};

export type PublicationView = {
  threadBotId: string;
  id: string;
  workId: string;
  botId: string;
  versionId: string;
  versionN: number;
  title: string;
  body: string;
  payloadSha256: string;
  createdAt: string;
};

export const WorkNextSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('retry') }),
  z.strictObject({ kind: z.literal('wait'), reason: z.string() }),
  z.strictObject({ kind: z.literal('document'), reason: z.string() }),
  z.strictObject({ kind: z.literal('new_request'), reason: z.string() }),
  z.strictObject({ kind: z.literal('none'), reason: z.string() }),
]);
export type WorkNext = z.infer<typeof WorkNextSchema>;
export const WorkFactSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('reply'), id: z.string(), at: z.string() }),
  z.strictObject({ kind: z.literal('version'), id: z.string(), n: count, at: z.string() }),
  z.strictObject({ kind: z.literal('execution'), id: z.string(), state: z.string(), logId: z.string().nullable(), at: z.string() }),
]);
export type WorkFact = z.infer<typeof WorkFactSchema>;

export type WorkView = {
  next: WorkNext;
  lastFact: WorkFact;
  threadBotId: string;
  threadId?: string;
  id: string;
  taskId: string | null;
  botId: string;
  requestMessageId: string;
  state: WorkState;
  title: string;
  createdAt: string;
  updatedAt: string;
  attempt: AttemptView | null;
  attempts: number;
  versions: VersionView[];
  proposals: ProposalView[];
};

/** A file attached to a request. `chars` counts the extracted text; `note` says why there is none, when known. */
export type FileView = {
  id: string;
  name: string;
  mediaType: RichMediaType;
  byteLength: number;
  sha256: string;
  pageCount: number | null;
  truncated: boolean;
  chars: number;
  note: string | null;
};

export type ThreadView = {
  id: string;
  botId: string;
  title: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  /** Set on the thread of a Telegram or Slack room: only that room writes in it. Absent elsewhere and from older servers. */
  room?: true;
  /**
   * Set with `room` on the thread of a private chat kept apart from the personal context: the PC and the phone name it a
   * private chat, never a room. An older client sees `room` alone and keeps it read-only.
   */
  privateChat?: true;
};

export type MessageView = {
  threadBotId: string;
  /** The conversation of `threadBotId` this message belongs to. Its first conversation has the character's id. */
  threadId?: string;
  mentions: MentionSpan[];
  id: string;
  role: 'user' | 'assistant';
  botId: string;
  text: string;
  workId: string;
  attachments: { name: string; chars: number }[];
  files?: FileView[];
  createdAt: string;
  stamp: (ResolvedChoice & { threadId: string; turnId: string }) | null;
  taskStep: TaskStep | null;
  /** Mino's proposal on its own reply, in its own thread. */
  handoff: Handoff | null;
  /** Set on a request the person did not type. It names what asked, never who approved. */
  trigger: { kind: 'routine'; routineId: string; date: string } | { kind: 'event'; subscriptionId: string } | { kind: 'voice' | 'checkin' } | null;
  /** True when this reply's `mermaid` and `visual` blocks may be rendered: a chat reply of EzraBot, never an event, a receipt or a channel. */
  visualsAllowed: boolean;
};

/** A routine, an event or a check-in asked, not the person of the profile. A dictated request is the person's. */
export function isAutomaticTrigger(trigger: MessageView['trigger'] | undefined): boolean {
  return trigger?.kind === 'routine' || trigger?.kind === 'event' || trigger?.kind === 'checkin';
}

/** Derived from durable facts, never stored. */
export const TASK_STATUSES = ['queued', 'running', 'stopped', 'goal_changed', 'needs_decision', 'reviewer_unavailable', 'info_waiting', 'finished', 'validated', 'cancelled'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export type TaskEventView = {
  id: string;
  kind: TaskIntentKind;
  text: string;
  revision: number;
  createdAt: string;
  /** `sent`: the App Server accepted a turn whose context contained it. `prepared`: frozen by a call whose turn is not accepted yet. */
  delivery:
    | { state: 'sent'; attemptN: number; step: TaskStep; botId: string; turnId: string }
    | { state: 'prepared'; step: TaskStep; botId: string }
    | { state: 'waiting'; notSent: number }
    | { state: 'superseded'; byRevision: number }
    | { state: 'applied' };
};

export type TaskCallView = {
  workId: string;
  botId: string;
  n: number;
  step: TaskStep;
  state: AttemptView['state'];
  continued: boolean;
  taskRevision: number;
  baseVersionN: number | null;
  turnAccepted: boolean;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};

/** One recorded output handed to the next step. The text stays in its message; nothing is copied. */
export type HandoffView = {
  id: string;
  fromBotId: string;
  fromStep: TaskStep;
  toStep: 'review' | 'synthesis';
  messageId: string;
  versionN: number | null;
  createdAt: string;
  /** Accepted turns whose context contained it, with that context's hash ('' once a memory it used was deleted). */
  readBy: { botId: string; step: TaskStep; n: number; state: AttemptView['state']; contextSha256: string }[];
};

export type DocProposalView = {
  id: string;
  workId: string;
  botId: string;
  step: TaskStep;
  baseVersionN: number | null;
  revision: number;
  title: string;
  body: string;
  reason: 'base_moved' | 'goal_changed';
  state: 'open' | 'adopted' | 'dismissed';
  versionN: number | null;
  createdAt: string;
};

/** Text actually received during a call, decoded without repair. Never a version. */
export type ProgressView = {
  botId: string;
  step: TaskStep;
  attemptState: AttemptView['state'];
  chars: number;
  reply: string;
  title: string | null;
  body: string | null;
  complete: boolean;
  readable: boolean;
  writes: number;
  updatedAt: string;
};

export type TaskView = {
  id: string;
  requestMessageId: string;
  threadBotId: string;
  threadId?: string;
  authorBotId: string;
  reviewerBotId: string | null;
  plan: TaskPlan;
  revision: number;
  goal: string;
  continuations: number;
  maxCalls: number;
  status: TaskStatus;
  canContinue: boolean;
  authorWorkId: string;
  reviewWorkId: string | null;
  calls: TaskCallView[];
  events: TaskEventView[];
  handoffs: HandoffView[];
  proposals: DocProposalView[];
  progress: ProgressView | null;
  createdAt: string;
  updatedAt: string;
};

export type BotView = {
  id: string;
  name: string;
  title: string;
  shape: string;
  color: string;
  defaultShape: string;
  defaultColor: string;
  choice: BotChoice;
  /** Null: the server's default engine. Otherwise the engine this character is pinned to; no other answers for it. */
  engine: EngineKind | null;
  instructions: string;
  replyStyle: ReplyStyle;
  contextSize: ContextSize;
  memories: { id: string; text: string; updatedAt: string }[];
  memoryChars: number;
  /**
   * Set once the person gave this character a Honcho project. From then on its local memories are no longer sent,
   * and its memory is managed on the PC only.
   */
  memoryScope: { label: string; state: 'preparing' | 'active' | 'withdrawal_pending' | 'withdrawal_unverified' | 'reset_pending' } | null;
  deletion: DeletionCounts;
  /** Its conversations, the first one first, then by creation. Archived ones included. */
  threads: ThreadView[];
};

/**
 * The first instant of a scheduled slot, or `missing` when that wall time does not exist that day. `date` is the
 * local date. `key` names the slot of an interval or a cron, `YYYY-MM-DDTHH:MM±HH:MM`; a daily slot is named by `date`.
 */
export type RoutineSlotView =
  | { kind: 'due'; key?: string; date: string; at: string; offsetMinutes: number; repeated: boolean }
  | { kind: 'missing'; key?: string; date: string };

/**
 * A fact of an earlier occurrence that stops the next one. Read from the registries that own it, never copied.
 * `open` skips the date; `uncertain` holds the routine until the person confirms this exact key.
 */
export type RoutineBlockerView = {
  key: string;
  state: 'open' | 'uncertain';
  kind: 'work' | 'publication' | 'action' | 'call' | 'mission';
  workId: string | null;
  label: string;
};

export const ROUTINE_SKIP_REASONS = ['offline', 'late', 'cooldown', 'previous_open', 'uncertain'] as const;
export type RoutineSkipReason = (typeof ROUTINE_SKIP_REASONS)[number];

export type RoutineDecisionView = { key?: string; date: string; revision: number; slotAt: string; offsetMinutes: number; decidedAt: string } & (
  | { outcome: 'admitted'; messageId: string; workId: string | null }
  | { outcome: 'skipped'; reason: RoutineSkipReason; blocker: string | null }
  | { outcome: 'refused'; message: string });

export type RoutineView = {
  id: string;
  botId: string;
  revision: number;
  text: string;
  time: string;
  weekdays: number[];
  /** Absent: once a day at `time`. */
  repeat?: RoutineRepeat;
  zone: string;
  endsOn: string;
  cap: number;
  /** Admissions so far. An edit never lowers it. */
  admitted: number;
  state: RoutineState;
  endedBecause: 'cap' | 'end_date' | null;
  /** Set only while `held`. */
  heldOn: RoutineBlockerView | null;
  /** The next scheduled dates from now, as long as the routine can still admit. */
  upcoming: RoutineSlotView[];
  last: RoutineDecisionView | null;
  createdAt: string;
  updatedAt: string;
};

/** What one received event became. `retired`: its body digest was erased, so a later copy can no longer be compared. */
export type EventReceiptView = {
  webhookId: string;
  receivedAt: string;
  revision: number;
  outcome: 'admitted' | 'refused';
  reason: EventRefusal | null;
  /** Null for a refusal, and once the bot that answered was erased. */
  workId: string | null;
  /** Copies of this event id that came back with another body. None of them was admitted. */
  conflicts: number;
  retired: boolean;
};

/**
 * A local subscription to one provider trigger. It grants no right and approves nothing: an admitted event is a
 * request of the bot, answered without service tools. `account` is the last state this server observed, never a live
 * reading of the provider.
 */
export type SubscriptionView = {
  id: string;
  botId: string;
  transport: string;
  triggerId: string;
  triggerSlug: string;
  accountId: string;
  account: { alias: string; toolkit: string; status: string; checkedAt: string } | null;
  revision: number;
  state: SubscriptionState;
  text: string;
  fields: string[];
  perDay: number;
  /** Decisions of the current UTC day. */
  today: { admitted: number; refused: number };
  /** Works of this subscription still pending, running or waiting for review. */
  open: number;
  last: EventReceiptView | null;
  recent: EventReceiptView[];
  createdAt: string;
  updatedAt: string;
};

export type EventsView = {
  /** `off`: this server has no complete event configuration and listens to nothing. */
  reception: { state: 'off' } | { state: 'configured'; transport: string };
  /** Event identities kept for the configured transport, out of `EVENT_LIMITS.receipts`. */
  receipts: number;
  /** Authenticated events for a trigger no subscription names. Nothing was kept but this count. */
  ignored: { n: number; lastAt: string | null };
  /** New event ids refused because the identity registry was full. The provider was told to retry. */
  unavailable: { n: number; lastAt: string | null };
  subscriptions: SubscriptionView[];
};

/**
 * One fact a check-in reserved or reported. `workId` and `missionId` link only while the source is still there and
 * allowed; a withdrawn fact shows neither.
 */
export type CheckinFactView = {
  ref: string;
  kind: CheckinFactKind;
  state: 'reserved' | 'published' | 'released' | 'waived' | 'withdrawn';
  workId: string | null;
  missionId: string | null;
};

/** One durable decision of a due check. `delivery` is set only for an admitted one. */
export type CheckinDecisionView = {
  window: string;
  decidedAt: string;
  outcome: CheckinOutcome;
  reason: string;
  delivery: CheckinDelivery | null;
  /** The check-in request and its work, until a deletion erases them. */
  messageId: string | null;
  workId: string | null;
  facts: CheckinFactView[];
};

/**
 * Mino's check-ins. Off until the person turns them on from the PC. `held`: a check-in was refused or left without a
 * delivered reply; nothing is sent again until the person confirms this window on the PC.
 */
export type CheckinView = {
  revision: number;
  state: CheckinState;
  held: { window: string; departed: boolean; reason: string } | null;
  /** Null while off. A check before this instant never runs; a later one runs once, never once per missed interval. */
  nextAt: string | null;
  intervalMinutes: number;
  silentStreak: number;
  /** The person's last sent message plus the quiet window, when it is still ahead. */
  quietUntil: string | null;
  departures: { used: number; max: number };
  /** The shared budget a check-in call counts against. Null: this server admits no chat call for Mino's engine. */
  budget: { capability: string; budget: string; callsPerDay: number } | null;
  /** Mino's configured model choice. Null when Mino was deleted. */
  model: BotChoice | null;
  last: CheckinDecisionView | null;
  recent: CheckinDecisionView[];
};

export type StoreView = {
  rev: number;
  /** Random per database: browser markers from another database on the same origin never apply here. */
  spaceId: string;
  /** '' when no bot is left. */
  activeBotId: string;
  bots: BotView[];
  /** Deleted bots still named by kept guest contributions or mentions. Never selectable. */
  retiredBotIds: string[];
  /** Identifiers erased by bot deletions, so every tab can purge its local copies of exactly these. */
  purged: { botIds: string[]; workIds: string[] };
  /** 'incomplete' while a deletion's managed backups, journal or free pages are not cleaned yet. */
  erasure: 'complete' | 'incomplete';
  messages: MessageView[];
  works: WorkView[];
  tasks: TaskView[];
  carnet: PublicationView[];
  routines: RoutineView[];
  events: EventsView;
  checkin: CheckinView;
  profile: ProfileView;
  preferences: PreferencesView;
};

export type CatalogModel = {
  id: string;
  displayName: string;
  isDefault: boolean;
  efforts: string[];
  defaultEffort: string;
  speeds: { id: string; name: string; description: string }[];
};

/** How a ready engine is reached: a sign-in of a local CLI (`chatgpt`) or a provider's API (`api`). */
export const ENGINE_ACCOUNTS = ['chatgpt', 'api'] as const;
export type EngineAccount = (typeof ENGINE_ACCOUNTS)[number];

export type EngineStatus =
  | { state: 'starting' }
  | { state: 'ready'; account: EngineAccount; models: CatalogModel[] }
  | { state: 'unavailable'; message: string };

export type AppView = StoreView & { engine: EngineStatus };
