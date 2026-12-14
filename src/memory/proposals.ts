import { useMemo, useSyncExternalStore } from "react";
import type { Command } from "../../server/src/protocol";
import type { MemoryCommand } from "../../server/src/memory-protocol";
import type { PcView } from "../../server/src/tools-protocol";
import type { Sendable } from "../chat/pending";
import type { Port } from "../port";
import { preferenceIn } from "./preference";

type Target = { kind: "local" } | { kind: "honcho"; label: string };
type Replacement =
  | { kind: "local"; id: string; previous: string; baseUpdatedAt: string }
  | { kind: "honcho"; id: string; previous: string; baseRevision: number };
type Write = Extract<
  Command | MemoryCommand,
  {
    type:
      "memory.create" | "memory.update" | "memory.declare" | "memory.correct";
  }
>;
type State =
  | { phase: "open" | "saved" | "declined" | "void"; command: null }
  | { phase: "sending" | "unknown"; command: Write };
export type Proposal = {
  messageId: string;
  botId: string;
  threadId: string;
  readonly target: Target;
  text: string;
  replace: Replacement | null;
  note: string;
} & State;

const proposals = new Map<string, Proposal>();
const listeners = new Set<() => void>();
let version = 0;
function save(proposal: Proposal) {
  if (!proposals.has(proposal.messageId)) version++;
  proposals.set(proposal.messageId, proposal);
  for (const listener of listeners) listener();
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

function targetOf(view: PcView, botId: string): Target | null {
  const bot = view.bots.find((b) => b.id === botId);
  if (!bot) return null;
  if (!bot.memoryScope) return { kind: "local" };
  const { state, label } = bot.memoryScope;
  return state === "preparing" || state === "active"
    ? { kind: "honcho", label }
    : null;
}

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
    (command.type === "message.send" && (command.document || command.source))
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
  const p = proposals.get(messageId);
  if (p?.phase === "open") save({ ...p, text, note: "" });
}
export function choose(messageId: string, replace: Replacement | null) {
  const p = proposals.get(messageId);
  if (p?.phase === "open") save({ ...p, replace, note: "" });
}
export function decline(messageId: string) {
  const p = proposals.get(messageId);
  if (p?.phase === "open") finish(p, "declined");
}
function finish(p: Proposal, phase: "declined" | "void" | "saved", note = "") {
  save({ ...p, phase, text: "", replace: null, command: null, note });
}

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

function build(p: Proposal): Write {
  const base = {
    requestId: `preference_${p.messageId}`,
    botId: p.botId,
    text: p.text.trim(),
  };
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

export async function confirm(port: Port, messageId: string) {
  const p = proposals.get(messageId);
  if (!p || (p.phase !== "open" && p.phase !== "unknown")) return;
  if (p.phase === "open") {
    const moved = movedFrom(port.view, p);
    if (moved) return finish(p, "void", moved);
  }
  const command = p.command ?? build(p);
  save({ ...p, phase: "sending", command, note: "" });
  const outcome =
    command.type === "memory.declare" || command.type === "memory.correct"
      ? await port.run.memory(command)
      : await port.run.app(command);
  if (outcome.kind === "accepted") return finish(p, "saved");
  if (outcome.kind === "unknown")
    return save({ ...p, phase: "unknown", command, note: outcome.message });
  if (outcome.kind === "refused" && outcome.code === "request_conflict")
    return finish(
      p,
      "void",
      "Cette correction a déjà été enregistrée avec un autre choix. Consultez la mémoire du personnage.",
    );
  const view = outcome.kind === "refused" ? outcome.view : port.view;
  const moved = movedFrom(view, p);
  if (moved) return finish(p, "void", moved);
  const replace =
    p.replace &&
    (replaceable(view, p).find((r) => r.id === p.replace?.id) ?? null);
  save({ ...p, phase: "open", note: outcome.message, command: null, replace });
}

function movedFrom(view: PcView, p: Proposal): string | null {
  const now = targetOf(view, p.botId);
  const name = view.bots.find((b) => b.id === p.botId)?.name ?? "ce Bot";
  if (!now)
    return `La mémoire de ${name} a changé depuis ce message. Rien n’a été retenu.`;
  if (p.target.kind === "local")
    return now.kind === "local"
      ? null
      : `${name} utilise maintenant la mémoire Honcho. Rien n’a été retenu dans ses souvenirs locaux.`;
  const scope = view.memory.scopes.find((s) => s.botId === p.botId);
  return now.kind === "honcho" &&
    scope?.authorizedMessageIds.includes(p.messageId)
    ? null
    : `Ce message ne fait plus partie de la mémoire Honcho de ${name} : il a été exclu ou oublié, ou la mémoire a changé d’espace. Rien n’a été retenu.`;
}
