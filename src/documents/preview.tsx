import {
  createElement,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  buildSandboxedSrcDoc,
  disarmArtifact,
  type ExtractedArtifact,
} from "./artifacts";
import { plural } from "./model";

const artifactName = (index: number, artifact: ExtractedArtifact) =>
  `Artefact ${index + 1} · ${artifact.label}`;

const PRINT_COLUMNS_PER_BAND = 8;
const MAX_PRINT_NODES = 100_000;
const MAX_PRINT_DEPTH = 64;

const SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "object",
  "embed",
  "svg",
  "link",
  "meta",
  "base",
  "title",
  "head",
  "audio",
  "video",
  "canvas",
]);

const SAFE_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "div",
  "section",
  "article",
  "header",
  "footer",
  "main",
  "aside",
  "nav",
  "blockquote",
  "pre",
  "code",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
  "figure",
  "figcaption",
  "hr",
  "br",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "small",
  "mark",
  "sub",
  "sup",
  "span",
]);

const VOID_TAGS = new Set(["br", "hr", "img"]);

function positiveSpan(value: string | null): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 1 && parsed <= 100
    ? parsed
    : undefined;
}

/** Parses HTML in an inert DOMParser document and maps only static structural nodes to React elements for print. */
function renderSafePrintNodes(source: string): ReactNode[] {
  if (typeof DOMParser === "undefined") return [];
  const doc = new DOMParser().parseFromString(
    disarmArtifact(source),
    "text/html",
  );
  let count = 0;
  let truncated = false;
  let flattened = false;
  const walk = (node: Node, key: string, depth: number): ReactNode => {
    if (count >= MAX_PRINT_NODES) {
      truncated = true;
      return null;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      count++;
      return node.textContent;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) return null;
    if (depth > MAX_PRINT_DEPTH) {
      flattened = true;
      count++;
      return el.textContent;
    }
    count++;
    if (tag === "img") {
      const src = (el.getAttribute("src") ?? "").trim();
      const alt = el.getAttribute("alt") ?? "";
      if (/^data:image\//i.test(src)) {
        return createElement("img", {
          key,
          src,
          alt,
          className: "ez-doc-print-img",
        });
      }
      return alt ? createElement("span", { key }, alt) : null;
    }
    const children: ReactNode[] = [];
    if (!VOID_TAGS.has(tag)) {
      let index = 0;
      for (const child of Array.from(el.childNodes)) {
        const rendered = walk(child, `${key}-${index++}`, depth + 1);
        if (rendered !== null && rendered !== "") children.push(rendered);
      }
    }
    if (!SAFE_TAGS.has(tag)) {
      return children.length > 0
        ? createElement("span", { key }, children)
        : null;
    }
    if (VOID_TAGS.has(tag)) return createElement(tag, { key });
    const props: Record<string, unknown> = { key };
    if (tag === "th" || tag === "td") {
      const colSpan = positiveSpan(el.getAttribute("colspan"));
      const rowSpan = positiveSpan(el.getAttribute("rowspan"));
      if (colSpan) props.colSpan = colSpan;
      if (rowSpan) props.rowSpan = rowSpan;
    }
    return createElement(tag, props, children);
  };
  const rendered = Array.from(doc.body.childNodes)
    .map((child, index) => walk(child, `p-${index}`, 0))
    .filter((item) => item !== null && item !== "");
  if (flattened) {
    rendered.push(
      createElement(
        "p",
        { key: "p-flattened" },
        `Mise en forme simplifiée à l’impression au-delà de ${MAX_PRINT_DEPTH} niveaux d’imbrication.`,
      ),
    );
  }
  if (truncated) {
    rendered.push(
      createElement(
        "p",
        { key: "p-truncated" },
        "Contenu tronqué à l’impression : le document dépasse la limite d’affichage.",
      ),
    );
  }
  return rendered;
}

export function PrintHtml({ source }: { source: string }) {
  const nodes = useMemo(() => renderSafePrintNodes(source), [source]);
  return <div className="ez-doc-print-only ez-doc-print-html">{nodes}</div>;
}

function extractSvgText(source: string): string[] {
  if (typeof DOMParser === "undefined") return [];
  const doc = new DOMParser().parseFromString(
    disarmArtifact(source, "svg"),
    "image/svg+xml",
  );
  const items: string[] = [];
  for (const el of Array.from(doc.querySelectorAll("title, desc, text"))) {
    const line = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (line && !items.includes(line)) items.push(line);
  }
  return items;
}

function PrintSvg({ name, source }: { name: string; source: string }) {
  const dataUri = useMemo(
    () =>
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(disarmArtifact(source, "svg"))}`,
    [source],
  );
  const labels = useMemo(() => extractSvgText(source), [source]);
  return (
    <figure className="ez-doc-print-only ez-doc-print-svg">
      <img className="ez-doc-print-svg-img" src={dataUri} alt={name} />
      {labels.length > 0 && (
        <figcaption className="ez-doc-print-svg-labels">
          {labels.map((line, index) => (
            <span key={index}>{line}</span>
          ))}
        </figcaption>
      )}
    </figure>
  );
}

function ArtifactTable({
  name,
  table,
}: {
  name: string;
  table: Extract<ExtractedArtifact, { kind: "table" }>;
}) {
  const wide = table.headers.length > PRINT_COLUMNS_PER_BAND;
  const bands = useMemo(() => {
    if (!wide) return [];
    const groups: Array<{ start: number; end: number }> = [];
    for (
      let start = 0;
      start < table.headers.length;
      start += PRINT_COLUMNS_PER_BAND
    ) {
      groups.push({
        start,
        end: Math.min(table.headers.length, start + PRINT_COLUMNS_PER_BAND),
      });
    }
    return groups;
  }, [table.headers.length, wide]);

  return (
    <>
      <div className={`ez-doc-table-wrap${wide ? " ez-doc-table-wide" : ""}`}>
        <table className="ez-doc-table">
          <caption>
            {name} · {plural(table.headers.length, "colonne", "colonnes")} ·{" "}
            {plural(table.rows.length, "ligne", "lignes")}
          </caption>
          <thead>
            <tr>
              {table.headers.map((header, column) => (
                <th key={column} scope="col">
                  {header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, line) => (
              <tr key={line}>
                {row.map((cell, column) => (
                  <td key={column}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {wide && (
        <div className="ez-doc-print-only ez-doc-print-tables">
          {bands.map((band) => (
            <table
              key={band.start}
              className="ez-doc-table ez-doc-table-print-band"
            >
              <caption>
                {name} · Colonnes {band.start + 1} à {band.end} sur{" "}
                {table.headers.length}
              </caption>
              <thead>
                <tr>
                  {table.headers
                    .slice(band.start, band.end)
                    .map((header, offset) => (
                      <th key={band.start + offset} scope="col">
                        {header}
                      </th>
                    ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((row, line) => (
                  <tr key={line}>
                    {row.slice(band.start, band.end).map((cell, offset) => (
                      <td key={band.start + offset}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          ))}
        </div>
      )}
    </>
  );
}

export function ArtifactPreview({
  artifacts,
  selected,
  onSelect,
}: {
  artifacts: ExtractedArtifact[];
  selected: number;
  onSelect(index: number): void;
}) {
  const active = artifacts[selected];
  if (!active) return null;
  const name = artifactName(selected, active);
  return (
    <div className="ez-doc-preview">
      {artifacts.length > 1 && (
        <div
          className="ez-doc-artifacts"
          role="group"
          aria-label="Artefacts de la version"
        >
          {artifacts.map((artifact, index) => (
            <button
              key={artifact.id}
              type="button"
              aria-pressed={index === selected}
              onClick={() => onSelect(index)}
            >
              {artifactName(index, artifact)}
            </button>
          ))}
        </div>
      )}
      {active.kind === "table" ? (
        <ArtifactTable name={name} table={active} />
      ) : (
        <>
          <iframe
            key={active.id}
            className="ez-doc-iframe"
            title={`Aperçu isolé · ${name}`}
            sandbox=""
            referrerPolicy="no-referrer"
            srcDoc={buildSandboxedSrcDoc(active)}
          />
          {active.kind === "html" ? (
            <PrintHtml source={active.source} />
          ) : (
            <PrintSvg name={name} source={active.source} />
          )}
          <p className="ez-doc-muted">
            Aperçu isolé sans script ni accès réseau.
          </p>
        </>
      )}
    </div>
  );
}

export function downloadFile(
  filename: string,
  data: BlobPart,
  mimeType: string,
) {
  const url = URL.createObjectURL(new Blob([data], { type: mimeType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [note, setNote] = useState<"" | "copied" | "refused">("");
  useEffect(() => {
    setNote("");
  }, [text]);
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(""), 2500);
    return () => clearTimeout(timer);
  }, [note]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setNote("copied");
    } catch {
      setNote("refused");
    }
  };
  return (
    <>
      <button type="button" className="ez-doc-btn" onClick={copy}>
        {label}
      </button>
      <span className="ez-doc-muted" role="status">
        {note === "copied"
          ? "Copié"
          : note === "refused"
            ? "Copie refusée par le navigateur. Sélectionnez le texte à la main."
            : ""}
      </span>
    </>
  );
}
