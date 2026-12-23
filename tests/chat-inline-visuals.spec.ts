import {
  expect,
  test as base,
  type BrowserContext,
  type Frame,
  type Locator,
  type Page,
} from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { contrastRatio } from "../src/theme/contrast";
import type { EngineOutcome } from "../server/src/domain";
import { loadMascots } from "../server/src/domain";
import { INLINE_VISUAL_LIMITS } from "../server/src/inline-visuals";
import type { Engine, RunInput } from "../server/src/engine";
import { createAgentRoutes } from "../server/src/agent-http";
import { createBrowserSessionRegistry } from "../server/src/browser-session";
import { createHttpServer } from "../server/src/http";
import { createLiveHub, type ReplySource } from "../server/src/live";
import { openMissions } from "../server/src/missions";
import { openStore, type Store } from "../server/src/store";
import { createWorker } from "../server/src/worker";
import {
  fakeSessionDriver,
  PUBLIC_LOOKUP,
} from "../server/test/fixtures/fake-session-driver";
import { createPcSessions } from "../server/src/pc-session";
import { openSession } from "./fixtures/pc-login";

// The real server and the real page, a chat engine the test drives, and no request outside 127.0.0.1.
const root = fileURLToPath(new URL("..", import.meta.url));
const CSRF = "inline-visuals-test-token";
const USED = { model: "gpt-test", effort: "low", speed: "standard" };

type Call = { input: RunInput; finish(outcome: EngineOutcome): void };

function controlledEngine(): { engine: Engine; next(): Promise<Call> } {
  const calls: Call[] = [];
  const waiters: ((call: Call) => void)[] = [];
  const engine: Engine = {
    status: () => ({ state: "unavailable", message: "Moteur du test." }),
    catalog: async () => engine.status(),
    onUsage: () => () => {},
    run: (input) =>
      new Promise<EngineOutcome>((resolve) => {
        const departure = input.depart();
        if (!departure.ok) {
          resolve({
            kind: "failed",
            code: "admission_refused",
            message: departure.reason,
          });
          return;
        }
        input.signal.addEventListener(
          "abort",
          () => resolve({ kind: "cancelled" }),
          { once: true },
        );
        const call = { input, finish: resolve };
        const waiter = waiters.shift();
        if (waiter) waiter(call);
        else calls.push(call);
      }),
    close: async () => {},
  };
  return {
    engine,
    next: () =>
      new Promise<Call>((resolve) => {
        const call = calls.shift();
        if (call) resolve(call);
        else waiters.push(resolve);
      }),
  };
}

function mountPageRoutes(dir: string, store: Store) {
  const missions = openMissions({
    path: join(dir, "missions.sqlite"),
    minoRoot: join(root, "server"),
    dataDir: dir,
    admission: store.admission,
  });
  const agents = createAgentRoutes({
    missions,
    worker: {
      sync() {},
      kick() {},
      idle: async () => {},
      close: async () => {},
    },
    engine: {
      status: () => ({ state: "unavailable" }),
      catalog: async () => ({ ok: false, message: "Désactivé" }),
      run: () => Promise.reject(new Error("Aucune mission dans ce test.")),
      exec: () => Promise.reject(new Error("Aucune mission dans ce test.")),
      close: async () => {},
    },
  });
  const browserSessions = createBrowserSessionRegistry({
    driver: fakeSessionDriver().driver,
    lookup: PUBLIC_LOOKUP,
  });
  return {
    agents,
    browserSessions,
    async close() {
      await browserSessions.closeAll();
      missions.close();
    },
  };
}

async function listenOnFreePort(): Promise<{ outer: Server; port: number }> {
  const outer = createServer();
  await new Promise<void>((resolve, reject) => {
    outer.once("error", reject);
    outer.listen(0, "127.0.0.1", () => resolve());
  });
  return { outer, port: (outer.address() as AddressInfo).port };
}

/** Loopback, or a document made in the browser itself. Anything else is a network request the feature must never make. */
function isLocal(url: string): boolean {
  const { protocol, hostname } = new URL(url);
  if (["data:", "blob:", "about:", "file:"].includes(protocol)) return true;
  return (
    (protocol === "http:" || protocol === "ws:") && hostname === "127.0.0.1"
  );
}

/** Every request of the context is recorded; one that leaves the machine is also aborted, so the test never reaches it. */
async function guardNetwork(context: BrowserContext) {
  const requests: string[] = [];
  context.on("request", (request) => requests.push(request.url()));
  await context.route(
    (url) => !isLocal(url.href),
    (route) => route.abort("blockedbyclient"),
  );
  return {
    requests,
    external: () => requests.filter((url) => !isLocal(url)),
  };
}

async function openLab(page: Page) {
  const cleanups: (() => unknown)[] = [];
  const close = async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  };
  try {
    const network = await guardNetwork(page.context());
    const dir = mkdtempSync(join(tmpdir(), "ezrabot-visuals-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = openStore({
      path: join(dir, "mino.sqlite"),
      mascots: loadMascots(join(root, "server/assets/mascots.json")),
    });
    cleanups.push(() => store.close());
    const routes = mountPageRoutes(dir, store);
    cleanups.push(() => routes.close());
    const chat = controlledEngine();
    const doc = controlledEngine();
    const live = createLiveHub({ rev: store.rev, throttleMs: 0 });
    cleanups.push(() => live.close());
    cleanups.push(store.onChange(() => live.publishRev(store.rev)));
    // The worker publishes through the real hub; the test keeps each call's source to end its stream on demand.
    const sources = new Map<string, ReplySource>();
    const worker = createWorker({
      store,
      engines: { chat: chat.engine, doc: doc.engine },
      live: {
        publishReply(source, received) {
          sources.set(source.workId, source);
          live.publishReply(source, received);
        },
        endReply: (source) => live.endReply(source),
        retire: (workId, n) => live.retire(workId, n),
      },
    });
    cleanups.push(() => worker.close());
    const { outer, port } = await listenOnFreePort();
    cleanups.push(
      () =>
        new Promise((resolve) => {
          outer.closeAllConnections();
          outer.close(resolve);
        }),
    );
    const sessions = createPcSessions({ port });
    const app = createHttpServer({
      sessions,
      store,
      worker,
      engine: doc.engine,
      port,
      root: join(root, "server"),
      csrfToken: CSRF,
      longPollMs: 2000,
      live,
      agents: routes.agents,
      browserSessions: routes.browserSessions,
    });
    await openSession(page.context(), sessions);
    outer.on("request", (req, res) => app.emit("request", req, res));
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    let turns = 0;
    const base = `http://127.0.0.1:${port}`;
    return {
      base,
      store,
      errors,
      network,
      close,
      /** A message of the person, then the controlled engine call it starts. */
      async ask(text: string, channelKind?: "telegram") {
        const outcome = store.dispatch(
          {
            type: "message.send",
            requestId: randomUUID(),
            botId: store.view().activeBotId,
            text,
            attachments: [],
          },
          {
            activeWorkIds: worker.activeWorkIds,
            ...(channelKind ? { channelKind } : {}),
          },
        );
        if (!outcome.ok) throw new Error(`${outcome.code}: ${outcome.message}`);
        worker.sync();
        const call = await chat.next();
        const n = ++turns;
        const ids = { threadId: `thread-${n}`, turnId: `turn-${n}` };
        call.input.onThread(ids.threadId);
        call.input.onTurn(ids.turnId);
        return {
          /** The engine's raw JSON so far: the reply string is left open, as it is mid-stream. */
          stream: (reply: string) =>
            call.input.onText?.({
              ...ids,
              itemId: `item-${n}`,
              text: `{"reply":${JSON.stringify(reply).slice(0, -1)}`,
              final: false,
            }),
          /** The hub's `final: true` event, sent while the attempt still runs, so the page keeps the bubble. */
          end: () => {
            const source = [...sources.values()].at(-1);
            if (!source) throw new Error("Aucun flux à fermer.");
            live.endReply(source);
          },
          finish: async (reply: string) => {
            call.finish({
              kind: "succeeded",
              reply: { reply, deliverable: null },
              used: USED,
              ...ids,
            });
            await expect
              .poll(() =>
                store
                  .view()
                  .messages.some(
                    (m) => m.role === "assistant" && m.text === reply,
                  ),
              )
              .toBe(true);
            return store
              .view()
              .messages.filter(
                (m) => m.role === "assistant" && m.text === reply,
              )
              .at(-1)!;
          },
        };
      },
      async open() {
        await page.goto(`${base}/`);
        await expect(
          page.getByRole("textbox", { name: "Message", exact: true }),
        ).toBeVisible();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

type Lab = Awaited<ReturnType<typeof openLab>>;

const test = base.extend<{ lab: Lab }>({
  lab: async ({ page }, use) => {
    await page.setViewportSize({ width: 1280, height: 1600 });
    const lab = await openLab(page);
    try {
      await use(lab);
      expect(lab.errors).toEqual([]);
      expect(lab.network.external()).toEqual([]);
    } finally {
      await lab.close();
    }
  },
});

const MERMAID = `flowchart TD
  A[Demande] --> B{Visuel ?}
  B -->|Oui| C[Rendu isolé]
  B -->|Non| D[Markdown]`;

/** A 300 px box: with the frame's 8 px padding the document measures 316 px. */
const CHART = `<div style="height:300px"><canvas id="ventes" aria-label="Ventes"></canvas></div>
<script>
new Chart(document.getElementById('ventes'), {
  type: 'bar',
  data: { labels: ['Jan', 'Fév', 'Mar'], datasets: [{ label: 'Ventes', data: [12, 19, 7] }] },
  options: { maintainAspectRatio: false, animation: false }
});
</script>`;

const fence = (info: string, code: string) => `\`\`\`${info}\n${code}\n\`\`\``;

const REPLY = [
  "Voici le parcours et les ventes.",
  fence("mermaid Parcours d’une demande", MERMAID),
  "Et les chiffres :",
  fence("visual Ventes du trimestre", CHART),
  "Fin de la réponse.",
].join("\n\n");

const cards = (page: Page) => page.locator("[data-visual-card]");
const card = (page: Page, index: number) =>
  page.locator(`[data-visual-card][data-visual-index="${index}"]`);
const inlineFrame = (page: Page, index: number) =>
  card(page, index).locator(
    "> figure.ez-visual-figure > .ez-visual-surface > iframe.ez-visual-frame",
  );

/** The sandboxed document of a card, found by its route. */
async function visualFrame(
  page: Page,
  messageId: string,
  index: number,
): Promise<Frame> {
  const path = `/api/messages/${messageId}/visuals/${index}`;
  await expect
    .poll(() =>
      page.frames().some((f) => new URL(f.url(), "http://x").pathname === path),
    )
    .toBe(true);
  return page
    .frames()
    .find((f) => new URL(f.url(), "http://x").pathname === path)!;
}

const styleHeight = (frame: Locator) =>
  frame.evaluate((el: HTMLIFrameElement) => el.style.height);

/** Waits until the frame's height stops changing, so the caption below it holds still. */
async function settled(frame: Locator) {
  const read = () =>
    frame.evaluate(
      (el: HTMLIFrameElement) =>
        `${el.style.height}|${Math.round(el.getBoundingClientRect().height)}px`,
    );
  await expect
    .poll(
      async () => {
        const before = await read();
        await new Promise((resolve) => setTimeout(resolve, 300));
        const after = await read();
        const [style, box] = after.split("|");
        return before === after && style === box;
      },
      { timeout: 20_000 },
    )
    .toBe(true);
}

async function settledAtDrawnHeight(frame: Locator) {
  await settled(frame);
  const drawnHeight = await frame
    .contentFrame()
    .locator("html")
    .evaluate((el) => Math.ceil(el.getBoundingClientRect().height));
  await expect
    .poll(() => frame.evaluate((el) => el.getBoundingClientRect().height))
    .toBe(drawnHeight);
}

type Capture = { origin: string; format: string; data: string };
type ChartCanvas = HTMLCanvasElement & { __rendered?: Set<string> };
type CapturePage = typeof window & {
  __captures: WeakMap<MessageEventSource, Capture>;
};

/** Keep the image each frame sent. Closing the dialog creates a new inline frame at the same address. */
const recordCaptures = () => {
  if (window !== window.top) {
    // Chart.js redraws on resize. Record what was actually on screen at each size.
    window.addEventListener("load", () => {
      const chart = document.querySelector<ChartCanvas>("canvas#ventes");
      if (!chart) return;
      const rendered = new Set<string>();
      chart.__rendered = rendered;
      new ResizeObserver(() =>
        rendered.add(chart.toDataURL("image/png")),
      ).observe(chart);
    });
    return;
  }
  const captures = new WeakMap<MessageEventSource, Capture>();
  (window as CapturePage).__captures = captures;
  window.addEventListener("message", ({ origin, source, data }) => {
    if (source && data?.type === "ezrabot:visual-snapshot")
      captures.set(source, { origin, format: data.format, data: data.data });
  });
};

async function captureFrom(frame: Locator, format: string) {
  const capture = () =>
    frame.evaluate((el: HTMLIFrameElement) =>
      (window as CapturePage).__captures.get(el.contentWindow!),
    );
  let received: Capture | undefined;
  await expect
    .poll(
      async () => {
        received = await capture();
        return received?.format;
      },
      { timeout: 20_000 },
    )
    .toBe(format);
  const { origin, data } = received!;
  expect(origin).toBe("null");
  expect(typeof data).toBe("string");
  expect(data.length).toBeGreaterThan(0);
  expect(data.length).toBeLessThanOrEqual(
    format === "svg"
      ? INLINE_VISUAL_LIMITS.svgSnapshotMaxBytes
      : INLINE_VISUAL_LIMITS.pngSnapshotMaxBytes,
  );
  return data;
}

/** Compare the labels and the paths of the drawing, leaving out styling filtered for the static file. */
const drawing = (svg: Locator) =>
  svg.evaluate((root) => {
    const nodes = Array.from(
      root.querySelectorAll("g, text, tspan, path, rect, polygon"),
    );
    const attributes =
      "transform x y dx dy width height points d marker-end".split(" ");
    return {
      labels: Array.from(
        root.querySelectorAll("text"),
        (text) => text.textContent,
      ),
      viewBox: root.getAttribute("viewBox"),
      geometry: nodes.map((node) => [
        node.localName,
        nodes.indexOf(node.parentElement!),
        ...attributes.map((name) => node.getAttribute(name)),
      ]),
    };
  });

async function checkChart(image: Locator, frame: Locator, capture: string) {
  expect(
    (await image.getAttribute("src")) === capture,
    "the file embeds the captured PNG",
  ).toBe(true);
  const { width, height, painted } = await image.evaluate(
    async (img: HTMLImageElement) => {
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      const pixels = new Uint32Array(
        ctx.getImageData(0, 0, canvas.width, canvas.height).data.buffer,
      );
      let count = 0;
      for (const pixel of pixels) if (pixel !== pixels[0]) count++;
      return { width: canvas.width, height: canvas.height, painted: count };
    },
  );
  expect(painted, "pixels different from the background").toBeGreaterThan(1000);
  const matches = await frame
    .contentFrame()
    .locator("canvas#ventes")
    .evaluate(
      (canvas: ChartCanvas, expected) =>
        canvas.width === expected.width && canvas.height === expected.height
          ? canvas.toDataURL("image/png") === expected.capture
          : canvas.__rendered?.has(expected.capture),
      { width, height, capture },
    );
  expect(
    matches,
    "the file shows the chart as drawn at the captured size",
  ).toBe(true);
}

const HEIGHTS_KEY = "ezrabot.visualHeights";

/** The height this tab remembers for a card in the light theme. */
const rememberedHeight = (page: Page, messageId: string, index: number) =>
  page.evaluate(
    ([storageKey, key]) =>
      new Map<string, number>(
        JSON.parse(sessionStorage.getItem(storageKey) ?? "[]"),
      ).get(key) ?? null,
    [HEIGHTS_KEY, `${messageId}:${index}:light`] as const,
  );

/** Records, per card, the height its visual surface had when it first entered the page. */
const recordFirstHeights = () => {
  const seen: Record<string, string> = {};
  (window as unknown as { __firstHeights: typeof seen }).__firstHeights =
    seen;
  const look = () => {
    for (const element of document.querySelectorAll<HTMLElement>(
      ".ez-visual-surface > :is(iframe, .ez-visual-placeholder), .ez-visual-skeleton",
    )) {
      const owner = element.closest("[data-visual-index], [data-visual-streaming]");
      const key =
        owner?.getAttribute("data-visual-index") ??
        `streaming-${owner?.getAttribute("data-visual-streaming")}`;
      if (!(key in seen)) seen[key] = element.style.height;
    }
  };
  new MutationObserver(look).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
  });
};
const firstHeights = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __firstHeights: Record<string, string> })
        .__firstHeights,
  );

/** What must not move when a streaming skeleton becomes a saved card. */
const cardShape = (cardEl: Locator) =>
  cardEl.evaluate((el) => {
    const style = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    const figure = el.querySelector("figure.ez-visual-figure");
    const caption = figure?.querySelector("figcaption")?.getBoundingClientRect();
    return {
      tag: el.tagName,
      figureTag: figure?.tagName,
      left: Math.round(box.left),
      width: Math.round(box.width),
      height: Math.round(box.height),
      captionHeight: caption ? Math.round(caption.height) : null,
      border: `${style.borderTopWidth} ${style.borderTopStyle}`,
      radius: style.borderRadius,
      margin: `${style.marginTop} ${style.marginBottom}`,
      lastInFigure: figure?.lastElementChild?.tagName,
    };
  });

/** Seeds the two-visual reply and opens the page on it. */
async function seedReply(lab: Lab, page: Page) {
  const turn = await lab.ask("Montre-moi le parcours et les ventes.");
  const message = await turn.finish(REPLY);
  expect(message.visualsAllowed).toBe(true);
  await lab.open();
  await expect(cards(page)).toHaveCount(2);
  return message;
}

async function openPreferences(page: Page) {
  await page.locator(".sidebar").getByRole("button", { name: /^Préférences/ }).click();
  const dialog = page.getByRole("dialog", { name: "Préférences et connexion" });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("Mermaid et Chart.js s’affichent dans des cadres isolés, sans aucune requête hors de la machine", async ({
  page,
  lab,
}) => {
  const message = await seedReply(lab, page);

  const expected = [
    { kind: "mermaid", title: "Parcours d’une demande" },
    { kind: "visual", title: "Ventes du trimestre" },
  ];
  for (const [index, { kind, title }] of expected.entries()) {
    const item = card(page, index);
    await expect(item).toHaveAttribute("data-visual-kind", kind);
    await expect(item.locator(".ez-visual-badge")).toHaveText("Visuel généré");
    await expect(item.locator(".ez-visual-title")).toHaveText(title);
    const frame = inlineFrame(page, index);
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    await expect(frame).toHaveAttribute("loading", "lazy");
    await expect(frame).toHaveAttribute("title", title);
    await expect(frame).toHaveAttribute(
      "src",
      `/api/messages/${message.id}/visuals/${index}?theme=light`,
    );
  }
  await expect(
    page
      .locator(".ez-chat-assistant")
      .getByText("Voici le parcours et les ventes.", { exact: true }),
  ).toBeVisible();
  await expect(
    page
      .locator(".ez-chat-assistant")
      .getByText("Fin de la réponse.", { exact: true }),
  ).toBeVisible();

  const diagram = inlineFrame(page, 0).contentFrame();
  await expect(diagram.locator("#root svg")).toBeVisible({ timeout: 20_000 });
  await expect(diagram.locator("#root svg")).toContainText("Rendu isolé");
  const chart = inlineFrame(page, 1).contentFrame();
  await expect(chart.locator("canvas#ventes")).toBeVisible({ timeout: 20_000 });
  // Chart.js drew bars: the canvas holds pixels that are not transparent.
  const frame = await visualFrame(page, message.id, 1);
  await expect
    .poll(() =>
      frame.evaluate(() => {
        const canvas = document.querySelector("canvas")!;
        const pixels = canvas
          .getContext("2d")!
          .getImageData(0, 0, canvas.width, canvas.height).data;
        let painted = 0;
        for (let i = 3; i < pixels.length; i += 4)
          if (pixels[i]! > 0) painted++;
        return painted;
      }),
    )
    .toBeGreaterThan(1000);
  // The frame really is opaque to the page: a sandboxed, `null` origin document.
  expect(await frame.evaluate(() => window.origin)).toBe("null");
  // WebRTC would reach the network around the CSP: it is gone before any script of the visual runs.
  for (const index of [0, 1]) {
    const visual = await visualFrame(page, message.id, index);
    expect(
      await visual.evaluate(() => [
        typeof RTCPeerConnection,
        typeof (window as unknown as Record<string, unknown>)
          .webkitRTCPeerConnection,
        typeof RTCDataChannel,
      ]),
    ).toEqual(["undefined", "undefined", "undefined"]);
  }
  expect(
    await page.evaluate(() => {
      try {
        return Boolean(
          (
            document.querySelector(
              "iframe.ez-visual-frame",
            ) as HTMLIFrameElement
          ).contentDocument,
        );
      } catch {
        return false;
      }
    }),
  ).toBe(false);

  const visualRequests = lab.network.requests.filter((url) =>
    url.includes("/visuals/"),
  );
  expect(visualRequests.length).toBeGreaterThanOrEqual(2);
  expect(lab.network.external()).toEqual([]);
});

test("la hauteur suit le postMessage du cadre lui-même, bornée à [80, 1200], refuse toute autre source, et revient aussitôt après rechargement, même sans sessionStorage", async ({
  page,
  lab,
}) => {
  const message = await seedReply(lab, page);
  const diagramFrame = inlineFrame(page, 0);
  const chartFrame = inlineFrame(page, 1);
  await expect(diagramFrame.contentFrame().locator("#root svg")).toBeVisible({
    timeout: 20_000,
  });

  // The chart document measures exactly 300 + 2 × 8 px: the page applied the height the frame posted.
  await expect.poll(() => styleHeight(chartFrame)).toBe("316px");
  const diagram = await visualFrame(page, message.id, 0);
  const measured = await diagram.evaluate(() => {
    const d = document.documentElement;
    const h = Math.max(
      d.getBoundingClientRect().height,
      document.body.scrollHeight,
    );
    return Math.min(1200, Math.max(80, Math.ceil(h)));
  });
  expect(measured).not.toBe(280);
  await expect.poll(() => styleHeight(diagramFrame)).toBe(`${measured}px`);

  // Real messages from the frame's own window, clamped by the page.
  const post = (frame: Frame, height: number) =>
    frame.evaluate(
      (h) =>
        window.parent.postMessage(
          { type: "ezrabot:visual-height", height: h },
          "*",
        ),
      height,
    );
  await post(diagram, 640);
  await expect.poll(() => styleHeight(diagramFrame)).toBe("640px");
  await post(diagram, 5000);
  await expect.poll(() => styleHeight(diagramFrame)).toBe("1200px");
  await post(diagram, 3);
  await expect.poll(() => styleHeight(diagramFrame)).toBe("80px");
  await post(diagram, 432);
  await expect.poll(() => styleHeight(diagramFrame)).toBe("432px");
  await expect.poll(() => rememberedHeight(page, message.id, 0)).toBe(432);

  // Spoof 1: the page itself (same origin, wrong source). The message is delivered, and ignored.
  const delivered = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        let seen = 0;
        window.addEventListener("message", (event) => {
          if ((event.data as { height?: number })?.height === 1199) seen++;
        });
        window.postMessage(
          { type: "ezrabot:visual-height", height: 1199 },
          "*",
        );
        setTimeout(() => resolve(seen), 400);
      }),
  );
  expect(delivered).toBe(1);
  expect(await styleHeight(diagramFrame)).toBe("432px");
  expect(await styleHeight(chartFrame)).toBe("316px");

  // Spoof 2: another sandboxed visual (`null` origin too). Only its own card moves.
  const chart = await visualFrame(page, message.id, 1);
  await post(chart, 1199);
  await expect.poll(() => styleHeight(chartFrame)).toBe("1199px");
  await page.waitForTimeout(300);
  expect(await styleHeight(diagramFrame)).toBe("432px");

  // A malformed height is ignored.
  await chart.evaluate(() =>
    window.parent.postMessage(
      { type: "ezrabot:visual-height", height: "900" },
      "*",
    ),
  );
  await page.waitForTimeout(300);
  expect(await styleHeight(chartFrame)).toBe("1199px");
  // Only heights the frames really sent are remembered for the next visit.
  expect(await rememberedHeight(page, message.id, 0)).toBe(432);
  expect(await rememberedHeight(page, message.id, 1)).toBe(1199);

  // After a reload, each card takes back at once the height this tab remembers.
  await page.addInitScript(recordFirstHeights);
  await page.reload();
  await expect(cards(page)).toHaveCount(2);
  expect(await firstHeights(page)).toEqual({ "0": "432px", "1": "1199px" });

  const reloadWithStoredHeights = async (stored: string) => {
    const seed = await page.addInitScript(
      ([storageKey, value]) => {
        if (window === window.top) sessionStorage.setItem(storageKey, value);
      },
      [HEIGHTS_KEY, stored] as const,
    );
    await page.reload();
    await seed.dispose();
  };

  // A value tampered with in storage is still held to [80, 1200].
  await reloadWithStoredHeights(
    JSON.stringify([
      [`${message.id}:0:light`, 99_999],
      [`${message.id}:1:light`, -5],
    ]),
  );
  await expect(cards(page)).toHaveCount(2);
  expect(await firstHeights(page)).toEqual({ "0": "1200px", "1": "80px" });

  // Unreadable storage falls back to each kind's first estimate.
  await reloadWithStoredHeights("{pas du JSON");
  await expect(cards(page)).toHaveCount(2);
  expect(await firstHeights(page)).toEqual({ "0": "280px", "1": "320px" });
  await expect.poll(() => styleHeight(inlineFrame(page, 1))).toBe("316px");

  // Without sessionStorage at all, the visuals still show and follow their height, with no error.
  const blocked = await page.context().newPage();
  const blockedErrors: string[] = [];
  blocked.on("pageerror", (error) => blockedErrors.push(error.message));
  blocked.on("console", (m) => {
    if (m.type() === "error") blockedErrors.push(m.text());
  });
  await blocked.addInitScript(() => {
    Object.defineProperty(window, "sessionStorage", {
      get() {
        throw new DOMException("Storage is blocked", "SecurityError");
      },
    });
  });
  await blocked.setViewportSize({ width: 1280, height: 1600 });
  await blocked.goto(`${lab.base}/`);
  await expect(cards(blocked)).toHaveCount(2);
  await expect.poll(() => styleHeight(inlineFrame(blocked, 1))).toBe("316px");
  expect(blockedErrors).toEqual([]);
  await blocked.close();
});

test("le thème Sombre recharge chaque visuel en ?theme=dark avec les jetons sombres", async ({
  page,
  lab,
}) => {
  const message = await seedReply(lab, page);
  await expect(
    inlineFrame(page, 0).contentFrame().locator("#root svg"),
  ).toBeVisible({ timeout: 20_000 });
  const light = await visualFrame(page, message.id, 0);
  expect(
    await light.evaluate(
      () => getComputedStyle(document.documentElement).colorScheme,
    ),
  ).toBe("light");

  const dialog = await openPreferences(page);
  await dialog.getByRole("button", { name: "Sombre", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "Sombre", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await dialog.getByRole("button", { name: "Fermer" }).first().click();

  for (const index of [0, 1])
    await expect(inlineFrame(page, index)).toHaveAttribute(
      "src",
      `/api/messages/${message.id}/visuals/${index}?theme=dark`,
    );
  await expect(
    inlineFrame(page, 0).contentFrame().locator("#root svg"),
  ).toBeVisible({ timeout: 20_000 });
  await expect(
    inlineFrame(page, 1).contentFrame().locator("canvas"),
  ).toBeVisible({ timeout: 20_000 });
  for (const index of [0, 1]) {
    const path = `/api/messages/${message.id}/visuals/${index}`;
    await expect
      .poll(() =>
        page.frames().some((f) => f.url().endsWith(`${path}?theme=dark`)),
      )
      .toBe(true);
    const dark = page
      .frames()
      .find((f) => f.url().endsWith(`${path}?theme=dark`))!;
    const tokens = await dark.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      return {
        scheme: style.colorScheme,
        bg: style.getPropertyValue("--ez-bg").trim(),
        ink: style.getPropertyValue("--ez-ink").trim(),
        color: getComputedStyle(document.body).color,
      };
    });
    expect(tokens).toEqual({
      scheme: "dark",
      bg: "#000000",
      ink: "#f4f4f5",
      color: "rgb(244, 244, 245)",
    });
  }
  expect(
    lab.network.requests.filter((url) => url.includes("?theme=dark")).length,
  ).toBeGreaterThanOrEqual(2);
});

test("Agrandir et Télécharger HTML : la fenêtre se ferme à Échap, l’export reste inerte", async ({
  page,
  lab,
}, testInfo) => {
  await page.addInitScript(recordCaptures);
  const downloads: string[] = [];
  page.on("download", (file) => downloads.push(file.suggestedFilename()));
  const message = await seedReply(lab, page);
  const diagramCard = card(page, 0);
  await expect(
    inlineFrame(page, 0).contentFrame().locator("#root svg"),
  ).toBeVisible({ timeout: 20_000 });
  await settled(inlineFrame(page, 0));

  // Agrandir.
  await diagramCard.getByRole("button", { name: "Agrandir" }).click();
  const modal = page.getByRole("dialog", {
    name: "Visuel généré : Parcours d’une demande",
  });
  await expect(modal).toBeVisible();
  expect(
    await modal.evaluate(
      (d: HTMLDialogElement) => d.open && d.matches(":modal"),
    ),
  ).toBe(true);
  const modalFrame = modal.locator("iframe.ez-visual-frame");
  await expect(modalFrame).toHaveAttribute("sandbox", "allow-scripts");
  await expect(modalFrame).toHaveAttribute(
    "src",
    `/api/messages/${message.id}/visuals/0?theme=light`,
  );
  await expect(modalFrame.contentFrame().locator("#root svg")).toBeVisible({
    timeout: 20_000,
  });
  await expect(inlineFrame(page, 0)).toHaveCount(0);
  await expect(diagramCard.locator(".ez-visual-placeholder")).toHaveText(
    "Visuel ouvert en grand.",
  );
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
  await expect(diagramCard.locator("iframe")).toHaveCount(1);
  await expect(inlineFrame(page, 0)).toBeVisible();
  await expect(diagramCard.locator(".ez-visual-placeholder")).toHaveCount(0);
  await expect(
    inlineFrame(page, 0).contentFrame().locator("#root svg"),
  ).toBeVisible({ timeout: 20_000 });
  await settledAtDrawnHeight(inlineFrame(page, 0));

  // Télécharger HTML: the diagram exports its static SVG, the chart its PNG, and neither keeps a script.
  const download = async (index: number) => {
    const [file] = await Promise.all([
      page.waitForEvent("download"),
      card(page, index)
        .getByRole("button", { name: "Télécharger HTML" })
        .click(),
    ]);
    expect(file.suggestedFilename()).toMatch(/\.html$/);
    const path = testInfo.outputPath(`${index}-${file.suggestedFilename()}`);
    await file.saveAs(path);
    return { path, html: readFileSync(path, "utf8") };
  };
  await expect(
    inlineFrame(page, 1).contentFrame().locator("canvas"),
  ).toBeVisible({ timeout: 20_000 });
  for (const [index, format] of ["svg", "png"].entries()) {
    const frame = inlineFrame(page, index);
    const capture = await captureFrom(frame, format);
    const { path, html } = await download(index);
    expect(html).toContain(
      index === 0 ? "<svg" : '<img src="data:image/png;base64,',
    );
    expect(html).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(html).toContain("script-src 'none'");
    expect(html.toLowerCase()).not.toContain("<script");
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);

    // Opened from disk: it draws, runs nothing and asks nothing of the network.
    const exported = await page.context().newPage();
    const errors: string[] = [];
    const requests: string[] = [];
    exported.on("pageerror", (error) => errors.push(error.message));
    exported.on("console", (m) => errors.push(`${m.type()}: ${m.text()}`));
    exported.on("request", (request) => requests.push(request.url()));
    const url = pathToFileURL(path).href;
    await exported.goto(url);
    const image = exported.locator(
      index === 0 ? "body svg" : "body figure img",
    );
    await expect(image).toBeVisible();
    if (index === 0) {
      const live = frame.contentFrame().locator("#root svg");
      expect(
        (await live.evaluate((el) => el.outerHTML)) === capture,
        "the current frame sent this diagram",
      ).toBe(true);
      const saved = await drawing(image);
      expect(saved).toEqual(await drawing(live));
      expect(saved.labels).toEqual(
        expect.arrayContaining([
          "Demande",
          "Visuel ?",
          "Oui",
          "Non",
          "Rendu isolé",
          "Markdown",
        ]),
      );
    } else {
      await checkChart(image, frame, capture);
    }
    const inert = await exported.evaluate(() => ({
      scripts: document.scripts.length,
      handlers: [...document.querySelectorAll("*")].some((el) =>
        [...el.attributes].some((a) => a.name.startsWith("on")),
      ),
      csp:
        document
          .querySelector('meta[http-equiv="Content-Security-Policy"]')
          ?.getAttribute("content") ?? "",
    }));
    expect(inert.scripts).toBe(0);
    expect(inert.handlers).toBe(false);
    expect(inert.csp).toContain("script-src 'none'");
    expect(inert.csp).toContain("connect-src 'none'");
    // A script added after load is refused by the document's own policy.
    const ran = await exported.evaluate(
      () =>
        new Promise<boolean>((resolve) => {
          const w = window as unknown as { __ran?: boolean };
          const script = document.createElement("script");
          script.textContent = "window.__ran = true";
          document.body.append(script);
          setTimeout(() => resolve(Boolean(w.__ran)), 200);
        }),
    );
    expect(ran).toBe(false);
    expect(requests.filter((r) => r !== url && !r.startsWith("data:"))).toEqual(
      [],
    );
    expect(
      errors.filter((e) => !e.includes("Content Security Policy")),
    ).toEqual([]);
    await exported.close();
  }
  expect(downloads).toEqual([
    "visuel-parcours-d-une-demande-1.html",
    "visuel-ventes-du-trimestre-2.html",
  ]);
});

test("pendant l’écriture, un bloc ouvert reste une bannière, puis le cadre isolé remplace la bannière", async ({
  page,
  lab,
}) => {
  const first = await lab.ask("Bonjour");
  await first.finish("Bonjour, je suis là.");
  await lab.open();
  const turn = await lab.ask("Prépare le plan.");

  const live = page.locator(".ez-chat-live");
  const writing = `Voici le plan.\n\n\`\`\`visual Plan en cours\n<div class="plan"><h2>Étape secrète</h2><p>Brouillon`;
  turn.stream(writing);
  const banner = live.locator("[data-visual-streaming]");
  await expect(banner).toHaveAttribute("data-visual-streaming", "writing");
  await expect(banner.locator(".ez-visual-badge")).toHaveText(
    "Création du visuel…",
  );
  await expect(banner.locator(".ez-visual-title")).toHaveText("Plan en cours");
  await expect(banner).toHaveAttribute("role", "status");
  // The skeleton already has the saved card's shape: same frame, same caption below, the height of a fresh visual.
  await expect(
    banner.locator("> figure.ez-visual-figure > figcaption.ez-visual-caption"),
  ).toBeVisible();
  const skeleton = banner.locator(
    "> figure.ez-visual-figure > .ez-visual-skeleton",
  );
  expect(
    await skeleton.evaluate((el) => ({
      height: el.style.height,
      animation: getComputedStyle(el).animationName,
    })),
  ).toEqual({ height: "320px", animation: "ez-visual-shimmer" });
  const streamingShape = await cardShape(banner);
  await expect(live).toContainText("Voici le plan.");
  await expect(live).not.toContainText("Étape secrète");
  await expect(live).not.toContainText("<div");
  await expect(live).not.toContainText("Brouillon");
  await expect(live.locator("iframe")).toHaveCount(0);
  await expect(live).toHaveAttribute("aria-busy", "true");

  // The stream closes on an open fence: the call ended but the message is not saved yet.
  turn.stream(`${writing}</p></div>`);
  turn.end();
  await expect(live).toHaveAttribute("aria-busy", "false");
  await expect(banner).toHaveAttribute("data-visual-streaming", "incomplete");
  await expect(banner.locator(".ez-visual-badge")).toHaveText(
    "Visuel incomplet",
  );
  expect(
    await skeleton.evaluate((el) => getComputedStyle(el).animationName),
  ).toBe("none");
  await expect(live).not.toContainText("Étape secrète");
  await expect(live.locator("iframe")).toHaveCount(0);
  await page.evaluate(recordFirstHeights);

  const saved = await turn.finish(
    `Voici le plan.\n\n${fence("visual Plan en cours", '<div class="plan"><h2>Étape secrète</h2><p>Brouillon</p></div>')}`,
  );
  await expect(live).toHaveCount(0);
  const frame = inlineFrame(page, 0);
  await expect(frame).toHaveAttribute(
    "src",
    `/api/messages/${saved.id}/visuals/0?theme=light`,
  );
  await expect(frame.contentFrame().locator("h2")).toHaveText("Étape secrète");
  await expect(page.locator("[data-visual-streaming]")).toHaveCount(0);
  await expect(card(page, 0).locator(".ez-visual-badge")).toHaveText(
    "Visuel généré",
  );
  // The saved card took the skeleton's place without changing shape: same box, same starting height.
  expect((await firstHeights(page))["0"]).toBe("320px");
  const savedShape = await cardShape(card(page, 0));
  expect({ ...savedShape, height: streamingShape.height }).toEqual(
    streamingShape,
  );
  expect(savedShape.captionHeight).toBe(streamingShape.captionHeight);
});

test("limites : au plus 3 cadres, les blocs en trop ou trop gros deviennent des cartes de repli", async ({
  page,
  lab,
}) => {
  const box = (label: string) =>
    `<div style="height:120px"><h2>${label}</h2></div>`;
  const huge = `<div>${"x".repeat(8_100)}</div>`;
  const reply = [
    "Début du message.",
    fence("visual Bloc A", box("Contenu A")),
    fence("visual Bloc B", box("Contenu B")),
    fence("visual Bloc énorme", huge),
    fence("visual Bloc C", box("Contenu C")),
    fence("visual Bloc D", box("Contenu D")),
    "Fin du message.",
  ].join("\n\n");
  const message = await (await lab.ask("Plusieurs visuels")).finish(reply);
  await lab.open();

  await expect(cards(page)).toHaveCount(5);
  await expect(
    page
      .locator(".ez-chat-assistant")
      .getByText("Début du message.", { exact: true }),
  ).toBeVisible();
  await expect(
    page
      .locator(".ez-chat-assistant")
      .getByText("Fin du message.", { exact: true }),
  ).toBeVisible();
  await expect(page.locator("iframe.ez-visual-frame")).toHaveCount(3);
  for (const [index, label] of [
    [0, "Contenu A"],
    [1, "Contenu B"],
    [3, "Contenu C"],
  ] as const) {
    await expect(inlineFrame(page, index)).toHaveAttribute(
      "src",
      `/api/messages/${message.id}/visuals/${index}?theme=light`,
    );
    await expect(
      inlineFrame(page, index).contentFrame().locator("h2"),
    ).toHaveText(label);
  }

  const tooLarge = card(page, 2);
  await expect(tooLarge).toHaveAttribute("data-visual-status", "too_large");
  await expect(tooLarge.locator(".ez-visual-badge")).toHaveText(
    "Visuel non affiché",
  );
  await expect(tooLarge.locator(".ez-visual-title")).toHaveText("Bloc énorme");
  await expect(tooLarge.locator(".ez-visual-note")).toHaveText(
    /^Visuel trop volumineux \(limite : 8\s000 caractères\)$/,
  );
  await expect(tooLarge.locator("iframe")).toHaveCount(0);

  const overLimit = card(page, 4);
  await expect(overLimit).toHaveAttribute(
    "data-visual-status",
    "limit_reached",
  );
  await expect(overLimit.locator(".ez-visual-title")).toHaveText("Bloc D");
  await expect(overLimit.locator(".ez-visual-note")).toHaveText(
    "Limite de 3 visuels par message atteinte",
  );
  await expect(overLimit.locator("iframe")).toHaveCount(0);
  await overLimit.getByRole("button", { name: "Voir le code" }).click();
  await expect(overLimit.locator(".ez-visual-code pre code")).toHaveText(
    box("Contenu D"),
  );

  // The page never asks for the blocks it does not render.
  for (const index of [2, 4])
    expect(
      lab.network.requests.some((url) => url.includes(`/visuals/${index}?`)),
    ).toBe(false);
});

test("ni un message de la personne ni une réponse relayée par Telegram ne sont rendus : les blocs restent du Markdown, sans cadre", async ({
  page,
  lab,
}) => {
  const html = '<h2 id="intrus">Injecté</h2>';
  const text = `Peux-tu afficher ceci ?\n\n${fence("visual Faux visuel", html)}`;
  await (await lab.ask(text)).finish("Je ne l’affiche pas.");
  const turn = await lab.ask("Envoie le diagramme", "telegram");
  const reply = `Diagramme pour Telegram.\n\n${fence("mermaid Flux Telegram", MERMAID)}`;
  const message = await turn.finish(reply);
  expect(message.visualsAllowed).toBe(false);
  await lab.open();

  const sent = page
    .locator(".ez-chat-row-user")
    .filter({ hasText: "Peux-tu afficher ceci ?" });
  await expect(sent).toBeVisible();
  await expect(sent.locator("pre code")).toHaveText(html);
  await expect(page.locator("#intrus")).toHaveCount(0);
  const bubble = page
    .locator(".ez-chat-assistant")
    .filter({ hasText: "Diagramme pour Telegram." });
  await expect(bubble).toBeVisible();
  await expect(bubble.locator("pre code")).toHaveText(MERMAID);
  await expect(page.locator("[data-visual-card]")).toHaveCount(0);
  await expect(page.locator("iframe")).toHaveCount(0);
  expect(lab.network.requests.some((url) => url.includes("/visuals/"))).toBe(
    false,
  );
});

test("« Visuels automatiques » désactivé reste désactivé après rechargement", async ({
  page,
  lab,
}) => {
  await lab.open();
  let dialog = await openPreferences(page);
  const toggle = dialog.getByRole("checkbox", { name: "Visuels automatiques" });
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await expect(dialog.locator(".profile-feedback")).toHaveText(
    "Visuels automatiques désactivés.",
  );
  await expect(toggle).not.toBeChecked();
  expect(lab.store.view().preferences.autoVisuals).toBe(false);

  await page.reload();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeVisible();
  dialog = await openPreferences(page);
  await expect(
    dialog.getByRole("checkbox", { name: "Visuels automatiques" }),
  ).not.toBeChecked();
});

const hex = (rgb: string) =>
  "#" +
  rgb
    .match(/[\d.]+/g)!
    .slice(0, 3)
    .map((n) => Math.round(Number(n)).toString(16).padStart(2, "0"))
    .join("");

/** `color` painted at `opacity` over `background`, as the eye sees it. */
const blend = (color: string, background: string, opacity: number) => {
  const [c, b] = [color, background].map((rgb) =>
    rgb.match(/[\d.]+/g)!.slice(0, 3).map(Number),
  );
  return `rgb(${c!.map((v, i) => v * opacity + b![i]! * (1 - opacity)).join(", ")})`;
};

async function useTheme(page: Page, theme: "light" | "dark") {
  await page.evaluate((t) => localStorage.setItem("ezrabot.theme", t), theme);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(cards(page)).toHaveCount(2);
}

test("dans les deux thèmes, la légende « Visuel généré » est sous le visuel dans une carte au fond uni, et les trois actions compactes sont nommées, atteignables au clavier et lisibles", async ({
  page,
  lab,
}) => {
  const message = await seedReply(lab, page);
  for (const theme of ["light", "dark"] as const) {
    await useTheme(page, theme);
    const item = card(page, 0);
    await expect(
      inlineFrame(page, 0).contentFrame().locator("#root svg"),
    ).toBeVisible({ timeout: 20_000 });
    await expect(item.locator(".ez-visual-surface")).toHaveAttribute(
      "data-ready",
      "true",
    );
    await settled(inlineFrame(page, 0));

    // The attribution is the card's own caption, in words, below the visual surface.
    const caption = item.locator(
      "> figure.ez-visual-figure > figcaption.ez-visual-caption",
    );
    await expect(caption.locator(".ez-visual-badge")).toHaveText(
      "Visuel généré",
    );
    await expect(caption.locator(".ez-visual-title")).toHaveText(
      "Parcours d’une demande",
    );
    const [surfaceBox, captionBox] = await Promise.all([
      item.locator("> figure.ez-visual-figure > .ez-visual-surface").boundingBox(),
      caption.boundingBox(),
    ]);
    expect(captionBox!.y).toBeGreaterThanOrEqual(
      surfaceBox!.y + surfaceBox!.height - 1,
    );
    const visual = await visualFrame(page, message.id, 0);
    expect(await visual.evaluate(() => document.body.innerText)).not.toContain(
      "Visuel généré",
    );

    const paint = await item.evaluate((el) => {
      const root = getComputedStyle(document.documentElement);
      const probe = document.createElement("div");
      document.body.append(probe);
      const token = (name: string) => {
        probe.style.color = root.getPropertyValue(name);
        return getComputedStyle(probe).color;
      };
      const tokens = {
        border: token("--ez-border"),
        accent: token("--ez-accent"),
        surface: token("--ez-surface"),
      };
      probe.remove();
      const style = (selector: string) =>
        getComputedStyle(el.querySelector(selector)!);
      return {
        tokens,
        cardBorder: getComputedStyle(el).borderTopColor,
        cardBackground: getComputedStyle(el).backgroundColor,
        surfaceBackground: style(".ez-visual-surface").backgroundColor,
        frameBackground: style(".ez-visual-frame").backgroundColor,
        badgeBackground: style(".ez-visual-badge").backgroundColor,
        captionColor: style(".ez-visual-caption").color,
        captionSize: style(".ez-visual-caption").fontSize,
      };
    });
    expect(paint.cardBorder).toBe(paint.tokens.border);
    expect(paint.cardBorder).not.toBe(paint.tokens.accent);
    expect(paint.badgeBackground).toBe("rgba(0, 0, 0, 0)");
    // One surface from edge to edge: no band of another color around the visual.
    expect(paint.cardBackground).toBe(paint.tokens.surface);
    expect(paint.surfaceBackground).toBe(paint.tokens.surface);
    expect(paint.frameBackground).toBe("rgba(0, 0, 0, 0)");
    expect(
      await visual.evaluate(() => [
        getComputedStyle(document.documentElement).backgroundColor,
        getComputedStyle(document.body).backgroundColor,
      ]),
    ).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]);
    expect(paint.captionSize).toBe("12px");
    expect(
      contrastRatio(hex(paint.captionColor), hex(paint.cardBackground)),
    ).toBeGreaterThanOrEqual(4.5);

    // The three compact actions.
    const actions = item.locator(".ez-visual-actions");
    const grow = item.getByRole("button", { name: "Agrandir", exact: true });
    const download = item.getByRole("button", {
      name: "Télécharger HTML",
      exact: true,
    });
    const code = item.getByRole("button", { name: "Voir le code", exact: true });
    for (const [button, label] of [
      [grow, "Agrandir"],
      [download, "Télécharger HTML"],
      [code, "Voir le code"],
    ] as const) {
      await expect(button).toHaveAttribute("title", label);
      await expect(button).toHaveText("");
    }
    await expect(code).toHaveAttribute("aria-expanded", "false");
    await expect(item.locator(".ez-visual-code")).toHaveCount(0);

    // At rest, with a mouse elsewhere: subdued, still visible enough to find (3:1 for a control).
    await page.mouse.move(0, 0);
    await expect
      .poll(() => actions.evaluate((el) => getComputedStyle(el).opacity))
      .toBe("0.55");
    const rest = await item.evaluate((el) => ({
      icon: getComputedStyle(el.querySelector(".ez-visual-action")!).color,
      background: getComputedStyle(el).backgroundColor,
    }));
    expect(
      contrastRatio(
        hex(blend(rest.icon, rest.background, 0.55)),
        hex(rest.background),
      ),
    ).toBeGreaterThanOrEqual(3);

    // Keyboard: Tab walks the actions; focus brightens them and draws a visible ring.
    await grow.focus();
    await page.keyboard.press("Tab");
    await expect(download).toBeFocused();
    await expect
      .poll(() => actions.evaluate((el) => getComputedStyle(el).opacity))
      .toBe("1");
    const focused = await download.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        visible: el.matches(":focus-visible"),
        outline: `${style.outlineStyle} ${style.outlineWidth}`,
        ring: style.outlineColor,
        icon: style.color,
        background: getComputedStyle(el.closest(".ez-visual-card")!)
          .backgroundColor,
      };
    });
    expect(focused.visible).toBe(true);
    expect(focused.outline).toBe("solid 2px");
    expect(
      contrastRatio(hex(focused.ring), hex(focused.background)),
    ).toBeGreaterThanOrEqual(3);
    expect(
      contrastRatio(hex(focused.icon), hex(focused.background)),
    ).toBeGreaterThanOrEqual(4.5);

    await page.keyboard.press("Tab");
    await expect(code).toBeFocused();
    await page.keyboard.press("Enter");
    const hide = item.getByRole("button", {
      name: "Masquer le code",
      exact: true,
    });
    await expect(hide).toHaveAttribute("aria-expanded", "true");
    await expect(item).toHaveAttribute("data-code-open", "true");
    await expect(item.locator(".ez-visual-code pre code")).toHaveText(MERMAID);
    expect(
      await item.evaluate(
        (el) => el.querySelector("figure.ez-visual-figure")?.lastElementChild?.tagName,
      ),
    ).toBe("FIGCAPTION");
    await page.keyboard.press("Tab");
    await expect(
      item.locator(".ez-visual-code").getByRole("button", { name: "Copier" }),
    ).toBeFocused();
    // The open code keeps the actions bright even when focus and pointer leave.
    await page.locator("body").evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await expect
      .poll(() => actions.evaluate((el) => getComputedStyle(el).opacity))
      .toBe("1");
    await hide.focus();
    await page.keyboard.press("Enter");
    await expect(item.locator(".ez-visual-code")).toHaveCount(0);
    await expect(code).toHaveAttribute("aria-expanded", "false");

    await grow.focus();
    await page.keyboard.press("Enter");
    const modal = page.getByRole("dialog", {
      name: "Visuel généré : Parcours d’une demande",
    });
    await expect(modal).toBeVisible();
    await expect(modal.locator(".ez-visual-badge")).toHaveText("Visuel généré");
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
    await expect(grow).toBeFocused();
  }
});

test("sur un écran tactile, les actions restent pleinement visibles avec une cible confortable", async ({
  browser,
  page,
  lab,
}) => {
  const message = await seedReply(lab, page);
  const touch = await browser.newContext({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });
  await touch.addCookies(await page.context().cookies());
  try {
    const phone = await touch.newPage();
    await phone.goto(`${lab.base}/`);
    const item = phone.locator(
      `[data-visual-card][data-visual-index="0"]`,
    );
    await expect(item).toBeVisible();
    expect(
      await item.evaluate((el) => ({
        opacity: getComputedStyle(el.querySelector(".ez-visual-actions")!)
          .opacity,
        sizes: [...el.querySelectorAll(".ez-visual-action")].map((button) => {
          const box = button.getBoundingClientRect();
          return [box.width, box.height];
        }),
      })),
    ).toEqual({
      opacity: "1",
      sizes: [
        [40, 40],
        [40, 40],
        [40, 40],
      ],
    });
    await expect(item.locator(".ez-visual-badge")).toHaveText("Visuel généré");
    for (const width of [360, 280]) {
      await phone.setViewportSize({ width, height: 844 });
      const layout = await item.evaluate((el) => {
        const label = el
          .querySelector(".ez-visual-label")!
          .getBoundingClientRect();
        const actions = el
          .querySelector(".ez-visual-actions")!
          .getBoundingClientRect();
        const title = el
          .querySelector(".ez-visual-title")!
          .getBoundingClientRect();
        const overlaps =
          label.right > actions.left &&
          label.left < actions.right &&
          label.bottom > actions.top &&
          label.top < actions.bottom;
        return { overlaps, titleWidth: title.width };
      });
      expect(layout.overlaps).toBe(false);
      expect(layout.titleWidth).toBeGreaterThan(40);
    }
    await expect(
      phone.locator(
        `iframe[src="/api/messages/${message.id}/visuals/0?theme=light"]`,
      ),
    ).toHaveCount(1);

    // At 360px touch, streaming skeleton and saved card keep the exact same caption height.
    await phone.setViewportSize({ width: 360, height: 844 });
    const streamTurn = await lab.ask("Un autre visuel sur mobile");
    streamTurn.stream(
      `Texte mobile.\n\n\`\`\`visual Plan tactile\n<div>Brouillon`,
    );
    const liveCard = phone.locator(".ez-chat-live [data-visual-streaming]");
    await expect(liveCard).toBeVisible();
    const streamingCaptionHeight = await liveCard
      .locator("figcaption.ez-visual-caption")
      .evaluate((el) => Math.round(el.getBoundingClientRect().height));
    await streamTurn.finish(
      `Texte mobile.\n\n${fence("visual Plan tactile", '<div style="height:280px">OK</div>')}`,
    );
    await expect(phone.locator(".ez-chat-live")).toHaveCount(0);
    const savedMobileCaptionHeight = await phone
      .locator("[data-visual-card]")
      .last()
      .locator("figcaption.ez-visual-caption")
      .evaluate((el) => Math.round(el.getBoundingClientRect().height));
    expect(savedMobileCaptionHeight).toBe(streamingCaptionHeight);
  } finally {
    await touch.close();
  }
});

test("ouvrir en grand n’écrase pas la hauteur mémorisée du fil et réinitialise le squelette au retour", async ({
  page,
  lab,
}) => {
  const message = await seedReply(lab, page);
  const diagramCard = cards(page).first();
  const diagramInlineFrame = diagramCard.locator(
    "> figure.ez-visual-figure > .ez-visual-surface > iframe.ez-visual-frame",
  );
  const surface = diagramCard.locator(".ez-visual-surface");
  await expect(
    diagramInlineFrame.contentFrame().locator("#root svg"),
  ).toBeVisible({ timeout: 20_000 });
  await settled(diagramInlineFrame);
  const diagram = await visualFrame(page, message.id, 0);
  await diagram.evaluate(() =>
    window.parent.postMessage(
      { type: "ezrabot:visual-height", height: 180 },
      "*",
    ),
  );
  await expect.poll(() => styleHeight(diagramInlineFrame)).toBe("180px");
  await expect.poll(() => rememberedHeight(page, message.id, 0)).toBe(180);

  // Opening the modal reports a much larger viewport height; the inline height and cache must stay 180px.
  await diagramCard.getByRole("button", { name: "Agrandir" }).click();
  const modal = page.getByRole("dialog", {
    name: "Visuel généré : Parcours d’une demande",
  });
  await expect(modal).toBeVisible();
  await expect(modal.locator("iframe").contentFrame().locator("#root svg")).toBeVisible({
    timeout: 20_000,
  });
  const modalFrame = await visualFrame(page, message.id, 0);
  await modalFrame.evaluate(() =>
    window.parent.postMessage(
      { type: "ezrabot:visual-height", height: 740 },
      "*",
    ),
  );
  await page.waitForTimeout(200);
  expect(await rememberedHeight(page, message.id, 0)).toBe(180);
  expect(
    await diagramCard
      .locator(".ez-visual-placeholder")
      .evaluate((el: HTMLElement) => el.style.height),
  ).toBe("180px");

  // Opening the modal keeps its iframe pinned even when 3 other visual cards enter the viewport.
  const firstTurn = await lab.ask("Trois autres visuels");
  await firstTurn.finish(
    [
      fence("visual Autre 1", '<div style="height:120px">1</div>'),
      fence("visual Autre 2", '<div style="height:120px">2</div>'),
      fence("visual Autre 3", '<div style="height:120px">3</div>'),
    ].join("\n\n"),
  );
  await expect(cards(page)).toHaveCount(5);
  await expect(modal).toBeVisible();
  await expect(modal.locator("iframe.ez-visual-frame")).toHaveCount(1);

  // Delay the remounted inline frame after Escape: data-ready must return to false until the new iframe loads.
  let releaseFrame: (() => void) | null = null;
  const routePattern = `**/api/messages/${message.id}/visuals/0?theme=light`;
  await page.route(
    routePattern,
    async (route) => {
      await new Promise<void>((resolve) => {
        releaseFrame = resolve;
      });
      await route.continue();
    },
    { times: 1 },
  );
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
  await expect(surface).toHaveAttribute("data-ready", "false");
  expect(await styleHeight(diagramInlineFrame)).toBe("180px");
  await expect.poll(() => releaseFrame !== null).toBe(true);
  releaseFrame!();
  await expect(surface).toHaveAttribute("data-ready", "true", {
    timeout: 20_000,
  });
});

test("un visuel qui change de hauteur au-dessus de la lecture ne déplace pas le texte lu", async ({
  page,
  lab,
}) => {
  await page.setViewportSize({ width: 1280, height: 520 });
  const message = await seedReply(lab, page);

  /** Scrolls the diagram just out of view, grows it, and returns how far the chart below moved on screen. */
  const drift = async (target: Page) => {
    const scroller = target.locator(".ez-chat-scroll");
    await scroller.evaluate((el) => (el.scrollTop = 0));
    await expect(
      inlineFrame(target, 0).contentFrame().locator("#root svg"),
    ).toBeVisible({ timeout: 20_000 });
    await settled(inlineFrame(target, 0));
    const diagram = await visualFrame(target, message.id, 0);
    await diagram.evaluate(() =>
      window.parent.postMessage(
        { type: "ezrabot:visual-height", height: 200 },
        "*",
      ),
    );
    await expect.poll(() => styleHeight(inlineFrame(target, 0))).toBe("200px");
    await settled(inlineFrame(target, 0));
    await scroller.evaluate((el) => {
      const below = el
        .querySelector('[data-visual-index="0"]')!
        .getBoundingClientRect().bottom;
      el.scrollTop += below - el.getBoundingClientRect().top + 8;
    });
    const top = () =>
      card(target, 1).evaluate((el) => el.getBoundingClientRect().top);
    const before = await top();
    await diagram.evaluate(() =>
      window.parent.postMessage(
        { type: "ezrabot:visual-height", height: 600 },
        "*",
      ),
    );
    await expect.poll(() => styleHeight(inlineFrame(target, 0))).toBe("600px");
    await settled(inlineFrame(target, 0));
    return Math.abs((await top()) - before);
  };

  // Chromium keeps the reading position itself.
  expect(await drift(page)).toBeLessThanOrEqual(1);

  // Without native scroll anchoring, each scenario gets a clean page so init scripts never stack.
  for (const fallback of [false, true]) {
    const scenario = await page.context().newPage();
    try {
      await scenario.setViewportSize({ width: 1280, height: 520 });
      await scenario.addInitScript((useFallback) => {
        const supports = CSS.supports.bind(CSS);
        CSS.supports = ((...args: [string, string?]) =>
          args[0] === "overflow-anchor"
            ? !useFallback
            : supports(...(args as [string, string]))) as typeof CSS.supports;
        document.addEventListener("DOMContentLoaded", () => {
          const style = document.createElement("style");
          style.textContent = ".ez-chat-scroll { overflow-anchor: none; }";
          document.head.append(style);
        });
      }, fallback);
      await scenario.goto(`${lab.base}/`);
      await expect(cards(scenario)).toHaveCount(2);
      if (fallback) {
        expect(await drift(scenario)).toBeLessThanOrEqual(1);
        // Shrinking a card above while pinned at the bottom must stay pinned at the bottom (no double subtraction).
        const scroller = scenario.locator(".ez-chat-scroll");
        await scroller.evaluate((el) => {
          el.scrollTop = el.scrollHeight - el.clientHeight;
        });
        const diagram = await visualFrame(scenario, message.id, 0);
        await diagram.evaluate(() =>
          window.parent.postMessage(
            { type: "ezrabot:visual-height", height: 500 },
            "*",
          ),
        );
        await expect
          .poll(() => styleHeight(inlineFrame(scenario, 0)))
          .toBe("500px");
        await settled(inlineFrame(scenario, 0));
        const distanceFromBottom = await scroller.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        );
        expect(distanceFromBottom).toBeLessThanOrEqual(2);

        // Two cards above the viewport growing together must accumulate both deltas without overwriting each other.
        const secondTurn = await lab.ask("Troisième visuel");
        await secondTurn.finish(
          `Suite.\n\n${fence("visual Bloc C", '<div style="height:260px">C</div>')}`,
        );
        await expect(cards(scenario)).toHaveCount(3);
        const chart = await visualFrame(scenario, message.id, 1);
        await scroller.evaluate((el) => {
          const secondBottom = el
            .querySelector('[data-visual-index="1"]')!
            .getBoundingClientRect().bottom;
          el.scrollTop += secondBottom - el.getBoundingClientRect().top + 12;
        });
        const thirdTop = () =>
          cards(scenario)
            .nth(2)
            .evaluate((el) => el.getBoundingClientRect().top);
        const beforeBoth = await thirdTop();
        await Promise.all([
          diagram.evaluate(() =>
            window.parent.postMessage(
              { type: "ezrabot:visual-height", height: 560 },
              "*",
            ),
          ),
          chart.evaluate(() =>
            window.parent.postMessage(
              { type: "ezrabot:visual-height", height: 400 },
              "*",
            ),
          ),
        ]);
        const firstFrame = cards(scenario)
          .nth(0)
          .locator(
            "> figure.ez-visual-figure > .ez-visual-surface > iframe.ez-visual-frame",
          );
        const secondFrame = cards(scenario)
          .nth(1)
          .locator(
            "> figure.ez-visual-figure > .ez-visual-surface > iframe.ez-visual-frame",
          );
        await expect.poll(() => styleHeight(firstFrame)).toBe("560px");
        await expect.poll(() => styleHeight(secondFrame)).toBe("400px");
        await settled(firstFrame);
        await settled(secondFrame);
        expect(Math.abs((await thirdTop()) - beforeBoth)).toBeLessThanOrEqual(
          2,
        );

        // One card growing and another shrinking above the viewport near the bottom must keep exact distance to bottom.
        await scroller.evaluate((el) => {
          el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 20);
        });
        const beforeMixed = await thirdTop();
        await Promise.all([
          diagram.evaluate(() =>
            window.parent.postMessage(
              { type: "ezrabot:visual-height", height: 600 },
              "*",
            ),
          ),
          chart.evaluate(() =>
            window.parent.postMessage(
              { type: "ezrabot:visual-height", height: 340 },
              "*",
            ),
          ),
        ]);
        await expect.poll(() => styleHeight(firstFrame)).toBe("600px");
        await expect.poll(() => styleHeight(secondFrame)).toBe("340px");
        await settled(firstFrame);
        await settled(secondFrame);
        expect(Math.abs((await thirdTop()) - beforeMixed)).toBeLessThanOrEqual(
          2,
        );

        // Starting 20px above the bottom and shrinking a card above by 60px must keep the exact reading position
        // (and 20px distance to bottom), never snapping to the bottom due to browser clamping.
        await scroller.evaluate((el) => {
          el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 20);
        });
        await scenario.waitForTimeout(100);
        const beforeClampShrink = await thirdTop();
        await diagram.evaluate(() =>
          window.parent.postMessage(
            { type: "ezrabot:visual-height", height: 540 },
            "*",
          ),
        );
        await expect.poll(() => styleHeight(firstFrame)).toBe("540px");
        await settled(firstFrame);
        expect(
          Math.abs((await thirdTop()) - beforeClampShrink),
        ).toBeLessThanOrEqual(2);
        const distAfterClampShrink = await scroller.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        );
        expect(Math.abs(distAfterClampShrink - 20)).toBeLessThanOrEqual(2);

        // When content grows below while the reader had been at the bottom without scrolling, opening code on a card
        // must not teleport the viewport to the bottom.
        await scroller.evaluate((el) => {
          el.scrollTop = el.scrollHeight - el.clientHeight;
        });
        await scenario.waitForTimeout(100);
        await scroller.evaluate((el) => {
          const filler = document.createElement("div");
          filler.style.height = "900px";
          el.append(filler);
        });
        const beforeCodeTop = await scroller.evaluate((el) => el.scrollTop);
        await cards(scenario)
          .nth(2)
          .getByRole("button", { name: "Voir le code" })
          .click();
        await expect(cards(scenario).nth(2).locator(".ez-visual-code")).toBeVisible();
        await scenario.waitForTimeout(150);
        const afterCodeDist = await scroller.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        );
        expect(afterCodeDist).toBeGreaterThan(700);
        expect(
          Math.abs((await scroller.evaluate((el) => el.scrollTop)) - beforeCodeTop),
        ).toBeLessThanOrEqual(5);

        // Si le viewport grandit puis la personne rejoint volontairement le bas,
        // une carte visible qui s'agrandit garde le lecteur collé au bas.
        await scroller.evaluate((el) => {
          el.lastElementChild?.remove();
          el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 200);
        });
        await scenario.waitForTimeout(100);
        const vp = scenario.viewportSize()!;
        await scenario.setViewportSize({ width: vp.width, height: vp.height + 100 });
        await scenario.waitForTimeout(100);
        await scroller.evaluate((el) => {
          el.scrollTop = el.scrollHeight - el.clientHeight;
        });
        await scenario.waitForTimeout(100);
        const bottomCardFrame = cards(scenario)
          .nth(2)
          .locator("> figure.ez-visual-figure > .ez-visual-surface > iframe.ez-visual-frame");
        const curH = Math.round(
          await bottomCardFrame.evaluate((el) => el.getBoundingClientRect().height),
        );
        const targetH = curH + 60;
        await bottomCardFrame
          .contentFrame()
          .locator("body")
          .evaluate((_body, nextH) => {
            window.parent.postMessage(
              { type: "ezrabot:visual-height", height: nextH },
              "*",
            );
          }, targetH);
        await expect.poll(() => styleHeight(bottomCardFrame)).toBe(`${targetH}px`);
        await settled(bottomCardFrame);
        const distAfterEndGrow = await scroller.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        );
        expect(distAfterEndGrow).toBeLessThanOrEqual(2);
      } else {
        expect(await drift(scenario)).toBeGreaterThan(300);
      }
    } finally {
      await scenario.close();
    }
  }
});
