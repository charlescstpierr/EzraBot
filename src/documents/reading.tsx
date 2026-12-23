import { useState } from "react";
import {
  CARNET_DESTINATION,
  type Command,
  type CommandResult,
  type ProposalView,
} from "../../server/src/protocol";
import { uid } from "../api";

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
 * Follow the exact id acknowledged by the server, even if another proposal arrived in the meantime.
 * Only the last preparation may move the reading, unless the person opened a proposal since.
 */
export function useReading(proposals: readonly ProposalView[]) {
  const open = proposals.find((proposal) => proposal.state === "open");
  const [{ readingId }, setReading] = useState<{
    readingId: string | null;
    awaitedRequestId: string | null;
  }>({ readingId: open?.id ?? null, awaitedRequestId: null });
  const reading = proposals.find(({ id }) => id === readingId);
  return {
    open,
    reading,
    next: open === reading ? undefined : open,
    readOpen: () =>
      open && setReading({ readingId: open.id, awaitedRequestId: null }),
    prepare: (workId: string, versionId: string): Command => {
      const requestId = uid();
      setReading((seen) => ({ ...seen, awaitedRequestId: requestId }));
      return {
        type: "publication.propose",
        requestId,
        workId,
        versionId,
        destination: CARNET_DESTINATION,
      };
    },
    readPrepared: (
      { result }: { result: CommandResult },
      { requestId }: Command,
    ) => {
      if (result.kind !== "proposal") return;
      const { proposalId } = result;
      setReading((seen) =>
        seen.awaitedRequestId === requestId
          ? { readingId: proposalId, awaitedRequestId: null }
          : seen,
      );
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
