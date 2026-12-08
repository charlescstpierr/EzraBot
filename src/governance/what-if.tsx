import { useState } from "react";
import { FlaskConical } from "lucide-react";
import type {
  LiveCheck,
  RuleCreate,
  WhatIf,
} from "../../server/src/approval-policy";
import type { ToolProposalView } from "../../server/src/tools-protocol";
import { simulateToolRule } from "../api";
import type { Port } from "../port";

const DECISIONS: Record<WhatIf["decision"], string> = {
  auto_approve: "Approuvée par règle",
  require_pc_approval: "Attend le PC",
};
const LIVE_CHECKS: Record<LiveCheck, string> = {
  account_active: "compte actif",
  tool_listed: "outil toujours proposé",
  version_and_schema: "même version et même schéma",
  live_class: "toujours une lecture",
};

type Line = { label: string; outcome: WhatIf | string };

/**
 * The current decision, then the next equivalent proposal under each rule the person could create from this one,
 * pinned to its account, version and schema. A guest answers in a thread of another character: no thread rule names that pair.
 */
async function simulate(proposal: ToolProposalView): Promise<Line[]> {
  const ask = (
    mode: WhatIf["mode"],
    draftRule?: RuleCreate,
  ): Promise<WhatIf | string> =>
    simulateToolRule({
      proposalId: proposal.id,
      fingerprint: proposal.fingerprint,
      mode,
      ...(draftRule ? { draftRule } : {}),
    }).catch((error: unknown) =>
      error instanceof Error ? error.message : "Simulation impossible.",
    );
  const pin = {
    toolkit: proposal.toolkit,
    toolSlug: proposal.toolSlug,
    accountId: proposal.accountId,
    toolVersion: proposal.version,
    schemaSha256: proposal.schemaSha256,
  };
  const [now, inThread, forever] = await Promise.all([
    ask("as-is"),
    proposal.botId === proposal.threadBotId
      ? ask("next-equivalent", {
          scope: "thread",
          ...pin,
          botId: proposal.botId,
          threadId: proposal.threadId,
        })
      : "Ce fil appartient à un autre personnage : aucune règle de fil ne peut le couvrir.",
    ask("next-equivalent", { scope: "always", ...pin }),
  ]);
  return [
    { label: "Maintenant", outcome: now },
    { label: "Prochaine, avec une règle « Ce fil »", outcome: inThread },
    {
      label: "Prochaine, avec une règle « Toujours (épinglé) »",
      outcome: forever,
    },
  ];
}

function Outcome({ outcome }: { outcome: WhatIf | string }) {
  if (typeof outcome === "string")
    return <span className="ez-gov-reason">{outcome}</span>;
  return (
    <span>
      <span
        className={`badge ${outcome.decision === "auto_approve" ? "running" : ""}`}
      >
        {DECISIONS[outcome.decision]}
      </span>{" "}
      <span className="ez-gov-reason">{outcome.reason}</span>
      {outcome.pendingLiveChecks.length > 0 && (
        <span className="ez-gov-hint">
          {" "}
          Revérifié au départ :{" "}
          {outcome.pendingLiveChecks
            .map((check) => LIVE_CHECKS[check])
            .join(", ")}
          .
        </span>
      )}
    </span>
  );
}

/** Open proposals, each with a dry run of the policy. Nothing here creates a rule or sends an action. */
export function WhatIfPanel({ port }: { port: Port }) {
  const [results, setResults] = useState<Record<string, Line[]>>({});
  const [busy, setBusy] = useState("");
  const open = port.view.tools.proposals.filter((p) => p.state === "open");
  const botName = (id: string) =>
    port.view.bots.find((b) => b.id === id)?.name ?? "Personnage supprimé";
  return (
    <section aria-label="Simulation des règles">
      <h2>Simuler une règle</h2>
      <p className="ez-gov-lead">
        La simulation lit la politique sans rien changer : aucune règle, aucune
        ligne d’audit, aucun budget, aucun appel au fournisseur. Une règle ne
        couvre jamais une action déjà en attente.
      </p>
      {!open.length ? (
        <p className="ez-gov-empty">Aucune proposition en attente.</p>
      ) : (
        <ul className="ez-gov-whatif">
          {open.map((proposal) => (
            <li key={proposal.id}>
              <div>
                <code>{proposal.toolSlug}</code> · {botName(proposal.botId)} ·{" "}
                {proposal.accountAlias} · version {proposal.version}
              </div>
              <button
                className="outline"
                disabled={busy === proposal.id}
                aria-label={`Simuler (what-if) ${proposal.toolSlug} pour ${botName(proposal.botId)}`}
                onClick={() => {
                  setBusy(proposal.id);
                  void simulate(proposal)
                    .then((lines) =>
                      setResults((previous) => ({
                        ...previous,
                        [proposal.id]: lines,
                      })),
                    )
                    .finally(() => setBusy(""));
                }}
              >
                Simuler (what-if)
                <FlaskConical size={14} />
              </button>
              {results[proposal.id] && (
                <dl aria-label={`Simulation de ${proposal.toolSlug}`}>
                  {results[proposal.id]?.map((line) => (
                    <div key={line.label}>
                      <dt>{line.label}</dt>
                      <dd>
                        <Outcome outcome={line.outcome} />
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
