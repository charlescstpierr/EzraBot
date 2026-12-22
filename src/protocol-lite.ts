import {
  CONTEXT_SIZES,
  DEFAULT_CONTEXT_SIZE,
  DEFAULT_REPLY_STYLE,
  LIMITS,
  REPLY_STYLES,
} from "../server/src/constants.ts";
import type { AgentCommand } from "../server/src/agent-protocol";
import type { ReplyPartial } from "../server/src/live-protocol";
import type {
  CommandOf,
  CommandResult,
  MentionSpan,
  MessageView,
  PreferencesView,
  ProfileView,
  TaskPlan,
  TaskStep,
} from "../server/src/protocol";

export {
  CONTEXT_SIZES,
  DEFAULT_CONTEXT_SIZE,
  DEFAULT_REPLY_STYLE,
  LIMITS,
  REPLY_STYLES,
};

/**
 * Zero-Zod startup protocol subset for the browser entry bundle.
 * Keeps `zod` (~155 KB) out of the initial chat paint; parity with the authoritative
 * `server/src/*protocol*.ts` schemas is verified by `server/test/protocol-lite.test.ts`.
 */

export const WORK_STATES = [
  "pending",
  "running",
  "review",
  "done",
  "failed",
  "cancelled",
] as const;

export const ROUTINE_STATES = [
  "inactive",
  "active",
  "paused",
  "held",
  "ended",
] as const;

export const CHECKIN_STATES = ["off", "active", "paused"] as const;

export const SUBSCRIPTION_STATES = [
  "inactive",
  "active",
  "paused",
  "revoked",
] as const;

export const IMAGE_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
] as const;

export const RICH_MEDIA_TYPES = [
  ...IMAGE_MEDIA_TYPES,
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
] as const;

const MiB = 1024 * 1024;
export const ATTACHMENT_LIMITS = {
  imageBytes: 4 * MiB,
  imagesPerRequestBytes: 8 * MiB,
  documentBytes: 10 * MiB,
  inflatedBytes: 4 * MiB,
  pdfObjects: 200_000,
  pdfPages: 2000,
  zipEntries: 2000,
  zipEntryBytes: 4 * MiB,
  zipRatio: 100,
  docxInflatedBytes: 16 * MiB,
  extractedChars: 60_000,
  stagedFiles: 32,
  stagedBytes: 64 * MiB,
  stagedHours: 24,
} as const;

export const THREAD_LIMITS = { titleChars: 80, activePerBot: 50 } as const;

export const PROFILE_LIMITS = {
  nameChars: 60,
  photoBytes: 512 * 1024,
  photoMaxDimension: 1024,
  clientSelectBytes: 4 * 1024 * 1024,
  clientTargetPx: 256,
} as const;

export const PLAN_STEPS: Record<TaskPlan, readonly TaskStep[]> = {
  solo: ["draft"],
  relay: ["draft", "review", "synthesis"],
};

export const MAX_CONTINUATIONS = 2;

export const STREAM_PATH = "/api/stream";
export const BROWSER_SESSIONS_PATH = "/api/browser-sessions";

export const TOOL_REFUSALS = [
  "invalid_command",
  "request_conflict",
  "not_found",
  "invalid_transition",
  "proposal_closed",
  "approval_mismatch",
  "limit_reached",
  "busy",
  "tool_unavailable",
  "provider_unavailable",
] as const;

export const MEMORY_REFUSALS = [
  "invalid_command",
  "request_conflict",
  "not_found",
  "invalid_transition",
  "stale_base",
  "limit_reached",
  "busy",
  "memory_unavailable",
] as const;

export const AGENT_LIMITS = {
  goalChars: 6000,
  noteChars: 4000,
  projectNameChars: 60,
  pathChars: 1024,
  checkCommandChars: 300,
  defaultAttempts: 3,
  maxAttempts: 10,
  budgetStep: 2,
  eventOutputChars: 4000,
  eventDiffChars: 3000,
  finalTextChars: 20_000,
  observedChars: 8000,
  checkTimeoutMs: 5 * 60_000,
  eventsPerMission: 400,
  coordinatedAttempts: 8,
  coordinatedStep: 4,
  coordinatedMax: 20,
  maxChildren: 4,
  acceptedInDossier: 5,
} as const;

export const MISSION_MODES = ["direct", "coordinated"] as const;

export function isAutomaticTrigger(
  trigger: MessageView["trigger"] | undefined,
): boolean {
  return (
    trigger?.kind === "routine" ||
    trigger?.kind === "event" ||
    trigger?.kind === "checkin"
  );
}

export type ParseResult<T> = { success: true; data: T } | { success: false };
export type SendableCommand =
  | CommandOf<"message.say">
  | (CommandOf<"message.send"> & { document?: undefined });

const fail: { success: false } = { success: false };
const ok = <T>(data: T): ParseResult<T> => ({ success: true, data });

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const WORK_STATE_SET: ReadonlySet<string> = new Set(WORK_STATES);
const ROUTINE_STATE_SET: ReadonlySet<string> = new Set(ROUTINE_STATES);
const CHECKIN_STATE_SET: ReadonlySet<string> = new Set(CHECKIN_STATES);
const SUBSCRIPTION_STATE_SET: ReadonlySet<string> = new Set(SUBSCRIPTION_STATES);
const IMAGE_MEDIA_SET: ReadonlySet<string> = new Set(IMAGE_MEDIA_TYPES);
const MISSION_MODE_SET: ReadonlySet<string> = new Set(MISSION_MODES);

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isFiniteNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);
const isId = (v: unknown): v is string => typeof v === "string" && ID_RE.test(v);
const isRequestId = (v: unknown): v is string =>
  typeof v === "string" && REQUEST_ID_RE.test(v);

function hasOnlyKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  for (const key of Object.keys(obj)) if (!allowed.has(key)) return false;
  return true;
}

function parseTrimmedNonEmpty(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed.length >= 1 && trimmed.length <= max ? trimmed : null;
}

function parseTrimmedMax(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed.length <= max ? trimmed : null;
}

const REPLY_PARTIAL_KEYS = new Set([
  "attemptId",
  "workId",
  "n",
  "botId",
  "threadBotId",
  "seq",
  "reply",
  "final",
]);

export function parseReplyPartial(v: unknown): ParseResult<ReplyPartial> {
  if (!isObj(v) || !hasOnlyKeys(v, REPLY_PARTIAL_KEYS)) return fail;
  if (
    typeof v.attemptId !== "string" ||
    typeof v.workId !== "string" ||
    !isInt(v.n) ||
    v.n <= 0 ||
    typeof v.botId !== "string" ||
    typeof v.threadBotId !== "string" ||
    !isInt(v.seq) ||
    v.seq < 0 ||
    typeof v.reply !== "string" ||
    typeof v.final !== "boolean"
  )
    return fail;
  return ok({
    attemptId: v.attemptId,
    workId: v.workId,
    n: v.n,
    botId: v.botId,
    threadBotId: v.threadBotId,
    seq: v.seq,
    reply: v.reply,
    final: v.final,
  });
}

const HELLO_KEYS = new Set(["rev", "partials"]);

export function parseHello(
  v: unknown,
): ParseResult<{ rev: number; partials: ReplyPartial[] }> {
  if (!isObj(v) || !hasOnlyKeys(v, HELLO_KEYS)) return fail;
  if (!isInt(v.rev) || !Array.isArray(v.partials)) return fail;
  const partials: ReplyPartial[] = [];
  for (const item of v.partials) {
    const parsed = parseReplyPartial(item);
    if (!parsed.success) return fail;
    partials.push(parsed.data);
  }
  return ok({ rev: v.rev, partials });
}

const REV_KEYS = new Set(["rev"]);

export function parseRev(v: unknown): ParseResult<{ rev: number }> {
  if (!isObj(v) || !hasOnlyKeys(v, REV_KEYS) || !isInt(v.rev)) return fail;
  return ok({ rev: v.rev });
}

const BROWSER_KEYS = new Set<string>();

export function parseBrowser(v: unknown): ParseResult<Record<string, never>> {
  if (!isObj(v) || !hasOnlyKeys(v, BROWSER_KEYS)) return fail;
  return ok({});
}

const ATTACHMENT_KEYS = new Set(["name", "text"]);
const MENTION_KEYS = new Set(["botId", "start", "end"]);
const SOURCE_KEYS = new Set(["workId", "versionId"]);
const MESSAGE_SAY_KEYS = new Set([
  "type",
  "requestId",
  "botId",
  "text",
  "attachments",
  "threadId",
  "files",
  "mentions",
  "reviewerBotId",
  "desktopMode",
  "dictated",
]);
const MESSAGE_SEND_KEYS = new Set([
  "type",
  "mentions",
  "requestId",
  "botId",
  "text",
  "attachments",
  "threadId",
  "files",
  "document",
  "source",
]);

function parseAttachments(
  v: unknown,
): { name: string; text: string }[] | null {
  if (!Array.isArray(v) || v.length > LIMITS.attachments) return null;
  const out: { name: string; text: string }[] = [];
  for (const item of v) {
    if (!isObj(item) || !hasOnlyKeys(item, ATTACHMENT_KEYS)) return null;
    const name = parseTrimmedNonEmpty(item.name, LIMITS.attachmentNameChars);
    if (
      name === null ||
      typeof item.text !== "string" ||
      item.text.length > LIMITS.attachmentChars
    )
      return null;
    out.push({ name, text: item.text });
  }
  return out;
}

function parseFiles(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > LIMITS.attachments) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of v) {
    if (!isId(item) || seen.has(item)) return null;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function parseMentions(v: unknown): MentionSpan[] | null {
  if (!Array.isArray(v) || v.length > LIMITS.bots) return null;
  const out: MentionSpan[] = [];
  for (const item of v) {
    if (!isObj(item) || !hasOnlyKeys(item, MENTION_KEYS)) return null;
    if (
      !isId(item.botId) ||
      !isInt(item.start) ||
      item.start < 0 ||
      !isInt(item.end) ||
      item.end <= 0
    )
      return null;
    out.push({ botId: item.botId, start: item.start, end: item.end });
  }
  return out;
}

/** Validates `message.say` and `message.send` (without `document`) identically to `CommandSchema`. */
export function parseSendableCommand(
  v: unknown,
): ParseResult<SendableCommand> {
  if (!isObj(v)) return fail;
  const type = v.type;
  if (type !== "message.say" && type !== "message.send") return fail;
  const allowed =
    type === "message.say" ? MESSAGE_SAY_KEYS : MESSAGE_SEND_KEYS;
  if (!hasOnlyKeys(v, allowed)) return fail;
  if (!isRequestId(v.requestId) || !isId(v.botId)) return fail;
  const text = parseTrimmedNonEmpty(v.text, LIMITS.messageChars);
  if (text === null) return fail;
  const attachments = parseAttachments(v.attachments);
  if (!attachments) return fail;

  let hasMentions = false;
  let mentions: MentionSpan[] | undefined;
  if (Object.hasOwn(v, "mentions")) {
    hasMentions = true;
    if (v.mentions !== undefined) {
      const parsed = parseMentions(v.mentions);
      if (!parsed) return fail;
      mentions = parsed;
    }
  }
  let hasThreadId = false;
  let threadId: string | undefined;
  if (Object.hasOwn(v, "threadId")) {
    hasThreadId = true;
    if (v.threadId !== undefined) {
      if (!isId(v.threadId)) return fail;
      threadId = v.threadId;
    }
  }
  let hasFiles = false;
  let files: string[] | undefined;
  if (Object.hasOwn(v, "files")) {
    hasFiles = true;
    if (v.files !== undefined) {
      const parsed = parseFiles(v.files);
      if (!parsed) return fail;
      files = parsed;
    }
  }

  // Match Zod's exact key order (`message.send` defines `mentions` before `requestId`),
  // because `send-book` compares commands via `JSON.stringify`.
  const out: Record<string, unknown> = { type };
  if (type === "message.send" && hasMentions) out.mentions = mentions;
  out.requestId = v.requestId;
  out.botId = v.botId;
  out.text = text;
  out.attachments = attachments;
  if (hasThreadId) out.threadId = threadId;
  if (hasFiles) out.files = files;
  if (type === "message.say") {
    if (hasMentions) out.mentions = mentions;
    if (Object.hasOwn(v, "reviewerBotId")) {
      if (v.reviewerBotId === undefined) out.reviewerBotId = undefined;
      else if (isId(v.reviewerBotId)) out.reviewerBotId = v.reviewerBotId;
      else return fail;
    }
    if (Object.hasOwn(v, "desktopMode")) {
      if (v.desktopMode === undefined) out.desktopMode = undefined;
      else if (v.desktopMode === true) out.desktopMode = true;
      else return fail;
    }
    if (Object.hasOwn(v, "dictated")) {
      if (v.dictated === undefined) out.dictated = undefined;
      else if (v.dictated === true) out.dictated = true;
      else return fail;
    }
    return ok(out as CommandOf<"message.say">);
  }
  if (Object.hasOwn(v, "document")) {
    if (v.document !== undefined) return fail;
    out.document = undefined;
  }
  if (Object.hasOwn(v, "source")) {
    if (v.source === undefined) out.source = undefined;
    else {
      if (
        !isObj(v.source) ||
        !hasOnlyKeys(v.source, SOURCE_KEYS) ||
        !isId(v.source.workId) ||
        !isId(v.source.versionId)
      )
        return fail;
      out.source = { workId: v.source.workId, versionId: v.source.versionId };
    }
  }
  return ok(out as CommandOf<"message.send"> & { document?: undefined });
}

/**
 * Compatibility adapter for `src/chat/composer.tsx` (which only validates sendable chat commands).
 * `scripts/build.mjs` redirects `src/chat/composer.tsx` and `src/chat/index.tsx` here at bundle time.
 */
export const CommandSchema = { safeParse: parseSendableCommand };

const RESULT_KEYS = {
  message: new Set(["kind", "messageId", "workId", "taskId"]),
  task: new Set(["kind", "taskId", "revision", "eventId"]),
  docProposal: new Set(["kind", "proposalId", "state", "versionId"]),
  work: new Set(["kind", "workId", "state"]),
  version: new Set(["kind", "versionId", "n"]),
  proposal: new Set(["kind", "proposalId", "payloadSha256"]),
  decision: new Set(["kind", "proposalId", "decision", "publicationId"]),
  bot: new Set(["kind", "botId"]),
  thread: new Set(["kind", "threadId", "botId"]),
  memory: new Set(["kind", "memoryId"]),
  botDeleted: new Set(["kind", "botId", "nextBotId", "erased"]),
  purge: new Set(["kind", "erased"]),
  routine: new Set(["kind", "routineId", "revision", "state"]),
  checkin: new Set(["kind", "revision", "state", "held"]),
  subscription: new Set(["kind", "subscriptionId", "revision", "state"]),
  profile: new Set(["kind", "profile"]),
  preferences: new Set(["kind", "preferences"]),
} as const;
const PROFILE_VIEW_KEYS = new Set(["name", "photo"]);
const PROFILE_PHOTO_KEYS = new Set(["sha256", "mediaType"]);
const PREFERENCES_VIEW_KEYS = new Set(["autoVisuals"]);

function parseProfileView(v: unknown): ProfileView | null {
  if (!isObj(v) || !hasOnlyKeys(v, PROFILE_VIEW_KEYS)) return null;
  if (v.name !== null && typeof v.name !== "string") return null;
  let photo: ProfileView["photo"] = null;
  if (v.photo !== null) {
    if (
      !isObj(v.photo) ||
      !hasOnlyKeys(v.photo, PROFILE_PHOTO_KEYS) ||
      typeof v.photo.sha256 !== "string" ||
      !SHA256_RE.test(v.photo.sha256) ||
      typeof v.photo.mediaType !== "string" ||
      !IMAGE_MEDIA_SET.has(v.photo.mediaType)
    )
      return null;
    photo = {
      sha256: v.photo.sha256,
      mediaType: v.photo.mediaType as (typeof IMAGE_MEDIA_TYPES)[number],
    };
  }
  return { name: v.name, photo };
}

function parsePreferencesView(v: unknown): PreferencesView | null {
  if (
    !isObj(v) ||
    !hasOnlyKeys(v, PREFERENCES_VIEW_KEYS) ||
    typeof v.autoVisuals !== "boolean"
  )
    return null;
  return { autoVisuals: v.autoVisuals };
}

export function parseCommandResult(v: unknown): ParseResult<CommandResult> {
  if (!isObj(v) || typeof v.kind !== "string") return fail;
  switch (v.kind) {
    case "message": {
      if (!hasOnlyKeys(v, RESULT_KEYS.message)) return fail;
      if (typeof v.messageId !== "string" || typeof v.workId !== "string")
        return fail;
      const out: Record<string, unknown> = {
        kind: "message",
        messageId: v.messageId,
        workId: v.workId,
      };
      if (Object.hasOwn(v, "taskId")) {
        if (v.taskId !== undefined && typeof v.taskId !== "string") return fail;
        out.taskId = v.taskId;
      }
      return ok(out as Extract<CommandResult, { kind: "message" }>);
    }
    case "task":
      if (
        !hasOnlyKeys(v, RESULT_KEYS.task) ||
        typeof v.taskId !== "string" ||
        !isFiniteNum(v.revision) ||
        (v.eventId !== null && typeof v.eventId !== "string")
      )
        return fail;
      return ok({
        kind: "task",
        taskId: v.taskId,
        revision: v.revision,
        eventId: v.eventId,
      });
    case "docProposal":
      if (
        !hasOnlyKeys(v, RESULT_KEYS.docProposal) ||
        typeof v.proposalId !== "string" ||
        (v.state !== "adopted" && v.state !== "dismissed") ||
        (v.versionId !== null && typeof v.versionId !== "string")
      )
        return fail;
      return ok({
        kind: "docProposal",
        proposalId: v.proposalId,
        state: v.state,
        versionId: v.versionId,
      });
    case "work":
      if (
        !hasOnlyKeys(v, RESULT_KEYS.work) ||
        typeof v.workId !== "string" ||
        typeof v.state !== "string" ||
        !WORK_STATE_SET.has(v.state)
      )
        return fail;
      return ok({
        kind: "work",
        workId: v.workId,
        state: v.state as (typeof WORK_STATES)[number],
      });
    case "version":
      if (
        !hasOnlyKeys(v, RESULT_KEYS.version) ||
        typeof v.versionId !== "string" ||
        !isFiniteNum(v.n)
      )
        return fail;
      return ok({ kind: "version", versionId: v.versionId, n: v.n });
    case "proposal":
      if (
        !hasOnlyKeys(v, RESULT_KEYS.proposal) ||
        typeof v.proposalId !== "string" ||
        typeof v.payloadSha256 !== "string"
      )
        return fail;
      return ok({
        kind: "proposal",
        proposalId: v.proposalId,
        payloadSha256: v.payloadSha256,
      });
    case "decision":
      if (
        !hasOnlyKeys(v, RESULT_KEYS.decision) ||
        typeof v.proposalId !== "string" ||
        (v.decision !== "approved" && v.decision !== "rejected") ||
        (v.publicationId !== null && typeof v.publicationId !== "string")
      )
        return fail;
      return ok({
        kind: "decision",
        proposalId: v.proposalId,
        decision: v.decision,
        publicationId: v.publicationId,
      });
    case "bot":
      if (!hasOnlyKeys(v, RESULT_KEYS.bot) || typeof v.botId !== "string")
        return fail;
      return ok({ kind: "bot", botId: v.botId });
    case "thread":
      if (
        !hasOnlyKeys(v, RESULT_KEYS.thread) ||
        typeof v.threadId !== "string" ||
        typeof v.botId !== "string"
      )
        return fail;
      return ok({ kind: "thread", threadId: v.threadId, botId: v.botId });
    case "memory":
      if (!hasOnlyKeys(v, RESULT_KEYS.memory) || typeof v.memoryId !== "string")
        return fail;
      return ok({ kind: "memory", memoryId: v.memoryId });
    case "botDeleted":
      if (
        !hasOnlyKeys(v, RESULT_KEYS.botDeleted) ||
        typeof v.botId !== "string" ||
        (v.nextBotId !== null && typeof v.nextBotId !== "string") ||
        typeof v.erased !== "boolean"
      )
        return fail;
      return ok({
        kind: "botDeleted",
        botId: v.botId,
        nextBotId: v.nextBotId,
        erased: v.erased,
      });
    case "purge":
      if (!hasOnlyKeys(v, RESULT_KEYS.purge) || typeof v.erased !== "boolean")
        return fail;
      return ok({ kind: "purge", erased: v.erased });
    case "routine":
      if (
        !hasOnlyKeys(v, RESULT_KEYS.routine) ||
        typeof v.routineId !== "string" ||
        !isFiniteNum(v.revision) ||
        typeof v.state !== "string" ||
        !ROUTINE_STATE_SET.has(v.state)
      )
        return fail;
      return ok({
        kind: "routine",
        routineId: v.routineId,
        revision: v.revision,
        state: v.state as (typeof ROUTINE_STATES)[number],
      });
    case "checkin":
      if (
        !hasOnlyKeys(v, RESULT_KEYS.checkin) ||
        !isFiniteNum(v.revision) ||
        typeof v.state !== "string" ||
        !CHECKIN_STATE_SET.has(v.state) ||
        typeof v.held !== "boolean"
      )
        return fail;
      return ok({
        kind: "checkin",
        revision: v.revision,
        state: v.state as (typeof CHECKIN_STATES)[number],
        held: v.held,
      });
    case "subscription":
      if (
        !hasOnlyKeys(v, RESULT_KEYS.subscription) ||
        typeof v.subscriptionId !== "string" ||
        !isFiniteNum(v.revision) ||
        typeof v.state !== "string" ||
        !SUBSCRIPTION_STATE_SET.has(v.state)
      )
        return fail;
      return ok({
        kind: "subscription",
        subscriptionId: v.subscriptionId,
        revision: v.revision,
        state: v.state as (typeof SUBSCRIPTION_STATES)[number],
      });
    case "profile": {
      if (!hasOnlyKeys(v, RESULT_KEYS.profile)) return fail;
      const profile = parseProfileView(v.profile);
      return profile ? ok({ kind: "profile", profile }) : fail;
    }
    case "preferences": {
      if (!hasOnlyKeys(v, RESULT_KEYS.preferences)) return fail;
      const preferences = parsePreferencesView(v.preferences);
      return preferences ? ok({ kind: "preferences", preferences }) : fail;
    }
    default:
      return fail;
  }
}

const AGENT_KEYS = {
  "project.add": new Set(["type", "requestId", "path", "name", "checkCommand"]),
  "project.update": new Set(["type", "requestId", "projectId", "checkCommand"]),
  "project.archive": new Set(["type", "requestId", "projectId"]),
  "mission.create": new Set([
    "type",
    "requestId",
    "projectId",
    "goal",
    "model",
    "effort",
    "mode",
    "leadBotId",
    "origin",
  ]),
  "mission.id": new Set(["type", "requestId", "missionId"]),
  "mission.resume": new Set(["type", "requestId", "missionId", "attemptId"]),
  "mission.continue": new Set(["type", "requestId", "missionId", "note"]),
  "mission.revise": new Set([
    "type",
    "requestId",
    "missionId",
    "goal",
    "start",
  ]),
  "mission.accept": new Set(["type", "requestId", "missionId", "attemptId"]),
  "mission.authorize": new Set([
    "type",
    "requestId",
    "missionId",
    "inspectionId",
  ]),
  "mission.inspect": new Set(["type", "requestId", "missionId", "unknownId"]),
} as const;
const ORIGIN_KEYS = new Set(["messageId"]);

export function parseAgentCommand(v: unknown): ParseResult<AgentCommand> {
  if (!isObj(v) || typeof v.type !== "string" || !isRequestId(v.requestId))
    return fail;
  switch (v.type) {
    case "project.add": {
      if (!hasOnlyKeys(v, AGENT_KEYS["project.add"])) return fail;
      const path = parseTrimmedNonEmpty(v.path, AGENT_LIMITS.pathChars);
      if (path === null) return fail;
      const out: Record<string, unknown> = {
        type: "project.add",
        requestId: v.requestId,
        path,
      };
      if (Object.hasOwn(v, "name")) {
        if (v.name === undefined) out.name = undefined;
        else {
          const name = parseTrimmedMax(v.name, AGENT_LIMITS.projectNameChars);
          if (name === null) return fail;
          out.name = name;
        }
      }
      if (Object.hasOwn(v, "checkCommand")) {
        if (v.checkCommand === undefined) out.checkCommand = undefined;
        else {
          const checkCommand = parseTrimmedMax(
            v.checkCommand,
            AGENT_LIMITS.checkCommandChars,
          );
          if (checkCommand === null) return fail;
          out.checkCommand = checkCommand;
        }
      }
      return ok(out as Extract<AgentCommand, { type: "project.add" }>);
    }
    case "project.update": {
      if (!hasOnlyKeys(v, AGENT_KEYS["project.update"]) || !isId(v.projectId))
        return fail;
      const checkCommand = parseTrimmedMax(
        v.checkCommand,
        AGENT_LIMITS.checkCommandChars,
      );
      if (checkCommand === null) return fail;
      return ok({
        type: "project.update",
        requestId: v.requestId,
        projectId: v.projectId,
        checkCommand,
      });
    }
    case "project.archive":
      if (!hasOnlyKeys(v, AGENT_KEYS["project.archive"]) || !isId(v.projectId))
        return fail;
      return ok({
        type: "project.archive",
        requestId: v.requestId,
        projectId: v.projectId,
      });
    case "mission.create": {
      if (!hasOnlyKeys(v, AGENT_KEYS["mission.create"]) || !isId(v.projectId))
        return fail;
      const goal = parseTrimmedNonEmpty(v.goal, AGENT_LIMITS.goalChars);
      if (goal === null) return fail;
      const model =
        v.model === null ? null : parseTrimmedNonEmpty(v.model, 200);
      if (v.model !== null && model === null) return fail;
      const effort =
        v.effort === null ? null : parseTrimmedNonEmpty(v.effort, 80);
      if (v.effort !== null && effort === null) return fail;
      const out: Record<string, unknown> = {
        type: "mission.create",
        requestId: v.requestId,
        projectId: v.projectId,
        goal,
        model,
        effort,
      };
      if (Object.hasOwn(v, "mode")) {
        if (v.mode === undefined) out.mode = undefined;
        else if (typeof v.mode === "string" && MISSION_MODE_SET.has(v.mode))
          out.mode = v.mode;
        else return fail;
      }
      if (Object.hasOwn(v, "leadBotId")) {
        if (v.leadBotId === undefined) out.leadBotId = undefined;
        else if (isId(v.leadBotId)) out.leadBotId = v.leadBotId;
        else return fail;
      }
      if (Object.hasOwn(v, "origin")) {
        if (v.origin === undefined) out.origin = undefined;
        else if (
          isObj(v.origin) &&
          hasOnlyKeys(v.origin, ORIGIN_KEYS) &&
          isId(v.origin.messageId)
        )
          out.origin = { messageId: v.origin.messageId };
        else return fail;
      }
      return ok(out as Extract<AgentCommand, { type: "mission.create" }>);
    }
    case "mission.resume":
      if (
        !hasOnlyKeys(v, AGENT_KEYS["mission.resume"]) ||
        !isId(v.missionId) ||
        (v.attemptId !== undefined && !isId(v.attemptId))
      )
        return fail;
      return ok({
        type: "mission.resume",
        requestId: v.requestId,
        missionId: v.missionId,
        ...(Object.hasOwn(v, "attemptId") && { attemptId: v.attemptId }),
      });
    case "mission.stop":
    case "mission.review":
    case "mission.budget":
      if (!hasOnlyKeys(v, AGENT_KEYS["mission.id"]) || !isId(v.missionId))
        return fail;
      return ok({
        type: v.type,
        requestId: v.requestId,
        missionId: v.missionId,
      });
    case "mission.continue": {
      if (!hasOnlyKeys(v, AGENT_KEYS["mission.continue"]) || !isId(v.missionId))
        return fail;
      const note = parseTrimmedMax(v.note, AGENT_LIMITS.noteChars);
      if (note === null) return fail;
      return ok({
        type: "mission.continue",
        requestId: v.requestId,
        missionId: v.missionId,
        note,
      });
    }
    case "mission.revise": {
      if (
        !hasOnlyKeys(v, AGENT_KEYS["mission.revise"]) ||
        !isId(v.missionId) ||
        typeof v.start !== "boolean"
      )
        return fail;
      const goal = parseTrimmedNonEmpty(v.goal, AGENT_LIMITS.goalChars);
      if (goal === null) return fail;
      return ok({
        type: "mission.revise",
        requestId: v.requestId,
        missionId: v.missionId,
        goal,
        start: v.start,
      });
    }
    case "mission.accept":
      if (
        !hasOnlyKeys(v, AGENT_KEYS["mission.accept"]) ||
        !isId(v.missionId) ||
        !isId(v.attemptId)
      )
        return fail;
      return ok({
        type: "mission.accept",
        requestId: v.requestId,
        missionId: v.missionId,
        attemptId: v.attemptId,
      });
    case "mission.authorize":
      if (
        !hasOnlyKeys(v, AGENT_KEYS["mission.authorize"]) ||
        !isId(v.missionId) ||
        !isId(v.inspectionId)
      )
        return fail;
      return ok({
        type: "mission.authorize",
        requestId: v.requestId,
        missionId: v.missionId,
        inspectionId: v.inspectionId,
      });
    case "mission.inspect":
      if (
        !hasOnlyKeys(v, AGENT_KEYS["mission.inspect"]) ||
        !isId(v.missionId) ||
        !isId(v.unknownId)
      )
        return fail;
      return ok({
        type: "mission.inspect",
        requestId: v.requestId,
        missionId: v.missionId,
        unknownId: v.unknownId,
      });
    default:
      return fail;
  }
}
