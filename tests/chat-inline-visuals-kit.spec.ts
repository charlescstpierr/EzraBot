import { expect, test as base, type Frame, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildStaticVisualExportHtml } from "../src/chat/visual-export";
import { loadMascots } from "../server/src/domain";
import type { Engine } from "../server/src/engine";
import { createHttpServer } from "../server/src/http";
import { openStore, type Store } from "../server/src/store";
import { VISUAL_CHART_PALETTE } from "../server/src/visual-kit";
import { VISUAL_THEME_TOKENS } from "../server/src/visual-renderer";
import type { Worker } from "../server/src/worker";
import { createPcSessions } from "../server/src/pc-session";
import { openSession } from "./fixtures/pc-login";

// The real visuals route of the server, framed by a page of the same origin exactly as the chat frames it:
// `sandbox="allow-scripts"`, the route's own CSP, and no request outside 127.0.0.1.
const root = fileURLToPath(new URL("..", import.meta.url));
const EVIDENCE = "test-results/inline-visual-kit";
const THEMES = ["light", "dark"] as const;
const WIDTHS = [360, 760] as const;
type Theme = (typeof THEMES)[number];

const fence = (info: string, code: string) => `\`\`\`${info}\n${code}\n\`\`\``;

const LAYERS = `<div class="ez-stack">
<div class="ez-layer ez-tone-blue"><div class="ez-title"><span class="ez-icon-box"><svg class="ez-i" aria-hidden="true"><use href="#i-user"/></svg></span> Utilisateur</div>
<div class="ez-row"><span class="ez-chip"><svg class="ez-i" aria-hidden="true"><use href="#i-app"/></svg> Applications</span><span class="ez-chip"><svg class="ez-i" aria-hidden="true"><use href="#i-laptop"/></svg> Bureau</span></div></div>
<div class="ez-arrow ez-arrow--both">appels système</div>
<div class="ez-layer ez-tone-purple"><div class="ez-title"><span class="ez-icon-box"><svg class="ez-i" aria-hidden="true"><use href="#i-gear"/></svg></span> Système d’exploitation</div><p class="ez-muted">Services, fichiers et réseau au-dessus du noyau.</p></div>
<div class="ez-arrow ez-arrow--both">interface du noyau</div>
<div class="ez-layer ez-tone-amber"><div class="ez-title"><span class="ez-icon-box"><svg class="ez-i" aria-hidden="true"><use href="#i-cpu"/></svg></span> Kernel</div>
<div class="ez-grid"><div class="ez-card"><strong>Ordonnanceur</strong><span class="ez-muted">processus et threads</span></div><div class="ez-card"><strong>Mémoire virtuelle</strong><span class="ez-muted">pages et protections</span></div><div class="ez-card"><strong>Pilotes</strong><span class="ez-muted">périphériques</span></div></div></div>
<div class="ez-arrow ez-arrow--both">interruptions</div>
<div class="ez-layer ez-tone-green"><div class="ez-title"><span class="ez-icon-box"><svg class="ez-i" aria-hidden="true"><use href="#i-gpu"/></svg></span> Matériel</div>
<div class="ez-row"><span class="ez-node"><svg class="ez-i" aria-hidden="true"><use href="#i-cpu"/></svg> Processeur</span><span class="ez-node"><svg class="ez-i" aria-hidden="true"><use href="#i-memory"/></svg> RAM</span><span class="ez-node"><svg class="ez-i" aria-hidden="true"><use href="#i-disk"/></svg> Disque</span></div></div>
</div>`;

const BUDGET = `<div class="ez-card ez-stack"><h2>Budget mensuel</h2>
<div class="ez-control"><label for="revenu">Revenu <output id="revenu-out">3000 $</output></label><input id="revenu" type="range" min="1000" max="8000" step="100" value="3000"></div>
<div class="ez-control"><label for="loyer">Loyer <output id="loyer-out">1200 $</output></label><input id="loyer" type="range" min="0" max="4000" step="50" value="1200"></div>
<div class="ez-stat"><strong id="reste">1800 $</strong><span>reste chaque mois</span></div></div>
<script>
var revenu = document.getElementById('revenu'), loyer = document.getElementById('loyer');
function update() {
  document.getElementById('revenu-out').value = revenu.value + ' $';
  document.getElementById('loyer-out').value = loyer.value + ' $';
  document.getElementById('reste').textContent = (revenu.value - loyer.value) + ' $';
}
revenu.addEventListener('input', update);
loyer.addEventListener('input', update);
</script>`;

const MERMAID = `flowchart TD
  A[Navigateur] -->|code| B(Serveur OAuth)
  B --> C{Jeton valide ?}
  C -->|Oui| D[API]
  C -->|Non| A`;

const CHART = `<div style="height:240px"><canvas id="ventes" aria-label="Ventes"></canvas></div>
<script>
new Chart(document.getElementById('ventes'), {
  type: 'bar',
  data: { labels: ['Jan', 'Fév', 'Mar'], datasets: [{ label: 'Ventes', data: [12, 19, 7] }, { label: 'Coûts', data: [8, 11, 6] }] },
  options: { maintainAspectRatio: false, animation: false }
});
</script>`;

const CHART_CUSTOM = `<div style="height:200px"><canvas id="opt" aria-label="Option"></canvas><canvas id="el" aria-label="Élément"></canvas><canvas id="ds" aria-label="Jeu"></canvas></div>
<script>
new Chart(document.getElementById('opt'), {
  type: 'bar',
  data: { labels: ['A'], datasets: [{ label: 'A', data: [5] }] },
  options: { maintainAspectRatio: false, animation: false, backgroundColor: '#cc1122' }
});
new Chart(document.getElementById('el'), {
  type: 'bar',
  data: { labels: ['B'], datasets: [{ label: 'B', data: [5] }] },
  options: { maintainAspectRatio: false, animation: false, elements: { bar: { backgroundColor: '#cc1122' } } }
});
new Chart(document.getElementById('ds'), {
  type: 'bar',
  data: { labels: ['C'], datasets: [{ label: 'C', data: [5] }] },
  options: { maintainAspectRatio: false, animation: false, datasets: { bar: { backgroundColor: '#cc1122' } } }
});
</script>`;

const SVG_QUERY_FRAGMENT = `<style>.montant{color:#116633}</style>
<div class="ez-stat"><strong class="montant">42 $</strong></div>
<svg id="own-svg" width="80" height="40"><rect width="80" height="40" fill="currentColor"/></svg>
<svg class="ez-i"><use href="#i-cpu"/></svg>
<output id="found"></output>
<script>document.getElementById('found').textContent = document.querySelector('svg').id;</script>`;

const SVG_QUERY_WHOLE = `<!doctype html><html lang="fr"><head><title>Doc complet</title></head><body>
<svg id="whole-svg" width="80" height="40"><rect width="80" height="40" fill="currentColor"/></svg>
<svg class="ez-i"><use href="#i-bot"/></svg>
<output id="found"></output>
<script>document.getElementById('found').textContent = document.querySelector('svg').id;</script>
</body></html>`;

const PLAIN_HTML = `<h2>Titre libre</h2><h3>Sous-titre</h3><p>Premier paragraphe.</p><p>Second paragraphe.</p>`;

const KV_NARROW = `<dl class="ez-kv"><dt>Authentification utilisateur</dt><dd>Renouvellement automatique obligatoire</dd></dl>`;

// A model's real mistake (#387): a layer wider than tall turns, so its side emojis swing far above and below the stage.
// `stage` opens the box that holds it: an ez-scene must keep the emojis in it, the model's own box lets them out.
const dolphins = (stage: string) => `<div class="ez-stack">
<div class="ez-layer ez-tone-green"><div class="ez-title">Ils encerclent leurs proies</div>
${stage}
<div style="font-size:1.5em;text-align:center">🐟🐟🐟<br>🐟🐟🐟</div>
<div style="position:absolute;inset:5%;animation:tour 9s linear infinite">
<span style="position:absolute;top:0;left:40%;font-size:2.3em">🐬</span>
<span style="position:absolute;bottom:0;left:40%;font-size:2.3em">🐬</span>
<span style="position:absolute;left:12%;top:40%;font-size:2.3em">🐬</span>
<span style="position:absolute;right:12%;top:40%;font-size:2.3em">🐬</span>
</div></div>
Certains dauphins travaillent ensemble pour regrouper les poissons.</div>
<div class="ez-arrow ez-arrow--down"></div>
<div class="ez-layer ez-tone-blue"><div class="ez-title">Ils attrapent leur repas</div></div>
</div>
<style>@keyframes tour{to{transform:rotate(360deg)}}</style>`;
const SCENE = dolphins('<div class="ez-scene" style="height:12em;display:grid;place-items:center">');
const LOOSE_SCENE = dolphins('<div style="position:relative;height:12em;display:grid;place-items:center">');

const GIT_GRAPH = `gitGraph
  commit id: "init"
  branch feat
  checkout feat
  commit id: "kit"`;

const REPLIES = {
  kit: [
    "Voici les couches et un calculateur.",
    fence("visual Couches du système", LAYERS),
    fence("visual Budget mensuel", BUDGET),
    fence("visual Liste étroite", KV_NARROW),
  ].join("\n\n"),
  themed: [
    "Voici un flux et des chiffres.",
    fence("mermaid Flux OAuth", MERMAID),
    fence("visual Ventes", CHART),
    fence("visual Couleurs personnalisées", CHART_CUSTOM),
  ].join("\n\n"),
  compat: [
    "Compatibilité SVG, spécificité et HTML libre.",
    fence("visual Fragment SVG", SVG_QUERY_FRAGMENT),
    fence("visual Document SVG", SVG_QUERY_WHOLE),
    fence("visual HTML libre", PLAIN_HTML),
  ].join("\n\n"),
  git: [
    "Branches.",
    fence("mermaid Historique Git", GIT_GRAPH),
  ].join("\n\n"),
  scene: [
    "Regarde comment ils chassent en équipe.",
    fence("visual La chasse des dauphins", SCENE),
    fence("visual Sans scène", LOOSE_SCENE),
  ].join("\n\n"),
};
/** Each visual: the reply that holds it and its block index. A reply renders at most three. */
const VISUALS = {
  layers: ["kit", 0],
  budget: ["kit", 1],
  kvNarrow: ["kit", 2],
  mermaid: ["themed", 0],
  chart: ["themed", 1],
  chartCustom: ["themed", 2],
  svgFragment: ["compat", 0],
  svgWhole: ["compat", 1],
  plainHtml: ["compat", 2],
  gitGraph: ["git", 0],
  scene: ["scene", 0],
  looseScene: ["scene", 1],
} as const;

/** Loopback, or a document the browser made itself. Anything else is a request the kit must never make. */
function isLocal(url: string): boolean {
  const { protocol, hostname } = new URL(url);
  if (["data:", "blob:", "about:", "file:"].includes(protocol)) return true;
  return protocol === "http:" && hostname === "127.0.0.1";
}

async function openKitLab(page: Page) {
  const dir = mkdtempSync(join(tmpdir(), "ezrabot-visual-kit-"));
  const store: Store = openStore({
    path: join(dir, "mino.sqlite"),
    mascots: loadMascots(join(root, "server/assets/mascots.json")),
  });
  const outer = createServer();
  await new Promise<void>((done) => outer.listen(0, "127.0.0.1", done));
  const port = (outer.address() as AddressInfo).port;
  // The route reads the store only: no turn runs, so the worker and the engine are never called.
  const sessions = createPcSessions({ port });
  const app = createHttpServer({
    sessions,
    store,
    worker: {} as Worker,
    engine: {} as Engine,
    port,
    root: join(root, "server"),
    csrfToken: "kit-test-token",
  });
  await openSession(page.context(), sessions);
  outer.on("request", (req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (url.pathname !== "/kit-host") return void app.emit("request", req, res);
    const src = url.searchParams.get("src") ?? "";
    const background = url.searchParams.get("bg") ?? "#ffffff";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:${background}}iframe{display:block;width:100%;height:1100px;border:0}</style></head>` +
        `<body><iframe sandbox="allow-scripts" title="Visuel" src="${src.replace(/"/g, "&quot;")}"></iframe></body></html>`,
    );
  });

  const requests: string[] = [];
  const errors: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.context().route(
    (url) => !isLocal(url.href),
    (route) => route.abort("blockedbyclient"),
  );

  const seed = (reply: string) => {
    const outcome = store.dispatch({
      type: "message.send",
      requestId: randomUUID(),
      botId: store.view().activeBotId,
      text: "Montre-moi le kit.",
      attachments: [],
    });
    if (!outcome.ok) throw new Error(outcome.message);
    const claim = store.claimNext("chat");
    if (!claim) throw new Error("Aucun tour à répondre.");
    store.finishJob(claim, {
      kind: "succeeded",
      reply: { reply, deliverable: null },
      used: { model: "m", effort: "low", speed: "standard" },
      threadId: "t",
      turnId: randomUUID(),
    });
    const message = store
      .view()
      .messages.find((m) => m.role === "assistant" && m.text === reply);
    if (!message?.visualsAllowed)
      throw new Error("La réponse ne rend pas ses visuels.");
    return message.id;
  };
  const messageIds = {
    kit: seed(REPLIES.kit),
    themed: seed(REPLIES.themed),
    compat: seed(REPLIES.compat),
    git: seed(REPLIES.git),
    scene: seed(REPLIES.scene),
  };

  return {
    requests,
    errors,
    external: () => requests.filter((url) => !isLocal(url)),
    /** The sandboxed document of one block, framed at the page's width on the theme's background. */
    async frame(visual: keyof typeof VISUALS, theme: Theme): Promise<Frame> {
      const [reply, index] = VISUALS[visual];
      const path = `/api/messages/${messageIds[reply]}/visuals/${index}`;
      const host = new URL(`http://127.0.0.1:${port}/kit-host`);
      host.searchParams.set("src", `${path}?theme=${theme}`);
      host.searchParams.set("bg", VISUAL_THEME_TOKENS[theme].bg);
      await page.goto(host.href);
      await expect
        .poll(() => page.frames().some((f) => f.url().includes(path)))
        .toBe(true);
      const frame = page.frames().find((f) => f.url().includes(path))!;
      await frame.waitForLoadState("load");
      return frame;
    },
    async close() {
      await new Promise<void>((done) => {
        outer.closeAllConnections();
        outer.close(() => done());
      });
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type KitLab = Awaited<ReturnType<typeof openKitLab>>;

const test = base.extend<{ lab: KitLab }>({
  lab: async ({ page }, use) => {
    const lab = await openKitLab(page);
    try {
      await use(lab);
      expect(lab.errors).toEqual([]);
      expect(lab.external()).toEqual([]);
    } finally {
      await lab.close();
    }
  },
});

type Layout = {
  scrollWidth: number;
  clientWidth: number;
  outside: string[];
  brokenWords: string[];
  lowContrast: string[];
  icons: { width: number; height: number; drawn: number }[];
  kit: boolean;
  scripts: number;
};

/**
 * What the page shows: horizontal overflow, words cut because they are wider than their box, text under 4.5:1 against the first opaque
 * background behind it (`fallback` past the document), and the size of each icon and of the symbol it draws.
 */
function measureLayout(fallback: string): Layout {
  const rgb = (color: string): number[] | null => {
    const parts = color.match(/[\d.]+/g)?.map(Number);
    if (!parts || parts.length < 3) return null;
    if (parts.length > 3 && parts[3] === 0) return null;
    return color.startsWith("color(srgb ")
      ? parts.slice(0, 3).map((v) => v * 255)
      : parts.slice(0, 3);
  };
  const hex = (value: string) =>
    [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16));
  const luminance = (channels: number[]) => {
    const [r, g, b] = channels.map((c) => {
      const v = c / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const backgroundOf = (element: Element | null): number[] => {
    for (let node = element; node; node = node.parentElement) {
      const found = rgb(getComputedStyle(node).backgroundColor);
      if (found) return found;
    }
    return hex(fallback);
  };
  const doc = document.documentElement;
  const clientWidth = doc.clientWidth;
  const visible = [...document.body.querySelectorAll("*")].filter(
    (element) => !element.closest(".ez-sprite, script, style"),
  );
  const outside = visible
    .filter(
      (element) => element.getBoundingClientRect().right > clientWidth + 0.5,
    )
    .map((element) => element.outerHTML.slice(0, 80));

  const texts: Text[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement?.closest(".ez-sprite, script, style"))
      texts.push(node as Text);
  }
  const lowContrast: string[] = [];
  for (const node of texts) {
    const text = node.textContent ?? "";
    if (!text.trim()) continue;
    const ink = rgb(getComputedStyle(node.parentElement!).color)!;
    const [hi, lo] = [
      luminance(ink),
      luminance(backgroundOf(node.parentElement)),
    ].sort((a, b) => b - a) as [number, number];
    const ratio = (hi + 0.05) / (lo + 0.05);
    if (ratio < 4.5) lowContrast.push(`${text.trim()} ${ratio.toFixed(2)}`);
  }
  // A hyphenated word shows its hyphen and is fine. With hyphenation off, a word still on two lines is wider than its box.
  const noHyphens = document.createElement("style");
  noHyphens.textContent =
    "*{hyphens:manual!important;-webkit-hyphens:manual!important}";
  document.head.append(noHyphens);
  const brokenWords: string[] = [];
  for (const node of texts) {
    for (const word of (node.textContent ?? "").matchAll(/\S+/g)) {
      const range = document.createRange();
      range.setStart(node, word.index!);
      range.setEnd(node, word.index! + word[0].length);
      const lines = new Set(
        [...range.getClientRects()]
          .filter((r) => r.width > 0)
          .map((r) => Math.round(r.top)),
      );
      if (lines.size > 1) brokenWords.push(word[0]);
    }
  }
  noHyphens.remove();
  const icons = [...document.querySelectorAll("svg.ez-i")].map((svg) => {
    const box = svg.getBoundingClientRect();
    const use = svg.querySelector("use") as SVGGraphicsElement | null;
    const drawn = use ? use.getBBox().width * use.getBBox().height : 0;
    return { width: box.width, height: box.height, drawn };
  });
  return {
    scrollWidth: doc.scrollWidth,
    clientWidth,
    outside,
    brokenWords,
    lowContrast,
    icons,
    kit: document.querySelector('style[data-ez-kit="1"]') !== null,
    scripts: document.querySelectorAll("script").length,
  };
}

function expectReadable(layout: Layout, label: string) {
  expect(layout.kit, label).toBe(true);
  expect(layout.scrollWidth, label).toBeLessThanOrEqual(layout.clientWidth);
  expect(layout.outside, label).toEqual([]);
  expect(layout.brokenWords, label).toEqual([]);
  expect(layout.lowContrast, label).toEqual([]);
  expect(layout.icons.length, label).toBe(9);
  for (const icon of layout.icons) {
    expect(icon.width, label).toBeGreaterThan(0);
    expect(icon.height, label).toBeGreaterThan(0);
    expect(Math.abs(icon.width - icon.height), `${label}: square icon`).toBeLessThan(2);
    expect(icon.height, `${label}: compact icon height`).toBeLessThan(32);
    expect(
      icon.drawn,
      `${label}: the <use> draws its Lucide symbol`,
    ).toBeGreaterThan(0);
  }
}

test("le schéma en couches reste lisible à 360 et 760 px, en clair et en sombre, avec ses icônes Lucide", async ({
  page,
  lab,
}) => {
  mkdirSync(EVIDENCE, { recursive: true });
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 1100 });
      const frame = await lab.frame("layers", theme);
      await expect(frame.locator(".ez-stack")).toBeVisible();
      expect(
        await frame.evaluate(
          () => getComputedStyle(document.querySelector(".ez-grid")!).display,
        ),
      ).toBe("grid");
      expect(
        await frame.evaluate(
          () =>
            getComputedStyle(document.querySelector(".ez-arrow")!, "::before")
              .content,
        ),
      ).toBe('"↕"');
      expectReadable(
        await frame.evaluate(measureLayout, VISUAL_THEME_TOKENS[theme].bg),
        `${theme} ${width}px`,
      );
      await page.screenshot({
        path: `${EVIDENCE}/couches-${theme}-${width}.png`,
        fullPage: true,
      });
    }
  }
});

test("l’export HTML du schéma en couches s’ouvre en file:// avec le kit et les icônes, sans script ni réseau", async ({
  page,
  lab,
}) => {
  mkdirSync(EVIDENCE, { recursive: true });
  const responses: string[] = [];
  page.on("response", (response) => {
    if (!/^(?:file|data):/.test(response.url())) responses.push(response.url());
  });
  for (const theme of THEMES) {
    const file = resolve(EVIDENCE, `couches-${theme}.html`);
    writeFileSync(
      file,
      buildStaticVisualExportHtml({
        kind: "visual",
        title: "Couches du système",
        code: LAYERS,
        theme,
      }),
    );
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 1100 });
      await page.goto(pathToFileURL(file).href);
      await expect(page.locator(".ez-stack")).toBeVisible();
      const layout = await page.evaluate(
        measureLayout,
        VISUAL_THEME_TOKENS[theme].bg,
      );
      expect(layout.scripts).toBe(0);
      expectReadable(layout, `export ${theme} ${width}px`);
      await page.screenshot({
        path: `${EVIDENCE}/export-couches-${theme}-${width}.png`,
        fullPage: true,
      });
    }
  }
  const budgetFile = resolve(EVIDENCE, "export-budget-light.html");
  writeFileSync(
    budgetFile,
    buildStaticVisualExportHtml({
      kind: "visual",
      title: "Budget mensuel",
      code: BUDGET,
      theme: "light",
    }),
  );
  await page.goto(pathToFileURL(budgetFile).href);
  await expect(page.locator("output")).toHaveCount(2);
  expect(responses).toEqual([]);
  expect(lab.requests.filter((url) => !url.startsWith("file:"))).toEqual([]);
});

test("le calculateur de budget suit son curseur à 360 et 760 px, en clair et en sombre, sans débordement", async ({
  page,
  lab,
}) => {
  mkdirSync(EVIDENCE, { recursive: true });
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 1100 });
      const frame = await lab.frame("budget", theme);
      const revenu = frame.locator("#revenu");
      await expect(revenu).toBeVisible();
      expect(
        await revenu.evaluate((el) => getComputedStyle(el).accentColor),
      ).not.toBe("auto");
      await revenu.focus();
      await revenu.press("End");
      await expect(frame.locator("#revenu-out")).toHaveText("8000 $");
      await expect(frame.locator("#reste")).toHaveText("6800 $");
      await revenu.press("ArrowLeft");
      await expect(frame.locator("#revenu-out")).toHaveText("7900 $");
      await frame.locator("#loyer").focus();
      await frame.locator("#loyer").press("Home");
      await expect(frame.locator("#loyer-out")).toHaveText("0 $");
      await expect(frame.locator("#reste")).toHaveText("7900 $");
      const dims = await frame.evaluate(() => [
        document.documentElement.scrollWidth,
        document.documentElement.clientWidth,
      ]);
      expect(dims[0]).toBeLessThanOrEqual(dims[1]!);
      if (width === 360)
        await page.screenshot({
          path: `${EVIDENCE}/budget-${theme}.png`,
          fullPage: true,
        });
    }
  }
});

/**
 * Every running animation is paused at `steps` points of its cycle. At each, what an animated element or one of its
 * descendants paints (its box cut by each ancestor that clips it) must stay inside its ez-scene, or its card without one.
 * A positioned box is clipped only from its containing block up: a positioned or transformed ancestor for `absolute`, a
 * transformed one for `fixed`. A box that paints nothing, such as a transparent wrapper, is measured too: the measure
 * errs toward an escape. `measured` counts the boxes checked.
 * scripts/eval-visual-kit.mjs keeps a copy of this measure: change both.
 */
function escapesFromScene(steps: number): { measured: number; escapes: string[] } {
  const animations = document.getAnimations();
  const escapes: string[] = [];
  let measured = 0;
  const holds = (style: CSSStyleDeclaration, position: string) =>
    position === "fixed"
      ? style.transform !== "none"
      : position !== "absolute" || style.position !== "static" || style.transform !== "none";
  for (let step = 0; step < steps; step += 1) {
    for (const animation of animations) {
      const duration = Number(animation.effect?.getComputedTiming().duration) || 0;
      animation.pause();
      animation.currentTime = (duration * step) / steps;
    }
    for (const animation of animations) {
      const target = (animation.effect as KeyframeEffect | null)?.target;
      const holder = target?.parentElement;
      const limit = holder?.closest(".ez-scene") ?? holder?.closest(".ez-layer, .ez-card");
      if (!target || !limit) continue;
      const bounds = limit.getBoundingClientRect();
      for (const element of [target, ...target.querySelectorAll("*")]) {
        let { left, top, right, bottom } = element.getBoundingClientRect();
        let position = getComputedStyle(element).position;
        for (let clip = element.parentElement; clip; clip = clip.parentElement) {
          const style = getComputedStyle(clip);
          if (holds(style, position)) {
            if (style.overflow !== "visible") {
              const box = clip.getBoundingClientRect();
              left = Math.max(left, box.left);
              top = Math.max(top, box.top);
              right = Math.min(right, box.right);
              bottom = Math.min(bottom, box.bottom);
            }
            position = style.position;
          }
          if (clip === limit) break;
        }
        measured += 1;
        if (right <= left || bottom <= top) continue;
        const out = Math.max(bounds.left - left, bounds.top - top, right - bounds.right, bottom - bounds.bottom);
        if (out > 0.5) escapes.push(`${element.textContent?.trim() || element.tagName} à ${step}/${steps} : ${Math.round(out)} px`);
      }
    }
  }
  return { measured, escapes };
}

test("une animation placée dans ez-scene ne peint rien hors de sa scène à 360 et 760 px, en clair et en sombre (#387)", async ({
  page,
  lab,
}) => {
  mkdirSync(EVIDENCE, { recursive: true });
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 1100 });
      const label = `${theme} ${width}px`;
      // The same animation in the model's own box escapes: the measure sees an escape when there is one.
      const loose = await (await lab.frame("looseScene", theme)).evaluate(escapesFromScene, 8);
      expect(loose.measured, label).toBeGreaterThan(0);
      expect(loose.escapes.length, label).toBeGreaterThan(0);
      const frame = await lab.frame("scene", theme);
      await expect(frame.locator(".ez-scene")).toBeVisible();
      const scene = await frame.evaluate(escapesFromScene, 8);
      expect(scene.measured, label).toBe(loose.measured);
      expect(scene.escapes, label).toEqual([]);
      if (width === 360)
        await page.screenshot({ path: `${EVIDENCE}/scene-${theme}.png`, fullPage: true });
    }
  }
});

test("le sprite ne détourne pas querySelector('svg') et la spécificité du kit cède devant une classe du visuel", async ({
  page,
  lab,
}) => {
  await page.setViewportSize({ width: 760, height: 900 });
  for (const [visual, expectedId] of [
    ["svgFragment", "own-svg"],
    ["svgWhole", "whole-svg"],
  ] as const) {
    const frame = await lab.frame(visual, "light");
    await expect(frame.locator("#found")).toHaveText(expectedId);
    const drawn = await frame.evaluate(() => {
      const use = document.querySelector("svg.ez-i use") as SVGGraphicsElement | null;
      return use ? use.getBBox().width * use.getBBox().height : 0;
    });
    expect(drawn, visual).toBeGreaterThan(0);
    if (visual === "svgFragment") {
      expect(
        await frame.evaluate(
          () => getComputedStyle(document.querySelector(".montant")!).color,
        ),
      ).toBe("rgb(17, 102, 51)");
    }
  }

  // Plain HTML without kit classes keeps browser heading hierarchy and paragraph margins.
  const plain = await lab.frame("plainHtml", "light");
  const typo = await plain.evaluate(() => {
    const h3 = parseFloat(getComputedStyle(document.querySelector("h3")!).fontSize);
    const p = document.querySelectorAll("p");
    const pSize = parseFloat(getComputedStyle(p[0]!).fontSize);
    const pGap =
      p[1]!.getBoundingClientRect().top - p[0]!.getBoundingClientRect().bottom;
    return { h3, pSize, pGap };
  });
  expect(typo.h3).toBeGreaterThan(typo.pSize);
  expect(typo.pGap).toBeGreaterThan(8);

  // Narrow .ez-kv stays two-column (term and definition on the same row) at 280px without breaking words mid-word.
  await page.setViewportSize({ width: 280, height: 600 });
  const kv = await lab.frame("kvNarrow", "light");
  const kvRow = await kv.evaluate(() => {
    const dt = document.querySelector(".ez-kv dt")!.getBoundingClientRect();
    const dd = document.querySelector(".ez-kv dd")!.getBoundingClientRect();
    return { sameRow: Math.abs(dt.top - dd.top) <= 2, sideBySide: dd.left >= dt.right };
  });
  expect(kvRow).toEqual({ sameRow: true, sideBySide: true });
  const kvLayout = await kv.evaluate(
    measureLayout,
    VISUAL_THEME_TOKENS.light.bg,
  );
  expect(kvLayout.scrollWidth).toBeLessThanOrEqual(kvLayout.clientWidth);
  expect(kvLayout.brokenWords).toEqual([]);
});

test("Chart.js et Mermaid prennent les jetons du thème, en clair et en sombre", async ({
  page,
  lab,
}) => {
  await page.setViewportSize({ width: 760, height: 1100 });
  for (const theme of THEMES) {
    const tokens = VISUAL_THEME_TOKENS[theme];
    const toRgb = (hex: string) =>
      `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;

    const chart = await lab.frame("chart", theme);
    await expect(chart.locator("canvas#ventes")).toBeVisible();
    const state = await chart.evaluate(() => {
      const Chart = (window as unknown as { Chart: any }).Chart;
      const instance = Chart.getChart(document.getElementById("ventes"));
      return {
        paletteGlobal: "ezChartPalette" in window,
        color: Chart.defaults.color,
        border: Chart.defaults.borderColor,
        tick: instance.options.scales.x.ticks.color,
        grid: instance.options.scales.y.grid.color,
        datasets: instance.data.datasets.map((d: any) => d.backgroundColor),
      };
    });
    expect(state).toEqual({
      paletteGlobal: false,
      color: tokens.ink,
      border: tokens.border,
      tick: tokens["ink-soft"],
      grid: tokens.border,
      datasets: VISUAL_CHART_PALETTE[theme].slice(0, 2),
    });

    const customChart = await lab.frame("chartCustom", theme);
    await expect(customChart.locator("canvas#opt")).toBeVisible();
    const customColors = await customChart.evaluate(() => {
      const Chart = (window as unknown as { Chart: any }).Chart;
      return ["opt", "el", "ds"].map((id) => {
        const c = Chart.getChart(document.getElementById(id));
        return c.getDatasetMeta(0).data[0].options.backgroundColor;
      });
    });
    expect(customColors).toEqual(["#cc1122", "#cc1122", "#cc1122"]);

    const diagram = await lab.frame("mermaid", theme);
    await expect(diagram.locator("#root svg")).toBeVisible();
    await expect(diagram.locator(".ez-error")).toHaveCount(0);
    const colors = await diagram.evaluate(() => {
      const shape = document.querySelector(
        "#root svg .node rect, #root svg .node polygon, #root svg .node path",
      )!;
      const label = document.querySelector(
        "#root svg .node text, #root svg .node tspan",
      )!;
      return {
        fill: getComputedStyle(shape).fill,
        stroke: getComputedStyle(shape).stroke,
        text: getComputedStyle(label).fill,
      };
    });
    expect(colors).toEqual({
      fill: toRgb(tokens["accent-surface"]),
      stroke: toRgb(tokens.accent),
      text: toRgb(tokens.ink),
    });
    await page.screenshot({
      path: `${EVIDENCE}/mermaid-${theme}.png`,
      fullPage: true,
    });

    const gitDiagram = await lab.frame("gitGraph", theme);
    await expect(gitDiagram.locator("#root svg")).toBeVisible();
    await expect(gitDiagram.locator(".ez-error")).toHaveCount(0);
    const branchContrast = await gitDiagram.evaluate(() => {
      const rgb = (c: string) =>
        (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
      const lum = (ch: number[]) => {
        const [r, g, b] = ch.map((v) => {
          const n = v / 255;
          return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
        }) as [number, number, number];
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const ratio = (a: number[], b: number[]) => {
        const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
        return (hi + 0.05) / (lo + 0.05);
      };
      const rects = [...document.querySelectorAll("#root svg rect.branchLabelBkg")];
      const labels = [...document.querySelectorAll("#root svg .branchLabel text")];
      return labels.map((label, i) => {
        const bg = rects[i] ? getComputedStyle(rects[i]!).fill : "rgb(0,0,0)";
        const fg = getComputedStyle(label).fill;
        return ratio(rgb(fg), rgb(bg));
      });
    });
    expect(branchContrast.length).toBeGreaterThanOrEqual(2);
    for (const r of branchContrast) expect(r, `gitGraph ${theme}`).toBeGreaterThanOrEqual(4.5);
  }
});
