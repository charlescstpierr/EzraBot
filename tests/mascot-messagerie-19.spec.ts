import { expect, test as base, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EngineOutcome } from "../server/src/domain";
import { loadMascots } from "../server/src/domain";
import type { Engine, RunInput } from "../server/src/engine";
import { createAgentRoutes } from "../server/src/agent-http";
import { createBrowserSessionRegistry } from "../server/src/browser-session";
import { createHttpServer } from "../server/src/http";
import { createLiveHub } from "../server/src/live";
import { openMissions } from "../server/src/missions";
import { openStore, type Store } from "../server/src/store";
import { createWorker } from "../server/src/worker";
import { contrastRatio } from "../src/theme/contrast";
import { botTint } from "../src/theme/scheme";
import {
  fakeSessionDriver,
  PUBLIC_LOOKUP,
} from "../server/test/fixtures/fake-session-driver";
import { createPcSessions } from "../server/src/pc-session";
import { openSession } from "./fixtures/pc-login";

const root = fileURLToPath(new URL("..", import.meta.url));
const CSRF = "mascot-test-token";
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

async function openLab(page: Page) {
  const cleanups: (() => unknown)[] = [];
  const close = async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  };
  try {
    const dir = mkdtempSync(join(tmpdir(), "ezrabot-mascot-"));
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
    const worker = createWorker({
      store,
      engines: { chat: chat.engine, doc: doc.engine },
      live,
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
    return {
      errors,
      close,
      async ask(
        text: string,
        attachments: { name: string; text: string }[] = [],
      ) {
        const outcome = store.dispatch(
          {
            type: "message.send",
            requestId: randomUUID(),
            botId: store.view().activeBotId,
            text,
            attachments,
          },
          { activeWorkIds: worker.activeWorkIds },
        );
        if (!outcome.ok) throw new Error(`${outcome.code}: ${outcome.message}`);
        worker.sync();
        const call = await chat.next();
        const n = ++turns;
        const ids = { threadId: `thread-${n}`, turnId: `turn-${n}` };
        call.input.onThread(ids.threadId);
        call.input.onTurn(ids.turnId);
        return {
          stream: (received: string) =>
            call.input.onText?.({
              ...ids,
              itemId: `item-${n}`,
              text: received,
              final: false,
            }),
          finish: (
            reply: string,
            deliverable: { title: string; body: string } | null = null,
          ) =>
            call.finish({
              kind: "succeeded",
              reply: { reply, deliverable },
              used: USED,
              ...ids,
            }),
        };
      },
      async open() {
        await page.goto(`http://127.0.0.1:${port}/`);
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
    const lab = await openLab(page);
    try {
      await use(lab);
      expect(lab.errors).toEqual([]);
    } finally {
      await lab.close();
    }
  },
});

const LIVE_ROW = ".ez-chat-row:has(.ez-chat-live)";
const MOVING =
  '.mascot[data-mascot-state="thinking"], .mascot[data-mascot-state="writing"]';

async function historyThenAsk(lab: Lab) {
  const first = await lab.ask("Bonjour, peux-tu m’aider ?");
  first.finish("Bonjour ! Je suis là pour vous aider.");
  await lab.open();
  return lab.ask("Prépare une courte liste de courses.");
}

const eyeTransforms = (page: Page) =>
  page
    .locator(`${LIVE_ROW} .mascot-eyes > *`)
    .evaluateAll((eyes) => eyes.map((eye) => getComputedStyle(eye).transform));

async function expectFaceDrawsOnlyItsSymbol(page: Page) {
  const href = await page
    .locator(".ez-chat-row-assistant > .mascot use")
    .first()
    .getAttribute("href");
  const [drawn, symbol] = await page
    .locator(`${LIVE_ROW} > .mascot svg`)
    .evaluate(async (svg, href) => {
      const id = href.split("#")[1];
      const raw = await (await fetch("/assets/symbols.svg")).text();
      const sheet = new DOMParser().parseFromString(raw, "image/svg+xml");
      return [
        svg.querySelectorAll("*").length,
        sheet.getElementById(id!)?.querySelectorAll("*").length,
      ];
    }, href!);
  expect(drawn).toBe(symbol);
}

/** Horizontal overflow of the page and of the thread, in pixels. */
const overflow = (page: Page) =>
  page.evaluate(() => {
    const scroll = document.querySelector(".ez-chat-scroll")!;
    return {
      page: document.documentElement.scrollWidth - window.innerWidth,
      thread: scroll.scrollWidth - scroll.clientWidth,
    };
  });

test("la mascotte ouvre chaque réponse à gauche du nom, seuls les yeux de la réponse en cours bougent, et à 390 px rien ne déborde", async ({
  page,
  lab,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const second = await historyThenAsk(lab);

  const reply = page.locator(".ez-chat-row-assistant").first();
  const avatar = await reply.locator("> .mascot").boundingBox();
  const bubble = await reply.locator(".ez-chat-message").boundingBox();
  const name = await reply.locator(".ez-chat-author strong").boundingBox();
  const text = await reply
    .locator(".ez-chat-message > .markdown")
    .boundingBox();
  expect(Math.abs(avatar!.y - bubble!.y)).toBeLessThanOrEqual(1);
  expect(avatar!.x + avatar!.width).toBeLessThanOrEqual(name!.x);
  expect(
    Math.abs(avatar!.y + avatar!.height / 2 - name!.y - name!.height / 2),
  ).toBeLessThanOrEqual(4);
  expect(text!.y).toBeGreaterThanOrEqual(avatar!.y + avatar!.height);
  expect(Math.abs(text!.x - (avatar!.x + 44))).toBeLessThanOrEqual(1);
  await expect(reply.locator(".ez-chat-author .mascot")).toHaveCount(0);
  const sentRow = page.locator(".ez-chat-row-user").first();
  await expect(sentRow.locator("> .mascot")).toHaveCount(0);
  const sent = await sentRow.locator(".ez-chat-user").boundingBox();
  const row = await sentRow.boundingBox();
  expect(
    Math.abs(sent!.x + sent!.width - row!.x - row!.width),
  ).toBeLessThanOrEqual(1);
  expect(sent!.x).toBeGreaterThan(row!.x + 40);

  const liveMascot = page.locator(`${LIVE_ROW} > .mascot`);
  await expect(liveMascot).toHaveAttribute("data-mascot-state", "thinking");
  await expect(page.locator(MOVING)).toHaveCount(1);
  await expect(
    page.locator(".ez-chat-row-assistant:not(:has(.ez-chat-live)) > .mascot"),
  ).toHaveAttribute("data-mascot-state", "static");
  await liveMascot.evaluate((node) => node.setAttribute("data-probe", ""));

  second.stream('{"reply":"');
  await page.waitForTimeout(300);
  await expect(liveMascot).toHaveAttribute("data-mascot-state", "thinking");

  second.stream('{"reply":"Voici une liste : pain, lait, pommes');
  await expect(liveMascot).toHaveAttribute("data-mascot-state", "writing");
  await expect(page.locator(`${LIVE_ROW} > .mascot[data-probe]`)).toHaveCount(
    1,
  );
  await expect(page.locator(MOVING)).toHaveCount(1);
  await expect(page.locator(`${LIVE_ROW} .mascot-eyes > *`)).toHaveCount(2);
  const samples: string[] = [];
  for (let i = 0; i < 6; i++) {
    samples.push((await eyeTransforms(page)).join(" "));
    await page.waitForTimeout(250);
  }
  expect(new Set(samples).size).toBeGreaterThan(2);
  await expectFaceDrawsOnlyItsSymbol(page);

  // At 390 px the conversation does not overflow and the mascot keeps its size.
  await page.setViewportSize({ width: 390, height: 844 });
  second.stream(
    '{"reply":"Voici une liste : pain, lait, pommes. Une réponse plus longue, pour voir la bulle se replier sur plusieurs lignes à côté de la mascotte',
  );
  await expect(liveMascot).toHaveAttribute("data-mascot-state", "writing");
  await expect(page.locator(`${LIVE_ROW} .markdown`)).toContainText(
    "plusieurs lignes",
  );
  const sizes = await page
    .locator(".ez-chat-row-assistant > .mascot")
    .evaluateAll((all) =>
      all.map((each) => {
        const box = each.getBoundingClientRect();
        return { width: box.width, height: Math.round(box.height) };
      }),
    );
  expect(sizes).toEqual([
    { width: 36, height: 32 },
    { width: 36, height: 32 },
  ]);
  expect(await overflow(page)).toEqual({ page: 0, thread: 0 });

  second.finish("Voici une liste : pain, lait, pommes.");
  await expect(page.locator(".ez-chat-live")).toHaveCount(0);
  await expect(page.locator(".ez-chat-row-assistant")).toHaveCount(2);
  await expect(page.locator(MOVING)).toHaveCount(0);
  await expect(
    page.locator(".ez-chat-row-assistant > .mascot svg use"),
  ).toHaveCount(2);
});

test("sous mouvement réduit, la mascotte de la réponse en cours reste immobile", async ({
  page,
  lab,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 900 });
  const second = await historyThenAsk(lab);
  const live = page.locator(LIVE_ROW);
  await expect(live.locator("> .mascot")).toHaveAttribute(
    "data-mascot-state",
    "static",
  );
  second.stream('{"reply":"Je rédige');
  await expect(live.locator(".markdown")).toContainText("Je rédige");
  await expect(live.locator("> .mascot")).toHaveAttribute(
    "data-mascot-state",
    "static",
  );
  await expect(page.locator(".mascot-eyes")).toHaveCount(0);
  const before = await live.locator("> .mascot").boundingBox();
  await page.waitForTimeout(600);
  expect(await live.locator("> .mascot").boundingBox()).toEqual(before);
  second.finish("Je rédige la liste.");
  await expect(page.locator(".ez-chat-live")).toHaveCount(0);
});

const rgbToHex = (rgb: string) =>
  "#" +
  rgb
    .match(/\d+/g)!
    .slice(0, 3)
    .map((n) => Number(n).toString(16).padStart(2, "0"))
    .join("");

for (const theme of ["light", "dark"] as const) {
  test(`variante B en thème ${theme} : votre message dans une bulle teintée de la couleur du Bot, la réponse en texte libre, le réglage replié, le titre du document lisible`, async ({
    page,
    lab,
  }) => {
    await page.addInitScript(
      (mode) => localStorage.setItem("ezrabot.theme", mode),
      theme,
    );
    await page.setViewportSize({ width: 320, height: 800 });
    const turn = await lab.ask(
      "Lis la pièce jointe et https://example.com/une-adresse-tres-longue-qui-doit-se-replier-dans-la-bulle",
      [{ name: "notes.txt", text: "Budget de la semaine." }],
    );
    turn.finish("La pièce jointe parle du **budget** de la semaine.");
    await lab.open();

    const sent = page.locator(".ez-chat-user").first();
    const colors = await sent.evaluate((node) => {
      const color = (selector: string) =>
        getComputedStyle(node.querySelector(selector)!).color;
      return {
        page: getComputedStyle(node.closest(".ez-chat")!).backgroundColor,
        bot: getComputedStyle(
          node
            .closest(".ez-chat")!
            .querySelector(".ez-chat-row-assistant .mascot svg")!,
        )
          .getPropertyValue("--bot-color")
          .trim(),
        bubble: getComputedStyle(node.querySelector(".ez-chat-bubble") ?? node)
          .backgroundColor,
        text: color(".markdown p"),
        link: color(".markdown a"),
        author: color(".ez-chat-author strong"),
        time: color(".ez-chat-author time"),
        file: color(".ez-chat-files li"),
      };
    });
    const bubble = rgbToHex(colors.bubble);
    expect(bubble).toBe(botTint(colors.bot, theme));
    expect(bubble).not.toBe(rgbToHex(colors.page));
    for (const part of ["text", "link", "author", "time", "file"] as const)
      expect(
        contrastRatio(rgbToHex(colors[part]), bubble),
        part,
      ).toBeGreaterThanOrEqual(4.5);
    await expect(sent.locator(".ez-chat-author strong")).toHaveText("Vous");

    const reply = page.locator(".ez-chat-assistant").first();
    await expect(reply).toContainText("La pièce jointe parle du budget");
    expect(
      await reply.evaluate((node) => {
        const style = getComputedStyle(node);
        return {
          background: style.backgroundColor,
          padding: style.padding,
          border: style.borderWidth,
        };
      }),
    ).toEqual({
      background: "rgba(0, 0, 0, 0)",
      padding: "0px",
      border: "0px",
    });
    const text = await reply.locator(".markdown").boundingBox();
    const box = await reply.boundingBox();
    expect(Math.abs(text!.x - box!.x)).toBeLessThanOrEqual(1);
    expect(
      Math.abs(text!.y + text!.height - box!.y - box!.height),
    ).toBeLessThanOrEqual(1);

    const setting = reply.getByText("gpt-test · low · standard");
    await expect(setting).toBeHidden();
    await reply.getByLabel("Réglage utilisé").click();
    await expect(setting).toBeVisible();
    await expect(
      reply.getByRole("button", { name: "Lecture de la réponse" }),
    ).toBeVisible();
    expect(await overflow(page)).toEqual({ page: 0, thread: 0 });

    // A document title under the message stays readable.
    const invitation = await lab.ask("Prépare une invitation.");
    invitation.finish("Voici le texte.", {
      title: "Invitation",
      body: "Viens samedi.",
    });
    await lab.open();
    const title = page
      .locator(".ez-chat-user")
      .getByText("Invitation", { exact: true });
    await expect(title).toBeVisible();
    const [titleColor, titleBackground] = await title.evaluate((node) => {
      for (let el: Element | null = node; el; el = el.parentElement) {
        const bg = getComputedStyle(el).backgroundColor;
        if (bg !== "rgba(0, 0, 0, 0)")
          return [getComputedStyle(node).color, bg] as const;
      }
      throw new Error("Aucun fond opaque derrière le titre");
    });
    expect(
      contrastRatio(rgbToHex(titleColor), rgbToHex(titleBackground)),
    ).toBeGreaterThanOrEqual(4.5);
  });
}
