import {
  CommandSchema,
  CONTEXT_SIZES,
  DEFAULT_CONTEXT_SIZE,
  DEFAULT_REPLY_STYLE,
  REPLY_STYLES,
  type CommandOf,
  type ContextSize,
  type ReplyStyle,
} from "../../server/src/protocol";

export type PendingCreate = {
  create: CommandOf<"bot.create">;
  behavior: {
    instructions: string;
    replyStyle: ReplyStyle;
    contextSize: ContextSize;
  };
  templateId: string | null;
  created: { botId: string; name: string } | null;
  updateRequestId: string;
  /** Bot IDs already known (live or already purged) before `bot.create` left, so purging a newly created bot clears an unconfirmed entry without false positives. */
  knownBotIds: string[];
};

export const isPlainBehavior = (b: PendingCreate["behavior"]) =>
  !b.instructions.trim() &&
  b.replyStyle === DEFAULT_REPLY_STYLE &&
  b.contextSize === DEFAULT_CONTEXT_SIZE;

const prefixOf = (spaceId: string) => `mimobot:${spaceId}:character-create:`;
const keyOf = (spaceId: string, requestId: string) =>
  `${prefixOf(spaceId)}${requestId}`;

/** In-memory mirror so blocked or quota-full localStorage still keeps recoveries while this page stays open. */
const memoryStore = new Map<string, string>();

function readRaw(key: string): string | null {
  try {
    const stored = localStorage.getItem(key);
    if (stored !== null) return stored;
  } catch {
    // Storage refused: fall back to memory mirror.
  }
  return memoryStore.get(key) ?? null;
}

function writeRaw(key: string, value: string): void {
  memoryStore.set(key, value);
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage refused or full: memory mirror keeps the entry for this page.
  }
}

function removeRaw(key: string): void {
  memoryStore.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {
    // Storage refused: memory mirror is already cleared.
  }
}

function keysWithPrefix(prefix: string): string[] {
  const keys = new Set<string>();
  for (const key of memoryStore.keys()) {
    if (key.startsWith(prefix)) keys.add(key);
  }
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) keys.add(key);
    }
  } catch {
    // Storage refused: memory keys still apply.
  }
  return [...keys].sort();
}

function parseEntry(raw: string): PendingCreate | null {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    const parsedCreate = CommandSchema.safeParse(data.create);
    if (!parsedCreate.success || parsedCreate.data.type !== "bot.create")
      return null;
    const behavior = data.behavior as Record<string, unknown> | undefined;
    const replyStyle = REPLY_STYLES.find((s) => s === behavior?.replyStyle);
    const contextSize = CONTEXT_SIZES.find((s) => s === behavior?.contextSize);
    if (
      !behavior ||
      typeof behavior.instructions !== "string" ||
      !replyStyle ||
      !contextSize ||
      typeof data.updateRequestId !== "string" ||
      data.updateRequestId.length < 8
    )
      return null;
    let created: PendingCreate["created"] = null;
    if (data.created !== null && data.created !== undefined) {
      const c = data.created as Record<string, unknown>;
      if (typeof c.botId !== "string" || typeof c.name !== "string")
        return null;
      created = { botId: c.botId, name: c.name };
    }
    const knownBotIds = Array.isArray(data.knownBotIds)
      ? data.knownBotIds.filter((id): id is string => typeof id === "string")
      : [];
    return {
      create: parsedCreate.data,
      behavior: {
        instructions: behavior.instructions,
        replyStyle,
        contextSize,
      },
      templateId: typeof data.templateId === "string" ? data.templateId : null,
      created,
      updateRequestId: data.updateRequestId,
      knownBotIds,
    };
  } catch {
    return null;
  }
}

export function isPurgedEntry(
  entry: PendingCreate,
  purgedBotIds: readonly string[],
): boolean {
  if (!purgedBotIds.length) return false;
  if (entry.created) return purgedBotIds.includes(entry.created.botId);
  const known = new Set(entry.knownBotIds);
  return purgedBotIds.some((id) => !known.has(id));
}

export function writePendingCreate(
  spaceId: string,
  entry: PendingCreate,
): void {
  writeRaw(keyOf(spaceId, entry.create.requestId), JSON.stringify(entry));
}

export function removePendingCreate(spaceId: string, requestId: string): void {
  removeRaw(keyOf(spaceId, requestId));
}

export function listPendingCreates(spaceId: string): PendingCreate[] {
  const entries: PendingCreate[] = [];
  for (const key of keysWithPrefix(prefixOf(spaceId))) {
    const raw = readRaw(key);
    if (!raw) continue;
    const parsed = parseEntry(raw);
    if (parsed && key === keyOf(spaceId, parsed.create.requestId))
      entries.push(parsed);
    else removeRaw(key);
  }
  return entries;
}

export function purgePendingCreates(
  spaceId: string,
  botIds: readonly string[],
): void {
  if (!botIds.length) return;
  for (const key of keysWithPrefix(prefixOf(spaceId))) {
    const raw = readRaw(key);
    if (!raw) continue;
    const parsed = parseEntry(raw);
    if (
      !parsed ||
      key !== keyOf(spaceId, parsed.create.requestId) ||
      isPurgedEntry(parsed, botIds)
    )
      removeRaw(key);
  }
}
