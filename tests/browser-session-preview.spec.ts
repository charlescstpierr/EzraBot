import { expect, test, type Page } from "@playwright/test";
import { build } from "esbuild";
import { join } from "node:path";

// The conversation's browser card alone, with its styles, over a fake fetch: the test sets the session list and writes
// each SSE event of each `/stream` itself. No server, no container. A loopback origin keeps the page a secure context.
const ORIGIN = "http://127.0.0.1:4399/__bsp";
const root = join(import.meta.dirname, "..");
const ENTRY = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { BrowserSessionCard } from "./src/browser-session/index.tsx";

const calls = [];
const opened = [];
const streams = {};
const state = { sessions: window.__seed, refuse: {} };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
window.fetch = async (url, init = {}) => {
  const at = new URL(url, location.href);
  const kind = at.pathname.split("/").at(-1);
  calls.push({ method: init.method ?? "GET", path: at.pathname + at.search, body: init.body ? JSON.parse(init.body) : null });
  if (kind === "stream") {
    const id = at.pathname.split("/").at(-2);
    if (state.refuse[id]) return json(state.refuse[id], 429);
    const entry = { aborted: false, controller: null };
    streams[id] = entry;
    const body = new ReadableStream({ start(controller) { entry.controller = controller; } });
    init.signal?.addEventListener("abort", () => { entry.aborted = true; entry.controller.error(new DOMException("aborted", "AbortError")); });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }
  if (kind === "browser-sessions") return json({ ok: true, sessions: state.sessions });
  if (kind === "attach") {
    const id = at.pathname.split("/").at(-2);
    const { instance, ...thread } = JSON.parse(init.body);
    if (state.sessions.find((session) => session.id === id)?.instance !== instance) {
      return json({ ok: false, code: "stale_session", error: "Cette session a été fermée puis rouverte depuis votre affichage. Rien n’a été confié." }, 409);
    }
    state.sessions = state.sessions.map((session) => (session.id === id ? { ...session, thread } : session));
  }
  return json({ ok: true });
};
const frame = (color) => {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 400;
  const context = canvas.getContext("2d");
  context.fillStyle = color;
  context.fillRect(0, 0, 640, 400);
  return canvas.toDataURL("image/png").split(",")[1];
};
const works = [
  { id: "w1", botId: "mino", threadBotId: "mino", threadId: "mino", title: "Vérification de l’étiquette d’impact" },
  { id: "w2", botId: "nova", threadBotId: "mino", threadId: "th_autre", title: "Recherche d’un billet" },
];
const bots = [{ id: "mino", name: "Mino" }, { id: "nova", name: "Nova" }];
const scroller = document.getElementById("scroller");
const app = createRoot(document.getElementById("root"));
const render = (threadId) =>
  app.render(createElement(BrowserSessionCard, {
    csrfToken: "t", thread: { botId: "mino", threadId }, works, bots, onOpen: (id) => opened.push(id),
  }));
render("mino");
window.__bsp = {
  calls, opened, state, render, scroller,
  streams: () => Object.fromEntries(Object.entries(streams).map(([id, entry]) => [id, entry.aborted ? "aborted" : "open"])),
  send(id, event, data) { streams[id].controller.enqueue(new TextEncoder().encode("event: " + event + "\\ndata: " + JSON.stringify(data) + "\\n\\n")); },
  frame(id, seq, color) { this.send(id, "frame", { frameSeq: seq, width: 640, height: 400, capturedAt: seq, png: frame(color) }); },
  unmount: () => app.unmount(),
};
`;

let bundle: Promise<{ js: string; css: string }> | undefined;
const harness = () =>
  (bundle ??= build({
    stdin: { contents: ENTRY, resolveDir: root, loader: "jsx" },
    bundle: true,
    format: "esm",
    target: "es2022",
    jsx: "automatic",
    write: false,
    outdir: "out",
    logLevel: "silent",
  }).then((result) => ({
    js: result.outputFiles.find((file) => file.path.endsWith(".js"))!.text,
    css: result.outputFiles.find((file) => file.path.endsWith(".css"))!.text,
  })));

const session = (id: string, workId: string | null, extra: object = {}) => ({
  id,
  mode: "observing",
  generation: 1,
  url: "https://github.com/brumelune/brumelune/labels",
  viewerCount: 0,
  lastActivityAt: 0,
  hasFrame: true,
  frameSeq: 1,
  approval: null,
  origin: workId ? { workId } : null,
  thread: null,
  instance: `${id}-1`,
  ...extra,
});

type Harness = {
  calls: { method: string; path: string; body: unknown }[];
  opened: string[];
  state: { sessions: unknown[]; refuse: Record<string, unknown> };
  render(threadId: string): void;
  scroller: HTMLElement;
  streams(): Record<string, string>;
  send(id: string, event: string, data: unknown): void;
  frame(id: string, seq: number, color: string): void;
  unmount(): void;
};
/** Runs `step` in the page with the harness handle. */
const run = async <T,>(page: Page, step: (bsp: Harness) => T) => {
  const bsp = await page.evaluateHandle(
    () => (window as unknown as { __bsp: Harness }).__bsp,
  );
  return (await bsp.evaluate(step)) as T;
};
const streams = (page: Page) => run(page, (bsp) => bsp.streams());
const calls = (page: Page) => run(page, (bsp) => bsp.calls);

/** Opens the harness with `sessions` listed. `spacer` puts that much room above the cards, inside a 600px scroller. */
async function open(page: Page, sessions: unknown[], spacer = 0) {
  const { js, css } = await harness();
  await page.route(`${ORIGIN}/**`, (route) =>
    route.request().url().endsWith(".js")
      ? route.fulfill({ contentType: "text/javascript", body: js })
      : route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body{margin:0;font-family:sans-serif}#scroller{height:600px;overflow:auto;padding:0 16px}</style></head>
<body><div id="scroller"><div style="height:${spacer}px"></div><div id="root"></div><div style="height:40px"></div></div>
<script>window.__seed = ${JSON.stringify(sessions)};</script><script type="module" src="/__bsp/card.js"></script></body></html>`,
        }),
  );
  await page.goto(`${ORIGIN}/`);
  await page.waitForFunction(() => "__bsp" in window);
}

const preview = (page: Page) => page.locator("article.ez-bss-preview");

/** The bound element an approval names: a button whose row reads « Étiquettes · 3 », at 320,200 in the page. */
const TARGET = { role: "button", name: "New label", context: "Étiquettes · 3", box: { x: 320, y: 200, width: 160, height: 40 } };

test("the conversation's own session shows each real frame live; another conversation's session is never streamed, and a PC session keeps its short card", async ({
  page,
}) => {
  await open(page, [session("s1", "w1"), session("s2", "w2"), session("s3", null)]);
  const card = preview(page);
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAccessibleName("Navigateur de Mino : Vérification de l’étiquette d’impact");
  await expect(card.locator("strong")).toHaveText("Vérification de l’étiquette d’impact");
  await expect(card.locator("small")).toHaveText("Navigateur de Mino · Connexion…");
  await expect(card).toContainText("En attente de la première image…");
  await expect(page.locator(".ez-bss-preview-activity")).toHaveText("Sur github.com/brumelune/brumelune/labels");
  // The session opened from the PC belongs to no conversation: it keeps the short card.
  await expect(page.locator("section.ez-bss-card")).toContainText("Le navigateur des Bots est ouvert");
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });

  await run(page, (bsp) => bsp.frame("s1", 1, "#2563eb"));
  const screen = card.getByRole("img", { name: "Écran de la session s1, trame 1" });
  await expect(screen).toBeVisible();
  await expect(card.locator("small")).toHaveText("Navigateur de Mino · En direct");
  await expect(card.locator(".ez-bss-preview-icon i")).toHaveClass("live");
  const first = await screen.getAttribute("src");
  await run(page, (bsp) => bsp.frame("s1", 2, "#16a34a"));
  const second = card.getByRole("img", { name: "Écran de la session s1, trame 2" });
  await expect(second).toBeVisible();
  expect(await second.getAttribute("src")).not.toBe(first);
  expect(await second.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(640);

  // Observation only: no controller id on the stream, and nothing that takes or touches the session.
  const sent = await calls(page);
  expect(sent.filter((call) => call.path.includes("/stream")).map((call) => call.path)).toEqual([
    "/api/browser-sessions/s1/stream?preview=1",
  ]);
  expect(sent.filter((call) => call.method !== "GET")).toEqual([]);
});

test("a tap on the screen zooms it in place and opens on its middle; the button zooms it back out", async ({ page }) => {
  await open(page, [session("s1", "w1")]);
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  await run(page, (bsp) => bsp.frame("s1", 1, "#2563eb"));
  const card = preview(page);
  const view = card.locator(".ez-bss-preview-view");
  const screen = card.getByRole("img");
  await expect(screen).toBeVisible();
  const toggle = card.getByRole("button", { name: "Agrandir l’aperçu" });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  const small = await view.evaluate((box) => ({ box: box.clientWidth, img: box.querySelector("img")!.clientWidth }));
  expect(small.img).toBe(small.box);

  await screen.click();
  const zoomOut = card.getByRole("button", { name: "Réduire l’aperçu" });
  await expect(zoomOut).toHaveAttribute("aria-pressed", "true");
  const big = await view.evaluate((box) => ({
    box: box.clientWidth,
    img: box.querySelector("img")!.clientWidth,
    left: box.scrollLeft,
    max: box.scrollWidth - box.clientWidth,
  }));
  expect(Math.abs(big.img - big.box * 2)).toBeLessThanOrEqual(1);
  expect(Math.abs(big.left - big.max / 2)).toBeLessThanOrEqual(1);

  await zoomOut.click();
  await expect(card.getByRole("button", { name: "Agrandir l’aperçu" })).toHaveAttribute("aria-pressed", "false");
  expect(await view.evaluate((box) => box.querySelector("img")!.clientWidth === box.clientWidth)).toBe(true);
  // Zooming changes nothing on the session.
  expect((await calls(page)).filter((call) => call.method !== "GET")).toEqual([]);
});

test("zoom follows the tap and a reused session id cannot show another task’s screen", async ({ page }) => {
  await open(page, [session("s1", "w1")]);
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  await run(page, (bsp) => bsp.frame("s1", 1, "#2563eb"));
  const screen = preview(page).getByRole("img");
  await screen.click({ position: { x: 12, y: 20 } });
  expect(await preview(page).locator(".ez-bss-preview-view").evaluate((box) => box.scrollLeft)).toBe(0);
  await run(page, (bsp) => {
    bsp.send("s1", "session", { id: "s1", mode: "observing", origin: { workId: "w2" } });
    bsp.frame("s1", 2, "#16a34a");
  });
  await expect(screen).toHaveCount(0);
  await expect.poll(() => streams(page)).toEqual({ s1: "aborted" });
});

test("leaving the conversation aborts its stream and never shows its frame in the next one; unmounting aborts the rest", async ({
  page,
}) => {
  await open(page, [session("s1", "w1"), session("s2", "w2")]);
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  await run(page, (bsp) => bsp.frame("s1", 1, "#2563eb"));
  await expect(preview(page).getByRole("img")).toBeVisible();

  await run(page, (bsp) => bsp.render("th_autre"));
  await expect(preview(page)).toHaveAccessibleName("Navigateur de Nova : Recherche d’un billet");
  await expect.poll(() => streams(page)).toEqual({ s1: "aborted", s2: "open" });
  await expect(preview(page).getByRole("img")).toHaveCount(0);
  await expect(preview(page)).toContainText("En attente de la première image…");
  await run(page, (bsp) => bsp.frame("s2", 7, "#ea580c"));
  await expect(preview(page).getByRole("img", { name: "Écran de la session s2, trame 7" })).toBeVisible();

  await run(page, (bsp) => bsp.unmount());
  await expect.poll(() => streams(page)).toEqual({ s1: "aborted", s2: "aborted" });
});

test("a card out of view does not watch, so the session can sleep; a paused session is not woken, and a refused stream says why", async ({
  page,
}) => {
  await page.clock.install();
  await open(page, [session("s1", "w1"), session("s2", "w1", { mode: "paused" })], 2000);
  await expect(preview(page)).toHaveCount(2);
  expect(await streams(page)).toEqual({});

  await run(page, (bsp) => bsp.scroller.scrollTo({ top: 1_900 }));
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  const paused = preview(page).nth(1);
  await expect(paused.locator("small")).toHaveText("Navigateur de Mino · En veille");
  await expect(paused).toContainText("La session est en veille.");
  await expect(page.locator(".ez-bss-preview-activity").nth(1)).toHaveText("Session en veille");

  await run(page, (bsp) => bsp.scroller.scrollTo({ top: 0 }));
  await expect.poll(() => streams(page)).toEqual({ s1: "aborted" });

  await run(page, (bsp) => {
    bsp.state.refuse.s2 = { ok: false, code: "viewers", error: "4 spectateurs regardent déjà cette session." };
    bsp.state.sessions = [(bsp.state.sessions as object[])[0], { ...(bsp.state.sessions as object[])[1], mode: "observing" }];
  });
  await page.clock.runFor(5_000);
  await paused.locator(".ez-bss-preview-view").scrollIntoViewIfNeeded();
  await expect(paused.locator("small")).toHaveText("Navigateur de Mino · Hors ligne");
  await expect(paused).toContainText("4 spectateurs regardent déjà cette session.");
  await run(page, (bsp) => { delete bsp.state.refuse.s2; });
  await page.clock.runFor(5100);
  await expect.poll(async () => (await streams(page)).s2).toBe("open");
  await run(page, (bsp) => bsp.frame("s2", 3, "#16a34a"));
  await expect(paused.locator("small")).toHaveText("Navigateur de Mino · En direct");
  expect((await calls(page)).filter((call) => call.method !== "GET")).toEqual([]);
});

test("on a phone, the card fits the conversation, answers its request and leads to the full view", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const detail = "Cliquer sur « New label »";
  await open(page, [
    session("s1", "w1", { approval: { id: "ap_1", action: "click", detail, requestedAt: 0, target: TARGET } }),
  ]);
  const card = preview(page);
  await expect(card).toHaveClass(/waiting/);
  await expect(card.getByRole("region", { name: "Détail de la demande" })).toHaveText(detail);
  await expect(page.getByRole("status")).toHaveText(`Un Bot attend votre accord : ${detail}`);
  await expect(page.locator(".ez-bss-preview-activity")).toHaveText("Attend votre accord pour continuer");
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  await run(page, (bsp) => bsp.frame("s1", 1, "#2563eb"));
  await expect(card.getByRole("img")).toBeVisible();
  await expect(card.locator(".ez-bss-target-context")).toHaveText("Dans : « Étiquettes · 3 »");
  // The frame sits where the server measured the button, in the shares of the 1280×800 page the image shows.
  const marked = await card.evaluate((article) => {
    const image = article.querySelector("img")!.getBoundingClientRect();
    const mark = article.querySelector(".ez-bss-target-mark")!.getBoundingClientRect();
    return [(mark.left - image.left) / image.width, (mark.top - image.top) / image.height, mark.width / image.width, mark.height / image.height];
  });
  for (const [seen, want] of marked.map((share, at) => [share, [320 / 1280, 200 / 800, 160 / 1280, 40 / 800][at]!])) expect(seen).toBeCloseTo(want, 2);
  const fit = await page.evaluate(() => {
    const box = document.querySelector("article.ez-bss-preview")!.getBoundingClientRect();
    const scroller = document.getElementById("scroller")!;
    return { left: box.left, right: box.right, width: window.innerWidth, overflow: scroller.scrollWidth - scroller.clientWidth };
  });
  expect(fit.left).toBeGreaterThanOrEqual(16);
  expect(fit.right).toBeLessThanOrEqual(fit.width - 16);
  expect(fit.overflow).toBe(0);
  for (const name of ["Agrandir l’aperçu", "Approuver", "Refuser", "Regarder"]) {
    const box = await card.getByRole("button", { name }).boundingBox();
    expect(box!.height, name).toBeGreaterThanOrEqual(36);
  }

  await card.getByRole("button", { name: "Approuver" }).click();
  await expect
    .poll(async () => (await calls(page)).filter((call) => call.method === "POST"))
    .toEqual([{ method: "POST", path: "/api/browser-sessions/s1/approval", body: { approvalId: "ap_1", approve: true } }]);
  await card.getByRole("button", { name: "Regarder" }).click();
  expect(await run(page, (bsp) => bsp.opened)).toEqual(["s1"]);
});

test("a pending approval remains reachable outside the opening thread without showing the screen", async ({ page }) => {
  await open(page, [session("s2", "w2", {
    approval: { id: "a2", action: "click", detail: "Valider la sélection", requestedAt: 0, target: TARGET },
  })]);
  await expect(page.getByRole("button", { name: "Refuser" })).toBeVisible();
  await expect(page.getByRole("status")).toContainText("Valider la sélection");
  await expect(preview(page)).toHaveCount(0);
  expect(await streams(page)).toEqual({});
});

test("a PC session offers « Confier à ce fil » in each conversation; once given to one, only that conversation keeps its card", async ({ page }) => {
  await open(page, [session("s3", null)]);
  const card = page.locator("section.ez-bss-card");
  await expect(card).toContainText("Le navigateur des Bots est ouvert");
  await card.getByRole("button", { name: "Confier à ce fil" }).click();
  await expect(card).toContainText("Le navigateur est confié à ce fil");
  await expect(card.getByRole("button", { name: "Confier à ce fil" })).toHaveCount(0);
  expect((await calls(page)).filter((call) => call.method !== "GET")).toEqual([
    { method: "POST", path: "/api/browser-sessions/s3/attach", body: { botId: "mino", threadId: "mino", instance: "s3-1" } },
  ]);

  await run(page, (bsp) => bsp.render("th_autre"));
  await expect(page.locator("section.ez-bss-card")).toHaveCount(0);
  await run(page, (bsp) => bsp.render("mino"));
  await expect(page.locator("section.ez-bss-card")).toContainText("Le navigateur est confié à ce fil");
  // Watching it still starts no stream from the card: only the full panel streams a PC session.
  expect(await streams(page)).toEqual({});
});

test("« Confier à ce fil » names the session it shows: after the id is closed and opened again, it is refused, then the card shows the new one", async ({ page }) => {
  await open(page, [session("s3", null)]);
  const card = page.locator("section.ez-bss-card");
  await expect(card.getByRole("button", { name: "Confier à ce fil" })).toBeVisible();
  // The server closes s3 and opens it again before the next list: the card still shows the first one.
  await run(page, (bsp) => {
    bsp.state.sessions = bsp.state.sessions.map((item) => ({ ...(item as object), instance: "s3-2" }));
  });
  await card.getByRole("button", { name: "Confier à ce fil" }).click();
  await expect(card.getByRole("alert")).toContainText("fermée puis rouverte");
  await expect(card).toContainText("Le navigateur des Bots est ouvert");

  await card.getByRole("button", { name: "Confier à ce fil" }).click();
  await expect(card).toContainText("Le navigateur est confié à ce fil");
  await expect(card.getByRole("alert")).toHaveCount(0);
  expect((await calls(page)).filter((call) => call.method !== "GET").map((call) => call.body)).toEqual([
    { botId: "mino", threadId: "mino", instance: "s3-1" },
    { botId: "mino", threadId: "mino", instance: "s3-2" },
  ]);
});
