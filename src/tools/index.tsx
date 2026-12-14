import { Check, RefreshCw, ShieldCheck, X } from "lucide-react";
import type { MessageView } from "../../server/src/protocol";
import type {
  ExecutionView,
  StaleReason,
  ToolProposalView,
} from "../../server/src/tools-protocol";
import { uid } from "../api";
import { SourceLine } from "../documents/source";
import { ConnectionCard } from "./connection";
import type { Port } from "../port";
import { useToolCommand } from "./command";
import "./style.css";

const STALE_LABELS: Record<StaleReason, string> = {
  turn_failed: "le tour du Bot n’a pas abouti",
  grant_changed: "le droit a été retiré ou remplacé",
  account_inactive: "le compte n’est plus actif",
  schema_changed: "le service a changé cet outil depuis la proposition",
  source_changed: "le document source a changé depuis votre demande",
};

const MEMORY_CHANGED =
  "une source de la mémoire de cette conversation a été corrigée, exclue ou oubliée depuis votre demande";

function staleLabel(proposal: ToolProposalView): string {
  if (!proposal.staleReason) return "elle n’est plus valable";
  return proposal.staleReason === "source_changed" &&
    proposal.source?.state !== "changed"
    ? MEMORY_CHANGED
    : STALE_LABELS[proposal.staleReason];
}

const VOID_LABELS: Record<string, string> = {
  grant_changed: "le droit a été retiré ou remplacé",
  account_inactive: "le compte n’est plus actif",
  provider_unavailable: "le fournisseur ne répondait pas",
  bot_deleted: "le Bot a été supprimé",
  work_changed: "le travail a changé",
  source_changed: "le document source a changé depuis votre demande",
  memory_changed: MEMORY_CHANGED,
  session: "la session du fournisseur n’a pas pu s’ouvrir",
  tool_absent: "le service ne propose plus cet outil",
  version_missing: "le service n’annonce plus de version",
  schema_changed: "le service a changé cet outil depuis l’approbation",
};

function outcomeText(proposal: ToolProposalView): string {
  if (proposal.state === "open")
    return "En attente de votre décision. Rien n’est envoyé sans elle.";
  if (proposal.state === "refused") return "Refusée. Rien n’a été envoyé.";
  if (proposal.state === "stale")
    return `Périmée : ${staleLabel(proposal)}. Rien n’a été envoyé.`;
  const execution = proposal.execution;
  switch (execution?.state) {
    case "approved":
      return "Approuvée. Envoi en préparation…";
    case "dispatching":
      return "Approuvée. Envoi en cours…";
    case "completed":
      return "Le service confirme l’exécution.";
    case "failed":
      return "Le service signale un échec.";
    case "blocked":
      return execution.category === "input_required"
        ? "Bloquée : le service demande une saisie supplémentaire. Rien n’a été renvoyé."
        : "Bloquée par le service.";
    case "unknown":
      return "Résultat inconnu : le service n’a pas confirmé. L’action a peut-être eu lieu. EzraBot ne la renvoie pas.";
    case "voided":
      return `Annulée avant l’envoi : ${VOID_LABELS[execution.category ?? ""] ?? "une vérification a échoué"}. Rien n’a été envoyé.`;
    default:
      return "Approuvée.";
  }
}

const ACTION_TITLES: Record<
  ToolProposalView["state"] | ExecutionView["state"],
  string
> = {
  open: "Action proposée",
  refused: "Action refusée",
  stale: "Action périmée",
  approved: "Action approuvée",
  dispatching: "Action en cours",
  completed: "Action terminée",
  failed: "Action en échec",
  blocked: "Action bloquée",
  unknown: "Action au résultat inconnu",
  voided: "Action annulée",
};

function ToolCard({
  port,
  proposal,
}: {
  port: Port;
  proposal: ToolProposalView;
}) {
  const action = useToolCommand(port);
  const execution = proposal.execution;
  const state = execution?.state ?? proposal.state;
  const title = ACTION_TITLES[state];
  const open = proposal.state === "open";
  const details = (
    <>
      <dl>
        <div>
          <dt>Action</dt>
          <dd>
            {proposal.toolSlug} · version {proposal.version}
          </dd>
        </div>
      </dl>
      <p className="ez-tools-arguments-title">Contenu exact</p>
      <pre className="ez-tools-arguments">
        {JSON.stringify(proposal.arguments, null, 2)}
      </pre>
      {execution?.logId && (
        <small>Journal du service : {execution.logId}</small>
      )}
      {execution?.summary && (
        <details>
          <summary>Résultat reçu du service (donnée externe)</summary>
          <pre className="ez-tools-arguments">{execution.summary}</pre>
        </details>
      )}
    </>
  );
  return (
    <section
      className="ez-tools-card ez-tools-action"
      aria-label={`${title} ${proposal.toolSlug}`}
      data-state={state}
    >
      <span className="card-label">
        <ShieldCheck size={14} /> {title}
        {open && " · Votre confirmation est requise"}
      </span>
      <dl>
        <div>
          <dt>Service</dt>
          <dd>{proposal.toolkit}</dd>
        </div>
        <div>
          <dt>Compte</dt>
          <dd>{proposal.accountAlias}</dd>
        </div>
        {proposal.source && (
          <div>
            <dt>Source</dt>
            <dd>
              <SourceLine port={port} source={proposal.source} />
            </dd>
          </div>
        )}
      </dl>
      {open && details}
      <p role="status" className="ez-tools-outcome">
        {outcomeText(proposal)}
      </p>
      {open && (
        <div className="actions">
          <button
            type="button"
            className="black"
            disabled={action.locked}
            onClick={() =>
              void action.send({
                type: "tools.approve",
                requestId: uid(),
                proposalId: proposal.id,
                fingerprint: proposal.fingerprint,
              })
            }
          >
            Approuver cette action exacte
            <Check size={16} />
          </button>
          <button
            type="button"
            className="outline"
            disabled={action.locked}
            onClick={() =>
              void action.send({
                type: "tools.refuse",
                requestId: uid(),
                proposalId: proposal.id,
              })
            }
          >
            Refuser
            <X size={15} />
          </button>
        </div>
      )}
      {!open && (
        <details>
          <summary>{execution ? "Voir le reçu" : "Détails"}</summary>
          {details}
        </details>
      )}
      {(execution?.report === "queued" || execution?.report === "running") && (
        <small>Le Bot prépare son compte rendu…</small>
      )}
      {execution?.report === "failed" && (
        <div className="notice">
          <p>
            Le compte rendu du Bot a échoué. Le relancer ne renvoie pas
            l’action.
          </p>
          <button
            type="button"
            className="outline"
            disabled={action.locked}
            onClick={() =>
              void action.send({
                type: "tools.report.retry",
                requestId: uid(),
                executionId: execution.id,
              })
            }
          >
            Relancer le compte rendu
            <RefreshCw size={15} />
          </button>
        </div>
      )}
      {action.feedback}
    </section>
  );
}

export function ToolCards({
  port,
  message,
}: {
  port: Port;
  message: MessageView;
}) {
  // A read that ran in a turn ended without a reply is shown on the request it answered.
  const proposals = port.view.tools.proposals.filter(
    (proposal) => proposal.messageId === message.id,
  );
  if (message.role !== "assistant") {
    const source = port.view.tools.sources.find(
      (candidate) => candidate.messageId === message.id,
    );
    return (
      <>
        {source && (
          <p className="ez-source-note">
            Version source : <SourceLine port={port} source={source} />
          </p>
        )}
        {proposals.map((proposal) => (
          <ToolCard key={proposal.id} port={port} proposal={proposal} />
        ))}
      </>
    );
  }
  return (
    <>
      {proposals.map((proposal) => (
        <ToolCard key={proposal.id} port={port} proposal={proposal} />
      ))}
      {port.view.tools.connections
        .filter((connection) => connection.messageId === message.id)
        .map((connection) => (
          <ConnectionCard
            key={connection.id}
            port={port}
            connection={connection}
          />
        ))}
    </>
  );
}
