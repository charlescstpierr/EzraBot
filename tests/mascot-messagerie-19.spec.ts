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
      /** A Bot of the space that is not the Bot of the thread. */
      guest() {
        const view = store.view();
        const bot = view.bots.find((b) => b.id !== view.activeBotId)!;
        return { id: bot.id, name: bot.name };
      },
      async ask(
        text: string,
        attachments: { name: string; text: string }[] = [],
        mentions?: { botId: string; start: number; end: number }[],
      ) {
        const outcome = store.dispatch(
          {
            type: "message.send",
            requestId: randomUUID(),
            botId: store.view().activeBotId,
            text,
            attachments,
            ...(mentions ? { mentions } : {}),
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

const HEAD = ".ez-chat-head";
const HEAD_MASCOT = `${HEAD} .mascot`;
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
    .locator(`${HEAD_MASCOT} .mascot-eyes > *`)
    .evaluateAll((eyes) => eyes.map((eye) => getComputedStyle(eye).transform));

async function expectFaceDrawsOnlyItsSymbol(page: Page, href: string) {
  const [drawn, symbol] = await page
    .locator(`${HEAD_MASCOT} svg`)
    .evaluate(async (svg, href) => {
      const id = href.split("#")[1];
      const raw = await (await fetch("/assets/symbols.svg")).text();
      const sheet = new DOMParser().parseFromString(raw, "image/svg+xml");
      return [
        svg.querySelectorAll("*").length,
        sheet.getElementById(id!)?.querySelectorAll("*").length,
      ];
    }, href);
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

/** The lowest edge of what the header draws: the name, or the state while the Bot works. */
const headBottom = (page: Page) =>
  page.evaluate(() => {
    const parts = document.querySelectorAll(
      ".ez-chat-head-ring, .ez-chat-head-name, .ez-chat-head-status",
    );
    let bottom = 0;
    for (const part of parts) {
      const box = part.getBoundingClientRect();
      if (box.height) bottom = Math.max(bottom, box.bottom);
    }
    return bottom;
  });

// #19 put the mascot on the left of each reply. #355 (Muse style, variant A) moves it to the header of the thread: one
// mascot for the Bot of the thread, its name in a pill, and its state while it works. These tests follow the new place.
test("la mascotte du Bot est en haut du fil avec son nom, seuls ses yeux bougent pendant la réponse, et à 390 px rien ne déborde", async ({
  page,
  lab,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const first = await lab.ask("Bonjour, peux-tu m’aider ?");
  first.finish("Bonjour ! Je suis là pour vous aider.");
  await lab.open();
  // At rest the header mascot draws its symbol through `<use>`; while it moves, the eyes are drawn inline.
  const href = (await page.locator(`${HEAD_MASCOT} use`).getAttribute("href"))!;
  const second = await lab.ask("Prépare une courte liste de courses.");

  const head = page.locator(HEAD);
  const name = (await head.locator(".ez-chat-head-name").textContent())!;
  expect(name.length).toBeGreaterThan(0);
  const open = head.getByRole("button", { name: `Ouvrir les réglages et le modèle de ${name}` });
  await expect(open).toBeVisible();
  await expect(page.locator(".ez-chat-scroll .mascot")).toHaveCount(0);
  // The dot that marks the open thread in the side list takes the color of its Bot, as the mascot does.
  const dot = await page
    .locator(".thread.current .thread-dot")
    .evaluate((node) => {
      const probe = document.createElement("i");
      probe.style.color = document
        .querySelector<HTMLElement>(".ez-chat-head [style*='--bot-color']")!
        .style.getPropertyValue("--bot-color");
      document.body.append(probe);
      const bot = getComputedStyle(probe).color;
      probe.remove();
      return { dot: getComputedStyle(node).backgroundColor, bot };
    });
  expect(dot.dot).toBe(dot.bot);

  // The reply is a grey round bubble on the left without a name above; the request stays on the right.
  const reply = page.locator(".ez-chat-assistant:not(.ez-chat-live)").first();
  const bubble = await reply.evaluate((node) => {
    const style = getComputedStyle(node);
    return { background: style.backgroundColor, radius: style.borderRadius };
  });
  expect(bubble.background).not.toBe("rgba(0, 0, 0, 0)");
  expect(bubble.radius).toBe("20px");
  const author = reply.locator(".ez-chat-author strong");
  await expect(author).toHaveText(name);
  expect((await author.boundingBox())!.width).toBeLessThanOrEqual(1);
  const sentRow = page.locator(".ez-chat-row-user").first();
  const sent = await sentRow.locator(".ez-chat-user").boundingBox();
  const row = await sentRow.boundingBox();
  expect(
    Math.abs(sent!.x + sent!.width - row!.x - row!.width),
  ).toBeLessThanOrEqual(1);
  expect(sent!.x).toBeGreaterThan(row!.x + 40);
  const replyBox = await reply.boundingBox();
  expect(Math.abs(replyBox!.x - row!.x)).toBeLessThanOrEqual(1);

  // While the Bot thinks: its mascot in the header moves, the header says so, three dots wait in the thread.
  const mascot = page.locator(HEAD_MASCOT);
  await expect(mascot).toHaveAttribute("data-mascot-state", "thinking");
  await expect(head.getByRole("status")).toHaveText(`${name} réfléchit…`);
  await expect(page.locator(".ez-chat-live .ez-chat-typing")).toBeVisible();
  await expect(page.locator(MOVING)).toHaveCount(1);
  await mascot.evaluate((node) => node.setAttribute("data-probe", ""));

  second.stream('{"reply":"');
  await page.waitForTimeout(300);
  await expect(mascot).toHaveAttribute("data-mascot-state", "thinking");

  second.stream('{"reply":"Voici une liste : pain, lait, pommes');
  await expect(mascot).toHaveAttribute("data-mascot-state", "writing");
  await expect(head.getByRole("status")).toHaveText(`${name} écrit…`);
  await expect(page.locator(".ez-chat-live .ez-chat-typing")).toHaveCount(0);
  await expect(page.locator(`${HEAD_MASCOT}[data-probe]`)).toHaveCount(1);
  await expect(page.locator(MOVING)).toHaveCount(1);
  await expect(page.locator(`${HEAD_MASCOT} .mascot-eyes > *`)).toHaveCount(2);
  const samples: string[] = [];
  for (let i = 0; i < 6; i++) {
    samples.push((await eyeTransforms(page)).join(" "));
    await page.waitForTimeout(250);
  }
  expect(new Set(samples).size).toBeGreaterThan(2);
  await expectFaceDrawsOnlyItsSymbol(page, href);

  // At 390 px the conversation does not overflow, the mascot keeps its size and hides no text at the top.
  await page.setViewportSize({ width: 390, height: 844 });
  second.stream(
    '{"reply":"Voici une liste : pain, lait, pommes. Une réponse plus longue, pour voir la bulle se replier sur plusieurs lignes sous la mascotte',
  );
  await expect(page.locator(".ez-chat-live .markdown")).toContainText(
    "plusieurs lignes",
  );
  const size = await mascot.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return { width: box.width, height: Math.round(box.height) };
  });
  expect(size).toEqual({ width: 46, height: 41 });
  expect(await overflow(page)).toEqual({ page: 0, thread: 0 });
  await page.locator(".ez-chat-scroll").evaluate((node) => {
    node.scrollTop = 0;
  });
  const firstRow = await page.locator(".ez-chat-row").first().boundingBox();
  expect(firstRow!.y).toBeGreaterThanOrEqual(await headBottom(page));

  second.finish("Voici une liste : pain, lait, pommes.");
  await expect(page.locator(".ez-chat-live")).toHaveCount(0);
  await expect(page.locator(".ez-chat-assistant")).toHaveCount(2);
  await expect(page.locator(MOVING)).toHaveCount(0);
  await expect(mascot).toHaveAttribute("data-mascot-state", "static");
  await expect(head.locator(".ez-chat-head-status")).toBeEmpty();

  // Touching the mascot opens the page of the Bot.
  await open.click();
  await expect(page.locator(HEAD)).toHaveCount(0);
});

test("un long fil défile sous l’en-tête sans le déplacer, et le dernier message reste lisible", async ({
  page,
  lab,
}) => {
  await page.setViewportSize({ width: 390, height: 700 });
  for (let i = 1; i <= 8; i++) {
    const turn = await lab.ask(
      `Question numéro ${i}, un peu longue pour remplir le fil.`,
    );
    turn.finish(
      `Réponse numéro ${i}. ${"Une phrase de plus pour faire une bulle haute. ".repeat(3)}`,
    );
  }
  await lab.open();
  const scroll = page.locator(".ez-chat-scroll");
  const head = page.locator(".ez-chat-head-ring");
  const at = async () => (await head.boundingBox())!.y;
  const still = await at();
  await expect(scroll.getByText(/^Réponse numéro 8\./)).toBeInViewport();
  const tops: number[] = [];
  for (let step = 0; step < 6; step++) {
    await scroll.evaluate((node) => node.scrollBy(0, -260));
    await page.waitForTimeout(50);
    tops.push(await at());
  }
  expect(new Set(tops)).toEqual(new Set([still]));
  await scroll.evaluate((node) => {
    node.scrollTop = 0;
  });
  const first = await page.locator(".ez-chat-row").first().boundingBox();
  expect(first!.y).toBeGreaterThanOrEqual(await headBottom(page));
  expect(await overflow(page)).toEqual({ page: 0, thread: 0 });

  // Going up with Shift+Tab from the field, each control reached comes out below the header, never under it.
  const speak = scroll
    .getByRole("button", { name: "Lecture de la réponse" })
    .nth(3);
  await scroll.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await page.getByRole("textbox", { name: "Message", exact: true }).focus();
  let reached = 0;
  for (let step = 0; step < 40; step++) {
    await page.keyboard.press("Shift+Tab");
    const top = await page.evaluate(() => {
      const el = document.activeElement;
      return el?.closest(".ez-chat-scroll")
        ? el.getBoundingClientRect().top
        : null;
    });
    if (top !== null) {
      reached++;
      expect(top).toBeGreaterThanOrEqual(await headBottom(page));
    }
    if (await speak.evaluate((el) => el === document.activeElement)) break;
  }
  await expect(speak).toBeFocused();
  expect(reached).toBeGreaterThan(4);
});

test("au clavier, Tab suit l’ordre visible d’une réponse : ses liens, puis l’heure, la lecture et le réglage", async ({
  page,
  lab,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const turn = await lab.ask("Donne-moi deux liens.");
  turn.finish(
    "Voici [le premier](https://example.test/un) et [le second](https://example.test/deux).",
  );
  await lab.open();
  const reply = page.locator(".ez-chat-assistant").last();
  await expect(reply.getByRole("link")).toHaveCount(2);
  await page.getByRole("button", { name: /^Ouvrir les réglages (et le modèle )?de / }).focus();
  const seen: { name: string; y: number }[] = [];
  for (let step = 0; step < 12; step++) {
    await page.keyboard.press("Tab");
    const at = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      const scroll = el?.closest(".ez-chat-scroll");
      if (!el || !scroll) return null;
      return {
        name: el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "",
        y: el.getBoundingClientRect().top + scroll.scrollTop,
      };
    });
    if (!at) break;
    seen.push(at);
  }
  expect(seen.map((s) => s.name)).toEqual([
    "le premier",
    "le second",
    "Lecture de la réponse",
    "Réglage utilisé",
  ]);
  for (let i = 1; i < seen.length; i++)
    expect(seen[i]!.y).toBeGreaterThanOrEqual(seen[i - 1]!.y);
});

test("un Bot invité garde une petite étiquette avec sa mascotte, et l’en-tête nomme le Bot qui écrit", async ({
  page,
  lab,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const first = await lab.ask("Bonjour, peux-tu m’aider ?");
  first.finish("Bonjour ! Je suis là pour vous aider.");
  await lab.open();
  const host = (await page.locator(".ez-chat-head-name").textContent())!;
  const guest = lab.guest();
  const turn = await lab.ask(
    `@${guest.name} relis ma liste.`,
    [],
    [{ botId: guest.id, start: 0, end: guest.name.length + 1 }],
  );
  turn.stream('{"reply":"Je relis la liste');
  await expect(page.locator(HEAD).getByRole("status")).toHaveText(
    `${guest.name} écrit…`,
  );
  await expect(page.locator(".ez-chat-live .ez-chat-guest")).toHaveText(
    guest.name,
  );
  turn.finish("Je relis la liste : rien ne manque.");

  const reply = page.locator(".ez-chat-assistant:not(.ez-chat-live)").last();
  await expect(reply).toContainText("rien ne manque");
  const label = reply.locator(".ez-chat-guest");
  await expect(label).toHaveText(guest.name);
  await expect(label).toHaveAttribute("aria-hidden", "true");
  await expect(label.locator(".mascot")).toHaveCount(1);
  await expect(reply.locator(".ez-chat-author strong")).toHaveText(guest.name);
  // The header keeps the Bot of the thread; its own reply has no label.
  await expect(page.locator(".ez-chat-head-name")).toHaveText(host);
  await expect(
    page.locator(".ez-chat-assistant").first().locator(".ez-chat-guest"),
  ).toHaveCount(0);
  await expect(page.locator(HEAD).getByRole("status")).toBeEmpty();
});

test("sous mouvement réduit, la mascotte de l’en-tête reste immobile pendant la réponse", async ({
  page,
  lab,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 900 });
  const second = await historyThenAsk(lab);
  const mascot = page.locator(HEAD_MASCOT);
  await expect(mascot).toHaveAttribute("data-mascot-state", "static");
  second.stream('{"reply":"Je rédige');
  await expect(page.locator(".ez-chat-live .markdown")).toContainText(
    "Je rédige",
  );
  await expect(mascot).toHaveAttribute("data-mascot-state", "static");
  await expect(page.locator(".mascot-eyes")).toHaveCount(0);
  const before = await mascot.boundingBox();
  await page.waitForTimeout(600);
  expect(await mascot.boundingBox()).toEqual(before);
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
  test(`thème ${theme} : votre message dans une bulle teintée de la couleur du Bot, la réponse dans une bulle grise lisible, le réglage replié, le titre du document lisible`, async ({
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
        // The Bot's mascot is at the top of the thread only (#19 closed).
        bot: getComputedStyle(
          node.closest(".ez-chat")!.querySelector(".ez-chat-head .mascot svg")!,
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
    const said = await reply.evaluate((node) => {
      const color = (selector: string) =>
        getComputedStyle(node.querySelector(selector)!).color;
      return {
        bubble: getComputedStyle(node).backgroundColor,
        text: color(".markdown p"),
        time: color(".ez-chat-author time"),
      };
    });
    const grey = rgbToHex(said.bubble);
    const [gr, gg, gb] = said.bubble.match(/\d+/g)!.map(Number);
    expect(
      Math.max(gr!, gg!, gb!) - Math.min(gr!, gg!, gb!),
    ).toBeLessThanOrEqual(8);
    expect(contrastRatio(grey, rgbToHex(colors.page))).toBeGreaterThan(1.1);
    for (const part of ["text", "time"] as const)
      expect(
        contrastRatio(rgbToHex(said[part]), grey),
        part,
      ).toBeGreaterThanOrEqual(4.5);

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
