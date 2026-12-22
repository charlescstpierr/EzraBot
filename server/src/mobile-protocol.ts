import { z } from 'zod';
import { BROWSER_KEYS, BROWSER_VIEWPORT } from './browser-session-protocol.js';
import { WorkNextSchema, WorkFactSchema, CommandResultSchema, CommandSchema, DeletionCountsSchema, CHECKIN_DELIVERIES, CHECKIN_OUTCOMES, CHECKIN_STATES, ENGINE_ACCOUNTS, ENGINE_KINDS, EVENT_REFUSALS, RoutineRepeatSchema, MentionSpanSchema, IMAGE_MEDIA_TYPES, RICH_MEDIA_TYPES, ROUTINE_STATES, SUBSCRIPTION_STATES, TASK_STATUSES, WORK_STATES, type Command } from './protocol.js';

const id = z.string();
const choice = z.object({ model: id.nullable(), effort: id.nullable(), speed: id });
const version = z.object({ id, n: z.number().int(), title: id, body: id, source: z.enum(['result', 'edit', 'restore']), restoredFromN: z.number().nullable(), createdAt: id });
const proposal = z.object({ id, versionId: id, versionN: z.number(), action: z.literal('publish'), destination: z.literal('carnet'), payloadSha256: id, state: z.enum(['open', 'approved', 'rejected', 'stale']), title: id, body: id });
const delivery = z.discriminatedUnion('state', [
  z.object({ state: z.literal('sent'), attemptN: z.number(), step: id, botId: id, turnId: id }),
  z.object({ state: z.literal('prepared'), step: id, botId: id }),
  z.object({ state: z.literal('waiting'), notSent: z.number() }),
  z.object({ state: z.literal('superseded'), byRevision: z.number() }),
  z.object({ state: z.literal('applied') }),
]);
/**
 * Conversations of a character. `threadId` names the conversation of a message, work or task: its character's id for
 * the first one. A client that ignores it shows every conversation of a character as one; the fields stay optional
 * so older phones keep reading the snapshot. `room` marks the thread of a Telegram or Slack room, which the phone
 * shows apart and read-only. `privateChat` comes with `room` on a private chat kept apart: the phone names it so.
 */
const thread = z.object({
  id, botId: id, title: id, isDefault: z.boolean(), createdAt: id, updatedAt: id, archivedAt: id.nullable(), room: z.literal(true).optional(),
  privateChat: z.literal(true).optional(),
});
/**
 * The engine a character is pinned to, or null when it follows the server default. Its models come from
 * `GET /m/catalog/pinned?botId=…&engine=…`, never from the default catalog. Optional so newer phones keep reading older PCs.
 */
const botEngine = z.enum(ENGINE_KINDS).nullable().optional();
const file = z.object({ id, name: id, mediaType: z.enum(RICH_MEDIA_TYPES), byteLength: z.number(), sha256: id, pageCount: z.number().nullable(), truncated: z.boolean(), chars: z.number(), note: id.nullable() });

export const MobileSnapshotSchema = z.object({
  schemaVersion: z.literal(1), rev: z.number().int().nonnegative(), spaceId: id,
  erasure: z.enum(['complete', 'incomplete']), purged: z.object({ botIds: z.array(id), workIds: z.array(id) }),
  bots: z.array(z.object({ id, name: id, title: id, shape: id, color: id, instructions: id, replyStyle: id, contextSize: id, choice, engine: botEngine,
    memories: z.array(z.object({ id, text: id, updatedAt: id })), memoryChars: z.number(), memoryScope: z.object({ label: id, state: id }).nullable().optional(), deletion: DeletionCountsSchema, threads: z.array(thread).optional() })),
  messages: z.array(z.object({ id, threadBotId: id, threadId: id.optional(), botId: id, role: z.enum(['user', 'assistant']), text: id, workId: id, createdAt: id, mentions: z.array(MentionSpanSchema), attachments: z.array(z.object({ name: id, chars: z.number() })), files: z.array(file).optional(),
    handoff: z.object({ goal: id, coordinated: z.boolean(), why: id }).nullable().optional(),
    /** What asked when the person did not type the request. Optional so older PCs keep answering newer phones. */
    trigger: z.discriminatedUnion('kind', [z.object({ kind: z.literal('routine'), routineId: id, date: id }), z.object({ kind: z.literal('event'), subscriptionId: id }),
      z.object({ kind: z.literal('voice') }), z.object({ kind: z.literal('checkin') })]).nullable().optional(),
    /** True when the PC renders this reply's visual blocks. Optional so older PCs keep answering newer phones. */
    visualsAllowed: z.boolean().optional() })),
  works: z.array(z.object({ next: WorkNextSchema, lastFact: WorkFactSchema, id, threadBotId: id, threadId: id.optional(), botId: id, taskId: id.nullable(), requestMessageId: id, state: z.enum(WORK_STATES), title: id, createdAt: id, updatedAt: id,
    attempt: z.object({ n: z.number(), state: id, stage: id.nullable(), error: id.nullable(), used: choice.nullable() }).nullable(),
    versions: z.array(version), proposals: z.array(proposal) })),
  tasks: z.array(z.object({ id, threadBotId: id, threadId: id.optional(), authorBotId: id, reviewerBotId: id.nullable(), authorWorkId: id, requestMessageId: id,
    revision: z.number(), goal: id, status: z.enum(TASK_STATUSES), canContinue: z.boolean(), maxCalls: z.number(),
    calls: z.array(z.object({ botId: id, n: z.number(), step: id, state: id, turnAccepted: z.boolean(), error: id.nullable() })),
    events: z.array(z.object({ id, kind: id, text: id, revision: z.number(), createdAt: id, delivery })),
    handoffs: z.array(z.object({ id, fromBotId: id, fromStep: id, toStep: id, versionN: z.number().nullable(), readBy: z.array(z.object({ botId: id, step: id, n: z.number(), state: id })) })),
    proposals: z.array(z.object({ id, title: id, body: id, state: id, reason: id, baseVersionN: z.number().nullable(), revision: z.number() })),
    progress: z.object({ botId: id, step: id, reply: id, title: id.nullable(), body: id.nullable(), complete: z.boolean(), readable: z.boolean(), updatedAt: id }).nullable(),
    createdAt: id, updatedAt: id })),
  carnet: z.array(z.object({ id, threadBotId: id, workId: id, botId: id, versionId: id, versionN: z.number(), title: id, body: id, payloadSha256: id, createdAt: id })),
  /** Read, pause and plain resume only: creating, editing, activating, deleting and confirming an uncertain effect stay on the PC. */
  routines: z.array(z.object({ id, botId: id, revision: z.number(), text: id, time: id, weekdays: z.array(z.number()), repeat: RoutineRepeatSchema.optional(), zone: id, endsOn: id, cap: z.number(), admitted: z.number(),
    state: z.enum(ROUTINE_STATES), endedBecause: id.nullable(), heldOn: z.object({ label: id }).nullable(),
    upcoming: z.array(z.discriminatedUnion('kind', [z.object({ kind: z.literal('due'), date: id, at: id, offsetMinutes: z.number(), repeated: z.boolean() }), z.object({ kind: z.literal('missing'), date: id })])),
    last: z.object({ date: id, outcome: z.enum(['admitted', 'skipped', 'refused']), reason: id.optional(), message: id.optional() }).nullable() })).optional(),
  /** Read and pause only. The instruction, fields and event ids stay on the PC. `account` is the last state the PC observed. */
  events: z.object({
    reception: z.discriminatedUnion('state', [z.object({ state: z.literal('off') }), z.object({ state: z.literal('configured'), transport: id })]),
    subscriptions: z.array(z.object({ id, botId: id, triggerSlug: id, state: z.enum(SUBSCRIPTION_STATES), revision: z.number(), perDay: z.number(),
      account: z.object({ alias: id, status: id }).nullable(), today: z.object({ admitted: z.number(), refused: z.number() }),
      last: z.object({ receivedAt: id, outcome: z.enum(['admitted', 'refused']), reason: z.enum(EVENT_REFUSALS).nullable(), workId: id.nullable() }).nullable() })),
  }).optional(),
  /** Read and pause only. Activation, resumption and the confirmation of a held check-in stay on the PC. */
  checkin: z.object({
    state: z.enum(CHECKIN_STATES), held: z.object({ window: id, departed: z.boolean() }).nullable(), nextAt: id.nullable(), intervalMinutes: z.number(),
    quietUntil: id.nullable(), departures: z.object({ used: z.number(), max: z.number() }),
    last: z.object({ window: id, decidedAt: id, outcome: z.enum(CHECKIN_OUTCOMES), delivery: z.enum(CHECKIN_DELIVERIES).nullable() }).nullable(),
  }).optional(),
  /** The person of the space. Edited on the PC only; the photo bytes come from `GET /m/profile/photo`. */
  profile: z.object({ name: id.nullable(), photo: z.object({ sha256: id, mediaType: z.enum(IMAGE_MEDIA_TYPES) }).nullable() }).optional(),
  /** Edited on the PC only. */
  preferences: z.object({ autoVisuals: z.boolean() }).optional(),
  engine: z.discriminatedUnion('state', [z.object({ state: z.literal('starting') }), z.object({ state: z.literal('unavailable'), message: id }),
    z.object({ state: z.literal('ready'), account: z.enum(ENGINE_ACCOUNTS), models: z.array(z.object({ id, displayName: id, isDefault: z.boolean(), efforts: z.array(id), defaultEffort: id, speeds: z.array(z.object({ id, name: id, description: id })) })) })]),
});
export type MobileSnapshot = z.infer<typeof MobileSnapshotSchema>;
export type MobileBot = MobileSnapshot['bots'][number];
export type MobileEngine = MobileSnapshot['engine'];
export type MobileWork = MobileSnapshot['works'][number];
export type MobileTask = MobileSnapshot['tasks'][number];
export type MobileRoutine = NonNullable<MobileSnapshot['routines']>[number];
/** The routine buttons a phone may show: exactly the commands `/m/commands` accepts for this state. */
export function phoneRoutineActions(routine: Pick<MobileRoutine, 'state'>): ('pause' | 'resume')[] {
  return routine.state === 'active' || routine.state === 'held' ? ['pause'] : routine.state === 'paused' ? ['resume'] : [];
}

export type MobileSubscription = NonNullable<MobileSnapshot['events']>['subscriptions'][number];
/** The subscription buttons a phone may show: exactly the commands `/m/commands` accepts for this state. */
export function phoneSubscriptionActions(subscription: Pick<MobileSubscription, 'state'>): 'pause'[] {
  return subscription.state === 'active' ? ['pause'] : [];
}

export type MobileCheckin = NonNullable<MobileSnapshot['checkin']>;
/** The check-in buttons a phone may show: exactly the commands `/m/commands` accepts for this state. */
export function phoneCheckinActions(checkin: Pick<MobileCheckin, 'state'>): 'pause'[] {
  return checkin.state === 'active' ? ['pause'] : [];
}

export const MobileReplySchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), replayed: z.boolean(), result: CommandResultSchema, view: MobileSnapshotSchema }),
  z.object({ ok: z.literal(false), code: id.optional(), message: id, view: MobileSnapshotSchema.optional() }),
]);
export const PairGrantSchema = z.strictObject({ version: z.literal(1), url: z.url(), spaceId: id, pairingId: z.string().uuid(), secret: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: id });
export type PairGrant = z.infer<typeof PairGrantSchema>;
export const PairClaimSchema = z.strictObject({ pairingId: z.string().uuid(), secret: z.string().regex(/^[a-f0-9]{64}$/), deviceId: z.string().uuid(), deviceName: z.string().trim().min(1).max(50), deviceToken: z.string().regex(/^[a-f0-9]{64}$/) });
export const PairStatusSchema = z.object({ state: z.enum(['pending', 'active', 'revoked', 'expired']), deviceId: id, spaceId: id, confirmCode: id });
export type PairStatus = z.infer<typeof PairStatusSchema>;
export const DeviceSessionSchema = z.strictObject({ url: z.url(), spaceId: id, deviceId: z.string().uuid(), token: z.string().regex(/^[a-f0-9]{64}$/) });
export type DeviceSession = z.infer<typeof DeviceSessionSchema>;
export const BrowserSessionSchema = z.strictObject({ kind: z.literal('cookie'), url: z.url(), spaceId: id, deviceId: z.string().uuid() });
export type BrowserSession = z.infer<typeof BrowserSessionSchema>;
export const BrowserSessionStatusSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('unpaired') }),
  z.strictObject({ state: z.enum(['pending', 'active']), session: BrowserSessionSchema, confirmCode: id, expiresAt: id }),
]);

/**
 * The phone takes the browser of the thread it shows, if the PC gave it that right. Every route is a POST under
 * `/m/browser-sessions/`. The server mints the control id, binds it to the device and the session instance, and keeps
 * the lease. The phone never sees the lease, the page text, the approvals or the full address.
 */
const scopeShape = { botId: z.string().min(1).max(200), threadId: z.string().min(1).max(200) };
const sessionId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const controlId = z.string().regex(/^[a-f0-9]{64}$/);
const BROWSER_KEY_NAMES = Object.keys(BROWSER_KEYS) as [string, ...string[]];
export const PhoneBrowserListSchema = z.strictObject(scopeShape);
export const PhoneBrowserAcquireSchema = z.strictObject({ ...scopeShape, sessionId, instance: z.string().min(1).max(64) });
/** `after`: the last frame the phone shows. The reply carries a frame only when a newer one exists. */
export const PhoneBrowserHeartbeatSchema = z.strictObject({ controlId, after: z.number().int().nonnegative().max(2 ** 31) });
export const PhoneBrowserReleaseSchema = z.strictObject({ controlId });
/** A tap in CSS pixels of the page viewport, one named key, or text typed where the page has the focus. */
export const PhoneBrowserGestureSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('tap'),
    x: z.number().nonnegative().lt(BROWSER_VIEWPORT.width),
    y: z.number().nonnegative().lt(BROWSER_VIEWPORT.height),
  }),
  z.strictObject({ kind: z.literal('key'), key: z.enum(BROWSER_KEY_NAMES) }),
  z.strictObject({ kind: z.literal('text'), text: z.string().min(1).max(2_000) }),
]);
export type PhoneBrowserGesture = z.infer<typeof PhoneBrowserGestureSchema>;
/** `seq` grows with each gesture of one control. The server refuses a number it already saw: nothing is replayed. */
export const PhoneBrowserInputSchema = z.strictObject({ controlId, seq: z.number().int().positive().max(2 ** 31), gesture: PhoneBrowserGestureSchema });
export const PhoneBrowserSessionSchema = z.strictObject({
  sessionId, instance: z.string(), host: z.string(), mode: z.enum(['observing', 'pausing_agent', 'control', 'paused']),
  /** True when this phone holds the control of this session. */
  mine: z.boolean(),
});
export type PhoneBrowserSession = z.infer<typeof PhoneBrowserSessionSchema>;
const positiveInt = z.number().int().positive();
export const PhoneBrowserFrameSchema = z.strictObject({ seq: positiveInt, width: positiveInt, height: positiveInt, png: z.string() });
export type PhoneBrowserFrame = z.infer<typeof PhoneBrowserFrameSchema>;
const ceremonyId = z.string().regex(/^[a-f0-9]{64}$/);
const base64url = z.string().regex(/^[A-Za-z0-9_-]{1,16384}$/);
const CeremonyOptionsSchema = z.looseObject({ challenge: base64url });
const credentialShape = {
  id: base64url, rawId: base64url, type: z.literal('public-key'),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).exactOptional(),
  clientExtensionResults: z.looseObject({}),
};
export const AccessKeyRegisterSchema = z.strictObject({
  ceremonyId,
  response: z.object({
    ...credentialShape,
    response: z.object({
      clientDataJSON: base64url, attestationObject: base64url,
      transports: z.array(z.string().max(32)).max(8).exactOptional(),
    }),
  }),
});
export const PhoneBrowserConfirmSchema = z.strictObject({
  ceremonyId,
  response: z.object({
    ...credentialShape,
    response: z.object({ clientDataJSON: base64url, authenticatorData: base64url, signature: base64url, userHandle: base64url.exactOptional() }),
  }),
});
/**
 * Only the registration response carries the comparison reference. A status read, even with the same cookie, never does.
 */
export const AccessKeyReplySchema = z.discriminatedUnion('state', [
  z.strictObject({ ok: z.literal(true), state: z.literal('absent') }),
  z.strictObject({ ok: z.literal(true), state: z.literal('registered'), reference: z.string(), expiresAt: z.string() }),
  z.strictObject({ ok: z.literal(true), state: z.literal('pending'), expiresAt: z.string() }),
  z.strictObject({ ok: z.literal(true), state: z.literal('valid') }),
  z.strictObject({ ok: z.literal(true), state: z.literal('options'), ceremonyId, options: CeremonyOptionsSchema }),
]);
export type AccessKeyReply = z.infer<typeof AccessKeyReplySchema>;
export const PhoneBrowserReplySchema = z.discriminatedUnion('state', [
  /**
   * `authority`: `permanent` when the PC gave this phone the right to take the browser, `key` when each takeover needs a
   * confirmation with the validated access key of this phone.
   */
  z.strictObject({
    ok: z.literal(true), state: z.literal('list'), authority: z.enum(['permanent', 'key']), sessions: z.array(PhoneBrowserSessionSchema).max(16),
  }),
  z.strictObject({ ok: z.literal(true), state: z.literal('confirm_options'), ceremonyId, options: CeremonyOptionsSchema }),
  z.strictObject({
    ok: z.literal(true), state: z.literal('control'), controlId, sessionId,
    viewport: z.strictObject({ width: z.literal(BROWSER_VIEWPORT.width), height: z.literal(BROWSER_VIEWPORT.height) }),
    frame: PhoneBrowserFrameSchema.nullable(),
  }),
  z.strictObject({ ok: z.literal(true), state: z.literal('sent'), seq: z.number().int().positive() }),
  z.strictObject({ ok: z.literal(true), state: z.literal('released') }),
]);
export type PhoneBrowserReply = z.infer<typeof PhoneBrowserReplySchema>;
export { BROWSER_KEYS, BROWSER_VIEWPORT };
export { CommandSchema };
export type { Command } from './protocol.js';
/** Why a phone may not send this command, or null when it may. The outbox and `/m/commands` share this rule, and each new command type must appear here. */
export function phoneRefusal(command: Command): string | null {
  switch (command.type) {
    case 'profile.update':
      return 'Le profil se modifie sur l’ordinateur.';
    case 'preferences.update':
      return 'Les préférences se modifient sur l’ordinateur.';
    case 'storage.purge':
    case 'bot.select':
      return 'Cette commande se fait sur l’ordinateur.';
    case 'message.say':
      return command.desktopMode || command.dictated ? 'Le mode bureau s’utilise sur l’ordinateur.' : null;
    case 'message.send':
      return command.source ? 'Une action depuis une version de document se prépare sur l’ordinateur.' : null;
    case 'routine.create':
    case 'routine.update':
    case 'routine.activate':
    case 'routine.delete':
      return 'Une routine se crée, se modifie, s’active et se supprime sur l’ordinateur. Le téléphone peut la mettre en pause ou la reprendre.';
    case 'routine.resume':
      return command.confirmBlocker === undefined ? null : 'Un effet incertain se vérifie sur l’ordinateur avant de reprendre cette routine.';
    case 'subscription.create':
    case 'subscription.update':
    case 'subscription.activate':
    case 'subscription.resume':
    case 'subscription.revoke':
      return 'Un abonnement à des événements se crée, se modifie, s’active, reprend et se révoque sur l’ordinateur. '
        + 'Le téléphone peut seulement le mettre en pause.';
    case 'checkin.activate':
    case 'checkin.resume':
      return 'Les bilans de Mino s’activent, reprennent et se confirment sur l’ordinateur. Le téléphone peut seulement les mettre en pause.';
    case 'task.intent':
    case 'task.continue':
    case 'task.edit':
    case 'doc.adopt':
    case 'doc.dismiss':
    case 'work.cancel':
    case 'work.retry':
    case 'work.accept':
    case 'version.edit':
    case 'version.restore':
    case 'publication.propose':
    case 'publication.approve':
    case 'publication.reject':
    case 'bot.create':
    case 'bot.update':
    case 'bot.delete':
    case 'bot.configure':
    case 'thread.create':
    case 'thread.rename':
    case 'thread.archive':
    case 'memory.create':
    case 'memory.update':
    case 'memory.delete':
    case 'routine.pause':
    case 'subscription.pause':
    case 'checkin.pause':
      return null;
  }
}
