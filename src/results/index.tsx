import { useState } from "react";
import type { WorkView } from "../../server/src/protocol";
import type { Port } from "../port";
import { CALL_STATE_LABELS } from "../documents/model";
import { FileText, Notebook, Sparkles, type LucideIcon } from "lucide-react";
import { Landscape } from "../ui/landscape";
import { ShortDate, WorkRow, type Tone } from "../ui/work-list";
import { activity, results, type ResultKind } from "./model";
import "./style.css";

const LOOK: Record<ResultKind, { icon: LucideIcon; tone: Tone }> = {
  version: { icon: FileText, tone: "neutral" },
  publication: { icon: Notebook, tone: "success" },
  "mission-review": { icon: Sparkles, tone: "warning" },
  "mission-accepted": { icon: Sparkles, tone: "success" },
};

/** The document whose last version is the most recent. */
function latestDocument(works: readonly WorkView[]): WorkView | undefined {
  let latest: WorkView | undefined,
    latestAt = "";
  for (const work of works) {
    const at = work.versions.at(-1)?.createdAt ?? "";
    if (at > latestAt) [latest, latestAt] = [work, at];
  }
  return latest;
}

export function ResultsPage({
  port,
  unavailable,
}: {
  port: Port;
  unavailable: boolean;
}) {
  const [botId, setBotId] = useState("");
  const rows = results(port.view, port.agents).filter(
    (row) => !botId || row.botId === botId,
  );
  const works = port.view.works.filter(
    (work) => !botId || work.botId === botId,
  );
  const featured = latestDocument(works);
  return (
    <section className="content-page results-page">
      <div className="ez-page-head">
        <h1>Mes résultats</h1>
        <label className="ez-filter">
          Bot
          <select
            value={botId}
            onChange={(event) => setBotId(event.target.value)}
          >
            <option value="">Tous les Bots</option>
            {port.view.bots.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {bot.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {unavailable && (
        <p className="ez-notice" role="status">
          Connexion interrompue. Les résultats affichés peuvent ne plus être à
          jour.
        </p>
      )}
      {!port.agents && (
        <p className="ez-notice" role="status">
          Les résultats de missions ne sont pas encore disponibles.
        </p>
      )}
      {!rows.length && (
        <p className="ez-empty">
          {botId
            ? "Aucun résultat pour ce Bot."
            : "Aucun résultat pour le moment."}
        </p>
      )}
      {featured && (
        <article className="results-featured">
          <Landscape />
          <div>
            <p className="results-featured-cap">
              Document ·{" "}
              {featured.versions.length > 1
                ? `${featured.versions.length} versions`
                : "1 version"}
            </p>
            <h2>{featured.title}</h2>
            <button
              type="button"
              onClick={() => port.go({ page: "document", workId: featured.id })}
            >
              Ouvrir le document
            </button>
          </div>
        </article>
      )}
      <ul className="ez-work-list" aria-label="Résultats enregistrés">
        {rows.map((row) => (
          <li key={row.id}>
            <WorkRow
              {...LOOK[row.kind]}
              title={row.title}
              meta={
                <>
                  {row.label} ·{" "}
                  {row.author ??
                    port.view.bots.find((bot) => bot.id === row.botId)?.name ??
                    "Bot supprimé"}{" "}
                  · <ShortDate date={row.date} />
                </>
              }
              onOpen={() => port.go(row.destination)}
            />
          </li>
        ))}
      </ul>
      {works.length > 0 && (
        <details className="results-activity">
          <summary>Activité des travaux</summary>
          <ul>
            {works.map((work) => (
              <li key={work.id}>
                <strong>{work.title}</strong> · {activity(work)}
                <details>
                  <summary>Détails de l’activité</summary>
                  <p>
                    {port.view.bots.find((bot) => bot.id === work.botId)
                      ?.name ?? "Bot supprimé"}
                  </p>
                  {work.attempt ? (
                    <>
                      <p>
                        Tentative {work.attempt.n} ·{" "}
                        {work.attempt.state === "running"
                          ? activity(work)
                          : CALL_STATE_LABELS[work.attempt.state]}
                      </p>
                      {work.attempt.error && <p>{work.attempt.error}</p>}
                      <p>
                        {work.attempt.usage
                          ? `${work.attempt.usage.total.total.toLocaleString("fr-CA")} jetons signalés`
                          : "Consommation non disponible"}
                      </p>
                    </>
                  ) : (
                    <p>Aucune tentative enregistrée.</p>
                  )}
                  <button
                    onClick={() =>
                      port.go({
                        page: "chat",
                        botId: work.threadBotId,
                        messageId: work.requestMessageId,
                      })
                    }
                  >
                    Voir la demande
                  </button>
                </details>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
