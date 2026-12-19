import { expect, test, type Locator, type Page } from "@playwright/test";
import { build } from "esbuild";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { readDecodes, watchDecodes } from "./fixtures/browser-frame";

// The conversation's browser card alone, with its styles, over a fake fetch: the test sets the session list and writes
// each SSE event of each `/stream` itself. No server, no container. A loopback origin keeps the page a secure context.
const ORIGIN = "http://127.0.0.1:4399/__bsp";
const root = join(import.meta.dirname, "..");
const ENTRY = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { binaryEvent, largePng, patchEvent } from "./tests/fixtures/browser-frame";
import { BROWSER_STREAM_BINARY, BROWSER_STREAM_PATCH } from "./server/src/browser-session-transport";
import { BrowserSessionCard } from "./src/browser-session/index.tsx";

const calls = [];
const opened = [];
const streams = {};
const state = { sessions: window.__seed, refuse: {}, unavailable: Boolean(window.__unavailable), held: window.__held ? [] : null, failures: [] };
const unavailableBases = new Set(window.__cachedUnavailable ? [""] : []);
const signals = {
  listeners: new Set(),
  up: true,
  subscribe(listener) { signals.listeners.add(listener); return () => signals.listeners.delete(listener); },
  live: () => signals.up,
  emit() { unavailableBases.clear(); for (const listener of signals.listeners) listener(); },
};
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
    return new Response(body, { headers: { "content-type": window.__binary === "v2" ? BROWSER_STREAM_PATCH : window.__binary ? BROWSER_STREAM_BINARY : "text/event-stream" } });
  }
  if (kind === "browser-sessions") {
    const failure = state.failures.shift();
    if (failure === "network") {
      const fail = () => Promise.reject(new TypeError("Failed to fetch"));
      return state.held ? new Promise((resolve, reject) => state.held.push(() => fail().then(resolve, reject))) : fail();
    }
    const reply = failure === 502
      ? json({ ok: false, code: "failed", error: "Erreur temporaire du service." }, 502)
      : state.unavailable
        ? json({ ok: false, code: "failed", error: "Le navigateur des Bots n’est pas configuré. Définissez MINO_BROWSER_IMAGE." }, 503)
        : json({ ok: true, sessions: state.sessions });
    return state.held ? new Promise((resolve) => state.held.push(() => resolve(reply))) : reply;
  }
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
let app = createRoot(document.getElementById("root"));
const render = (threadId) =>
  app.render(createElement(BrowserSessionCard, {
    csrfToken: "t", thread: { botId: "mino", threadId }, works, bots, onOpen: (id) => opened.push(id),
    ...(window.__useCache ? { unavailableBases } : {}),
    ...(window.__signals ? { signals } : {}),
  }));
if (!window.__deferMount) render("mino");
window.__bsp = {
  calls, opened, state, render, scroller, signals, unavailableBases,
  streams: () => Object.fromEntries(Object.entries(streams).map(([id, entry]) => [id, entry.aborted ? "aborted" : "open"])),
  end(id) { streams[id].controller.close(); },
  send(id, event, data) { streams[id].controller.enqueue(window.__binary ? binaryEvent(event, data) : new TextEncoder().encode("event: " + event + "\\ndata: " + JSON.stringify(data) + "\\n\\n")); },
  frame(id, seq, color) { this.send(id, "frame", { frameSeq: seq, width: 640, height: 400, capturedAt: seq, png: frame(color) }); },
  largePng,
  patch(id, seq, from, to) { streams[id].controller.enqueue(patchEvent(seq, from, to)); },
  big(id, seq, png) { this.send(id, "frame", { frameSeq: seq, width: 1280, height: 800, capturedAt: seq, png }); },
  unmount: () => app.unmount(),
  remount: (threadId = "mino") => { app = createRoot(document.getElementById("root")); render(threadId); },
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
  state: { sessions: unknown[]; refuse: Record<string, unknown>; unavailable: boolean; held: (() => void)[] | null; failures: ("network" | 502)[] };
  signals: { listeners: Set<unknown>; up: boolean; emit(): void };
  unavailableBases: Set<string>;
  render(threadId: string): void;
  scroller: HTMLElement;
  streams(): Record<string, string>;
  end(id: string): void;
  send(id: string, event: string, data: unknown): void;
  frame(id: string, seq: number, color: string): void;
  patch(id: string, seq: number, from: string, to: string): void;
  largePng(color: string): string;
  big(id: string, seq: number, png: string): void;
  unmount(): void;
  remount(threadId?: string): void;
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

async function open(
  page: Page,
  sessions: unknown[],
  spacer = 0,
  options: { signals?: boolean; unavailable?: boolean; held?: boolean; useCache?: boolean; cachedUnavailable?: boolean; deferMount?: boolean; binary?: boolean | "v2" } = {},
) {
  const { signals = false, unavailable = false, held = false, useCache = false, cachedUnavailable = false, deferMount = false, binary = false } = options;
  const { js, css } = await harness();
  await page.route(`${ORIGIN}/**`, (route) =>
    route.request().url().endsWith(".js")
      ? route.fulfill({ contentType: "text/javascript", body: js })
      : route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body{margin:0;font-family:sans-serif}#scroller{height:600px;overflow:auto;padding:0 16px}</style></head>
<body><div id="scroller"><div style="height:${spacer}px"></div><div id="root"></div><div style="height:40px"></div></div>
<script>window.__seed = ${JSON.stringify(sessions)}; window.__signals = ${signals}; window.__unavailable = ${unavailable}; window.__held = ${held}; window.__useCache = ${useCache}; window.__cachedUnavailable = ${cachedUnavailable}; window.__deferMount = ${deferMount}; window.__binary = ${JSON.stringify(binary)};</script><script type="module" src="/__bsp/card.js"></script></body></html>`,
        }),
  );
  await page.goto(`${ORIGIN}/`);
  await page.waitForFunction(() => "__bsp" in window);
}

const preview = (page: Page) => page.locator("article.ez-bss-preview");
const middleRgb = (screen: Locator) =>
  screen.evaluate((element: HTMLCanvasElement | HTMLImageElement) => {
    const width = element instanceof HTMLCanvasElement ? element.width : element.naturalWidth;
    const height = element instanceof HTMLCanvasElement ? element.height : element.naturalHeight;
    const copy = document.createElement("canvas");
    copy.width = width;
    copy.height = height;
    const context = copy.getContext("2d")!;
    context.drawImage(element, 0, 0);
    return [...context.getImageData(width / 2, height / 2, 1, 1).data.slice(0, 3)].join(",");
  });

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
  await expect(card.locator(".ez-bss-target-context")).toHaveText("« Étiquettes · 3 »");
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

const listReads = async (page: Page) =>
  (await calls(page)).filter((call) => call.method === "GET" && call.path === "/api/browser-sessions").length;
const emit = (page: Page) => run(page, (bsp) => bsp.signals.emit());
const setServerSessions = (page: Page, sessions: unknown[]) =>
  page.evaluate((next) => { (window as unknown as { __bsp: Harness }).__bsp.state.sessions = next; }, sessions);

test("with the chat stream connected, a session that opens after an empty read shows at once, and the card reads the list only on a signal", async ({ page }) => {
  await open(page, [], 0, { signals: true });
  await expect.poll(() => listReads(page)).toBe(1);
  await setServerSessions(page, [session("s3", null)]);
  await emit(page);
  await expect(page.locator("section.ez-bss-card")).toContainText("Le navigateur des Bots est ouvert", { timeout: 1000 });
  expect(await listReads(page)).toBe(2);
  await page.waitForTimeout(5600);
  expect(await listReads(page)).toBe(2);
});

test("a burst of signals costs one read in flight and one read after it; switching threads keeps one listener; a cut stream falls back to the 5 s read", async ({ page }) => {
  await open(page, [session("s3", null)], 0, { signals: true });
  await expect(page.locator("section.ez-bss-card")).toBeVisible();
  await run(page, (bsp) => { bsp.state.held = []; });
  for (let n = 0; n < 5; n += 1) await emit(page);
  await expect.poll(() => listReads(page)).toBe(2);
  await run(page, (bsp) => bsp.state.held!.shift()!());
  await expect.poll(() => listReads(page)).toBe(3);
  await run(page, (bsp) => { for (const release of bsp.state.held!.splice(0)) release(); bsp.state.held = null; });
  await page.waitForTimeout(300);
  expect(await listReads(page)).toBe(3);
  await run(page, (bsp) => bsp.render("th_autre"));
  expect(await run(page, (bsp) => bsp.signals.listeners.size)).toBe(1);
  await emit(page);
  await expect.poll(() => listReads(page)).toBe(4);

  await run(page, (bsp) => { bsp.signals.up = false; });
  await expect.poll(() => listReads(page), { timeout: 6000 }).toBe(5);
});

test("a read sent before an answer and received after it never brings back the request", async ({ page }) => {
  const approval = { id: "a3", action: "click", detail: "Valider la sélection", requestedAt: 0, target: TARGET };
  await open(page, [session("s3", null, { approval })], 0, { signals: true });
  const card = page.locator("section.ez-bss-card");
  await expect(card.getByRole("button", { name: "Approuver" })).toBeVisible();
  await run(page, (bsp) => { bsp.state.held = []; });
  await emit(page);
  await expect.poll(() => listReads(page)).toBe(2);
  await run(page, (bsp) => { bsp.state.sessions = [{ ...(bsp.state.sessions[0] as object), approval: null }]; });
  await card.getByRole("button", { name: "Approuver" }).click();
  await expect.poll(() => listReads(page)).toBe(3);
  await run(page, (bsp) => bsp.state.held!.pop()!());
  await expect(card.getByRole("button", { name: "Approuver" })).toHaveCount(0);
  await run(page, (bsp) => { for (const release of bsp.state.held!.splice(0)) release(); bsp.state.held = null; });
  await page.waitForTimeout(300);
  await expect(card.getByRole("button", { name: "Approuver" })).toHaveCount(0);
  await expect(card).toContainText("Le navigateur des Bots est ouvert");
});

test("a card that met a 503 stays quiet, then comes back on the signal that the browser is turned on, and ignores a late 503", async ({ page }) => {
  await open(page, [], 0, { signals: true });
  await run(page, (bsp) => { bsp.state.unavailable = true; });
  await emit(page);
  await expect.poll(() => listReads(page)).toBe(2);
  await page.waitForTimeout(5600);
  expect(await listReads(page)).toBe(2);

  await setServerSessions(page, [session("s3", null)]);
  await run(page, (bsp) => { bsp.state.unavailable = false; });
  await emit(page);
  await expect(page.locator("section.ez-bss-card")).toContainText("Le navigateur des Bots est ouvert", { timeout: 1000 });

  await run(page, (bsp) => { bsp.state.held = []; bsp.state.unavailable = true; });
  await emit(page);
  await expect.poll(() => listReads(page)).toBe(4);
  await run(page, (bsp) => { bsp.state.unavailable = false; });
  await page.locator("section.ez-bss-card").getByRole("button", { name: "Confier à ce fil" }).click();
  await expect.poll(() => listReads(page)).toBe(5);
  await run(page, (bsp) => bsp.state.held!.pop()!());
  await expect(page.locator("section.ez-bss-card")).toContainText("Le navigateur est confié à ce fil");
  await run(page, (bsp) => { for (const release of bsp.state.held!.splice(0)) release(); bsp.state.held = null; });
  await page.waitForTimeout(300);
  await expect(page.locator("section.ez-bss-card")).toContainText("Le navigateur est confié à ce fil");
});

test("a stale 503 during a pending read never drops a coalesced hot-enable signal", async ({ page }) => {
  await open(page, [], 0, { signals: true, unavailable: true, held: true, useCache: true });
  await expect.poll(() => listReads(page)).toBe(1);

  await setServerSessions(page, [session("s3", null)]);
  await run(page, (bsp) => { bsp.state.unavailable = false; });
  await emit(page);
  await emit(page);
  await emit(page);
  expect(await listReads(page)).toBe(1);

  await run(page, (bsp) => {
    const stale503 = bsp.state.held!.shift()!;
    bsp.state.held = null;
    stale503();
  });

  await expect(page.locator("section.ez-bss-card")).toContainText("Le navigateur des Bots est ouvert", { timeout: 1000 });
  expect(await listReads(page)).toBe(2);
  expect(await run(page, (bsp) => bsp.unavailableBases.has(""))).toBe(false);
  await page.waitForTimeout(5600);
  expect(await listReads(page)).toBe(2);
});

test("a single transient GET failure while the stream stays up recovers automatically without idle traffic or duplicate preview streams", async ({ page }) => {
  await open(page, [session("s1", "w1")], 0, { signals: true });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  await run(page, (bsp) => bsp.frame("s1", 1, "#2563eb"));
  await expect(preview(page).getByRole("img")).toBeVisible();

  const approval = { id: "ap_retry", action: "click", detail: "Cliquer sur « Confirmer »", requestedAt: 0, target: TARGET };
  await setServerSessions(page, [session("s1", "w1", { approval })]);
  await run(page, (bsp) => { bsp.state.failures.push("network"); });
  await emit(page);

  await expect(preview(page).getByRole("button", { name: "Approuver" })).toBeVisible({ timeout: 2000 });
  const afterRecovery = await listReads(page);
  expect(afterRecovery).toBe(3);

  await page.waitForTimeout(5600);
  expect(await listReads(page)).toBe(afterRecovery);
  const streamOpens = (await calls(page)).filter((call) => call.path === "/api/browser-sessions/s1/stream?preview=1");
  expect(streamOpens).toHaveLength(1);
});

test("a transient 502 after an approval settles recovers and never lets an older in-flight read restore the approval", async ({ page }) => {
  const approval = { id: "a9", action: "click", detail: "Cliquer sur « Valider »", requestedAt: 0, target: TARGET };
  await open(page, [session("s3", null, { approval })], 0, { signals: true });
  const card = page.locator("section.ez-bss-card");
  await expect(card.getByRole("button", { name: "Approuver" })).toBeVisible();

  await run(page, (bsp) => { bsp.state.held = []; });
  await emit(page);
  await expect.poll(() => listReads(page)).toBe(2);

  await run(page, (bsp) => {
    bsp.state.sessions = [{ ...(bsp.state.sessions[0] as object), approval: null }];
    bsp.state.failures.push(502);
  });
  await card.getByRole("button", { name: "Approuver" }).click();
  await expect.poll(() => listReads(page)).toBe(3);
  await run(page, (bsp) => {
    const failed502 = bsp.state.held!.pop()!;
    const staleApproval = bsp.state.held!.shift()!;
    bsp.state.held = null;
    failed502();
    setTimeout(staleApproval, 20);
  });

  await expect(card.getByRole("button", { name: "Approuver" })).toHaveCount(0, { timeout: 2000 });
  await expect(card).toContainText("Le navigateur des Bots est ouvert");
  const afterRecovery = await listReads(page);
  await page.waitForTimeout(5600);
  expect(await listReads(page)).toBe(afterRecovery);
  await expect(card.getByRole("button", { name: "Approuver" })).toHaveCount(0);
});

test("a cached 503 stays quiet on mount, and a signal arriving before mount clears the cache so the card reads immediately", async ({ page }) => {
  await open(page, [session("s3", null)], 0, { signals: true, useCache: true, cachedUnavailable: true });
  await page.waitForTimeout(300);
  expect(await listReads(page)).toBe(0);
  await expect(page.locator("section.ez-bss-card")).toHaveCount(0);

  await run(page, (bsp) => bsp.unmount());
  await emit(page);
  await run(page, (bsp) => bsp.remount("mino"));
  await expect(page.locator("section.ez-bss-card")).toContainText("Le navigateur des Bots est ouvert", { timeout: 1000 });
  expect(await listReads(page)).toBe(1);
});

test("a large frame is drawn without a data URL, zooms like a small one, ends a burst on its newest frame and stays in its conversation", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const drawn: string[] = [];
    (window as unknown as { __drawn: string[] }).__drawn = drawn;
    const transfer = ImageBitmapRenderingContext.prototype.transferFromImageBitmap;
    ImageBitmapRenderingContext.prototype.transferFromImageBitmap = function (bitmap) {
      if (bitmap) {
        const copy = new OffscreenCanvas(1, 1).getContext("2d")!;
        copy.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
        drawn.push([...copy.getImageData(0, 0, 1, 1).data.slice(0, 3)].join(","));
      }
      transfer.call(this, bitmap);
    };
  });
  const drawn = () => page.evaluate(() => (window as unknown as { __drawn: string[] }).__drawn);
  await open(page, [session("s1", "w1"), session("s2", "w2")]);
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  await run(page, (bsp) => bsp.big("s1", 1, bsp.largePng("#ff0000")));
  const card = preview(page);
  const screen = card.getByRole("img", { name: "Écran de la session s1, trame 1" });
  await expect.poll(() => middleRgb(screen)).toBe("255,0,0");
  expect(await screen.evaluate((element) => element.tagName)).toBe("CANVAS");
  await expect(card.locator("img")).toHaveCount(0);
  await expect(card.locator("small")).toHaveText("Navigateur de Mino · En direct");

  const view = card.locator(".ez-bss-preview-view");
  const sizes = () =>
    view.evaluate((box) => {
      const { width, height } = box.querySelector("canvas")!.getBoundingClientRect();
      return { box: box.clientWidth, width, height };
    });
  const small = await sizes();
  expect(Math.abs(small.width - small.box)).toBeLessThanOrEqual(1);
  expect(small.height).toBeCloseTo((small.width * 800) / 1280, 0);
  await card.getByRole("img").click();
  await expect(card.getByRole("button", { name: "Réduire l’aperçu" })).toHaveAttribute("aria-pressed", "true");
  expect(Math.abs((await sizes()).width - small.box * 2)).toBeLessThanOrEqual(1);
  await card.getByRole("button", { name: "Réduire l’aperçu" }).click();
  expect(Math.abs((await sizes()).width - small.box)).toBeLessThanOrEqual(1);

  const burst = ["0,255,0", "0,0,255", "255,255,0", "255,0,255", "0,255,255"];
  await run(page, (bsp) => {
    const pngs = ["#00ff00", "#0000ff", "#ffff00", "#ff00ff", "#00ffff"].map((color) => bsp.largePng(color));
    pngs.forEach((png, at) => setTimeout(() => bsp.big("s1", at + 2, png), at * 2));
  });
  const newest = card.getByRole("img", { name: "Écran de la session s1, trame 6" });
  await expect.poll(() => middleRgb(newest)).toBe("0,255,255");
  const order = (await drawn()).slice(1).map((color) => burst.indexOf(color));
  expect(order.at(-1)).toBe(4);
  expect(order).toEqual([...new Set(order)].sort());

  await run(page, (bsp) => bsp.frame("s1", 7, "#2563eb"));
  await expect.poll(() => middleRgb(card.getByRole("img", { name: "Écran de la session s1, trame 7" }))).toBe("37,99,235");

  await run(page, (bsp) => bsp.render("th_autre"));
  await expect.poll(() => streams(page)).toEqual({ s1: "aborted", s2: "open" });
  await expect(preview(page).getByRole("img")).toHaveCount(0);
  await expect(preview(page)).toContainText("En attente de la première image…");
  await run(page, (bsp) => bsp.big("s2", 1, bsp.largePng("#0000ff")));
  await expect.poll(() => middleRgb(preview(page).getByRole("img", { name: "Écran de la session s2, trame 1" }))).toBe("0,0,255");
});

for (const cause of ["no Uint8Array.fromBase64", "a frame that does not decode"] as const) {
  test(`with ${cause}, large frames still show as images`, async ({ page }) => {
    if (cause === "no Uint8Array.fromBase64")
      await page.addInitScript(() => {
        delete (Uint8Array as { fromBase64?: unknown }).fromBase64;
      });
    await open(page, [session("s1", "w1")]);
    await expect.poll(() => streams(page)).toEqual({ s1: "open" });
    const card = preview(page);
    if (cause === "a frame that does not decode") {
      await run(page, (bsp) => bsp.big("s1", 1, "A".repeat(1_200_000)));
      await expect(card.getByRole("img", { name: "Écran de la session s1, trame 1" })).toHaveJSProperty("tagName", "IMG");
    }
    await run(page, (bsp) => bsp.big("s1", 2, bsp.largePng("#00ff00")));
    const screen = card.getByRole("img", { name: "Écran de la session s1, trame 2" });
    await expect(screen).toHaveJSProperty("tagName", "IMG");
    await expect.poll(() => screen.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(1280);
    expect(await middleRgb(screen)).toBe("0,255,0");
  });
}

function holdDecodes(page: Page) {
  return page.evaluateHandle(() => {
    const decode = window.createImageBitmap.bind(window);
    const bitmaps: ImageBitmap[] = [];
    const releases: (() => void)[] = [];
    let started = 0;
    Object.assign(window, {
      async createImageBitmap(source: ImageBitmapSource) {
        const index = started++;
        const bitmap = await decode(source);
        bitmaps[index] = bitmap;
        await new Promise<void>((resolve) => { releases[index] = resolve; });
        return bitmap;
      },
    });
    return {
      started: () => started,
      pending: () => releases.filter(Boolean).length,
      release(index: number) { releases[index](); },
      restore() { window.createImageBitmap = decode; },
      widths: () => bitmaps.map((bitmap) => bitmap.width),
    };
  });
}

test("at most three decodes run ahead and only the latest waiting frame follows them", async ({ page }) => {
  await open(page, [session("s1", "w1")]);
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  const gate = await holdDecodes(page);
  const screen = preview(page).getByRole("img");
  for (let i = 1; i <= 5; i++) {
    await page.evaluate((seq) => {
      const bsp = (window as unknown as { __bsp: Harness }).__bsp;
      bsp.big("s1", seq, bsp.largePng(seq === 5 ? "#0000ff" : "#ff0000"));
    }, i);
    await expect(screen).toHaveAttribute("aria-label", `Écran de la session s1, trame ${i}`);
  }
  await expect.poll(() => gate.evaluate((g) => g.pending())).toBe(3);
  expect(await gate.evaluate((g) => g.started())).toBe(3);
  await gate.evaluate((g) => { g.release(2); g.release(1); g.release(0); });
  await expect.poll(() => gate.evaluate((g) => g.pending())).toBe(4);
  await expect.poll(() => middleRgb(screen)).toBe("255,0,0");
  await gate.evaluate((g) => g.release(3));
  await expect.poll(() => middleRgb(screen)).toBe("0,0,255");
  expect(await gate.evaluate((g) => g.started())).toBe(4);
});

test("late decodes close after a conversation switch and cannot repaint the next session", async ({ page }) => {
  await open(page, [session("s1", "w1"), session("s2", "w2")]);
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  const gate = await holdDecodes(page);
  const pending = () => gate.evaluate((g) => g.pending());
  await run(page, (bsp) => bsp.big("s1", 1, bsp.largePng("#ff0000")));
  await expect.poll(pending).toBe(1);
  await run(page, (bsp) => bsp.big("s1", 2, bsp.largePng("#00ff00")));
  await expect.poll(pending).toBe(2);
  await gate.evaluate((g) => { g.restore(); g.release(1); });
  await expect.poll(() => middleRgb(preview(page).getByRole("img"))).toBe("0,0,0");
  await run(page, (bsp) => bsp.render("th_autre"));
  await expect.poll(() => streams(page)).toEqual({ s1: "aborted", s2: "open" });
  await run(page, (bsp) => bsp.big("s2", 1, bsp.largePng("#0000ff")));
  const visible = preview(page).getByRole("img", { name: "Écran de la session s2, trame 1" });
  await expect.poll(() => middleRgb(visible)).toBe("0,0,255");
  await gate.evaluate((g) => g.release(0));
  await expect.poll(() => gate.evaluate((g) => g.widths())).toEqual([0, 0]);
  expect(await middleRgb(visible)).toBe("0,0,255");
});

const NATIVE = { type: "image/png", preferAnimation: false, transfer: 0, bytes: expect.any(Number), closed: true, images: 1, open: 0 };

test("over the binary stream a small frame shows as an image, a large one is painted from its bytes with no base64, and a bad one falls back to an image", async ({
  page,
}) => {
  await page.addInitScript(watchDecodes);
  await page.addInitScript(() => {
    const sizes: number[] = [];
    (window as unknown as { __base64: number[] }).__base64 = sizes;
    const typed = Uint8Array as unknown as { fromBase64?: (text: string) => Uint8Array };
    const from = typed.fromBase64;
    if (from) typed.fromBase64 = (text) => (sizes.push(text.length), from.call(Uint8Array, text));
    const proto = Uint8Array.prototype as unknown as { toBase64?: () => string };
    const to = proto.toBase64;
    if (to) proto.toBase64 = function (this: Uint8Array) { sizes.push(this.length); return to.call(this); };
    const btoa = window.btoa.bind(window);
    window.btoa = (text) => (sizes.push(text.length), btoa(text));
  });
  const base64 = () => page.evaluate(() => (window as unknown as { __base64: number[] }).__base64.length);
  await open(page, [session("s1", "w1")], 0, { binary: true });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  const card = preview(page);

  await run(page, (bsp) => bsp.frame("s1", 1, "#2563eb"));
  const small = card.getByRole("img", { name: "Écran de la session s1, trame 1" });
  await expect(small).toHaveJSProperty("tagName", "IMG");
  await expect.poll(() => middleRgb(small)).toBe("37,99,235");
  const before = await base64();
  expect(before, "the small frame went through the base64 spy").toBeGreaterThan(0);

  await run(page, (bsp) => bsp.big("s1", 2, bsp.largePng("#ff0000")));
  const large = card.getByRole("img", { name: "Écran de la session s1, trame 2" });
  await expect(large).toHaveJSProperty("tagName", "CANVAS");
  await expect.poll(() => middleRgb(large)).toBe("255,0,0");
  expect(await base64(), "no base64 step for the large frame").toBe(before);
  expect(await readDecodes(page)).toEqual({ blobs: 0, closedEarly: 0, decoders: [NATIVE] });
  await large.click();
  await expect(card.getByRole("button", { name: "Réduire l’aperçu" })).toHaveAttribute("aria-pressed", "true");

  await run(page, (bsp) => bsp.big("s1", 3, "A".repeat(1_200_000)));
  await expect(card.getByRole("img", { name: "Écran de la session s1, trame 3" })).toHaveJSProperty("tagName", "IMG");
  expect(await readDecodes(page)).toEqual({ blobs: 1, closedEarly: 0, decoders: [NATIVE, { ...NATIVE, images: 0 }] });
  await run(page, (bsp) => bsp.big("s1", 4, bsp.largePng("#00ff00")));
  const fallback = card.getByRole("img", { name: "Écran de la session s1, trame 4" });
  await expect(fallback).toHaveJSProperty("tagName", "IMG");
  await expect.poll(() => fallback.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(1280);
  expect(await middleRgb(fallback)).toBe("0,255,0");
});

test("the native decoder matches every RGBA byte of the Blob path for a textured, translucent PNG", async ({ page }) => {
  await page.addInitScript(watchDecodes);
  await open(page, [session("s1", "w1")], 0, { binary: "v2" });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  const png = await run(page, (bsp) => {
    const data = bsp.largePng("rgba(91, 138, 219, 0.6)");
    bsp.big("s1", 1, data);
    return data;
  });
  await expect.poll(() => readDecodes(page)).toEqual({ blobs: 0, closedEarly: 0, decoders: [NATIVE] });
  const mismatch = await preview(page).locator("canvas").evaluate(async (screen: HTMLCanvasElement, data) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const reference = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const pixels = (source: CanvasImageSource) => {
      const copy = document.createElement("canvas");
      copy.width = reference.width;
      copy.height = reference.height;
      const ctx = copy.getContext("2d")!;
      ctx.drawImage(source, 0, 0);
      return ctx.getImageData(0, 0, copy.width, copy.height).data;
    };
    try {
      const expected = pixels(reference);
      return pixels(screen).findIndex((byte, i) => byte !== expected[i]);
    } finally {
      reference.close();
    }
  }, png);
  expect(mismatch).toBe(-1);
});

test("over v2 a large frame and its patch are decoded natively from bytes kept for the next patch, and every decoder and image is released", async ({
  page,
}) => {
  await page.addInitScript(watchDecodes);
  await open(page, [session("s1", "w1")], 0, { binary: "v2" });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  const image = preview(page).getByRole("img");
  await run(page, (bsp) => bsp.big("s1", 1, bsp.largePng("#ff0000")));
  await expect(image).toHaveJSProperty("tagName", "CANVAS");
  await expect.poll(() => middleRgb(image)).toBe("255,0,0");
  await run(page, (bsp) => bsp.patch("s1", 2, bsp.largePng("#ff0000"), bsp.largePng("#00ff00")));
  await expect.poll(() => middleRgb(image)).toBe("0,255,0");
  await run(page, (bsp) => bsp.patch("s1", 3, bsp.largePng("#00ff00"), bsp.largePng("#0000ff")));
  await expect.poll(() => middleRgb(image)).toBe("0,0,255");
  const native = await readDecodes(page);
  expect(native).toEqual({ blobs: 0, closedEarly: 0, decoders: [NATIVE, NATIVE, NATIVE] });
  for (const { bytes } of native.decoders) expect(bytes).toBeGreaterThanOrEqual(768 * 1024);

  await run(page, (bsp) => bsp.frame("s1", 4, "#2563eb"));
  await expect(image).toHaveAccessibleName("Écran de la session s1, trame 4");
  await expect.poll(() => middleRgb(image)).toBe("37,99,235");
  expect(await readDecodes(page)).toEqual({ ...native, blobs: 1 });
});

for (const [fail, label] of [
  ["missing", "missing"],
  ["decode", "rejecting the frame"],
  ["bitmap", "giving an image that cannot become a bitmap"],
] as const) {
  test(`with the native decoder ${label}, a large frame is painted from a Blob and the decoder is released`, async ({ page }) => {
    await page.addInitScript(watchDecodes, fail);
    await open(page, [session("s1", "w1")], 0, { binary: true });
    await expect.poll(() => streams(page)).toEqual({ s1: "open" });
    await run(page, (bsp) => bsp.big("s1", 1, bsp.largePng("#ff0000")));
    const screen = preview(page).getByRole("img", { name: "Écran de la session s1, trame 1" });
    await expect(screen).toHaveJSProperty("tagName", "CANVAS");
    await expect.poll(() => middleRgb(screen)).toBe("255,0,0");
    const decoders = { missing: [], decode: [{ ...NATIVE, images: 0 }], bitmap: [NATIVE] }[fail];
    expect(await readDecodes(page)).toEqual({ blobs: 1, closedEarly: 0, decoders });
  });
}

test("an empty binary stream reports that the session stopped sending images", async ({ page }) => {
  await open(page, [session("s1", "w1")], 0, { binary: true });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  await run(page, (bsp) => bsp.end("s1"));
  await expect(preview(page)).toContainText("La session ne diffuse plus d’image.");
  await expect(preview(page).getByRole("img")).toHaveCount(0);
});

test("a browser without native base64 or bitmap support displays a large binary frame", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Uint8Array.prototype, "toBase64", { value: undefined });
    Object.defineProperty(window, "createImageBitmap", { value: undefined });
  });
  await open(page, [session("s1", "w1")], 0, { binary: true });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  await run(page, (bsp) => bsp.big("s1", 1, bsp.largePng("#ff0000")));
  const image = preview(page).getByRole("img", { name: "Écran de la session s1, trame 1" });
  await expect(image).toHaveJSProperty("tagName", "IMG");
  await expect.poll(() => middleRgb(image)).toBe("255,0,0");
});

test("the conversation preview paints v2 changes on the same stream and clears the image on a thread switch", async ({ page }) => {
  await open(page, [session("s1", "w1")], 0, { binary: "v2" });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  const image = preview(page).getByRole("img");
  await run(page, (bsp) => bsp.big("s1", 1, bsp.largePng("#ff0000")));
  await expect.poll(() => middleRgb(image)).toBe("255,0,0");
  await run(page, (bsp) => bsp.patch("s1", 2, bsp.largePng("#ff0000"), bsp.largePng("#00ff00")));
  await expect.poll(() => middleRgb(image)).toBe("0,255,0");
  await expect(image).toHaveAccessibleName("Écran de la session s1, trame 2");
  expect((await calls(page)).filter((call) => call.path.includes("/stream"))).toHaveLength(1);
  await run(page, (bsp) => bsp.render("th_autre"));
  await expect.poll(() => streams(page)).toEqual({ s1: "aborted" });
  await expect(image).toHaveCount(0);
});

function trackBitmaps() {
  const decode = window.createImageBitmap.bind(window);
  const made: ImageBitmap[] = [];
  const held: (() => void)[] = [];
  const gate = { blob: false, copy: false, refuse: false };
  window.createImageBitmap = (async (source: ImageBitmapSource) => {
    const kind = source instanceof Blob ? "blob" : source instanceof ImageBitmap ? "copy" : null;
    if (kind === "copy" && gate.refuse) throw new DOMException("Copie refusée.", "InvalidStateError");
    const bitmap = await decode(source);
    made.push(bitmap);
    if (kind && gate[kind]) await new Promise<void>((resolve) => held.push(resolve));
    return bitmap;
  }) as typeof window.createImageBitmap;
  Object.assign(window, {
    __bitmaps: {
      gate,
      live: (width?: number) => made.filter((bitmap) => bitmap.width > 0 && (!width || bitmap.width === width)).length,
      held: () => held.length,
      release: () => held.splice(0).forEach((resolve) => resolve()),
    },
  });
}

type Bitmaps = { gate: { blob: boolean; copy: boolean; refuse: boolean }; live(width?: number): number; held(): number; release(): void };
const bitmaps = async <T,>(page: Page, step: (bitmaps: Bitmaps) => T) => {
  const handle = await page.evaluateHandle(() => (window as unknown as { __bitmaps: Bitmaps }).__bitmaps);
  try {
    return await handle.evaluate(step);
  } finally {
    await handle.dispose();
  }
};
const live = (page: Page, width = 0) =>
  page.evaluate((width) => (window as unknown as { __bitmaps: Bitmaps }).__bitmaps.live(width), width);
const gate = (page: Page, change: Partial<Bitmaps["gate"]>) =>
  page.evaluate((change) => void Object.assign((window as unknown as { __bitmaps: Bitmaps }).__bitmaps.gate, change), change);
const blobs = async (page: Page) => (await readDecodes(page)).blobs;

const smallPng = (page: Page, color: string, width = 640, height = 400) =>
  page.evaluate(([color, width, height]) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d")!;
    context.fillStyle = color;
    context.fillRect(0, 0, width, height);
    const noise = context.createImageData(48, 48);
    let seed = color.length * 7919;
    for (let i = 0; i < noise.data.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      noise.data[i] = i % 4 === 3 ? 64 + (seed >>> 26) * 3 : seed >>> 24;
    }
    context.putImageData(noise, 0, 0);
    return canvas.toDataURL("image/png").split(",")[1]!;
  }, [color, width, height] as const);

const pixels = (screen: Locator) =>
  screen.evaluate(async (canvas: HTMLCanvasElement) => {
    const copy = new OffscreenCanvas(canvas.width, canvas.height);
    const context = copy.getContext("2d")!;
    context.drawImage(canvas, 0, 0);
    const hash = await crypto.subtle.digest("SHA-256", context.getImageData(0, 0, canvas.width, canvas.height).data);
    return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  });

async function showSmall(page: Page, id: string, seq: number, png: string, rgb: string, width = 640, height = 400) {
  await page.evaluate(
    ([id, seq, png, width, height]) =>
      (window as unknown as { __bsp: Harness }).__bsp.send(id, "frame", { frameSeq: seq, width, height, capturedAt: seq, png }),
    [id, seq, png, width, height] as const,
  );
  const screen = preview(page).getByRole("img", { name: `Écran de la session ${id}, trame ${seq}` });
  await expect.poll(() => middleRgb(screen)).toBe(rgb);
  return screen;
}

const SMALL = { A: ["#2563eb", "37,99,235"], B: ["#16a34a", "22,163,74"], C: ["#f97316", "249,115,22"] } as const;
const smallPngs = async (page: Page) => ({
  A: await smallPng(page, SMALL.A[0]),
  B: await smallPng(page, SMALL.B[0]),
  C: await smallPng(page, SMALL.C[0]),
});

test("over v2, the two latest small frames after a large one are decoded once and shown with the same pixels; a large frame or a session switch releases them", async ({
  page,
}) => {
  await page.addInitScript(watchDecodes);
  await page.addInitScript(trackBitmaps);
  await open(page, [session("s1", "w1"), session("s2", "w2")], 0, { binary: "v2" });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  await run(page, (bsp) => bsp.big("s1", 1, bsp.largePng("#ff0000")));
  await expect.poll(() => middleRgb(preview(page).locator("canvas"))).toBe("255,0,0");
  const png = await smallPngs(page);
  const show = (seq: number, name: keyof typeof SMALL, id = "s1") => showSmall(page, id, seq, png[name], SMALL[name][1]);

  const decodedA = await pixels(await show(2, "A"));
  const decodedB = await pixels(await show(3, "B"));
  expect(await pixels(await show(4, "A"))).toBe(decodedA);
  expect(await pixels(await show(5, "B"))).toBe(decodedB);
  expect(await blobs(page)).toBe(2);
  expect(await live(page)).toBe(2);

  await show(6, "C");
  await show(7, "B");
  expect(await blobs(page), "C keeps B, the latest one shown, and lets A go").toBe(3);
  expect(await pixels(await show(8, "A"))).toBe(decodedA);
  expect(await blobs(page)).toBe(4);
  await show(9, "B");
  expect(await blobs(page)).toBe(4);
  expect(await live(page)).toBe(2);
  expect(await preview(page).getByRole("img").evaluate((element) => element.tagName)).toBe("CANVAS");

  await run(page, (bsp) => bsp.big("s1", 10, bsp.largePng("#00ff00")));
  await expect.poll(() => middleRgb(preview(page).getByRole("img", { name: "Écran de la session s1, trame 10" }))).toBe("0,255,0");
  await expect.poll(() => live(page, 640)).toBe(0);
  expect(await live(page), "the large frame is kept in their place").toBe(1);
  await show(11, "A");
  expect(await blobs(page), "a large frame released the kept images").toBe(5);
  expect(await live(page), "and the small frame released the large one").toBe(1);

  await run(page, (bsp) => bsp.render("th_autre"));
  await expect.poll(() => streams(page)).toEqual({ s1: "aborted", s2: "open" });
  await expect.poll(() => live(page)).toBe(0);
  await run(page, (bsp) => bsp.big("s2", 1, bsp.largePng("#0000ff")));
  await expect.poll(() => middleRgb(preview(page).getByRole("img", { name: "Écran de la session s2, trame 1" }))).toBe("0,0,255");
  expect(await pixels(await show(2, "A", "s2"))).toBe(decodedA);
  expect(await blobs(page), "the next session decodes its own frames").toBe(6);
});

test("over v2, a small frame whose kept copy fails is decoded as before, and a bad small frame falls back to an image and releases the kept ones", async ({
  page,
}) => {
  await page.addInitScript(watchDecodes);
  await page.addInitScript(trackBitmaps);
  await open(page, [session("s1", "w1")], 0, { binary: "v2" });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  await run(page, (bsp) => bsp.big("s1", 1, bsp.largePng("#ff0000")));
  await expect.poll(() => middleRgb(preview(page).locator("canvas"))).toBe("255,0,0");
  const png = await smallPngs(page);
  const show = (seq: number, name: keyof typeof SMALL) => showSmall(page, "s1", seq, png[name], SMALL[name][1]);

  await gate(page, { refuse: true });
  const direct = await pixels(await show(2, "A"));
  await show(3, "B");
  await show(4, "C");
  expect(await blobs(page)).toBe(3);
  expect(await live(page)).toBe(0);
  expect(await preview(page).getByRole("img").evaluate((element) => element.tagName)).toBe("CANVAS");

  await gate(page, { refuse: false });
  await show(5, "A");
  await show(6, "B");
  expect(await pixels(await show(7, "A"))).toBe(direct);
  expect(await blobs(page)).toBe(5);
  expect(await live(page)).toBe(2);
  await gate(page, { refuse: true });
  await show(8, "B");
  expect(await blobs(page), "a kept image whose copy fails is decoded again").toBe(6);
  expect(await live(page), "and is no longer kept").toBe(1);
  await gate(page, { refuse: false });
  await show(9, "A");
  expect(await blobs(page)).toBe(6);

  await page.evaluate(() =>
    (window as unknown as { __bsp: Harness }).__bsp.send("s1", "frame", { frameSeq: 10, width: 640, height: 400, capturedAt: 10, png: "A".repeat(4000) }),
  );
  await expect(preview(page).getByRole("img", { name: "Écran de la session s1, trame 10" })).toHaveJSProperty("tagName", "IMG");
  await expect.poll(() => live(page)).toBe(0);
  await show(11, "A");
  await expect(preview(page).getByRole("img")).toHaveJSProperty("tagName", "IMG");
});

test("over v2, a small decode or copy that ends after a large frame is shown in order but never kept, nor a small PNG over 1280×800 pixels", async ({ page }) => {
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  await page.addInitScript(watchDecodes);
  await page.addInitScript(trackBitmaps);
  await open(page, [session("s1", "w1")], 0, { binary: "v2" });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  await run(page, (bsp) => bsp.big("s1", 1, bsp.largePng("#ff0000")));
  const screen = preview(page).getByRole("img");
  await expect.poll(() => middleRgb(screen)).toBe("255,0,0");
  const png = await smallPngs(page);
  const send = (seq: number, data: string) =>
    page.evaluate(
      ([seq, png]) =>
        (window as unknown as { __bsp: Harness }).__bsp.send("s1", "frame", { frameSeq: seq, width: 640, height: 400, capturedAt: seq, png }),
      [seq, data] as const,
    );
  const held = () => bitmaps(page, (b) => b.held());
  const release = () => bitmaps(page, (b) => b.release());

  await gate(page, { blob: true });
  await send(2, png.A);
  await expect.poll(held).toBe(1);
  await run(page, (bsp) => bsp.big("s1", 3, bsp.largePng("#00ff00")));
  await release();
  await expect.poll(() => middleRgb(screen)).toBe("0,255,0");
  await expect(screen).toHaveAccessibleName("Écran de la session s1, trame 3");
  await expect.poll(() => live(page, 640), "the late decode is not kept").toBe(0);
  await gate(page, { blob: false });
  await showSmall(page, "s1", 4, png.A, SMALL.A[1]);
  expect(await blobs(page)).toBe(2);
  expect(await live(page)).toBe(1);

  await gate(page, { copy: true });
  await send(5, png.A);
  await expect.poll(held).toBe(1);
  await send(6, png.B);
  await expect.poll(held).toBe(2);
  await run(page, (bsp) => bsp.big("s1", 7, bsp.largePng("#0000ff")));
  await expect.poll(held, "the large frame is copied too").toBe(3);
  await release();
  await expect.poll(() => middleRgb(screen)).toBe("0,0,255");
  await expect(screen).toHaveAccessibleName("Écran de la session s1, trame 7");
  await expect.poll(() => live(page, 640), "the images copied during the large frame are released").toBe(0);
  expect(await blobs(page)).toBe(3);
  await gate(page, { copy: false });

  const wide = await smallPng(page, "#7c3aed", 1600, 1000);
  await showSmall(page, "s1", 8, wide, "124,58,237", 1600, 1000);
  await showSmall(page, "s1", 9, png.A, SMALL.A[1]);
  await showSmall(page, "s1", 10, wide, "124,58,237", 1600, 1000);
  expect(await blobs(page), "a small PNG over 1280×800 pixels is decoded each time").toBe(6);
  expect(await live(page)).toBe(1);
  expect(await screen.evaluate((element) => element.tagName)).toBe("CANVAS");

  await gate(page, { blob: true });
  await send(11, png.B);
  await expect.poll(held).toBe(1);
  await send(12, png.B);
  await expect.poll(held).toBe(2);
  await gate(page, { blob: false });
  await release();
  await expect.poll(() => middleRgb(screen)).toBe(SMALL.B[1]);
  await showSmall(page, "s1", 13, png.A, SMALL.A[1]);
  expect(await blobs(page), "the two concurrent decodes of B share one slot and leave A available").toBe(8);
  expect(await live(page)).toBe(2);
  expect(errors).toEqual([]);
});

function pngOfSize(base64: string, bytes: number, mark = 32) {
  const png = Buffer.from(base64, "base64");
  const text = Buffer.alloc(bytes - png.length, 32);
  text.writeUInt32BE(text.length - 12);
  text.write("tEXtTest\0", 4);
  text[text.length >> 1] = mark;
  text.writeUInt32BE(crc32(text.subarray(4, -4)), text.length - 4);
  return Buffer.concat([png.subarray(0, 33), text, png.subarray(33)]).toString("base64");
}

test("the canvas keeps a 64 KiB PNG and clears its images one byte above the limit", async ({ page }) => {
  await page.addInitScript(watchDecodes);
  await page.addInitScript(trackBitmaps);
  await open(page, [session("s1", "w1")], 0, { binary: "v2" });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  await run(page, (bsp) => bsp.big("s1", 1, bsp.largePng("#ff0000")));
  await expect.poll(() => middleRgb(preview(page).locator("canvas"))).toBe("255,0,0");
  const { A, B, C } = await smallPngs(page);
  const limit = pngOfSize(A, 65536);
  await showSmall(page, "s1", 2, limit, SMALL.A[1]);
  await showSmall(page, "s1", 3, B, SMALL.B[1]);
  await showSmall(page, "s1", 4, limit, SMALL.A[1]);
  expect(await blobs(page)).toBe(2);
  await showSmall(page, "s1", 5, pngOfSize(C, 65537), SMALL.C[1]);
  expect(await live(page)).toBe(0);
  await showSmall(page, "s1", 6, limit, SMALL.A[1]);
  expect(await blobs(page)).toBe(4);
});

const blobPixelHash = (page: Page, png: string) =>
  page.evaluate(async (png) => {
    const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const copy = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = copy.getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const hash = await crypto.subtle.digest("SHA-256", context.getImageData(0, 0, copy.width, copy.height).data);
    return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }, png);
const decoders = async (page: Page) => (await readDecodes(page)).decoders.length;

test("the canvas reuses both ends of the large PNG range and clears them one byte below it", async ({ page }) => {
  await page.addInitScript(watchDecodes);
  await page.addInitScript(trackBitmaps);
  await open(page, [session("s1", "w1")], 0, { binary: "v2" });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  const { A, B, C } = await smallPngs(page);
  const low = pngOfSize(A, 768 * 1024);
  const high = pngOfSize(B, 4 * 1024 * 1024);
  await showSmall(page, "s1", 1, low, SMALL.A[1]);
  await showSmall(page, "s1", 2, high, SMALL.B[1]);
  await showSmall(page, "s1", 3, low, SMALL.A[1]);
  await showSmall(page, "s1", 4, high, SMALL.B[1]);
  expect(await decoders(page)).toBe(2);
  expect(await live(page)).toBe(2);
  await showSmall(page, "s1", 5, pngOfSize(C, 768 * 1024 - 1), SMALL.C[1]);
  expect(await live(page)).toBe(0);
  await showSmall(page, "s1", 6, low, SMALL.A[1]);
  expect(await decoders(page)).toBe(3);
});

test("a failed large bitmap copy falls back to decoding and an oversized raster never enters the cache", async ({ page }) => {
  await page.addInitScript(watchDecodes);
  await page.addInitScript(trackBitmaps);
  await open(page, [session("s1", "w1")], 0, { binary: "v2" });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  const low = 768 * 1024;
  const { A, B } = await smallPngs(page);
  const first = pngOfSize(A, low);
  await showSmall(page, "s1", 1, first, SMALL.A[1]);
  await showSmall(page, "s1", 2, pngOfSize(B, low), SMALL.B[1]);
  expect(await live(page)).toBe(2);

  await gate(page, { refuse: true });
  await showSmall(page, "s1", 3, first, SMALL.A[1]);
  expect(await decoders(page)).toBe(3);
  expect(await live(page)).toBe(1);
  await gate(page, { refuse: false });

  const tall = pngOfSize(await smallPng(page, SMALL.C[0], 1280, 801), low);
  await showSmall(page, "s1", 4, tall, SMALL.C[1], 1280, 801);
  await showSmall(page, "s1", 5, first, SMALL.A[1]);
  await showSmall(page, "s1", 6, tall, SMALL.C[1], 1280, 801);
  expect(await decoders(page)).toBe(6);
  expect(await live(page, 1280)).toBe(0);
});

test("over v2, a large frame seen again is painted from the kept image with every RGBA byte of a fresh decode; a frame of the same size with other bytes is decoded; a small frame releases the large ones", async ({
  page,
}) => {
  await page.addInitScript(watchDecodes);
  await page.addInitScript(trackBitmaps);
  await open(page, [session("s1", "w1")], 0, { binary: "v2" });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  const screen = preview(page).getByRole("img");
  const A = await run(page, (bsp) => bsp.largePng("rgba(91, 138, 219, 0.6)"));
  const B = await run(page, (bsp) => bsp.largePng("#00ff00"));
  const red = await run(page, (bsp) => bsp.largePng("#ff0000"));
  const blue = await run(page, (bsp) => bsp.largePng("#0000ff"));
  const size = Math.max(...[A, B, red, blue].map((png) => Buffer.from(png, "base64").length)) + 4096 + 2;
  const C = pngOfSize(red, size);
  const D = pngOfSize(blue, size);
  const E = pngOfSize(red, size, 33);
  const expected = {
    A: await blobPixelHash(page, A),
    B: await blobPixelHash(page, B),
    C: await blobPixelHash(page, C),
    D: await blobPixelHash(page, D),
  };
  expect(await blobPixelHash(page, E)).toBe(expected.C);
  const before = await blobs(page);
  const showBig = async (seq: number, png: string, hash: string) => {
    await page.evaluate(([seq, png]) => (window as unknown as { __bsp: Harness }).__bsp.big("s1", seq, png), [seq, png] as const);
    await expect(screen).toHaveAccessibleName(`Écran de la session s1, trame ${seq}`);
    await expect.poll(() => pixels(screen)).toBe(hash);
  };

  await showBig(1, A, expected.A);
  await showBig(2, B, expected.B);
  await showBig(3, A, expected.A);
  await showBig(4, B, expected.B);
  expect(await decoders(page), "A and B are decoded once each").toBe(2);
  expect(await live(page, 1280)).toBe(2);

  await showBig(5, C, expected.C);
  await showBig(6, D, expected.D);
  expect(await decoders(page), "D has the length of C, not its bytes").toBe(4);
  await showBig(7, E, expected.C);
  expect(await decoders(page), "E differs from C only in its text chunk and is decoded").toBe(5);
  await showBig(8, D, expected.D);
  expect(await decoders(page)).toBe(5);
  expect(await live(page, 1280)).toBe(2);
  expect(await blobs(page), "every large frame went through the native decoder").toBe(before);

  await showSmall(page, "s1", 9, await smallPng(page, SMALL.A[0]), SMALL.A[1]);
  await expect.poll(() => live(page, 1280), "a small frame releases the large ones").toBe(0);
  expect(await live(page, 640)).toBe(1);
  await showBig(10, A, expected.A);
  expect(await decoders(page), "A is decoded again after the release").toBe(6);
  await expect.poll(() => live(page, 640), "and the large frame releases the small one").toBe(0);
  expect(await screen.evaluate((element) => element.tagName)).toBe("CANVAS");
});

test("over v2, a large copy that ends after a small frame is shown in order and never kept, and the release costs a decode", async ({ page }) => {
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  await page.addInitScript(watchDecodes);
  await page.addInitScript(trackBitmaps);
  await open(page, [session("s1", "w1")], 0, { binary: "v2" });
  await expect.poll(() => streams(page)).toEqual({ s1: "open" });
  await run(page, (bsp) => bsp.big("s1", 1, bsp.largePng("#ff0000")));
  const screen = preview(page).getByRole("img");
  await expect.poll(() => middleRgb(screen)).toBe("255,0,0");
  await expect.poll(() => live(page, 1280)).toBe(1);
  const png = await smallPngs(page);
  const held = () => bitmaps(page, (b) => b.held());

  await gate(page, { copy: true });
  await run(page, (bsp) => bsp.big("s1", 2, bsp.largePng("#00ff00")));
  await expect.poll(held).toBe(1);
  await page.evaluate(
    (png) => (window as unknown as { __bsp: Harness }).__bsp.send("s1", "frame", { frameSeq: 3, width: 640, height: 400, capturedAt: 3, png }),
    png.A,
  );
  await expect.poll(held).toBe(2);
  expect(await live(page, 1280), "only green and its held copy: the small frame released red at once").toBe(2);
  await gate(page, { copy: false });
  await bitmaps(page, (b) => b.release());
  await expect(screen).toHaveAccessibleName("Écran de la session s1, trame 3");
  await expect.poll(() => middleRgb(screen)).toBe(SMALL.A[1]);
  await expect.poll(() => live(page, 1280), "the green copy that ended late is not kept").toBe(0);
  expect(await live(page, 640)).toBe(1);
  expect(await decoders(page)).toBe(2);

  await run(page, (bsp) => bsp.big("s1", 4, bsp.largePng("#00ff00")));
  await expect.poll(() => middleRgb(screen)).toBe("0,255,0");
  expect(await decoders(page), "green is decoded again").toBe(3);
  await expect.poll(() => live(page, 640)).toBe(0);
  expect(errors).toEqual([]);
});
