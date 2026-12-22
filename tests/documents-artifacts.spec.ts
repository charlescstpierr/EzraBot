import { readFileSync } from "node:fs";
import { expect, test, type APIRequestContext } from "@playwright/test";
import type { PcView } from "../server/src/tools-protocol";
import {
  buildSandboxedSrcDoc,
  extractArtifacts,
  type FramedArtifact,
} from "../src/documents/artifacts";
import { expectFirstVersion } from "./fixtures/first-version";

// The tools server runs the real app and a fake App Server: the bot writes a first note, the API edits it.
const TOOLS = "http://127.0.0.1:4398";
const HEADERS = { origin: TOOLS, "x-mino-csrf": "test-only-token" };
const LEAK = `${TOOLS}/api/fuite-artefact`;
const TITLE = "Rapport des artefacts";

const LONG_PARAGRAPHS = Array.from(
  { length: 3050 },
  (_, index) => `<p>L${index + 1}</p>`,
).join("");
const DEEP_NESTING = `${"<div>".repeat(68)}TEXTE_PROFOND${"</div>".repeat(68)}`;
const HTML = `<!doctype html><html lang="fr"><head><style>@import url("${LEAK}?css"); body{background:url("${LEAK}?bg")} body.rapport p.accent{background:rgb(55, 66, 77);color:#fff}</style><base href="${LEAK}/"></head><body class="rapport"><h1>Club</h1><!-- <a href=" --><!-- <a href=' --><p class="accent">Avant <a title="a > b" href="${LEAK}" tabindex="0">lien</a> Après</p><script>document.body.dataset.pwned = "script"; window.__pwned = 1</script><img src="${LEAK}" onerror="document.body.dataset.pwned = 'img'"><form action="${LEAK}?form"><button type="submit">Envoyer</button></form>${DEEP_NESTING}${LONG_PARAGRAPHS}<p>FIN_HTML</p></body></html>`;
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 1800" width="200" height="1800" onload="document.body.dataset.pwned='svg'"><image href="${LEAK}?svgimg" width="10" height="10"/><text x="10" y="30">DEBUT_SVG</text><circle id="point" cx="100" cy="120" r="30" fill="#3a7"/><text x="10" y="1760">FIN_SVG</text></svg>`;
const WIDE_HEADERS = Array.from({ length: 18 }, (_, i) => `Col${i + 1}`);
const WIDE_ROW = Array.from({ length: 18 }, (_, i) => `Val${i + 1}`);
const CSV = [
  "Nom,Ville,Note",
  '"Dupont, Jean","Dit ""bonjour""",12',
  "Li,Québec,15",
].join("\n");
const WIDE_CSV = [WIDE_HEADERS.join(","), WIDE_ROW.join(",")].join("\n");
const RICH = [
  "Cinq artefacts pour le club.",
  "```html\n" + HTML + "\n```",
  "```svg\n" + SVG + "\n```",
  "```csv\n" + CSV + "\n```",
  "```csv\n" + WIDE_CSV + "\n```",
  "```csv\n" + CSV + "\n```",
].join("\n\n");
const DRAWING = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect id="seul" width="10" height="10" fill="#c33"/></svg>`;

const pcView = async (request: APIRequestContext, timeout?: number): Promise<PcView> =>
  (await request.get(`${TOOLS}/api/view`, { timeout })).json();

async function command(request: APIRequestContext, data: object) {
  const response = await request.post(`${TOOLS}/api/commands`, {
    headers: HEADERS,
    data: { requestId: crypto.randomUUID(), ...data },
  });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

const noteOf = (view: PcView, botId: string) =>
  view.works.find((work) => work.botId === botId && work.versions.length > 0);

/** Version 1 from the bot, version 2 with four artifacts, version 3 a lone SVG drawing. */
async function botWithArtifacts(request: APIRequestContext, name: string) {
  const shape = (await pcView(request)).bots[0];
  const created = await command(request, {
    type: "bot.create",
    name,
    title: "artefacts",
    shape: shape?.shape,
    color: shape?.color,
  });
  const botId: string = created.result.botId;
  await command(request, {
    type: "message.send",
    botId,
    text: "Rédige la note synthétique",
    attachments: [],
  });
  await expectFirstVersion(async (timeout) => noteOf(await pcView(request, timeout), botId));
  for (const body of [RICH, DRAWING]) {
    const note = noteOf(await pcView(request), botId);
    await command(request, {
      type: "version.edit",
      workId: note?.id,
      baseVersionId: note?.versions.at(-1)?.id,
      title: TITLE,
      body,
    });
  }
  const versions = noteOf(await pcView(request), botId)?.versions ?? [];
  expect(versions.map((version) => version.body).slice(1)).toEqual([
    RICH,
    DRAWING,
  ]);
}

test("l’aperçu isolé montre chaque artefact sans script ni réseau, copie, télécharge et imprime la version lue", async ({
  page,
  request,
  context,
}, testInfo) => {
  await botWithArtifacts(request, "Artefacta");
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: TOOLS,
  });
  // Chromium reports a load the CSP stops as a failed request: only a finished one reached the server.
  const delivered: string[] = [];
  const blocked: string[] = [];
  page.on("requestfinished", (sent) => {
    if (sent.url().startsWith(LEAK)) delivered.push(sent.frame().url());
  });
  page.on("requestfailed", (sent) => {
    if (sent.url().startsWith(LEAK))
      blocked.push(`${sent.failure()?.errorText} ${sent.frame().url()}`);
  });
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });

  await page.goto(TOOLS);
  await page
    .locator(".threads")
    .getByRole("button", { name: /^Artefacta/ })
    .click();
  await page.getByRole("button", { name: "Ouvrir le document" }).click();
  const reader = page.locator(".ez-doc-reader");
  const views = page.getByRole("group", { name: "Affichage du document" });

  // Version 3: one SVG drawing. The Markdown reading stays the default.
  await expect(page.getByRole("heading", { name: TITLE })).toBeVisible();
  await expect(
    views.getByRole("button", { name: "Document", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(reader.locator("iframe")).toHaveCount(0);
  await expect(
    views.getByRole("button", { name: "Aperçu isolé (1)" }),
  ).toBeVisible();

  // Version 2: four artifacts.
  await page
    .getByRole("list", { name: "Versions" })
    .getByRole("button", { name: /^Version 2\b/ })
    .click();
  await expect(
    page.getByRole("heading", { name: "Version 2 · ancienne" }),
  ).toBeVisible();
  // Its single html block makes it an HTML page: the existing interactive preview stays the default.
  await expect(
    views.getByRole("button", { name: "Aperçu interactif" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(reader.locator("iframe")).toHaveAttribute(
    "sandbox",
    "allow-scripts",
  );
  await page.screenshot({
    path: testInfo.outputPath("avant-1-apercu-interactif.png"),
    fullPage: true,
  });
  await views.getByRole("button", { name: "Aperçu isolé (5)" }).click();
  await expect(
    views.getByRole("button", { name: "Aperçu isolé (5)" }),
  ).toHaveAttribute("aria-pressed", "true");
  const picker = reader.getByRole("group", { name: "Artefacts de la version" });
  await expect(picker.getByRole("button")).toHaveText([
    "Artefact 1 · HTML",
    "Artefact 2 · SVG",
    "Artefact 3 · CSV",
    "Artefact 4 · CSV",
    "Artefact 5 · CSV",
  ]);
  await expect(
    picker.getByRole("button", { name: "Artefact 1 · HTML" }),
  ).toHaveAttribute("aria-pressed", "true");

  const frame = reader.locator("iframe");
  await expect(frame).toHaveAttribute("sandbox", "");
  await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
  await expect(frame).toHaveAttribute(
    "title",
    "Aperçu isolé · Artefact 1 · HTML",
  );
  expect(await frame.getAttribute("srcdoc")).toContain(
    `content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;"`,
  );
  await expect(reader).toContainText(
    "Aperçu isolé sans script ni accès réseau.",
  );
  const inside = reader.frameLocator("iframe");
  // A negative assertion that retries passes before a handler fires: let the frame settle, then read once.
  const pwned = async () => {
    await page.waitForTimeout(500);
    return inside.locator("body").getAttribute("data-pwned");
  };
  await expect(inside.locator("h1")).toHaveText("Club");
  // The remote image fails under the CSP, so its onerror would have run by now if scripts could.
  await expect
    .poll(() =>
      inside.locator("img").evaluate((img: HTMLImageElement) => img.complete),
    )
    .toBe(true);
  expect(await pwned()).toBeNull();
  expect(await page.evaluate(() => "__pwned" in window)).toBe(false);
  // Standalone HTML keeps <html>/<body> attributes and styles, while links lose href and tabindex even after comments.
  await expect(inside.locator("html")).toHaveAttribute("lang", "fr");
  await expect(inside.locator("body")).toHaveClass("rapport");
  await expect(inside.locator("p.accent")).toHaveCSS(
    "background-color",
    "rgb(55, 66, 77)",
  );
  await expect(inside.locator("p").first()).toHaveText("Avant lien Après");
  expect(await inside.locator("a").getAttribute("title")).toBe("a > b");
  expect(await inside.locator("a").getAttribute("href")).toBeNull();
  expect(await inside.locator("a").getAttribute("tabindex")).toBeNull();
  expect(
    await inside.locator("a").evaluate((el: HTMLAnchorElement) => {
      el.focus();
      return document.activeElement === el;
    }),
  ).toBe(false);
  await inside.locator("a").click({ force: true });
  await expect(inside.locator("h1")).toHaveText("Club");
  await page.screenshot({
    path: testInfo.outputPath("apres-1-artefact-html.png"),
    fullPage: true,
  });

  // Printing isolated HTML exposes complete content including bottom markers and signals deep nesting simplification.
  await page.emulateMedia({ media: "print" });
  await expect(reader.locator(".ez-doc-iframe")).toBeHidden();
  await expect(reader.locator(".ez-doc-print-html")).toContainText("Club");
  await expect(reader.locator(".ez-doc-print-html")).toContainText(
    "TEXTE_PROFOND",
  );
  await expect(reader.locator(".ez-doc-print-html")).toContainText(
    "Mise en forme simplifiée à l’impression au-delà de 64 niveaux d’imbrication.",
  );
  await expect(reader.locator(".ez-doc-print-html")).toContainText("FIN_HTML");
  await page.emulateMedia({ media: "screen" });

  // Copy HTML, then switch to SVG: stale "Copié" confirmation must clear immediately.
  const tools = reader.getByRole("group", { name: "Exporter la version" });
  await tools.getByRole("button", { name: "Copier le HTML" }).click();
  await expect(tools.getByRole("status")).toHaveText("Copié");
  await picker.getByRole("button", { name: "Artefact 2 · SVG" }).click();
  await expect(tools.locator('[role="status"]')).toHaveText("");
  await expect(tools.locator('[role="status"]')).toBeHidden();

  await expect(frame).toHaveAttribute(
    "title",
    "Aperçu isolé · Artefact 2 · SVG",
  );
  await expect(frame).toHaveAttribute("sandbox", "");
  await expect(inside.locator("#point")).toBeVisible();
  expect(await pwned()).toBeNull();
  await page.screenshot({
    path: testInfo.outputPath("apres-2-artefact-svg.png"),
    fullPage: true,
  });

  // Printing tall SVG exposes both the full graphic and bottom text markers.
  await page.emulateMedia({ media: "print" });
  await expect(reader.locator(".ez-doc-iframe")).toBeHidden();
  await expect(reader.locator(".ez-doc-print-svg-img")).toBeVisible();
  await expect(reader.locator(".ez-doc-print-svg")).toContainText("DEBUT_SVG");
  await expect(reader.locator(".ez-doc-print-svg")).toContainText("FIN_SVG");
  await page.emulateMedia({ media: "screen" });

  await picker.getByRole("button", { name: "Artefact 3 · CSV" }).click();
  await expect(reader.locator("iframe")).toHaveCount(0);
  const table = reader.getByRole("table", {
    name: "Artefact 3 · CSV · 3 colonnes · 2 lignes",
  });
  await expect(table.locator("thead th")).toHaveText(["Nom", "Ville", "Note"]);
  await expect(table.locator("tbody tr").first().locator("td")).toHaveText([
    "Dupont, Jean",
    'Dit "bonjour"',
    "12",
  ]);
  await page.screenshot({
    path: testInfo.outputPath("apres-3-artefact-csv.png"),
    fullPage: true,
  });

  await tools.getByRole("button", { name: "Copier le CSV" }).click();
  await expect(tools.getByRole("status")).toHaveText("Copié");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(CSV);

  // Switching to another CSV with identical content still resets the stale "Copié" confirmation.
  await picker.getByRole("button", { name: "Artefact 5 · CSV" }).click();
  await expect(tools.locator('[role="status"]')).toHaveText("");
  await expect(tools.locator('[role="status"]')).toBeHidden();
  await picker.getByRole("button", { name: "Artefact 3 · CSV" }).click();

  const csvFile = page.waitForEvent("download");
  await tools.getByRole("button", { name: "Télécharger le CSV" }).click();
  const csv = await csvFile;
  expect(csv.suggestedFilename()).toBe(
    "rapport-des-artefacts-artefact-3-v2.csv",
  );
  expect(readFileSync((await csv.path()) ?? "", "utf8")).toBe(CSV);

  // Wide 18-column CSV prints in column bands that fit printable width without clipping Col18.
  await picker.getByRole("button", { name: "Artefact 4 · CSV" }).click();
  await page.setViewportSize({ width: 700, height: 900 });
  await page.emulateMedia({ media: "print" });
  await expect(reader.locator(".ez-doc-table-wide")).toBeHidden();
  const bands = reader.locator(".ez-doc-table-print-band");
  await expect(bands).toHaveCount(3);
  await expect(reader.locator(".ez-doc-print-tables")).toContainText("Col18");
  await expect(reader.locator(".ez-doc-print-tables")).toContainText("Val18");
  const overflows = await bands.evaluateAll((els) =>
    els.map((el) => el.scrollWidth > el.clientWidth + 1),
  );
  expect(overflows).toEqual([false, false, false]);
  await page.emulateMedia({ media: "screen" });
  await page.setViewportSize({ width: 1280, height: 720 });

  // Leaving the isolated preview copies the whole version and keeps the server download.
  await views.getByRole("button", { name: "Aperçu interactif" }).click();
  await expect(picker).toHaveCount(0);
  await tools.getByRole("button", { name: "Copier", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(RICH);
  await expect(
    tools.getByRole("link", { name: "Télécharger le HTML" }),
  ).toHaveAttribute("href", /^\/api\/versions\/[A-Za-z0-9_-]+\/download$/);

  await page.evaluate(() => {
    navigator.clipboard.writeText = () =>
      Promise.reject(new Error("refusé pour le test"));
  });
  await tools.getByRole("button", { name: "Copier", exact: true }).click();
  await expect(tools.getByRole("status")).toHaveText(
    "Copie refusée par le navigateur. Sélectionnez le texte à la main.",
  );

  // Printing interactive HTML keeps the reader alone, hides its toolbar and exposes full HTML content.
  await page.evaluate(() => {
    (window as unknown as { printed: number }).printed = 0;
    window.print = () => {
      (window as unknown as { printed: number }).printed++;
    };
  });
  await tools.getByRole("button", { name: "Autres exports" }).click();
  await tools.getByRole("button", { name: "Imprimer" }).click();
  expect(
    await page.evaluate(
      () => (window as unknown as { printed: number }).printed,
    ),
  ).toBe(1);
  await page.emulateMedia({ media: "print" });
  await expect(reader.locator("iframe.ez-doc-frame")).toBeHidden();
  await expect(reader.locator(".ez-doc-print-html")).toContainText("FIN_HTML");
  await expect(reader.locator(".ez-doc-toolbar")).toBeHidden();
  await expect(page.getByRole("heading", { name: "Historique" })).toBeHidden();
  await expect(page.locator(".threads")).toBeHidden();
  await page.screenshot({
    path: testInfo.outputPath("apres-4-impression.png"),
    fullPage: true,
  });
  await page.emulateMedia({ media: "screen" });

  // Another version rebuilds the preview from its own body.
  await page
    .getByRole("button", { name: "Revenir à la version 3 actuelle" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Version 3 · actuelle" }),
  ).toBeVisible();
  await views.getByRole("button", { name: "Aperçu isolé (1)" }).click();
  await expect(picker).toHaveCount(0);
  await expect(frame).toHaveAttribute(
    "title",
    "Aperçu isolé · Artefact 1 · SVG",
  );
  await expect(inside.locator("#seul")).toBeVisible();
  const svgFile = page.waitForEvent("download");
  await tools.getByRole("button", { name: "Télécharger le SVG" }).click();
  const svg = await svgFile;
  expect(svg.suggestedFilename()).toBe("rapport-des-artefacts-v3.svg");
  expect(readFileSync((await svg.path()) ?? "", "utf8")).toBe(DRAWING);

  expect(delivered).toEqual([]);
  expect(blocked).toContain("csp about:srcdoc");
  expect(dialogs).toEqual([]);
});

test("le document isolé bloque scripts et gestionnaires sans l’aide de la CSP de l’application", async ({
  page,
}) => {
  // about:blank has no CSP, unlike the app, whose policy srcdoc frames inherit. A broken image always fires onerror.
  const probe = `<h1>Sonde</h1><script>document.body.dataset.pwned = "script"</script><img src="data:image/png;base64,AAAA" onerror="document.body.dataset.pwned = 'img'">`;
  const drawing = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" onload="document.body.dataset.pwned = 'svg'"><circle cx="10" cy="10" r="8"/></svg>`;
  const framed = (language: string, source: string) =>
    extractArtifacts(
      "```" + language + "\n" + source + "\n```",
    )[0] as FramedArtifact;
  const frames = [
    { name: "brut", sandbox: "allow-scripts", doc: `<body>${probe}</body>` },
    {
      name: "html-csp",
      sandbox: "allow-scripts",
      doc: buildSandboxedSrcDoc(framed("html", probe)),
    },
    {
      name: "html-isole",
      sandbox: "",
      doc: buildSandboxedSrcDoc(framed("html", probe)),
    },
    {
      name: "svg-brut",
      sandbox: "allow-scripts",
      doc: `<body>${drawing}</body>`,
    },
    {
      name: "svg-csp",
      sandbox: "allow-scripts",
      doc: buildSandboxedSrcDoc(framed("svg", drawing)),
    },
    {
      name: "svg-isole",
      sandbox: "",
      doc: buildSandboxedSrcDoc(framed("svg", drawing)),
    },
  ];
  await page.setContent("<!doctype html><title>Sondes</title>");
  await page.evaluate((list) => {
    for (const { name, sandbox, doc } of list) {
      const frame = document.createElement("iframe");
      frame.name = name;
      frame.setAttribute("sandbox", sandbox);
      frame.srcdoc = doc;
      document.body.append(frame);
    }
  }, frames);
  const body = (name: string) =>
    page.frameLocator(`iframe[name="${name}"]`).locator("body");
  // The controls prove the probes run when nothing stops them.
  await expect(body("brut")).toHaveAttribute("data-pwned", "img");
  await expect(body("svg-brut")).toHaveAttribute("data-pwned", "svg");
  await expect(body("html-isole").locator("h1")).toHaveText("Sonde");
  await expect(body("svg-isole").locator("circle")).toHaveCount(1);
  await page.waitForTimeout(500);
  for (const name of ["html-csp", "html-isole", "svg-csp", "svg-isole"])
    expect(await body(name).getAttribute("data-pwned"), name).toBeNull();
});
