import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { crc32 as nodeCrc32 } from "node:zlib";
import { expect, test, type APIRequestContext } from "@playwright/test";
import type { PcView } from "../server/src/tools-protocol";
import {
  buildPptx,
  buildXlsx,
  buildZip,
  columnRef,
  crc32,
  MAX_LINES_PER_SLIDE,
  MAX_SLIDES,
  OoxmlExportError,
  parseMarkdownSlides,
  sanitizeSheetName,
  stripInline,
  xmlText,
} from "../src/documents/ooxml";
import { expectFirstVersion } from "./fixtures/first-version";

const INSPECT = String.raw`
import json, sys, zipfile, posixpath, xml.etree.ElementTree as ET
NS = {
  "ct": "http://schemas.openxmlformats.org/package/2006/content-types",
  "rel": "http://schemas.openxmlformats.org/package/2006/relationships",
  "s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
  "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
  "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
}
z = zipfile.ZipFile(sys.argv[1])
out = {"bad": z.testzip(), "names": z.namelist(), "utf8": all(i.flag_bits & 0x800 for i in z.infolist()),
       "stored": all(i.compress_type == zipfile.ZIP_STORED for i in z.infolist())}
xml = {n: ET.fromstring(z.read(n)) for n in z.namelist() if n.endswith((".xml", ".rels"))}
out["parsed"] = len(xml)
types = xml.get("[Content_Types].xml")
defaults = {d.get("Extension") for d in types.findall("ct:Default", NS)}
overrides = {o.get("PartName").lstrip("/") for o in types.findall("ct:Override", NS)}
out["untyped"] = [n for n in z.namelist() if n not in overrides and n.rsplit(".", 1)[-1] not in defaults]
out["dangling"] = []
for name, root in xml.items():
  if not name.endswith(".rels"): continue
  base = posixpath.dirname(posixpath.dirname(name))
  for r in root.findall("rel:Relationship", NS):
    target = posixpath.normpath(posixpath.join(base, r.get("Target")))
    if target not in z.namelist(): out["dangling"].append(name + " -> " + target)
if "xl/workbook.xml" in xml:
  out["sheet"] = xml["xl/workbook.xml"].find("s:sheets/s:sheet", NS).get("name")
  out["formulas"] = len(xml["xl/worksheets/sheet1.xml"].findall(".//s:f", NS))
  xfs = xml["xl/styles.xml"].findall("s:cellXfs/s:xf", NS)
  cells = {}
  for c in xml["xl/worksheets/sheet1.xml"].iter("{%s}c" % NS["s"]):
    style = xfs[int(c.get("s", "0"))]
    cells[c.get("r")] = {"t": c.get("t", "n"), "quoted": style.get("quotePrefix") == "1",
      "value": c.findtext("s:v", None, NS) if c.find("s:v", NS) is not None else "".join(c.find("s:is", NS).itertext())}
  out["cells"] = cells
if "ppt/presentation.xml" in xml:
  pres = xml["ppt/presentation.xml"]
  size = pres.find("p:sldSz", NS)
  out["size"] = [int(size.get("cx")), int(size.get("cy"))]
  slides = []
  for i in range(len(pres.findall("p:sldIdLst/p:sldId", NS))):
    title, body = None, []
    for sp in xml["ppt/slides/slide%d.xml" % (i + 1)].iter("{%s}sp" % NS["p"]):
      ph = sp.find("p:nvSpPr/p:nvPr/p:ph", NS)
      paras = [("• " if p.find("a:pPr/a:buChar", NS) is not None else "") + "".join(t.text or "" for t in p.iter("{%s}t" % NS["a"]))
               for p in sp.findall("p:txBody/a:p", NS)]
      if ph is not None and ph.get("type") == "title": title = "".join(paras)
      else: body += paras
    slides.append({"title": title, "body": body})
  out["slides"] = slides
print(json.dumps(out))
`;

type Inspection = {
  bad: string | null;
  names: string[];
  utf8: boolean;
  stored: boolean;
  parsed: number;
  untyped: string[];
  dangling: string[];
  sheet?: string;
  formulas?: number;
  cells?: Record<string, { t: string; quoted: boolean; value: string }>;
  size?: [number, number];
  slides?: Array<{ title: string; body: string[] }>;
};

function checkZipStructure(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  const count = view.getUint16(end + 10, true);
  const centralSize = view.getUint32(end + 12, true);
  const centralOffset = view.getUint32(end + 16, true);
  expect(centralOffset + centralSize).toBe(end);
  let at = centralOffset;
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    expect(view.getUint16(at + 8, true)).toBe(0x0800);
    const crc = view.getUint32(at + 16, true);
    const size = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    expect(view.getUint32(local, true)).toBe(0x04034b50);
    expect(view.getUint32(local + 14, true)).toBe(crc);
    const localName = view.getUint16(local + 26, true);
    const start = local + 30 + localName;
    expect(nodeCrc32(bytes.subarray(start, start + size))).toBe(crc);
    at += 46 + nameLength;
  }
  expect(at).toBe(end);
}

function inspect(path: string): Inspection {
  checkZipStructure(new Uint8Array(readFileSync(path)));
  const report = JSON.parse(
    execFileSync("python3", ["-I", "-c", INSPECT, path], { encoding: "utf8" }),
  ) as Inspection;
  expect(report.bad).toBeNull();
  expect(report.utf8).toBe(true);
  expect(report.stored).toBe(true);
  expect(report.parsed).toBe(
    report.names.filter((n) => /\.(xml|rels)$/.test(n)).length,
  );
  expect(report.untyped).toEqual([]);
  expect(report.dangling).toEqual([]);
  return report;
}

const save = (path: string, bytes: Uint8Array) => {
  writeFileSync(path, bytes);
  return path;
};

const readPart = (path: string, name: string) =>
  execFileSync(
    "python3",
    [
      "-I",
      "-c",
      "import sys,zipfile;sys.stdout.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]).decode())",
      path,
      name,
    ],
    { encoding: "utf8" },
  );

const fr = (text: string) => text.replace(/(\d) (?=\d{3})/g, "$1\u202f");

const threadCpuMs = (run: () => unknown) => {
  const start = process.threadCpuUsage();
  run();
  const { user, system } = process.threadCpuUsage(start);
  return (user + system) / 1_000;
};

const WIDE = 30;
const HEADERS = Array.from({ length: WIDE }, (_, i) => `Col ${i + 1}`);
const TRAPS = [
  "=SUM(A1)",
  "01234",
  "12.5",
  "-3",
  `a<b>&"'c`,
  "+33 6 12",
  "@cmd",
  "-x",
  "\u0001ctl\u001f",
  "1234567890123456",
];
const ROW = [...TRAPS, ...HEADERS.slice(TRAPS.length).map((_, i) => `v${i}`)];

test("le ZIP sans compression garde des CRC exacts et des noms UTF-8", () => {
  expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  const path = save(
    test.info().outputPath("brut.zip"),
    buildZip([
      { name: "données/é.txt", data: new TextEncoder().encode("Bonjour") },
      { name: "vide.txt", data: new Uint8Array() },
    ]),
  );
  checkZipStructure(new Uint8Array(readFileSync(path)));
  const listing = execFileSync(
    "python3",
    [
      "-I",
      "-c",
      "import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);print(z.testzip(),z.namelist(),z.read('données/é.txt').decode())",
      path,
    ],
    { encoding: "utf8" },
  );
  expect(listing.trim()).toBe("None ['données/é.txt', 'vide.txt'] Bonjour");
});

test("le texte XML échappe les cinq caractères et retire les contrôles interdits", () => {
  expect(xmlText(`<a href="x">Tom & 'Li'</a>`)).toBe(
    "&lt;a href=&quot;x&quot;&gt;Tom &amp; &apos;Li&apos;&lt;/a&gt;",
  );
  expect(xmlText("a\u0000b\u0008c\u000bd\u001fe\tf\ng\rh￿")).toBe(
    "abcde\tf\ng\rh",
  );
  expect(xmlText("ok 😀 seul \ud83d fin")).toBe("ok 😀 seul  fin");
  expect([0, 25, 26, 27, 51, 701, 702].map(columnRef)).toEqual([
    "A",
    "Z",
    "AA",
    "AB",
    "AZ",
    "ZZ",
    "AAA",
  ]);
  expect(sanitizeSheetName("Ventes: [T1]/2026?*\\")).toBe("Ventes T1 2026");
  expect(sanitizeSheetName("'".repeat(3))).toBe("Feuille");
  expect(sanitizeSheetName("x".repeat(40))).toHaveLength(31);
});

test("le classeur XLSX garde les en-têtes, les nombres, l’échappement et neutralise les formules", () => {
  const report = inspect(
    save(
      test.info().outputPath("tableau.xlsx"),
      buildXlsx({
        sheetName: "Rapport: Q1/2026",
        headers: HEADERS,
        rows: [ROW],
      }),
    ),
  );
  expect(report.names).toEqual([
    "[Content_Types].xml",
    "_rels/.rels",
    "xl/workbook.xml",
    "xl/_rels/workbook.xml.rels",
    "xl/styles.xml",
    "xl/worksheets/sheet1.xml",
  ]);
  expect(report.sheet).toBe("Rapport Q1 2026");
  expect(report.formulas).toBe(0);
  const cells = report.cells ?? {};
  expect(cells.A1).toEqual({ t: "inlineStr", quoted: true, value: "Col 1" });
  expect(cells.AD1?.value).toBe("Col 30");
  expect(cells.AD2?.value).toBe("v19");
  expect(cells.A2).toEqual({ t: "inlineStr", quoted: true, value: "=SUM(A1)" });
  expect(cells.B2).toEqual({ t: "inlineStr", quoted: false, value: "01234" });
  expect(cells.C2).toEqual({ t: "n", quoted: false, value: "12.5" });
  expect(cells.D2).toEqual({ t: "n", quoted: false, value: "-3" });
  expect(cells.E2?.value).toBe(`a<b>&"'c`);
  for (const ref of ["F2", "G2", "H2"]) expect(cells[ref]?.quoted).toBe(true);
  expect(cells.I2?.value).toBe("ctl");
  expect(cells.J2).toEqual({
    t: "inlineStr",
    quoted: false,
    value: "1234567890123456",
  });
});

test("le Markdown devient des diapositives par titres ou par séparateurs ---", () => {
  expect(
    stripInline(
      "**Gras** et *italique*, `code`, [lien](https://x.test) ![logo](a.png) snake_case_nom ~~barré~~ \\*étoile\\*",
    ),
  ).toBe("Gras et italique, code, lien logo snake_case_nom barré *étoile*");

  const headings = parseMarkdownSlides(
    "Bilan",
    [
      "Avant-propos du bilan.",
      "# Objectifs",
      "- Vendre **plus**",
      "  - En ligne",
      "1. Recruter",
      "### Détail",
      "Texte libre",
      "```",
      "# pas un titre",
      "---",
      "```",
      "## Budget",
      "| Poste | Montant |",
      "| --- | --- |",
      "| Achats | 12 |",
      "Sous-titre setext",
      "-----------------",
      "Fin",
    ].join("\n"),
  );
  expect(headings).toEqual([
    {
      title: "Bilan",
      lines: [{ text: "Avant-propos du bilan.", kind: "text", level: 0 }],
    },
    {
      title: "Objectifs",
      lines: [
        { text: "Vendre plus", kind: "bullet", level: 0 },
        { text: "En ligne", kind: "bullet", level: 1 },
        { text: "1. Recruter", kind: "text", level: 0 },
        { text: "Détail", kind: "heading", level: 0 },
        { text: "Texte libre", kind: "text", level: 0 },
        { text: "# pas un titre", kind: "text", level: 0 },
        { text: "---", kind: "text", level: 0 },
      ],
    },
    {
      title: "Budget",
      lines: [
        { text: "Poste · Montant", kind: "text", level: 0 },
        { text: "Achats · 12", kind: "text", level: 0 },
      ],
    },
    {
      title: "Sous-titre setext",
      lines: [{ text: "Fin", kind: "text", level: 0 }],
    },
  ]);

  const rules = parseMarkdownSlides(
    "Atelier",
    "# Accueil\nBienvenue\n## Programme\n- Café\n\n---\n\nSans titre ici\n\n***\n\n## Clôture\n- Merci",
  );
  expect(rules.map((slide) => slide.title)).toEqual([
    "Accueil",
    "Atelier (2)",
    "Clôture",
  ]);
  expect(rules[0]?.lines.map((line) => line.text)).toEqual([
    "Bienvenue",
    "Programme",
    "Café",
  ]);

  expect(parseMarkdownSlides("  ", "")).toEqual([
    { title: "Document", lines: [] },
  ]);

  const long = parseMarkdownSlides(
    "Liste",
    `# Long\n${Array.from({ length: 25 }, (_, i) => `- point ${i + 1}`).join("\n")}`,
  );
  expect(long.map((slide) => [slide.title, slide.lines.length])).toEqual([
    ["Long", MAX_LINES_PER_SLIDE],
    ["Long (suite)", MAX_LINES_PER_SLIDE],
    ["Long (suite)", 5],
  ]);

  const many = parseMarkdownSlides(
    "Gros",
    Array.from({ length: 70 }, (_, i) => `## Partie ${i + 1}\nTexte`).join(
      "\n",
    ),
  );
  expect(many).toHaveLength(MAX_SLIDES);
  expect(many.at(-1)?.lines.at(-1)?.text).toContain(
    `limitée à ${MAX_SLIDES} diapositives`,
  );
});

test("la présentation PPTX 16:9 contient les titres et les puces de chaque section", () => {
  const report = inspect(
    save(
      test.info().outputPath("diapos.pptx"),
      buildPptx({
        title: "Plan <2026>",
        markdown:
          '# Objectifs & cibles\n- Vendre **plus** <vite>\n- Prix "juste" l\'an\n\n## Budget\nTexte \u0002 libre',
      }),
    ),
  );
  expect(report.size).toEqual([12192000, 6858000]);
  expect(report.names).toEqual(
    expect.arrayContaining([
      "ppt/presentation.xml",
      "ppt/_rels/presentation.xml.rels",
      "ppt/slideMasters/slideMaster1.xml",
      "ppt/slideMasters/_rels/slideMaster1.xml.rels",
      "ppt/slideLayouts/slideLayout1.xml",
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
      "ppt/theme/theme1.xml",
      "ppt/slides/slide1.xml",
      "ppt/slides/_rels/slide1.xml.rels",
      "ppt/slides/slide2.xml",
      "ppt/slides/_rels/slide2.xml.rels",
    ]),
  );
  expect(report.slides).toEqual([
    {
      title: "Objectifs & cibles",
      body: ["• Vendre plus <vite>", `• Prix "juste" l'an`],
    },
    { title: "Budget", body: ["Texte  libre"] },
  ]);
});

test("le classeur refuse un tableau hors des limites d’Excel au lieu de l’abîmer", () => {
  expect(columnRef(16_383)).toBe("XFD");
  const xlsx =
    (headers: string[], rows: string[][] = [["x"]]) =>
    () =>
      buildXlsx({ sheetName: "Limites", headers, rows });

  const wide = Array.from({ length: 16_385 }, (_, i) => `c${i}`);
  expect(xlsx(wide)).toThrow(OoxmlExportError);
  expect(xlsx(wide)).toThrow(
    fr("La ligne 1 compte 16 385 colonnes. Excel en accepte au plus 16 384."),
  );
  expect(xlsx(["a"], [["x"], wide])).toThrow(
    fr("La ligne 3 compte 16 385 colonnes."),
  );
  expect(xlsx(wide.slice(0, 16_384))).not.toThrow();

  const tall = new Array<string[]>(1_048_576).fill([]);
  expect(xlsx(["a"], tall)).toThrow(
    fr(
      "Le tableau compte 1 048 577 lignes avec l’en-tête. Excel en accepte au plus 1 048 576.",
    ),
  );

  expect(xlsx(["a", "b"], [["x", "y".repeat(32_768)]])).toThrow(
    fr(
      "La cellule B2 contient 32 768 caractères. Excel en accepte au plus 32 767 par cellule.",
    ),
  );
  expect(xlsx(["a", "b"], [["x", "y".repeat(32_767)]])).not.toThrow();
});

test("le texte des cellules suit ST_Xstring : _xHHHH_ reste littéral et le retour chariot survit", () => {
  const path = save(
    test.info().outputPath("xstring.xlsx"),
    buildXlsx({
      sheetName: "Texte",
      headers: ["_x0041_", "Retours"],
      rows: [["_x0041_x0042_", "a\r\nb\rc"]],
    }),
  );
  const cells = inspect(path).cells ?? {};
  expect(cells.A1?.value).toBe("_x005F_x0041_");
  expect(cells.A2?.value).toBe("_x005F_x0041_x005F_x0042_");
  expect(cells.B2?.value).toBe("a_x000D_\nb_x000D_c");
  const sheet = readPart(path, "xl/worksheets/sheet1.xml");
  expect(sheet).toContain(">_x005F_x0041_<");
  expect(sheet).not.toContain("\r");
});

test("le classeur déclare sa vue et nomme la feuille selon les règles d’Excel", () => {
  const path = save(
    test.info().outputPath("vue.xlsx"),
    buildXlsx({ sheetName: "History", headers: ["a"], rows: [["1"]] }),
  );
  expect(inspect(path).sheet).toBe("Feuille");
  expect(readPart(path, "xl/workbook.xml")).toContain(
    "<bookViews><workbookView/></bookViews><sheets>",
  );
  expect(sanitizeSheetName("history")).toBe("Feuille");
  expect(sanitizeSheetName(" HISTORY ")).toBe("Feuille");
  expect(sanitizeSheetName("History 2")).toBe("History 2");
  expect(sanitizeSheetName("  'Test'  ")).toBe("Test");
  expect(sanitizeSheetName("'a'")).toBe("a");
  expect(sanitizeSheetName(" ' ' x ' ' ")).toBe("x");
  expect(sanitizeSheetName(`${"x".repeat(30)}' y`)).toBe("x".repeat(30));
  expect(sanitizeSheetName("")).toBe("Feuille");
  const escapedSheetPath = save(
    test.info().outputPath("sheet-xstring.xlsx"),
    buildXlsx({ sheetName: "Lot _x0041_", headers: ["a"], rows: [["1"]] }),
  );
  expect(readPart(escapedSheetPath, "xl/workbook.xml")).toContain(
    'name="Lot _x005F_x0041_"',
  );
});

test("une ligne de code qui commence par ``` ou contient U+2028 ne casse pas le bloc et l'inline Markdown est fidèle", () => {
  const slides = parseMarkdownSlides(
    "Code",
    [
      "# Avant",
      "```ts\u2028info",
      "```not-a-close",
      'const libelle = "__guide_interne__";',
      'const entite = "&lt;";',
      "# Comment",
      "~~~",
      "```",
      "# Après",
      "- __guide_interne__ et [Paris](https://fr.wikipedia.org/wiki/Paris_(France))",
      "````md",
      "```",
      "# Encore du code",
      "````",
      "~~~",
      "````",
      "~~~~ ",
      "# Fin",
    ].join("\n"),
  );
  expect(slides.map((slide) => slide.title)).toEqual(["Avant", "Après", "Fin"]);
  expect(slides[0]?.lines.map((line) => line.text)).toEqual([
    "```not-a-close",
    'const libelle = "__guide_interne__";',
    'const entite = "&lt;";',
    "# Comment",
    "~~~",
  ]);
  expect(slides[1]?.lines.map((line) => line.text)).toEqual([
    "guide_interne et Paris",
    "```",
    "# Encore du code",
    "````",
  ]);
});

test("un très long document s’arrête à la limite de diapositives sans bloquer", () => {
  const sections = Array.from(
    { length: 20_000 },
    (_, i) => `## Partie ${i + 1}\n- **point** ${"_a_ *b* `c` ".repeat(20)}`,
  ).join("\n");
  let slides: ReturnType<typeof parseMarkdownSlides> = [];
  expect(
    threadCpuMs(() => (slides = parseMarkdownSlides("Énorme", sections))),
  ).toBeLessThan(2_000);
  expect(slides).toHaveLength(MAX_SLIDES);
  expect(slides.at(-1)?.title).toBe(`Partie ${MAX_SLIDES}`);
  expect(slides.at(-1)?.lines.at(-1)?.text).toBe(
    `Présentation limitée à ${MAX_SLIDES} diapositives : la suite n’est pas exportée. Le document complet reste dans EzraBot.`,
  );

  const oneSection = `# Seule\n${"- ligne\n".repeat(200_000)}`;
  expect(
    threadCpuMs(() => (slides = parseMarkdownSlides("Liste", oneSection))),
  ).toBeLessThan(2_000);
  expect(slides).toHaveLength(MAX_SLIDES);

  const exactly = parseMarkdownSlides(
    "Juste",
    Array.from({ length: MAX_SLIDES }, (_, i) => `## P${i}\nTexte`).join("\n"),
  );
  expect(exactly).toHaveLength(MAX_SLIDES);
  expect(exactly.at(-1)?.lines).toEqual([
    { text: "Texte", kind: "text", level: 0 },
  ]);

  for (const hostile of [
    "**a ".repeat(40_000),
    "__a ".repeat(40_000),
    "~~a ".repeat(40_000),
    "*a ".repeat(40_000),
    "_a ".repeat(40_000),
    "`".repeat(100_000) + "a",
    "![a](".repeat(30_000),
    "[a](".repeat(30_000),
    `# a${" \t".repeat(50_000)}x`,
    `|${" ".repeat(100_000)}`,
    `${" ".repeat(100_000)}-`,
  ])
    expect(
      threadCpuMs(() => parseMarkdownSlides("Piège", `${hostile}\n${hostile}`)),
    ).toBeLessThan(500);
});

const TOOLS = "http://127.0.0.1:4398";
const HEADERS_API = { origin: TOOLS, "x-mino-csrf": "test-only-token" };
const TITLE = "Bilan trimestriel";
const CSV = [
  HEADERS.join(","),
  ROW.map((v) => (/[,"]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(","),
].join("\n");
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#3a7"/></svg>`;
const MARKDOWN = [
  "# Objectifs",
  "- Vendre **plus**",
  "- Ouvrir [Québec](https://exemple.test)",
  "",
  "## Chiffres",
  "Le tableau suit.",
  "",
  "```csv\n" + CSV + "\n```",
  "",
  "```svg\n" + SVG + "\n```",
].join("\n");
const PAGE = `<!doctype html><html><body><h1>Page seule</h1></body></html>`;

const pcView = async (request: APIRequestContext, timeout?: number): Promise<PcView> =>
  (await request.get(`${TOOLS}/api/view`, { timeout })).json();

async function command(request: APIRequestContext, data: object) {
  const response = await request.post(`${TOOLS}/api/commands`, {
    headers: HEADERS_API,
    data: { requestId: crypto.randomUUID(), ...data },
  });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

const createdBots: string[] = [];

test.afterEach(async ({ request }) => {
  if (!createdBots.length) return;
  const bots = (await pcView(request)).bots;
  for (const botId of createdBots.splice(0)) {
    const bot = bots.find((entry) => entry.id === botId);
    if (!bot) continue;
    await command(request, {
      type: "bot.delete",
      botId: bot.id,
      confirmName: bot.name,
      expected: bot.deletion,
    });
  }
});

async function botWithDocument(
  request: APIRequestContext,
  name: string,
  bodies = [MARKDOWN, PAGE],
) {
  const shape = (await pcView(request)).bots[0];
  const created = await command(request, {
    type: "bot.create",
    name,
    title: "exports",
    shape: shape?.shape,
    color: shape?.color,
  });
  const botId: string = created.result.botId;
  createdBots.push(botId);
  const sent = await command(request, {
    type: "message.send",
    botId,
    text: "Rédige la note synthétique",
    attachments: [],
  });
  const note = async (timeout?: number) =>
    (await pcView(request, timeout)).works.find(
      (work) => work.botId === botId && work.id === sent.result.workId,
    );
  await expectFirstVersion(note);
  for (const body of bodies) {
    const work = await note();
    await command(request, {
      type: "version.edit",
      workId: work?.id,
      baseVersionId: work?.versions.at(-1)?.id,
      title: TITLE,
      body,
    });
  }
}

test("la barre d’export télécharge un XLSX pour un tableau et un PPTX pour un document Markdown", async ({
  page,
  request,
}, testInfo) => {
  await botWithDocument(request, "Exportia");
  await page.goto(TOOLS);
  await page
    .locator(".threads")
    .getByRole("button", { name: /^Exportia/ })
    .click();
  await page.getByRole("button", { name: "Ouvrir le document" }).click();
  const reader = page.locator(".ez-doc-reader");
  const tools = reader.getByRole("group", { name: "Exporter la version" });
  const views = page.getByRole("group", { name: "Affichage du document" });

  await expect(page.getByRole("heading", { name: TITLE })).toBeVisible();
  await expect(
    tools.getByRole("link", { name: "Télécharger le HTML" }),
  ).toBeVisible();
  await expect(
    tools.getByRole("button", { name: "Télécharger le PPTX" }),
  ).toHaveCount(0);

  await page
    .getByRole("list", { name: "Versions" })
    .getByRole("button", { name: /^Version 2\b/ })
    .click();
  await expect(
    views.getByRole("button", { name: "Document", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    tools.getByRole("link", { name: "Télécharger", exact: true }),
  ).toBeVisible();
  await expect(
    tools.getByRole("button", { name: "Télécharger le XLSX" }),
  ).toHaveCount(0);
  await tools.getByRole("button", { name: "Autres exports" }).click();
  await tools.screenshot({
    path: testInfo.outputPath("apres-barre-document.png"),
  });
  await page.screenshot({
    path: testInfo.outputPath("apres-document-pptx.png"),
    fullPage: true,
  });
  const deckFile = page.waitForEvent("download");
  await tools.getByRole("button", { name: "Télécharger le PPTX" }).click();
  const deck = await deckFile;
  await expect(
    tools.getByRole("button", { name: "Autres exports" }),
  ).toBeFocused();
  expect(deck.suggestedFilename()).toBe("bilan-trimestriel-v2.pptx");
  const slides = inspect(
    save(
      testInfo.outputPath("navigateur.pptx"),
      readFileSync((await deck.path()) ?? ""),
    ),
  ).slides;
  expect(slides?.map((slide) => slide.title)).toEqual([
    "Objectifs",
    "Chiffres",
  ]);
  expect(slides?.[0]?.body).toEqual(["• Vendre plus", "• Ouvrir Québec"]);
  expect(slides?.[1]?.body[0]).toBe("Le tableau suit.");
  expect(slides?.[1]?.body.at(-1)).toBe(
    "Aperçu SVG disponible dans le document",
  );
  expect(slides?.[1]?.body).toContain(
    `Col 1,Col 2,Col 3,Col 4,Col 5,Col 6,Col 7,Col 8,Col 9,Col 10,Col 11,Col 12,Col 13,Col 14,Col 15,Col 16,Col 17,Col 18,Col 19,Col 20,Col 21,Col 22,Col 23,Col 24,Col 25,Col 26,Col 27,Col 28,Col 29,Col 30`,
  );

  await views.getByRole("button", { name: "Aperçu isolé (2)" }).click();
  const picker = reader.getByRole("group", { name: "Artefacts de la version" });
  await expect(
    tools.getByRole("button", { name: "Télécharger le PPTX" }),
  ).toHaveCount(0);
  await expect(
    tools.getByRole("button", { name: "Télécharger le CSV" }),
  ).toBeVisible();
  await tools.getByRole("button", { name: "Autres exports" }).click();
  await expect(
    tools.getByRole("button", { name: "Télécharger le XLSX" }),
  ).toBeVisible();
  await tools.screenshot({
    path: testInfo.outputPath("apres-barre-tableau.png"),
  });
  await page.screenshot({
    path: testInfo.outputPath("apres-tableau-xlsx.png"),
    fullPage: true,
  });
  const sheetFile = page.waitForEvent("download");
  await tools.getByRole("button", { name: "Télécharger le XLSX" }).click();
  const sheet = await sheetFile;
  expect(sheet.suggestedFilename()).toBe(
    "bilan-trimestriel-artefact-1-v2.xlsx",
  );
  const report = inspect(
    save(
      testInfo.outputPath("navigateur.xlsx"),
      readFileSync((await sheet.path()) ?? ""),
    ),
  );
  expect(report.sheet).toBe(TITLE);
  expect(report.formulas).toBe(0);
  expect(report.cells?.AD1?.value).toBe("Col 30");
  expect(report.cells?.A2).toEqual({
    t: "inlineStr",
    quoted: true,
    value: "=SUM(A1)",
  });
  expect(report.cells?.B2?.value).toBe("01234");
  expect(report.cells?.C2).toEqual({ t: "n", quoted: false, value: "12.5" });
  expect(report.cells?.E2?.value).toBe(`a<b>&"'c`);

  await picker.getByRole("button", { name: "Artefact 2 · SVG" }).click();
  await expect(
    tools.getByRole("button", { name: "Télécharger le SVG" }),
  ).toBeVisible();
  await expect(
    tools.getByRole("button", { name: "Télécharger le XLSX" }),
  ).toHaveCount(0);
});

test("l’export XLSX d’un tableau trop large affiche une erreur claire", async ({
  page,
  request,
}, testInfo) => {
  const columns = new Array<string>(16_385).fill("a");
  await botWithDocument(request, "Largeur", [
    `# Trop large\n\n\`\`\`csv\n${columns.join(",")}\nx\n\`\`\``,
  ]);
  await page.goto(TOOLS);
  await page
    .locator(".threads")
    .getByRole("button", { name: /^Largeur/ })
    .click();
  await page.getByRole("button", { name: "Ouvrir le document" }).click();
  const reader = page.locator(".ez-doc-reader");
  await reader
    .getByRole("group", { name: "Affichage du document" })
    .getByRole("button", { name: "Aperçu isolé (1)" })
    .click();
  const downloads: string[] = [];
  page.on("download", (download) =>
    downloads.push(download.suggestedFilename()),
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const tools = reader.getByRole("group", { name: "Exporter la version" });
  await tools.getByRole("button", { name: "Autres exports" }).click();
  await tools.getByRole("button", { name: "Télécharger le XLSX" }).click();
  await expect(reader.getByRole("alert")).toHaveText(
    fr(
      "Export impossible : La ligne 1 compte 16 385 colonnes. Excel en accepte au plus 16 384.",
    ),
  );
  await reader
    .getByRole("group", { name: "Exporter la version" })
    .screenshot({ path: testInfo.outputPath("erreur-xlsx-large.png") });
  expect(downloads).toEqual([]);
  expect(errors).toEqual([]);

  await reader
    .getByRole("group", { name: "Affichage du document" })
    .getByRole("button", { name: "Document", exact: true })
    .click();
  await expect(reader.getByRole("alert")).toHaveCount(0);
});
