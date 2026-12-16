import { ChevronDown } from "lucide-react";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { htmlDocument } from "../../server/src/html-artifact";
import {
  CARNET_DESTINATION,
  PUBLISH_ACTION,
  type ProposalView,
  type VersionView,
  type WorkView,
} from "../../server/src/protocol";
import { Markdown } from "../Markdown";
import { uid } from "../api";
import type { Port } from "../port";
import { extractArtifacts, sanitizeFilename } from "./artifacts";
import { CommandButton, FailureNote, useSender } from "./command";
import { currentVersion, formatDate, versionSource } from "./model";
import {
  buildPptx,
  buildXlsx,
  OoxmlExportError,
  PPTX_MIME,
  XLSX_MIME,
} from "./ooxml";
import { ArtifactPreview, PrintHtml } from "./preview";
import { publishedIds } from "./version-picker";
import { Closed, resolution, useReading } from "./reading";
import { CopyButton, downloadFile } from "../ui/file-actions";

type ReaderMode = "render" | "code" | "preview";

function MoreExports({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const closeAndFocus = () => {
    setOpen(false);
    toggle.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target))
        setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("focusin", away);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("focusin", away);
    };
  }, [open]);
  return (
    <div
      ref={root}
      className="ez-doc-more"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        closeAndFocus();
      }}
    >
      <button
        ref={toggle}
        type="button"
        className="ez-doc-btn"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        Autres exports
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <div
        id={id}
        className="ez-doc-more-list"
        hidden={!open}
        onClick={closeAndFocus}
      >
        {children}
      </div>
    </div>
  );
}

export function Reader({ version }: { version: VersionView }) {
  const htmlDoc = htmlDocument(version.body);
  const html = htmlDoc !== null;
  const artifacts = useMemo(
    () => extractArtifacts(version.body),
    [version.body],
  );
  const [mode, setMode] = useState<ReaderMode>("render");
  const [selected, setSelected] = useState(0);
  const active = mode === "preview" ? artifacts[selected] : undefined;
  const exportKey = `${version.id}:${mode}:${selected}`;
  const [exportError, setExportError] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const exportOffice = (
    name: string,
    build: () => Uint8Array<ArrayBuffer>,
    mimeType: string,
  ) => {
    try {
      downloadFile(name, build(), mimeType);
      setExportError(null);
    } catch (error) {
      if (!(error instanceof OoxmlExportError)) throw error;
      setExportError({ key: exportKey, message: error.message });
    }
  };
  const fileName = (extension: string) =>
    sanitizeFilename(
      version.title,
      version.n,
      extension,
      artifacts.length > 1 ? selected + 1 : undefined,
    );
  const tab = (value: ReaderMode, label: string) => (
    <button
      type="button"
      aria-pressed={mode === value}
      onClick={() => setMode(value)}
    >
      {label}
    </button>
  );
  return (
    <section className="ez-doc-reader" data-version-id={version.id}>
      <div className="ez-doc-toolbar">
        <div
          className="ez-doc-tabs"
          role="group"
          aria-label="Affichage du document"
        >
          {tab("render", html ? "Aperçu interactif" : "Document")}
          {tab("code", "Code")}
          {artifacts.length > 0 &&
            tab("preview", `Aperçu isolé (${artifacts.length})`)}
        </div>
        <div
          className="ez-doc-tools"
          role="group"
          aria-label="Exporter la version"
        >
          <CopyButton
            key={active ? `${mode}-${active.id}` : mode}
            text={active?.source ?? version.body}
            label={active ? `Copier le ${active.label}` : "Copier"}
          />
          {active ? (
            <button
              type="button"
              className="ez-doc-btn"
              onClick={() =>
                downloadFile(
                  fileName(active.extension),
                  active.source,
                  active.mimeType,
                )
              }
            >
              Télécharger le {active.label}
            </button>
          ) : (
            <a
              className="ez-doc-btn"
              href={`/api/versions/${version.id}/download`}
              download
            >
              Télécharger{html ? " le HTML" : ""}
            </a>
          )}
          <MoreExports>
            {active?.kind === "table" && (
              <button
                type="button"
                className="ez-doc-btn"
                onClick={() =>
                  exportOffice(
                    fileName("xlsx"),
                    () =>
                      buildXlsx({
                        sheetName: version.title,
                        headers: active.headers,
                        rows: active.rows,
                      }),
                    XLSX_MIME,
                  )
                }
              >
                Télécharger le XLSX
              </button>
            )}
            {!active && !html && (
              <button
                type="button"
                className="ez-doc-btn"
                onClick={() =>
                  exportOffice(
                    sanitizeFilename(version.title, version.n, "pptx"),
                    () =>
                      buildPptx({
                        title: version.title,
                        markdown: version.body,
                      }),
                    PPTX_MIME,
                  )
                }
              >
                Télécharger le PPTX
              </button>
            )}
            <button
              type="button"
              className="ez-doc-btn"
              onClick={() => window.print()}
            >
              Imprimer
            </button>
          </MoreExports>
        </div>
      </div>
      {exportError?.key === exportKey && (
        <p className="ez-doc-error" role="alert">
          Export impossible : {exportError.message}
        </p>
      )}
      {mode === "preview" ? (
        <ArtifactPreview
          artifacts={artifacts}
          selected={selected}
          onSelect={setSelected}
        />
      ) : mode === "code" ? (
        <pre className="ez-doc-code">
          <code>{version.body}</code>
        </pre>
      ) : htmlDoc !== null ? (
        <>
          <iframe
            key={version.id}
            className="ez-doc-frame"
            title={`Aperçu de ${version.title}`}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            loading="lazy"
            src={`/api/versions/${version.id}/preview`}
          />
          <PrintHtml source={htmlDoc} />
          <p className="ez-doc-muted">
            Aperçu local : connexions et ressources externes désactivées.
          </p>
        </>
      ) : (
        <Markdown text={version.body} />
      )}
    </section>
  );
}

export function History({
  port,
  work,
  shown,
  author,
}: {
  port: Port;
  work: WorkView;
  shown: VersionView | undefined;
  author: string;
}) {
  const current = currentVersion(work);
  const published = publishedIds(port, work);
  return (
    <section className="ez-doc-section">
      <h3>Historique</h3>
      <p className="ez-doc-muted">
        Restaurer crée une nouvelle version. Le Carnet garde les publications.
      </p>
      <ol className="ez-doc-versions" reversed>
        {[...work.versions].reverse().map((version) => (
          <li
            key={version.id}
            aria-current={version.id === shown?.id ? "true" : undefined}
          >
            <strong>
              Version {version.n}
              {version.id === current?.id && " · actuelle"}
              {published.has(version.id) && " · publiée"}
            </strong>
            <small>
              {versionSource(version, author)} · {formatDate(version.createdAt)}
            </small>
            <div className="ez-doc-actions">
              {version.id !== current?.id && (
                <CommandButton
                  run={port.run}
                  make={() => ({
                    type: "version.restore",
                    requestId: uid(),
                    workId: work.id,
                    versionId: version.id,
                  })}
                  onAccepted={() =>
                    port.go({ page: "document", workId: work.id })
                  }
                >
                  Restaurer la version {version.n}
                </CommandButton>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Approval({
  port,
  proposal,
  blocked,
}: {
  port: Port;
  proposal: ProposalView;
  blocked: string | null;
}) {
  const sender = useSender(port.run);
  const locked = sender.sending || sender.pendingUnknownCommand !== null;
  return (
    <div className="ez-doc-approval" data-proposal-id={proposal.id}>
      <strong>Publier cette version dans le Carnet local ?</strong>
      <dl className="ez-doc-facts">
        <div>
          <dt>Action</dt>
          <dd>
            {proposal.action === PUBLISH_ACTION &&
              "Publier une copie figée de ce document · "}
            <code>{proposal.action}</code>
          </dd>
        </div>
        <div>
          <dt>Destination</dt>
          <dd>
            {proposal.destination === CARNET_DESTINATION &&
              "Carnet local, sur cet ordinateur. Rien n’est envoyé · "}
            <code>{proposal.destination}</code>
          </dd>
        </div>
        <div>
          <dt>Version</dt>
          <dd>
            Version {proposal.versionN} · <code>{proposal.versionId}</code>
          </dd>
        </div>
        <div>
          <dt>Empreinte du contenu</dt>
          <dd>
            <code>{proposal.payloadSha256}</code>
          </dd>
        </div>
      </dl>
      <small>Contenu intégral qui sera publié</small>
      <pre className="ez-doc-code">
        {proposal.title}
        {"\n\n"}
        {proposal.body}
      </pre>
      <small>
        Une modification ou une restauration annule cette proposition.
      </small>
      {blocked && <p className="ez-doc-muted">{blocked}</p>}
      <div className="ez-doc-actions">
        <button
          type="button"
          className="ez-doc-btn"
          disabled={locked}
          onClick={() =>
            sender.send({
              type: "publication.reject",
              requestId: uid(),
              proposalId: proposal.id,
            })
          }
        >
          Refuser la publication
        </button>
        <button
          type="button"
          className="ez-doc-btn ez-doc-btn-primary"
          disabled={locked || blocked !== null}
          onClick={() =>
            sender.send({
              type: "publication.approve",
              requestId: uid(),
              proposalId: proposal.id,
              action: proposal.action,
              destination: proposal.destination,
              versionId: proposal.versionId,
              payloadSha256: proposal.payloadSha256,
            })
          }
        >
          Approuver la publication
        </button>
      </div>
      <FailureNote sender={sender} />
    </div>
  );
}

export function Publication({
  port,
  work,
  blocked,
}: {
  port: Port;
  work: WorkView;
  blocked: string | null;
}) {
  const current = currentVersion(work);
  const { open, reading, next, readOpen, readPrepared } = useReading(
    work.proposals,
  );
  const resolved = work.proposals.filter(
    (proposal) => proposal.state !== "open" && proposal !== reading,
  );
  const published = port.view.carnet.filter(
    (publication) => publication.workId === work.id,
  );
  const proposable =
    current !== undefined &&
    !open &&
    (work.state === "review" || work.state === "done") &&
    !published.some((publication) => publication.versionId === current.id);
  if (!reading && !next && !proposable && !resolved.length && !published.length)
    return null;
  return (
    <section className="ez-doc-section">
      <h3>Publication dans le Carnet</h3>
      {reading?.state === "open" ? (
        <Approval
          key={reading.id}
          port={port}
          proposal={reading}
          blocked={blocked}
        />
      ) : (
        <Closed proposal={reading} next={next} onRead={readOpen} />
      )}
      {proposable && (
        <div className="ez-doc-actions">
          <CommandButton
            run={port.run}
            disabled={blocked !== null}
            title={blocked ?? undefined}
            make={() => ({
              type: "publication.propose",
              requestId: uid(),
              workId: work.id,
              versionId: current.id,
              destination: CARNET_DESTINATION,
            })}
            onAccepted={readPrepared}
          >
            Préparer la publication de la version {current.n}
          </CommandButton>
        </div>
      )}
      {(resolved.length > 0 || published.length > 0) && (
        <ul className="ez-doc-resolved">
          {resolved.map((proposal) => (
            <li key={proposal.id} data-state={proposal.state}>
              Version {proposal.versionN} · {resolution(proposal)} · proposée le{" "}
              {formatDate(proposal.createdAt)}
            </li>
          ))}
          {published.map((publication) => (
            <li key={publication.id} data-state="published">
              Publié dans le Carnet · version {publication.versionN} ·{" "}
              {formatDate(publication.createdAt)} ·{" "}
              <a href={`/api/publications/${publication.id}/download`} download>
                Télécharger la publication
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
