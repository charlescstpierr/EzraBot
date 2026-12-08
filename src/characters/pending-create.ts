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
import { storageRead, storageWrite } from "../chat/pending";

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
};

export const isPlainBehavior = (b: PendingCreate["behavior"]) =>
  !b.instructions.trim() &&
  b.replyStyle === DEFAULT_REPLY_STYLE &&
  b.contextSize === DEFAULT_CONTEXT_SIZE;

const prefixOf = (spaceId: string) => `mimobot:${spaceId}:character-create:`;
const keyOf = (spaceId: string, requestId: string) =>
  `${prefixOf(spaceId)}${requestId}`;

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
    };
  } catch {
    return null;
  }
}

function keysWithPrefix(prefix: string): string[] {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    return keys.sort();
  } catch {
    return [];
  }
}

export function writePendingCreate(
  spaceId: string,
  entry: PendingCreate,
): void {
  storageWrite(keyOf(spaceId, entry.create.requestId), JSON.stringify(entry));
}

export function removePendingCreate(spaceId: string, requestId: string): void {
  storageWrite(keyOf(spaceId, requestId), null);
}

export function listPendingCreates(spaceId: string): PendingCreate[] {
  const entries: PendingCreate[] = [];
  for (const key of keysWithPrefix(prefixOf(spaceId))) {
    const raw = storageRead(key);
    if (!raw) continue;
    const parsed = parseEntry(raw);
    if (parsed) entries.push(parsed);
    else storageWrite(key, null);
  }
  return entries;
}

export function purgePendingCreates(
  spaceId: string,
  botIds: readonly string[],
): void {
  if (!botIds.length) return;
  const dead = new Set(botIds);
  for (const key of keysWithPrefix(prefixOf(spaceId))) {
    const raw = storageRead(key);
    if (!raw) continue;
    const parsed = parseEntry(raw);
    if (!parsed || (parsed.created && dead.has(parsed.created.botId)))
      storageWrite(key, null);
  }
}
