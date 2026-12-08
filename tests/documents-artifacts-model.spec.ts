import { expect, test } from "@playwright/test";
import {
  buildSandboxedSrcDoc,
  extractArtifacts,
  MAX_ARTIFACTS,
  sanitizeFilename,
  type FramedArtifact,
} from "../src/documents/artifacts";

const fence = (language: string, body: string) =>
  "```" + language + "\n" + body + "\n```";

test("un bloc HTML ou SVG balisé devient un artefact, quelle que soit la casse", () => {
  const artifacts = extractArtifacts(
    [
      "Intro",
      fence("HTML", "<h1>Club</h1>"),
      "Entre deux",
      fence("Svg", '<svg viewBox="0 0 10 10"><circle r="4"/></svg>'),
      fence("js", "console.log(1)"),
    ].join("\n\n"),
  );
  expect(artifacts).toEqual([
    {
      id: "artifact-1",
      kind: "html",
      label: "HTML",
      source: "<h1>Club</h1>",
      extension: "html",
      mimeType: "text/html;charset=utf-8",
    },
    {
      id: "artifact-2",
      kind: "svg",
      label: "SVG",
      source: '<svg viewBox="0 0 10 10"><circle r="4"/></svg>',
      extension: "svg",
      mimeType: "image/svg+xml;charset=utf-8",
    },
  ]);
});

test("l’extraction suit CommonMark : un exemple dans un bloc text est ignoré et une clôture plus longue ferme le bloc", () => {
  const nestedInText = [
    "````text",
    "```html",
    "<h1>Exemple</h1>",
    "```",
    "````",
  ].join("\n");
  expect(extractArtifacts(nestedInText)).toEqual([]);

  const longerClose = ["```html", "<p>Valide</p>", "````"].join("\n");
  expect(extractArtifacts(longerClose)).toMatchObject([
    { kind: "html", source: "<p>Valide</p>" },
  ]);
});

test("un document HTML ou SVG entier est un seul artefact, y compris auto-fermant ou suivi d’un commentaire", () => {
  const page = "<!DOCTYPE html><html><body>```csv\na,b\n1,2\n```</body></html>";
  expect(extractArtifacts(`  ${page}\n`)).toMatchObject([
    { kind: "html", source: page },
  ]);
  expect(extractArtifacts("<html><p>x</p></html>")).toMatchObject([
    { kind: "html" },
  ]);
  const drawing = '<?xml version="1.0"?>\n<svg><rect/></svg>';
  expect(extractArtifacts(drawing)).toMatchObject([
    { kind: "svg", source: drawing },
  ]);
  expect(
    extractArtifacts('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  ).toMatchObject([
    { kind: "svg", source: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
  ]);
  expect(extractArtifacts("<svg></svg><!-- Draft -->")).toMatchObject([
    { kind: "svg", source: "<svg></svg><!-- Draft -->" },
  ]);
  expect(extractArtifacts("Voir <svg><rect/></svg> ici")).toEqual([]);
});

test("un CSV garde les virgules, les guillemets, le BOM et les champs vides cités", () => {
  const source =
    '\uFEFFNom,Ville,Note\n"Dupont, Jean","Dit ""bonjour""",12\r\nLi,Québec\n\n';
  const [table] = extractArtifacts(fence("csv", source));
  expect(table).toMatchObject({
    kind: "table",
    label: "CSV",
    delimiter: ",",
    extension: "csv",
    mimeType: "text/csv;charset=utf-8",
    headers: ["Nom", "Ville", "Note"],
    rows: [
      ["Dupont, Jean", 'Dit "bonjour"', "12"],
      ["Li", "Québec", ""],
    ],
  });
  expect(table?.source).toBe(source.replace(/\r\n/g, "\n"));

  const [singleCol] = extractArtifacts(fence("csv", 'Col\n""\nfin'));
  expect(singleCol).toMatchObject({
    kind: "table",
    headers: ["Col"],
    rows: [[""], ["fin"]],
  });
});

test("un TSV se lit par tabulations et conserve ses tabulations aux extrémités", () => {
  const raw = "\tNom\n\tAlice\t";
  const [table] = extractArtifacts(fence("tsv", raw));
  expect(table).toMatchObject({
    kind: "table",
    label: "TSV",
    delimiter: "\t",
    extension: "tsv",
    headers: ["", "Nom", ""],
    rows: [["", "Alice", ""]],
  });
  expect(table?.source).toBe(raw);
});

test("les blocs vides, sans ligne de données ou mal fermés sont ignorés", () => {
  const body = [
    "```csv\n```",
    fence("html", "   "),
    fence("csv", "seulement,un,entête"),
    fence("csv", 'a,b\n"jamais fermé,1'),
    fence("svg", "<svg/>"),
  ].join("\n\n");
  expect(extractArtifacts(body).map((artifact) => artifact.kind)).toEqual([
    "svg",
  ]);
  expect(extractArtifacts("")).toEqual([]);
  expect(extractArtifacts("# Titre\n\nTexte simple.")).toEqual([]);
});

test("le nombre d’artefacts est borné", () => {
  const body = Array.from({ length: MAX_ARTIFACTS + 5 }, (_, i) =>
    fence("html", `<p>${i}</p>`),
  ).join("\n\n");
  const artifacts = extractArtifacts(body);
  expect(artifacts).toHaveLength(MAX_ARTIFACTS);
  expect(artifacts.at(-1)?.id).toBe(`artifact-${MAX_ARTIFACTS}`);
});

test("le document isolé pose la CSP en tête et retire scripts, rafraîchissements et liens", () => {
  const html: FramedArtifact = {
    id: "artifact-1",
    kind: "html",
    label: "HTML",
    source:
      '<!-- <a href=" --><!-- <a href=\' --><meta http-equiv="refresh" content="0;url=https://exemple.test"><link rel="dns-prefetch" href="//exemple.test"><a title="1 > 0" href="https://exemple.test/sortie" tabindex="0">lien</a><SCRIPT type="module">window.__pwned=1</SCRIPT ><h1>Ok</h1><script src="x.js">',
    extension: "html",
    mimeType: "text/html;charset=utf-8",
  };
  const doc = buildSandboxedSrcDoc(html);
  expect(doc).toMatch(
    /^<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">/,
  );
  expect(doc).toContain("<h1>Ok</h1>");
  expect(doc).toContain('<a title="1 > 0">lien</a>');
  expect(doc).not.toMatch(
    /<script|__pwned|refresh|exemple\.test|href=|tabindex=/i,
  );

  const svg = buildSandboxedSrcDoc({
    ...html,
    kind: "svg",
    label: "SVG",
    source: '<svg><script>alert(1)</script><circle r="2"/></svg>',
    extension: "svg",
    mimeType: "image/svg+xml;charset=utf-8",
  });
  expect(svg).toContain(
    '<div class="ez-card"><svg><circle r="2"/></svg></div>',
  );
  expect(svg).toContain("max-width:100%;height:auto");
});

test("le nom de fichier est sûr, court, porte la version et distingue deux artefacts d’un titre long", () => {
  expect(sanitizeFilename("Mon document !", 2, "html")).toBe(
    "mon-document-v2.html",
  );
  expect(sanitizeFilename("../../Été à Québec/rapport", 3, ".CSV")).toBe(
    "ete-a-quebec-rapport-v3.csv",
  );
  expect(sanitizeFilename("???", 1, "md")).toBe("document-v1.md");
  const long = sanitizeFilename("a".repeat(300), 12, "svg");
  expect(long).toBe(`${"a".repeat(60)}-v12.svg`);
  const first = sanitizeFilename("a".repeat(120), 2, "svg", 1);
  const second = sanitizeFilename("a".repeat(120), 2, "svg", 2);
  expect(first).toBe(`${"a".repeat(60)}-artefact-1-v2.svg`);
  expect(second).toBe(`${"a".repeat(60)}-artefact-2-v2.svg`);
  expect(first).not.toBe(second);
});
