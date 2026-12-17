import type { RunStage, WorkView } from "../../server/src/protocol";
import type { ToolProposalView } from "../../server/src/tools-protocol";
import { statuses, uid } from "../api";
import type { Port } from "../port";
import { CommandButton } from "./command";

const STAGES: Record<RunStage, string> = {
  starting: "Démarrage de l’appel…",
  thinking: "Réflexion…",
  writing: "Rédaction…",
};

export function AcceptButton({
  port,
  work,
  blocked = null,
  primary = false,
}: {
  port: Port;
  work: WorkView;
  blocked?: string | null;
  primary?: boolean;
}) {
  return (
    <CommandButton
      run={port.run}
      primary={primary}
      disabled={blocked !== null}
      title={blocked ?? undefined}
      make={() => ({ type: "work.accept", requestId: uid(), workId: work.id })}
    >
      Valider le document
    </CommandButton>
  );
}

export function answeringInChat(
  work: WorkView,
  proposals: readonly ToolProposalView[],
): boolean {
  if (work.state !== "pending" && work.state !== "running") return false;
  if (work.taskId !== null || work.versions.length > 0) return false;
  const fact = work.lastFact;
  if (fact.kind !== "execution") return fact.kind === "none";
  const inlineRead = proposals.some(
    ({ execution }) => execution?.id === fact.id && execution.report === "none",
  );
  return inlineRead;
}

export function NonTaskWorkControls({
  port,
  work,
}: {
  port: Port;
  work: WorkView;
}) {
  if (work.state === "pending" || work.state === "running")
    return (
      <CommandButton
        run={port.run}
        make={() => ({
          type: "work.cancel",
          requestId: uid(),
          workId: work.id,
        })}
      >
        {work.state === "running" ? "Arrêter" : "Annuler"}
      </CommandButton>
    );
  if (work.next.kind !== "retry")
    return work.next.kind === "new_request" ||
      (work.next.kind === "none" &&
        work.state !== "review" &&
        work.state !== "done") ? (
      <p className="ez-doc-muted">{work.next.reason}</p>
    ) : null;
  return (
    <CommandButton
      run={port.run}
      make={() => ({ type: "work.retry", requestId: uid(), workId: work.id })}
    >
      Relancer
    </CommandButton>
  );
}

export function workNote(work: WorkView, busyElsewhere: boolean): string {
  switch (work.state) {
    case "pending":
      return busyElsewhere
        ? "En attente : un autre travail passe avant."
        : "En attente.";
    case "running":
      return STAGES[work.attempt?.stage ?? "starting"];
    case "failed":
      return work.attempt?.error ?? "L’appel a échoué.";
    case "cancelled":
      return "Arrêté à votre demande.";
    case "review":
      return "Le document est prêt. Relisez-le, modifiez-le ou validez-le.";
    case "done":
      return "Document validé.";
  }
}

function excerpt(text: string): string {
  const line = Array.from(text.replace(/\s+/g, " ").trim());
  return line.length > 48 ? `${line.slice(0, 47).join("")}…` : line.join("");
}

function HistoryLinks({ port, work }: { port: Port; work: WorkView }) {
  const plan = work.attempt?.plan;
  if (!plan || !("history" in plan)) return null;
  const seen = { recent: 0, older: 0 };
  const asked = plan.history.entries.flatMap(({ kind, requestMessageId }) =>
    requestMessageId === null
      ? []
      : [{ kind, messageId: requestMessageId, rank: ++seen[kind] }],
  );
  if (asked.length === 0) return null;
  return (
    <ul className="ez-doc-history">
      {asked.map(({ kind, messageId, rank }) => {
        const text = port.view.messages.find((m) => m.id === messageId)?.text;
        return (
          <li key={messageId}>
            <button
              type="button"
              className="ez-doc-link"
              onClick={() =>
                port.go({ page: "chat", botId: work.threadBotId, messageId })
              }
            >
              Ouvrir{" "}
              {kind === "recent"
                ? "l’échange récent"
                : "la source de l’extrait"}{" "}
              {rank}
              {text ? ` : « ${excerpt(text)} »` : ""}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function WorkContinuity({
  port,
  work,
  inChatCard = false,
}: {
  port: Port;
  work: WorkView;
  inChatCard?: boolean;
}) {
  const fact = work.lastFact;
  const receipt =
    fact.kind === "execution" &&
    port.view.tools.proposals.find(
      (proposal) =>
        proposal.workId === work.id && proposal.execution?.id === fact.id,
    );
  const showResult =
    !inChatCard || (fact.kind !== "none" && fact.kind !== "version");
  if (inChatCard && !work.attempt && !showResult) return null;
  const facts = (
    <>
      {work.attempt && (
        <p>
          Dernière tentative {work.attempt.n}
          {!inChatCard &&
            ` · ${statuses[work.state]}. Même travail dans ce fil.`}
        </p>
      )}
      {showResult && (
        <p>
          {fact.kind === "none"
            ? "Aucun résultat confirmé."
            : fact.kind === "execution"
              ? fact.state === "unknown"
                ? "Résultat inconnu. Action non renvoyée."
                : `Action enregistrée · ${fact.state}`
              : fact.kind === "version"
                ? `Version ${fact.n} enregistrée.`
                : "Réponse enregistrée."}
        </p>
      )}
      {!inChatCard && fact.kind === "version" && (
        <button
          type="button"
          className="ez-doc-btn"
          onClick={() =>
            port.go({ page: "document", workId: work.id, versionId: fact.id })
          }
        >
          Ouvrir la preuve
        </button>
      )}
      {fact.kind === "reply" && (
        <button
          type="button"
          className="ez-doc-btn"
          onClick={() =>
            port.go({
              page: "chat",
              botId: work.threadBotId,
              messageId: fact.id,
            })
          }
        >
          Ouvrir la réponse
        </button>
      )}
      {fact.kind === "execution" && receipt && (
        <button
          type="button"
          className="ez-doc-btn"
          onClick={() =>
            port.go({
              page: "chat",
              botId: work.threadBotId,
              messageId: receipt.messageId,
            })
          }
        >
          Voir le reçu
        </button>
      )}
      {work.next.kind === "new_request" && (
        <p>Le compte rendu se gère dans la carte de l’action.</p>
      )}
      <HistoryLinks port={port} work={work} />
      {work.state === "running" && (
        <p>Le texte reçu en cours de rédaction ne confirme aucun résultat.</p>
      )}
    </>
  );
  if (!inChatCard)
    return (
      <div className="ez-doc-continuity" data-continuity-work={work.id}>
        {!work.attempt && <p>Aucun appel lancé · {statuses[work.state]}.</p>}
        {facts}
      </div>
    );
  return (
    <details
      className="ez-doc-details ez-doc-continuity"
      data-continuity-work={work.id}
    >
      <summary>Détails et historique</summary>
      {facts}
    </details>
  );
}
