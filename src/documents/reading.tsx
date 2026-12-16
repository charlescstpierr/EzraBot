import { useState } from "react";
import type { ProposalView } from "../../server/src/protocol";

const DECISIONS: Record<Exclude<ProposalView["state"], "stale">, string> = {
  open: "En attente de votre décision",
  approved: "Publication approuvée",
  rejected: "Publication refusée. Rien n’a été publié",
};
const STALE: Record<NonNullable<ProposalView["staleReason"]>, string> = {
  edited: "Proposition annulée : le document a été modifié",
  restored: "Proposition annulée : une ancienne version a été restaurée",
  replaced: "Proposition remplacée par une plus récente",
};
export function resolution(proposal: ProposalView): string {
  if (proposal.state !== "stale") return DECISIONS[proposal.state];
  return proposal.staleReason
    ? STALE[proposal.staleReason]
    : "Proposition périmée";
}

/** The line under a closed proposal. A rejection already says that nothing was published. */
const AFTER: Record<Exclude<ProposalView["state"], "open">, string> = {
  approved: " · publiée dans le Carnet.",
  rejected: "",
  stale: " · rien n’a été publié.",
};

/**
 * The publication proposal on screen, and the open one it does not show yet. Once read, a proposal stays on screen
 * whatever happens to it, so a newer one never takes its place unseen. `readOpen` shows the open proposal, or the next
 * one to open when none is open yet: the person asked for it.
 */
export function useReading(proposals: readonly ProposalView[]) {
  const open = proposals.find((proposal) => proposal.state === "open");
  const [readingId, setReadingId] = useState(open?.id ?? null);
  const [follow, setFollow] = useState(false);
  if (follow && open) {
    setFollow(false);
    setReadingId(open.id);
  }
  const reading = proposals.find(({ id }) => id === readingId);
  return {
    open,
    reading,
    next: open === reading ? undefined : open,
    readOpen: () => {
      if (open) setReadingId(open.id);
      else setFollow(true);
    },
  };
}

/** A closed proposal, a newer one waiting, or both: nothing to approve here, and a way to the newer one. */
export function Closed({
  proposal,
  next,
  onRead,
}: {
  proposal: ProposalView | undefined;
  next: ProposalView | undefined;
  onRead: () => void;
}) {
  if (!proposal && !next) return null;
  return (
    <div
      className="ez-doc-approval"
      data-proposal-id={proposal?.id}
      data-state={proposal?.state}
    >
      {proposal && proposal.state !== "open" ? (
        <>
          <strong role="status">{resolution(proposal)}</strong>
          <small>
            Version {proposal.versionN}
            {AFTER[proposal.state]}
          </small>
        </>
      ) : (
        <strong role="status">Une proposition de publication attend</strong>
      )}
      {next && (
        <div className="ez-doc-actions">
          <button type="button" className="ez-doc-btn" onClick={onRead}>
            {proposal ? "Lire la nouvelle proposition" : "Lire la proposition"}{" "}
            · version {next.versionN}
          </button>
        </div>
      )}
    </div>
  );
}
