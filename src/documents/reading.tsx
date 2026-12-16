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

/**
 * The publication proposal on screen. It stays on screen when the server withdraws it, so a newer proposal never takes
 * its place unseen. `readOpen` moves to the open proposal, or to the next one when none is open yet.
 */
export function useReading(proposals: readonly ProposalView[]) {
  const open = proposals.find((proposal) => proposal.state === "open");
  const [readingId, setReadingId] = useState(open?.id ?? null);
  const latched = proposals.find(({ id }) => id === readingId);
  const reading = latched?.state === "stale" ? latched : open;
  if (reading && reading.id !== readingId) setReadingId(reading.id);
  return { open, reading, readOpen: () => setReadingId(open?.id ?? null) };
}

/** A withdrawn proposal: nothing to approve, and a way to the newer one. */
export function Withdrawn({
  proposal,
  next,
  onRead,
}: {
  proposal: ProposalView;
  next: ProposalView | undefined;
  onRead: () => void;
}) {
  return (
    <div className="ez-doc-approval" data-proposal-id={proposal.id}>
      <strong role="status">{resolution(proposal)}</strong>
      <small>Version {proposal.versionN} · rien n’a été publié.</small>
      {next && (
        <div className="ez-doc-actions">
          <button type="button" className="ez-doc-btn" onClick={onRead}>
            Lire la nouvelle proposition · version {next.versionN}
          </button>
        </div>
      )}
    </div>
  );
}
