import { useMemo, useSyncExternalStore } from "react";
import type { Command } from "../../server/src/protocol";
import type { MemoryCommand } from "../../server/src/memory-protocol";
import type { PcView } from "../../server/src/tools-protocol";
import type { Sendable } from "../chat/pending";
import { uid } from "../api";
import type { Port } from "../port";
import { preferenceIn } from "./preference";

/** Where the preference goes, as it was when the person sent the request. It never changes afterwards. */
type Target = { kind: "local" } | { kind: "honcho"; label: string };
/** The item a confirmation replaces, with the version shown to the person. */
type Replacement =
  | { kind: "local"; id: string; previous: string; baseUpdatedAt: string }
  | { kind: "honcho"; id: string; previous: string; baseRevision: number };
/**
 * `sending` and `unknown` keep the frozen command: a retry sends the same requestId, so the server replays its first
 * answer and nothing is written twice. `void`: the memory moved and the proposal can no longer be confirmed.
 */
type Phase =
  "open" | "sending" | "unknown" | "saved" | "declined" | "void";
export type Proposal = {
  messageId: string;
  botId: string;
  threadId: string;
  target: Target;
  text: string;
  replace: Replacement | null;
  phase: Phase;
  note: string;
  command: Command | MemoryCommand | null;
};

/**
 * The proposals of this page, by request message id. They live as long as the page: a remount of the thread finds them
 * again, a reload forgets them. The server never stores a proposal, only what the person confirms.
 */
const proposals = new Map<string, Proposal>();
const listeners = new Set<() => void>();
let version = 0;
function save(proposal: Proposal) {
  proposals.set(proposal.messageId, proposal);
  version++;
  for (const listener of listeners) listener();
}
function put(messageId: string, change: Partial<Proposal>) {
  const current = proposals.get(messageId);
  if (current) save({ ...current, ...change });
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const proposalOf = (messageId: string): Proposal | undefined =>
  proposals.get(messageId);
export function useProposal(messageId: string): Proposal | undefined {
  return useSyncExternalStore(subscribe, () => proposalOf(messageId));
}
/** The request ids of one character's thread that show a proposal. */
export function useProposalIds(
  botId: string,
  threadId: string,
): ReadonlySet<string> {
  const seen = useSyncExternalStore(subscribe, () => version);
  return useMemo(() => {
    const ids = new Set<string>();
    for (const p of proposals.values())
      if (p.botId === botId && p.threadId === threadId) ids.add(p.messageId);
    return ids;
  }, [seen, botId, threadId]);
}

/** The memory a new preference of this character can go to now, or null when its Honcho memory is suspended. */
function targetOf(view: PcView, botId: string): Target | null {
  const bot = view.bots.find((b) => b.id === botId);
  if (!bot) return null;
  if (!bot.memoryScope) return { kind: "local" };
  const { state, label } = bot.memoryScope;
  return state === "preparing" || state === "active"
    ? { kind: "honcho", label }
    : null;
}

/**
 * A request the person just sent from this page was accepted. If it states a lasting preference about replies, the
 * thread proposes to keep it for this character. A request with mentions, files or a document source proposes nothing:
 * it is about a piece of work, or about other Bots.
 */
export function proposeFrom(
  view: PcView,
  sent: { messageId: string; threadId: string; command: Sendable },
) {
  const { command } = sent;
  if (
    proposals.has(sent.messageId) ||
    command.mentions?.length ||
    command.attachments.length ||
    command.files?.length ||
    (command.type === "message.send" && command.source)
  )
    return;
  const text = preferenceIn(command.text);
  const target = targetOf(view, command.botId);
  if (!text || !target) return;
  save({
    messageId: sent.messageId,
    botId: command.botId,
    threadId: sent.threadId,
    target,
    text,
    replace: null,
    phase: "open",
    note: "",
    command: null,
  });
}

export function edit(messageId: string, text: string) {
  if (idle(messageId)) put(messageId, { text, note: "" });
}
export function choose(messageId: string, replace: Replacement | null) {
  if (idle(messageId)) put(messageId, { replace, note: "" });
}
export function decline(messageId: string) {
  if (idle(messageId)) put(messageId, { phase: "declined", note: "" });
}
const idle = (messageId: string) => proposals.get(messageId)?.phase === "open";

/** The items of this character that a confirmation can replace, read in the given view. */
export function replaceable(view: PcView, proposal: Proposal): Replacement[] {
  if (proposal.target.kind === "local")
    return (view.bots.find((b) => b.id === proposal.botId)?.memories ?? []).map(
      (m) => ({
        kind: "local",
        id: m.id,
        previous: m.text,
        baseUpdatedAt: m.updatedAt,
      }),
    );
  return (
    view.memory.scopes.find((s) => s.botId === proposal.botId)?.declarations ??
    []
  ).map((d) => ({
    kind: "honcho",
    id: d.declarationId,
    previous: d.text,
    baseRevision: d.revision,
  }));
}

function build(p: Proposal): Command | MemoryCommand {
  const base = { requestId: uid(), botId: p.botId, text: p.text.trim() };
  if (p.target.kind === "local")
    return p.replace?.kind === "local"
      ? {
          ...base,
          type: "memory.update",
          memoryId: p.replace.id,
          baseUpdatedAt: p.replace.baseUpdatedAt,
        }
      : { ...base, type: "memory.create" };
  const source = { sourceMessageId: p.messageId };
  return p.replace?.kind === "honcho"
    ? {
        ...base,
        ...source,
        type: "memory.correct",
        declarationId: p.replace.id,
        baseRevision: p.replace.baseRevision,
      }
    : { ...base, ...source, type: "memory.declare" };
}

const isMemory = (command: Command | MemoryCommand): command is MemoryCommand =>
  command.type === "memory.declare" || command.type === "memory.correct";

/**
 * Writes the confirmed preference once. A second click, or a click on a remounted card, finds the proposal busy and does
 * nothing. A target that moved since the request (a forget, a new empty workspace, a switch to Honcho) writes nothing and
 * never falls back to another memory.
 */
export async function confirm(port: Port, messageId: string) {
  const p = proposals.get(messageId);
  if (!p || (p.phase !== "open" && p.phase !== "unknown")) return;
  if (p.phase === "open") {
    const moved = movedFrom(port.view, p);
    if (moved) return put(messageId, { phase: "void", note: moved });
  }
  const command = p.command ?? build(p);
  put(messageId, { phase: "sending", command, note: "" });
  const outcome = isMemory(command)
    ? await port.run.memory(command)
    : await port.run.app(command);
  if (outcome.kind === "accepted") return put(messageId, { phase: "saved" });
  if (outcome.kind === "unknown")
    return put(messageId, { phase: "unknown", note: outcome.message });
  // Refused or rejected: nothing was written. A new confirmation is a new command.
  const view = outcome.kind === "refused" ? outcome.view : port.view;
  const moved = movedFrom(view, p);
  if (moved)
    return put(messageId, { phase: "void", note: moved, command: null });
  const replace =
    p.replace &&
    (replaceable(view, p).find((r) => r.id === p.replace?.id) ?? null);
  put(messageId, {
    phase: "open",
    note: outcome.message,
    command: null,
    replace,
  });
}

/** Why this proposal can no longer be written where it was meant to go, or an empty string. */
function movedFrom(view: PcView, p: Proposal): string {
  const now = targetOf(view, p.botId);
  const name = view.bots.find((b) => b.id === p.botId)?.name ?? "ce Bot";
  if (!now)
    return `La mémoire de ${name} a changé depuis ce message. Rien n’a été retenu.`;
  if (p.target.kind === "local")
    return now.kind === "local"
      ? ""
      : `${name} utilise maintenant la mémoire Honcho. Rien n’a été retenu dans ses souvenirs locaux.`;
  const scope = view.memory.scopes.find((s) => s.botId === p.botId);
  return now.kind === "honcho" &&
    scope?.authorizedMessageIds.includes(p.messageId)
    ? ""
    : `Ce message ne fait plus partie de la mémoire Honcho de ${name} : il a été exclu ou oublié, ou la mémoire a changé d’espace. Rien n’a été retenu.`;
}
