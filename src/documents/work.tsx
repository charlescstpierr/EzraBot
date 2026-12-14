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
}: {
  port: Port;
  work: WorkView;
  blocked?: string | null;
}) {
  return (
    <CommandButton
      run={port.run}
      disabled={blocked !== null}
      title={blocked ?? undefined}
      make={() => ({ type: "work.accept", requestId: uid(), workId: work.id })}
    >
      Valider le document
    </CommandButton>
  );
}

/**
 * A plain message still answering in the bot's bubble. A read a rule ran inside this same turn keeps it there:
 * its report is still `none` because the reply of the turn will be that report. A report turn is not an answer.
 */
export function answeringInChat(
  work: WorkView,
  proposals: readonly ToolProposalView[],
): boolean {
  if (work.state !== "pending" && work.state !== "running") return false;
  if (work.taskId !== null || work.versions.length > 0) return false;
  const fact = work.lastFact;
  return (
    fact.kind === "none" ||
    (fact.kind === "execution" &&
      proposals.some(
        (proposal) =>
          proposal.execution?.id === fact.id &&
          proposal.execution.report === "none",
      ))
  );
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

/** A short, single-line quote of the request a history entry points to. */
function excerpt(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 48 ? `${line.slice(0, 47)}…` : line;
}

/** The earlier exchanges the last call carried, each named by its kind, its rank and its request. */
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

/**
 * What the last call left: its attempt, its confirmed fact and the exchanges it carried.
 * `folded` is the chat card: the facts the card already shows are left out, and the rest opens on demand.
 */
export function WorkContinuity({
  port,
  work,
  folded = false,
}: {
  port: Port;
  work: WorkView;
  folded?: boolean;
}) {
  const fact = work.lastFact;
  const receipt = port.view.tools.proposals.find(
    (proposal) =>
      proposal.workId === work.id &&
      proposal.execution?.id === (fact.kind === "execution" ? fact.id : null),
  );
  const shownFact =
    !folded || (fact.kind !== "none" && fact.kind !== "version");
  const facts = (
    <>
      {work.attempt && (
        <p>
          Dernière tentative {work.attempt.n} · {statuses[work.state]}. Même
          travail dans ce fil.
        </p>
      )}
      {shownFact && (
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
      {!folded && fact.kind === "version" && (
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
  if (!folded)
    return (
      <div className="ez-doc-continuity" data-continuity-work={work.id}>
        {!work.attempt && <p>Aucun appel lancé · {statuses[work.state]}.</p>}
        {facts}
      </div>
    );
  if (!work.attempt && !shownFact) return null;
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
