import { ArrowRight, Check, Download } from "lucide-react";
import { Markdown } from "../Markdown";
import type { Port } from "../port";
import { Landscape } from "../ui/landscape";
import "./carnet.css";

/** The local publications, newest first: the latest opens with the landscape, as in the 15 December prototype. */
export function CarnetPage({ port }: { port: Port }) {
  return (
    <div className="content-page carnet-page">
      <h1>Mon carnet</h1>
      {port.view.carnet.map((publication, index) => (
        <article key={publication.id} className="publication">
          <p className="publication-meta">
            <Check size={15} strokeWidth={2.5} aria-hidden="true" />
            <span>
              Publié localement · version {publication.versionN} ·{" "}
              {new Date(publication.createdAt).toLocaleDateString("fr-CA", {
                dateStyle: "long",
              })}
            </span>
          </p>
          {index === 0 && <Landscape />}
          <h2>{publication.title}</h2>
          <div className="publication-body">
            <Markdown text={publication.body} />
          </div>
          <div className="actions">
            <button
              className="black"
              onClick={() =>
                port.go({
                  page: "document",
                  workId: publication.workId,
                  versionId: publication.versionId,
                })
              }
            >
              Ouvrir la version publiée
              <ArrowRight size={16} aria-hidden="true" />
            </button>
            <a
              className="outline"
              href={`/api/publications/${publication.id}/download`}
            >
              <Download size={16} aria-hidden="true" />
              Télécharger
            </a>
          </div>
        </article>
      ))}
      {!port.view.carnet.length && (
        <div className="carnet-empty">
          <p>
            Aucune publication locale. Publiez la version d’un document pour la
            garder ici.
          </p>
          <button
            className="black"
            onClick={() => port.go({ page: "results" })}
          >
            Choisir une version
            <ArrowRight size={16} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
