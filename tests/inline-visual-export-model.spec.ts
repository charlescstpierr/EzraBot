import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import {
  STATIC_EXPORT_CSP,
  buildStaticVisualExportHtml,
  sanitizeCss,
  sanitizeStaticVisualMarkup,
  visualExportFilename,
} from "../src/chat/visual-export";
import { stripMarkdownForSpeech } from "../src/chat/voice";
import { VISUAL_THEME_TOKENS } from "../server/src/visual-renderer";
import { VISUAL_ICON_SPRITE, VISUAL_KIT_STYLE } from "../server/src/visual-kit";

const EVIDENCE = "test-results/inline-visual-export";
const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** Payloads that must lose every way to run code or reach the network. */
const ATTACKS = [
  `<script>window.__pwned = "script"</script>`,
  `<ScRiPt src="https://evil.example/x.js"></ScRiPt>`,
  `<img src=x onerror="window.__pwned='img'">`,
  `<svg onload="window.__pwned='svg'"><circle onclick="x()" r="5"/></svg>`,
  `<iframe src="https://evil.example"></iframe>`,
  `<iframe srcdoc="<script>parent.__pwned=1</script>"></iframe>`,
  `<object data="https://evil.example/x"></object>`,
  `<embed src="https://evil.example/x">`,
  `<svg><foreignObject><div onclick="x()">fo</div></foreignObject></svg>`,
  `<link rel="stylesheet" href="http://evil.example/x.css">`,
  `<base href="http://evil.example/">`,
  `<meta http-equiv="refresh" content="0;url=https://evil.example">`,
  `<a href="javascript:window.__pwned='a'">lien</a>`,
  `<a href="&#106;avascript:alert(1)">lien codé</a>`,
  `<img src="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">`,
  `<img src="data:image/svg+xml;base64,PHN2Zy8+">`,
  `<div style="background:url(https://evil.example/x.png)">css</div>`,
  `<div style="background:u\\rl(https://evil.example/y.png)">css échappé</div>`,
  `<div style="width:expression(alert(1))">ie</div>`,
  `<style>@import url(https://evil.example/x.css); .a{background:url('https://evil.example/z.png')} .b{behavior:url(x.htc);-moz-binding:url(x.xml)}</style>`,
  `<svg><use href="https://evil.example/x.svg#a"/><use xlink:href="data:image/svg+xml,x"/></svg>`,
  `<svg><animate attributeName="href" to="javascript:alert(1)"/><set attributeName="onmouseover" to="alert(1)"/></svg>`,
  `<svg><a href="javascript:alert(1)"><text>svg a</text></a></svg>`,
  `<svg><rect fill="url(https://evil.example/p.svg#x)" width="1" height="1"/></svg>`,
  `<svg></p><style><a id="</style><img src=1 onerror=alert(1)>"></svg>`,
  `<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>`,
  `<template><script>alert(1)</script></template>`,
  `<math><mtext><table><mglyph><style><img src=x onerror=alert(1)></style></mglyph></table></mtext></math>`,
  `<form action="https://evil.example"><input formaction="https://evil.example"><button onclick="x()">Envoyer</button></form>`,
].join("\n");

const SAFE = `<!doctype html><html><head><title>Ventes</title>
<style>.card{color:#333;background:url(data:image/png;base64,AAAA)} .a > .b{fill:url(#g)}</style></head>
<body>
<section class="card" aria-label="Résumé"><h2>Ventes du trimestre</h2>
<table><thead><tr><th scope="col">Mois</th><th>Total</th></tr></thead>
<tbody><tr><td colspan="2">Janvier &amp; février</td></tr></tbody></table>
<details open><summary>Détails</summary><p>Texte <strong>clé</strong></p></details>
<img src="${PNG}" alt="Point">
<svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient><symbol id="icon"><circle cx="5" cy="5" r="4"/></symbol></defs>
<rect width="10" height="10" fill="url(#g)"/><path d="M0 0L10 10" stroke="black"/><use href="#icon"/><text x="1" y="9">Axe</text></svg>
</section></body></html>`;

test("le filtre retire tout ce qui peut exécuter du code ou joindre le réseau", () => {
  const clean = sanitizeStaticVisualMarkup(ATTACKS).toLowerCase();
  for (const forbidden of [
    "<script",
    "<iframe",
    "<object",
    "<embed",
    "<foreignobject",
    "<link",
    "<base",
    "<meta",
    "<form",
    "<input",
    "<button",
    "<a ",
    "<animate",
    "<set",
    "<template",
    "<math",
    "<noscript",
    "javascript:",
    "evil.example",
    "data:text/html",
    "data:image/svg+xml",
    "expression(",
    "@import",
    "behavior",
    "-moz-binding",
    "srcdoc",
    "formaction",
  ])
    expect(clean, forbidden).not.toContain(forbidden);
  expect(clean).not.toMatch(/\son[a-z-]*\s*=/);
  // The text of an unwrapped element stays readable.
  expect(clean).toContain("envoyer");
  expect(clean).toContain("lien codé");
});

test("le filtre garde les tableaux, les styles sûrs, le SVG et les images raster", () => {
  const clean = sanitizeStaticVisualMarkup(SAFE);
  expect(clean).not.toContain("<title>");
  expect(clean).not.toContain("<html");
  expect(clean).toContain(
    `<style>.card{color:#333;background:url(data:image/png;base64,AAAA)} .a > .b{fill:url(#g)}</style>`,
  );
  expect(clean).toContain(`<section class="card" aria-label="Résumé">`);
  expect(clean).toContain(`<th scope="col">Mois</th>`);
  expect(clean).toContain(`<td colspan="2">Janvier &amp; février</td>`);
  expect(clean).toContain(`<details open="">`);
  expect(clean).toContain(`<img src="${PNG}" alt="Point">`);
  expect(clean).toContain(
    `<lineargradient id="g"><stop offset="0" stop-color="red" /></lineargradient>`,
  );
  expect(clean).toContain(`<rect width="10" height="10" fill="url(#g)" />`);
  expect(clean).toContain(`<use href="#icon" />`);
  expect(clean).toContain(`<text x="1" y="9">Axe</text>`);
  expect(sanitizeStaticVisualMarkup(`<svg><use href="&#35;icon"/></svg>`)).toBe(
    `<svg><use href="#icon" /></svg>`,
  );
  expect(sanitizeStaticVisualMarkup("a < b & <div>c")).toBe(
    "a &lt; b &amp; <div>c</div>",
  );
});

test("le CSS filtré ne charge rien et ne peut pas fermer sa balise", () => {
  expect(sanitizeCss("a{background:url( 'https://x.example/a.png' )}")).toBe(
    "a{background:none}",
  );
  expect(sanitizeCss("a{b:ex/**/pression(1)}")).toBe("a{b:invalid(1)}");
  expect(sanitizeCss("a{content:'</style><script>'}")).toBe(
    "a{content:'/style>script>'}",
  );
  expect(
    sanitizeCss("a{background:image-set('https://x.example/a.png' 1x)}"),
  ).toBe("a{background:invalid('https://x.example/a.png' 1x)}");
  expect(
    sanitizeCss("a{fill:url('#g');background:url(data:image/png;base64,AA)}"),
  ).toBe("a{fill:url('#g');background:url(data:image/png;base64,AA)}");
});

test("le fichier exporté porte la CSP sans script et choisit l’aperçu figé avant le code", () => {
  const base = { title: `Plan <"A&B">`, theme: "dark" as const };
  const visual = buildStaticVisualExportHtml({
    ...base,
    kind: "visual",
    code: SAFE + ATTACKS,
  });
  expect(visual.startsWith('<!doctype html>\n<html lang="fr">')).toBe(true);
  expect(visual).toContain(
    `<meta http-equiv="Content-Security-Policy" content="${STATIC_EXPORT_CSP}">`,
  );
  expect(STATIC_EXPORT_CSP).toContain("script-src 'none'");
  expect(visual).toContain(`<meta name="referrer" content="no-referrer">`);
  expect(visual).toContain("<title>Plan &lt;&quot;A&amp;B&quot;&gt;</title>");
  expect(visual).toContain("--ez-background:#0b0b0c;");
  expect(visual).toContain("Ventes du trimestre");
  expect(visual.toLowerCase()).not.toContain("<script");

  const mermaid = buildStaticVisualExportHtml({
    ...base,
    kind: "mermaid",
    code: "graph TD; A-->B<script>",
  });
  expect(mermaid).toContain(
    "<pre><code>graph TD; A--&gt;B&lt;script&gt;</code></pre>",
  );

  const png = buildStaticVisualExportHtml({
    ...base,
    kind: "mermaid",
    code: "graph TD",
    snapshot: { format: "png", data: PNG },
  });
  expect(png).toContain(
    `<figure><img src="${PNG}" alt="Plan &lt;&quot;A&amp;B&quot;&gt;"></figure>`,
  );
  const forged = buildStaticVisualExportHtml({
    ...base,
    kind: "mermaid",
    code: "graph TD",
    snapshot: { format: "png", data: `${PNG}" onerror="alert(1)` },
  });
  expect(forged).not.toContain("onerror");
  expect(forged).toContain("<pre><code>graph TD</code></pre>");

  const svg = buildStaticVisualExportHtml({
    ...base,
    kind: "mermaid",
    code: "graph TD",
    snapshot: {
      format: "svg",
      data: `<svg onload="alert(1)"><style>#m{fill:red}</style><g><text>Nœud</text></g><script>alert(1)</script></svg>`,
    },
  });
  expect(svg).toContain(
    "<svg><style>#m{fill:red}</style><g><text>Nœud</text></g></svg>",
  );
});

test("le fichier exporté porte les mêmes jetons --ez-* que le cadre en direct", () => {
  for (const [theme, tokens] of Object.entries(VISUAL_THEME_TOKENS)) {
    const exported = buildStaticVisualExportHtml({
      kind: "visual",
      title: "Carte",
      code: '<p style="color:var(--ez-ink);background:var(--ez-bg)">x</p>',
      theme: theme as "light" | "dark",
    });
    expect(exported).toContain(`color-scheme:${theme};`);
    for (const [name, value] of Object.entries(tokens))
      expect(exported, `${theme} --ez-${name}`).toContain(
        `--ez-${name}:${value};`,
      );
    expect(exported).toContain(`--ez-ink:${tokens.ink};`);
    expect(exported).toContain(`--ez-bg:${tokens.bg};`);
    expect(exported).toContain("--ez-foreground:");
  }
});

test('le fichier exporté porte le kit et ses icônes, et garde <use href="#i-cpu"/> inerte', () => {
  const code = `<div class="ez-stack"><div class="ez-layer"><div class="ez-title"><svg class="ez-i"><use href="#i-cpu"/></svg> Noyau</div></div>
<div class="ez-control"><label>Budget <output>500</output></label><input type="range" min="0" max="1000" oninput="x()"><button onclick="x()">Calculer</button></div>
<svg class="ez-i"><use href="https://evil.example/s.svg#i-cpu"/><use xlink:href="#i-bot"/></svg></div>`;
  const exported = buildStaticVisualExportHtml({
    kind: "visual",
    title: "Couches",
    code,
    theme: "light",
  });
  expect(exported.split(VISUAL_KIT_STYLE)).toHaveLength(2);
  expect(exported.indexOf(VISUAL_KIT_STYLE)).toBeLessThan(
    exported.indexOf("</head>"),
  );
  expect(exported).toContain(`<body>\n<div class="ez-stack">`);
  expect(exported).toContain(`\n${VISUAL_ICON_SPRITE}\n</body>`);
  expect(exported).toContain(
    '<svg class="ez-i"><use href="#i-cpu" /></svg> Noyau',
  );
  expect(exported).toContain('<use xlink:href="#i-bot" />');
  for (const snapshot of [
    { format: "svg" as const, data: "<svg><g></g></svg>" },
    { format: "png" as const, data: PNG },
  ])
    expect(
      buildStaticVisualExportHtml({
        kind: "mermaid",
        title: "Flux",
        code: "graph TD",
        theme: "light",
        snapshot,
      }),
      "a snapshot draws no icon, so it gets no sprite",
    ).not.toContain("ez-sprite");
  expect(exported).not.toContain("evil.example");
  expect(exported).toContain("Budget <output>500</output>");
  expect(exported).toContain("Calculer");
  expect(exported.toLowerCase()).not.toMatch(
    /<(?:input|button|script)\b|\son\w+=/,
  );
});

test("le fichier exporté s’ouvre en file:// sans exécuter de script ni appeler le réseau", async ({
  page,
}) => {
  mkdirSync(EVIDENCE, { recursive: true });
  const exported = buildStaticVisualExportHtml({
    kind: "visual",
    title: "Ventes",
    code: SAFE + ATTACKS,
    theme: "light",
  });
  // A filter bypass would still meet the CSP: this copy smuggles a script past the filter on purpose.
  const smuggled = exported.replace(
    "<body>",
    `<body><script>window.__pwned = "csp"</script><img src="https://evil.example/p.png">`,
  );
  const requests: string[] = [];
  const dialogs: string[] = [];
  // Chromium announces a request before the CSP refuses it: only one that got a response reached the network.
  const blocked: string[] = [];
  page.on("response", (response) => {
    if (!/^(?:file|data):/.test(response.url())) requests.push(response.url());
  });
  page.on("requestfailed", (request) =>
    blocked.push(`${request.url()} ${request.failure()?.errorText}`),
  );
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  for (const [name, html] of [
    ["export.html", exported],
    ["smuggled.html", smuggled],
  ] as const) {
    const file = resolve(EVIDENCE, name);
    writeFileSync(file, html);
    await page.goto(pathToFileURL(file).href);
    await expect(
      page.getByRole("heading", { name: "Ventes du trimestre" }),
    ).toBeVisible();
    await expect(page.locator("svg text").first()).toHaveText("Axe");
    expect(
      await page.evaluate(() => (window as { __pwned?: unknown }).__pwned),
    ).toBeUndefined();
    if (name === "export.html") {
      expect(
        await page.evaluate(() =>
          [...document.querySelectorAll("*")].some(
            (element) =>
              /^(script|iframe|object|embed|foreignobject|a|form|input|button)$/i.test(
                element.localName,
              ) ||
              [...element.attributes].some((attribute) =>
                attribute.name.toLowerCase().startsWith("on"),
              ),
          ),
        ),
      ).toBe(false);
      await page.screenshot({ path: `${EVIDENCE}/export.png`, fullPage: true });
    }
  }
  expect(requests).toEqual([]);
  expect(blocked).toEqual(["https://evil.example/p.png csp"]);
  expect(dialogs).toEqual([]);
});

test("le nom du fichier exporté est court, sans accent ni caractère spécial", () => {
  expect(visualExportFilename("Architecture", 0)).toBe(
    "visuel-architecture-1.html",
  );
  expect(visualExportFilename("Évolution des coûts : 2026 / T3 !", 2)).toBe(
    "visuel-evolution-des-couts-2026-t3-3.html",
  );
  expect(visualExportFilename("…", 1)).toBe("visuel-2.html");
  expect(visualExportFilename("a".repeat(200), 0)).toBe(
    `visuel-${"a".repeat(60)}-1.html`,
  );
});

test("la lecture vocale annonce chaque visuel par son titre, jamais par son code", () => {
  expect(
    stripMarkdownForSpeech(
      [
        "Voici le plan.",
        "",
        "```mermaid Architecture",
        "graph TD; A-->B",
        "```",
        "",
        "Et le tableau :",
        "",
        "```visual",
        "<title>Ventes</title><script>secret()</script>",
        "```",
        "",
        "```mermaid",
        "graph LR; X-->Y",
        "```",
        "",
        "```ts",
        "const secret = 1;",
        "```",
      ].join("\n"),
    ),
  ).toBe(
    "Voici le plan. Visuel : Architecture. Et le tableau : Visuel : Ventes. Visuel : Diagramme. Bloc de code.",
  );
  // A fence cut off mid-reply is named incomplete, as on the screen; its code is never read.
  expect(stripMarkdownForSpeech("```visual\n<div>sans fin")).toBe(
    "Visuel incomplet : Visuel intégré.",
  );
});
