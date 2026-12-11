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
import type { EngineOutcome } from "../server/src/domain";
import { loadMascots } from "../server/src/domain";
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
    const app = createHttpServer({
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
  card(page, index).locator("> iframe.ez-visual-frame");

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
  await page.locator("button.settings").click();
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

test("la hauteur suit le postMessage du cadre lui-même, bornée à [80, 1200], et refuse toute autre source", async ({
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
  expect(measured).not.toBe(240);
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
      bg: "#0b0b0c",
      ink: "#f4f4f5",
      color: "rgb(244, 244, 245)",
    });
  }
  expect(
    lab.network.requests.filter((url) => url.includes("?theme=dark")).length,
  ).toBeGreaterThanOrEqual(2);
});

test("Voir le code, Agrandir et Télécharger HTML : le code se déplie, la fenêtre se ferme à Échap, l’export reste inerte", async ({
  page,
  lab,
}, testInfo) => {
  const message = await seedReply(lab, page);
  const diagramCard = card(page, 0);
  await expect(
    inlineFrame(page, 0).contentFrame().locator("#root svg"),
  ).toBeVisible({ timeout: 20_000 });

  // Voir le code.
  const toggle = diagramCard.getByRole("button", { name: "Voir le code" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(diagramCard.locator(".ez-visual-code")).toHaveCount(0);
  await toggle.click();
  const hide = diagramCard.getByRole("button", { name: "Masquer le code" });
  await expect(hide).toHaveAttribute("aria-expanded", "true");
  await expect(diagramCard.locator(".ez-visual-code pre code")).toHaveText(
    MERMAID,
  );
  await hide.click();
  await expect(diagramCard.locator(".ez-visual-code")).toHaveCount(0);
  await expect(
    diagramCard.getByRole("button", { name: "Voir le code" }),
  ).toHaveAttribute("aria-expanded", "false");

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
  await expect
    .poll(async () => (await download(0)).html.includes("<svg"))
    .toBe(true);
  await expect(
    inlineFrame(page, 1).contentFrame().locator("canvas"),
  ).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(async () =>
      (await download(1)).html.includes('<img src="data:image/png;base64,'),
    )
    .toBe(true);

  for (const index of [0, 1]) {
    const { path, html } = await download(index);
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
    await expect(
      exported.locator(index === 0 ? "body svg" : "body figure img"),
    ).toBeVisible();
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
  await expect(live).not.toContainText("Étape secrète");
  await expect(live.locator("iframe")).toHaveCount(0);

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

test("un message de la personne n’est jamais rendu : le bloc visual reste du code Markdown", async ({
  page,
  lab,
}) => {
  const html = '<h2 id="intrus">Injecté</h2>';
  const text = `Peux-tu afficher ceci ?\n\n${fence("visual Faux visuel", html)}`;
  await (await lab.ask(text)).finish("Je ne l’affiche pas.");
  await lab.open();

  const sent = page
    .locator(".ez-chat-row-user")
    .filter({ hasText: "Peux-tu afficher ceci ?" });
  await expect(sent).toBeVisible();
  await expect(sent.locator("pre code")).toHaveText(html);
  await expect(page.locator("[data-visual-card]")).toHaveCount(0);
  await expect(page.locator("iframe")).toHaveCount(0);
  await expect(page.locator("#intrus")).toHaveCount(0);
  expect(lab.network.requests.some((url) => url.includes("/visuals/"))).toBe(
    false,
  );
});

test("une réponse relayée par Telegram reste du Markdown, sans cadre", async ({
  page,
  lab,
}) => {
  const turn = await lab.ask("Envoie le diagramme", "telegram");
  const reply = `Diagramme pour Telegram.\n\n${fence("mermaid Flux Telegram", MERMAID)}`;
  const message = await turn.finish(reply);
  expect(message.visualsAllowed).toBe(false);
  await lab.open();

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
