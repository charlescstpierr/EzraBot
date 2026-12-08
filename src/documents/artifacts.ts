import MarkdownIt from "markdown-it";

export type ArtifactKind = "html" | "svg" | "table";

export type ExtractedArtifact =
  | {
      id: string;
      kind: "html";
      label: string;
      source: string;
      extension: "html";
      mimeType: "text/html;charset=utf-8";
    }
  | {
      id: string;
      kind: "svg";
      label: string;
      source: string;
      extension: "svg";
      mimeType: "image/svg+xml;charset=utf-8";
    }
  | {
      id: string;
      kind: "table";
      label: string;
      source: string;
      headers: string[];
      rows: string[][];
      delimiter: "," | "\t";
      extension: "csv" | "tsv";
      mimeType: string;
    };

export type FramedArtifact = Extract<
  ExtractedArtifact,
  { kind: "html" | "svg" }
>;

export const MAX_ARTIFACTS = 12;

const md = new MarkdownIt({ html: false });

const STANDALONE_HTML =
  /^(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+html\b|<html\b)/i;
const STANDALONE_SVG =
  /^(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg\b(?:[\s\S]*<\/svg\s*>|[^>]*\/>)(?:\s*<!--[\s\S]*?-->)*$/i;

const html = (id: string, source: string): ExtractedArtifact => ({
  id,
  kind: "html",
  label: "HTML",
  source,
  extension: "html",
  mimeType: "text/html;charset=utf-8",
});

const svg = (id: string, source: string): ExtractedArtifact => ({
  id,
  kind: "svg",
  label: "SVG",
  source,
  extension: "svg",
  mimeType: "image/svg+xml;charset=utf-8",
});

function table(
  id: string,
  source: string,
  delimiter: "," | "\t",
): ExtractedArtifact | null {
  const parsed = parseDelimited(source, delimiter);
  if (!parsed || parsed.length < 2) return null;
  const width = Math.max(...parsed.map((row) => row.length));
  const pad = (row: string[]) =>
    row.concat(Array<string>(width - row.length).fill(""));
  const [headers = [], ...rows] = parsed.map(pad);
  const csv = delimiter === ",";
  return {
    id,
    kind: "table",
    label: csv ? "CSV" : "TSV",
    source,
    headers,
    rows,
    delimiter,
    extension: csv ? "csv" : "tsv",
    mimeType: csv
      ? "text/csv;charset=utf-8"
      : "text/tab-separated-values;charset=utf-8",
  };
}

/** RFC 4180 fields: quotes wrap delimiters and newlines, `""` is a quote. Blank unquoted lines are skipped. */
export function parseDelimited(
  text: string,
  delimiter: "," | "\t",
): string[][] | null {
  const input = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let sawQuote = false;
  let i = 0;
  const endRow = () => {
    row.push(field);
    if (row.length > 1 || row[0] !== "" || sawQuote) rows.push(row);
    row = [];
    field = "";
    sawQuote = false;
  };
  while (i < input.length) {
    const char = input[i];
    if (quoted) {
      if (char === '"' && input[i + 1] === '"') {
        field += '"';
        i += 2;
        continue;
      }
      if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field === "") {
      quoted = true;
      sawQuote = true;
    } else if (char === delimiter) {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && input[i + 1] === "\n") i++;
      endRow();
    } else field += char;
    i++;
  }
  if (quoted) return null;
  endRow();
  return rows;
}

/** Rich artifacts in a saved version: a whole HTML or SVG document, else CommonMark fenced blocks. */
export function extractArtifacts(body: string): ExtractedArtifact[] {
  const clean = body.replace(/^\uFEFF/, "");
  const trimmed = clean.trim();
  if (STANDALONE_HTML.test(trimmed)) return [html("artifact-1", trimmed)];
  if (STANDALONE_SVG.test(trimmed)) return [svg("artifact-1", trimmed)];
  const found: ExtractedArtifact[] = [];
  for (const token of md.parse(clean, {})) {
    if (found.length === MAX_ARTIFACTS) break;
    if (token.type !== "fence") continue;
    const language = (token.info.trim().split(/\s+/)[0] ?? "").toLowerCase();
    if (
      language !== "html" &&
      language !== "htm" &&
      language !== "svg" &&
      language !== "csv" &&
      language !== "tsv"
    )
      continue;
    const raw = token.content.replace(/\r?\n$/, "");
    const id = `artifact-${found.length + 1}`;
    const artifact =
      language === "svg"
        ? raw.trim()
          ? svg(id, raw.trim())
          : null
        : language === "csv"
          ? table(id, raw, ",")
          : language === "tsv"
            ? table(id, raw, "\t")
            : raw.trim()
              ? html(id, raw.trim())
              : null;
    if (artifact) found.push(artifact);
  }
  return found;
}

const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:;";
const BASE_STYLE = `*,*::before,*::after{box-sizing:border-box}
html{color-scheme:light}
body{margin:0;padding:16px;font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#20211f;background:#fff}
a[href]{pointer-events:none}`;
const SVG_STYLE = `body{min-height:100vh;display:grid;place-items:center;background:#f4f4f1}
.ez-card{max-width:100%;padding:16px;border-radius:12px;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.12)}
.ez-card svg{display:block;max-width:100%;height:auto}`;

const XLINK_NS = "http://www.w3.org/1999/xlink";

/** Finds the closing `>` of an HTML/SVG opening tag without stopping on `>` inside quoted attributes. */
function findTagEnd(source: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/** Fallback link sanitizer when DOMParser is unavailable (e.g. Node unit tests). Comments are stripped first. */
function disarmLinksFallback(source: string): string {
  const withoutComments = source.replace(/<!--[\s\S]*?-->/g, "");
  const out: string[] = [];
  let cursor = 0;
  const openTag = /<(?:a|area)(?=[\s/>])/gi;
  let match: RegExpExecArray | null;
  while ((match = openTag.exec(withoutComments)) !== null) {
    const start = match.index;
    const end = findTagEnd(withoutComments, start + match[0].length);
    if (end === -1) break;
    out.push(withoutComments.slice(cursor, start));
    const tagName = withoutComments.slice(start + 1, start + match[0].length);
    const rawAttrs = withoutComments.slice(start + match[0].length, end);
    const selfClose = rawAttrs.endsWith("/");
    const attrSource = selfClose ? rawAttrs.slice(0, -1) : rawAttrs;
    const kept: string[] = [];
    const attrPattern =
      /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let attr: RegExpExecArray | null;
    while ((attr = attrPattern.exec(attrSource)) !== null) {
      const name = (attr[1] ?? "").toLowerCase();
      if (name === "href" || name === "xlink:href" || name === "tabindex")
        continue;
      kept.push(attr[0]);
    }
    const rebuilt =
      `<${tagName}` +
      (kept.length > 0 ? ` ${kept.join(" ")}` : "") +
      (selfClose ? "/" : "") +
      ">";
    out.push(rebuilt);
    cursor = end + 1;
    openTag.lastIndex = cursor;
  }
  out.push(withoutComments.slice(cursor));
  return out.join("");
}

function stripDangerousDomNodes(root: Document | Element): void {
  for (const el of Array.from(root.querySelectorAll("script, link, base"))) {
    el.remove();
  }
  for (const meta of Array.from(root.querySelectorAll("meta[http-equiv]"))) {
    const equiv = (meta.getAttribute("http-equiv") ?? "").trim().toLowerCase();
    if (equiv === "refresh" || equiv === "content-security-policy") {
      meta.remove();
    }
  }
  for (const link of Array.from(root.querySelectorAll("a, area"))) {
    link.removeAttribute("href");
    link.removeAttribute("xlink:href");
    link.removeAttributeNS(XLINK_NS, "href");
    link.removeAttribute("tabindex");
  }
}

function prependSafeHead(doc: Document, extraStyle = ""): void {
  const csp = doc.createElement("meta");
  csp.setAttribute("http-equiv", "Content-Security-Policy");
  csp.setAttribute("content", CSP);
  const charset = doc.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  const referrer = doc.createElement("meta");
  referrer.setAttribute("name", "referrer");
  referrer.setAttribute("content", "no-referrer");
  const style = doc.createElement("style");
  style.textContent = `${BASE_STYLE}${extraStyle}`;
  doc.head.prepend(csp, charset, referrer, style);
}

/** Removes what could run or leave the frame using the real browser parser when present. The iframe sandbox and CSP stay the real barrier. */
export function disarmArtifact(
  source: string,
  kind: "html" | "svg" = "html",
): string {
  if (typeof DOMParser !== "undefined") {
    const parser = new DOMParser();
    if (kind === "svg" && typeof XMLSerializer !== "undefined") {
      const xml = parser.parseFromString(source, "image/svg+xml");
      if (!xml.querySelector("parsererror") && xml.documentElement) {
        stripDangerousDomNodes(xml);
        return new XMLSerializer().serializeToString(xml.documentElement);
      }
    }
    const doc = parser.parseFromString(source, "text/html");
    stripDangerousDomNodes(doc);
    const headStyles = Array.from(doc.head.querySelectorAll("style"))
      .map((style) => style.outerHTML)
      .join("");
    return `${headStyles}${doc.body.innerHTML}`;
  }
  return disarmLinksFallback(
    source
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
      .replace(/<script\b[^>]*>/gi, "")
      .replace(/<meta[^>]+http-equiv\s*=\s*["']?refresh[^>]*>/gi, "")
      .replace(/<link\b[^>]*>/gi, ""),
  );
}

/**
 * A document for `<iframe sandbox="">`. The CSP opens the head; in the browser, `DOMParser` keeps
 * `<html>` and `<body>` attributes (such as `lang` and `class`) intact for standalone HTML documents.
 */
export function buildSandboxedSrcDoc(artifact: FramedArtifact): string {
  const svgFrame = artifact.kind === "svg";
  if (!svgFrame && typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(artifact.source, "text/html");
    stripDangerousDomNodes(doc);
    prependSafeHead(doc);
    return `<!doctype html>${doc.documentElement.outerHTML}`;
  }
  const content = disarmArtifact(artifact.source, artifact.kind);
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${CSP}"><meta charset="utf-8"><meta name="referrer" content="no-referrer"><style>${BASE_STYLE}${svgFrame ? SVG_STYLE : ""}</style></head><body>${
    svgFrame ? `<div class="ez-card">${content}</div>` : content
  }</body></html>`;
}

/** `Mon document!` version 2 as html gives `mon-document-v2.html`. Optional `artifactIndex` is appended after title truncation so exports never collide. */
export function sanitizeFilename(
  title: string,
  versionN: number,
  ext: string,
  artifactIndex?: number,
): string {
  const slug =
    title
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 60)
      .replace(/^-+|-+$/g, "") || "document";
  const suffix =
    artifactIndex !== undefined
      ? `-artefact-${Math.max(1, Math.trunc(artifactIndex))}`
      : "";
  const extension = ext.toLowerCase().replace(/[^a-z0-9]/g, "") || "txt";
  return `${slug}${suffix}-v${Math.max(0, Math.trunc(versionN))}.${extension}`;
}
