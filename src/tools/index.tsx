import {
  Check,
  ChevronRight,
  Mail,
  RefreshCw,
  Send,
  Wrench,
  type LucideIcon,
} from "lucide-react";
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

const upperFirst = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

/** The full outcome. A warning reads under its line, so it does not repeat the line’s words. */
function outcomeText(proposal: ToolProposalView): string {
  if (proposal.state === "open")
    return "En attente de votre décision. Rien n’est envoyé sans elle.";
  if (proposal.state === "refused") return "Refusée. Rien n’a été envoyé.";
  if (proposal.state === "stale")
    return `${upperFirst(staleLabel(proposal))}. Rien n’a été envoyé.`;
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
        ? "Le service demande une saisie supplémentaire. Rien n’a été renvoyé."
        : "Le service a bloqué l’action.";
    case "unknown":
      return "Le service n’a pas confirmé. L’action a peut-être eu lieu. EzraBot ne la renvoie pas.";
    case "voided":
      return `${upperFirst(VOID_LABELS[execution.category ?? ""] ?? "une vérification a échoué")}. Rien n’a été envoyé.`;
    default:
      return "Approuvée.";
  }
}

type ActionState = ToolProposalView["state"] | ExecutionView["state"];

const ACTION_TITLES: Record<ActionState, string> = {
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

/** The one line a decided action folds into. A warning keeps its full outcome visible under it. */
const DECIDED: Record<
  Exclude<ActionState, "open">,
  { line: string; warn: boolean }
> = {
  refused: { line: "Accès refusé", warn: false },
  approved: { line: "Autorisé, envoi en préparation…", warn: false },
  dispatching: { line: "Autorisé, envoi en cours…", warn: false },
  completed: { line: "Action terminée", warn: false },
  stale: { line: "Demande périmée", warn: true },
  failed: { line: "Action en échec", warn: true },
  blocked: { line: "Action bloquée", warn: true },
  unknown: { line: "Résultat inconnu", warn: true },
  voided: { line: "Annulée avant l’envoi", warn: true },
};

/** Plain words for the tools EzraBot knows. Any other tool keeps its exact name. */
const KNOWN_TOOLS: Partial<
  Record<
    string,
    { service: string; question: string; done: string; icon: LucideIcon }
  >
> = {
  GMAIL_FETCH_EMAILS: {
    service: "Gmail",
    question: "Je peux consulter tes courriels dans Gmail ?",
    done: "Courriels consultés",
    icon: Mail,
  },
  GMAIL_SEND_EMAIL: {
    service: "Gmail",
    question: "Je peux envoyer ce courriel depuis Gmail ?",
    done: "Courriel envoyé",
    icon: Send,
  },
};

/** Readable names for common parameters, in reading order. Any other parameter keeps its exact key and comes after them. */
const PARAMETER_LABELS: ReadonlyArray<readonly [key: string, label: string]> = [
  ["to", "À"],
  ["recipient_email", "À"],
  ["cc", "Cc"],
  ["bcc", "Cci"],
  ["subject", "Objet"],
  ["body", "Message"],
  ["query", "Recherche"],
  ["max_results", "Nombre maximal"],
];
const LABEL_OF = new Map(PARAMETER_LABELS);
const RANK_OF = new Map(PARAMETER_LABELS.map(([key], rank) => [key, rank]));
const rank = (key: string) => RANK_OF.get(key) ?? PARAMETER_LABELS.length;

/** A parameter value as plain text: strings and numbers as they are, a list one item per line, anything else as indented data. */
function plainValue(value: unknown): string {
  if (value === null || value === "" || (Array.isArray(value) && !value.length))
    return "(vide)";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === "string" && /\S/.test(item) && !item.includes("\n"),
    )
  )
    return value.join("\n");
  return JSON.stringify(value, null, 2);
}

/** Everything the person approves: account, source, each exact parameter and the pinned tool version. */
function ActionFacts({
  port,
  proposal,
  service,
}: {
  port: Port;
  proposal: ToolProposalView;
  service: string;
}) {
  const entries = Object.entries(proposal.arguments).sort(
    ([a], [b]) => rank(a) - rank(b),
  );
  return (
    <dl className="ez-tools-facts">
      <div>
        <dt>Compte</dt>
        <dd>
          {proposal.accountAlias} · {service}
        </dd>
      </div>
      {proposal.source && (
        <div>
          <dt>Source</dt>
          <dd>
            <SourceLine port={port} source={proposal.source} />
          </dd>
        </div>
      )}
      {entries.map(([key, value]) => (
        <div key={key}>
          <dt>{LABEL_OF.get(key) ?? key}</dt>
          <dd className="ez-tools-value">{plainValue(value)}</dd>
        </div>
      ))}
      {!entries.length && (
        <div>
          <dt>Contenu</dt>
          <dd>Aucun paramètre</dd>
        </div>
      )}
      <div>
        <dt>Outil</dt>
        <dd>
          {proposal.toolSlug} · version {proposal.version}
        </dd>
      </div>
    </dl>
  );
}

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
  const known = KNOWN_TOOLS[proposal.toolSlug];
  const service = known?.service ?? proposal.toolkit;
  const Icon = known?.icon ?? Wrench;
  const facts = (
    <ActionFacts port={port} proposal={proposal} service={service} />
  );
  const decided = state === "open" ? null : DECIDED[state];
  return (
    <section
      className="ez-tools-action"
      aria-label={`${ACTION_TITLES[state]} ${proposal.toolSlug}`}
      data-state={state}
    >
      {decided ? (
        <details className="ez-tools-receipt">
          <summary data-warn={decided.warn || undefined}>
            <Icon size={15} aria-hidden="true" />
            <span>
              {state === "completed" && known ? known.done : decided.line}
            </span>
            <ChevronRight
              className="ez-tools-chevron"
              size={13}
              aria-hidden="true"
            />
          </summary>
          <div className="ez-tools-receipt-body">
            {facts}
            {execution?.logId && (
              <small>Journal du service : {execution.logId}</small>
            )}
            {execution?.summary && (
              <details>
                <summary>Résultat reçu du service (donnée externe)</summary>
                <pre className="ez-tools-arguments">{execution.summary}</pre>
              </details>
            )}
          </div>
        </details>
      ) : (
        <>
          <p className="ez-tools-question">
            {known?.question ??
              `Je peux utiliser l’outil ${proposal.toolSlug} de ${proposal.toolkit} ?`}
          </p>
          {facts}
        </>
      )}
      <p
        role="status"
        className={
          decided?.warn ? "ez-tools-outcome" : "ez-tools-outcome ez-tools-sr"
        }
      >
        {outcomeText(proposal)}
      </p>
      {!decided && (
        <div className="ez-tools-choices">
          <button
            type="button"
            className="ez-tools-allow"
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
            Autoriser une fois
            <Check size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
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
          </button>
        </div>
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
