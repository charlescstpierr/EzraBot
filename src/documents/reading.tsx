import { useState } from "react";
import type { CommandResult, ProposalView } from "../../server/src/protocol";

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

/** Follow the exact id acknowledged by the server, even if another proposal arrived in the meantime. */
export function useReading(proposals: readonly ProposalView[]) {
  const open = proposals.find((proposal) => proposal.state === "open");
  const [readingId, setReadingId] = useState(open?.id ?? null);
  const reading = proposals.find(({ id }) => id === readingId);
  return {
    open,
    reading,
    next: open === reading ? undefined : open,
    readOpen: () => open && setReadingId(open.id),
    readPrepared: ({ result }: { result: CommandResult }) => {
      if (result.kind === "proposal") setReadingId(result.proposalId);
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
