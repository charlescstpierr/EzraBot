import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createThreadReplyHandler } from "../server/src/channel-runtime";
import { loadMascots } from "../server/src/domain";
import type { Engine } from "../server/src/engine";
import { createHttpServer } from "../server/src/http";
import { createPcSessions } from "../server/src/pc-session";
import { openStore, type DispatchContext, type Store } from "../server/src/store";
import { createWorker } from "../server/src/worker";
import { openSession } from "./fixtures/pc-login";

const root = fileURLToPath(new URL("..", import.meta.url));
const ROOM = "Salon Telegram -1••••02";
const PRIVATE = "Notre répétition privée aura lieu à huit heures.";
const ASKED = "[Telegram · Camille] À quelle heure commence le concert du quartier ?";
const DRAFT = "Brouillon du fil principal";
const NOTICE = /Lecture seule.*salon Telegram ou Slack/;
const PRIVATE_CHAT = "Privé Telegram 51••••51";
const ASKED_PRIVATELY = "[Telegram · Camille] Pouvez-vous me rappeler l’heure de la répétition ?";
const PRIVATE_NOTICE = /Lecture seule.*conversation privée Telegram ou Slack/;

const instant: Engine = {
  status: () => ({ state: "unavailable", message: "Moteur du test." }),
  catalog: async () => instant.status(),
  onUsage: () => () => {},
  run: async (input) => {
    const departure = input.depart();
    if (!departure.ok) return { kind: "failed", code: "admission_refused", message: departure.reason };
    const ids = { threadId: randomUUID(), turnId: randomUUID() };
    input.onThread(ids.threadId);
    input.onTurn(ids.turnId);
    return {
      kind: "succeeded",
      reply: { reply: `Réponse ${randomUUID().slice(0, 6)}`, deliverable: null },
      used: { model: "test", effort: "low", speed: "standard" },
      ...ids,
    };
  },
  close: async () => {},
};

async function ask(store: Store, botId: string, text: string, context: Omit<DispatchContext, "activeWorkIds">) {
  const outcome = store.dispatch(
    { type: "message.send", requestId: randomUUID(), botId, text, attachments: [] },
    { activeWorkIds: [], ...context },
  );
  if (!outcome.ok) throw new Error(`${outcome.code}: ${outcome.message}`);
}

type Lab = { store: Store; worker: ReturnType<typeof createWorker>; botId: string };

const fromRoom = ({ store, botId }: Lab) => ask(store, botId, ASKED, {
  entry: "channel",
  channelKind: "telegram",
  channelConversation: { kind: "room", key: "c".repeat(64), title: ROOM },
  transport: "salon-synthetique",
});

const fromPrivateChat = ({ store, worker, botId }: Lab) => createThreadReplyHandler({ store, worker, botFor: () => botId, replyTimeoutMs: 5_000 })({
  adapter: "telegram", accountId: "987654321", updateId: "1", messageId: "1", chatId: "515151", threadKey: null, senderId: "515151",
  senderName: "Camille", text: ASKED_PRIVATELY.slice("[Telegram · Camille] ".length), receivedAt: new Date(0).toISOString(),
  conversation: "direct", untrusted: true,
}, async () => ({ ok: true, remoteMessageIds: ["1"] }), new AbortController().signal);

async function openLab(page: Page, fromChannel: (lab: Lab) => void | Promise<void> = fromRoom) {
  const dir = mkdtempSync(join(tmpdir(), "ezrabot-salon-"));
  const store = openStore({ path: join(dir, "mino.sqlite"), mascots: loadMascots(join(root, "server/assets/mascots.json")) });
  const worker = createWorker({ store, engines: { chat: instant, doc: instant } });
  const botId = store.view().activeBotId;
  await ask(store, botId, PRIVATE, { entry: "pc" });
  await fromChannel({ store, worker, botId });
  worker.kick();
  await worker.idle();
  const outer = createServer();
  await new Promise<void>((done) => outer.listen(Number(process.env.EZRABOT_QA_PORT ?? 0), "127.0.0.1", done));
  const port = (outer.address() as AddressInfo).port;
  const sessions = createPcSessions({ port });
  const app = createHttpServer({ sessions, store, worker, engine: instant, port, root: join(root, "server"), csrfToken: "salon-test-token" });
  outer.on("request", (req, res) => app.emit("request", req, res));
  await openSession(page.context(), sessions);
  return {
    url: `http://127.0.0.1:${port}/`,
    botName: store.view().bots.find((b) => b.id === botId)!.name,
    async close() {
      outer.closeAllConnections();
      await new Promise((done) => outer.close(done));
      await worker.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const input = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const said = (page: Page, text: string) => page.locator(".ez-chat-scroll").getByText(text, { exact: true });
const tab = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "Fils de conversation", includeHidden: true }).getByRole("button", { name, exact: true, includeHidden: true });
async function menu(page: Page) {
  const button = page.getByRole("button", { name: "Options de la conversation" });
  if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
}
async function expectReadOnly(page: Page) {
  await expect(page.getByRole("status").filter({ hasText: NOTICE })).toBeVisible();
  await expect(said(page, ASKED)).toBeVisible();
  await expect(said(page, PRIVATE)).toHaveCount(0);
  const authors = page.locator(".ez-chat-scroll .ez-chat-author");
  await expect(authors.getByText("Salon", { exact: true })).toBeVisible();
  await expect(authors.getByText("Vous", { exact: true })).toHaveCount(0);
  await expect(input(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Envoyer le message" })).toHaveCount(0);
}

test("un salon se lit sans champ d’envoi, même renommé, et le fil principal garde son brouillon", async ({ page }) => {
  const lab = await openLab(page);
  try {
    await page.goto(lab.url);
    await expect(input(page)).toBeEnabled();
    await expect(said(page, PRIVATE)).toBeVisible();
    await expect(said(page, ASKED)).toHaveCount(0);
    await input(page).fill(DRAFT);

    await menu(page);
    await tab(page, ROOM).click();
    await expectReadOnly(page);
    await menu(page);
    await expect(page.getByRole("button", { name: "Enseigner une compétence" })).toHaveCount(0);

    await page.getByRole("button", { name: "Renommer", exact: true }).click();
    await page.getByRole("textbox", { name: "Nom du fil" }).fill("Programme du quartier");
    await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(tab(page, "Programme du quartier")).toHaveAttribute("aria-pressed", "true");
    await expectReadOnly(page);

    await page.reload();
    await expectReadOnly(page);

    await menu(page);
    await tab(page, "Fil principal").click();
    await expect(input(page)).toHaveValue(DRAFT);
    await expect(page.getByRole("status").filter({ hasText: NOTICE })).toHaveCount(0);
  } finally {
    await lab.close();
  }
});

test("« Parler à » ouvre le fil principal quand le dernier fil ouvert est un salon", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__starts = 0;
    w.__minoSpeechRecognition = class {
      lang = "";
      continuous = false;
      interimResults = false;
      onstart: (() => void) | null = null;
      onresult = null;
      onerror = null;
      onend: (() => void) | null = null;
      start() {
        (w.__starts as number)++;
        setTimeout(() => this.onstart?.(), 0);
      }
      stop() {
        setTimeout(() => this.onend?.(), 0);
      }
      abort() {
        setTimeout(() => this.onend?.(), 0);
      }
    };
  });
  const lab = await openLab(page);
  try {
    await page.goto(lab.url);
    await menu(page);
    await tab(page, ROOM).click();
    await expectReadOnly(page);

    await page.getByRole("button", { name: "Bots", exact: true }).click();
    await page.getByRole("button", { name: `Parler à ${lab.botName}`, exact: true }).click();
    await expect(tab(page, "Fil principal")).toHaveAttribute("aria-pressed", "true");
    await expect(input(page)).toBeVisible();
    await expect(page.getByRole("button", { name: "Arrêter la dictée", exact: true })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __starts: number }).__starts)).toBe(1);
  } finally {
    await lab.close();
  }
});

test("une conversation privée à part se lit comme telle, jamais comme un salon, même renommée « Salon »", async ({ page }) => {
  const lab = await openLab(page, fromPrivateChat);
  try {
    await page.goto(lab.url);
    await menu(page);
    await tab(page, PRIVATE_CHAT).click();
    const expectPrivate = async () => {
      await expect(page.getByRole("status").filter({ hasText: PRIVATE_NOTICE })).toBeVisible();
      await expect(page.getByRole("status").filter({ hasText: NOTICE })).toHaveCount(0);
      await expect(said(page, ASKED_PRIVATELY)).toBeVisible();
      await expect(said(page, PRIVATE)).toHaveCount(0);
      const authors = page.locator(".ez-chat-scroll .ez-chat-author");
      await expect(authors.getByText("Conversation privée", { exact: true })).toBeVisible();
      await expect(authors.getByText("Salon", { exact: true })).toHaveCount(0);
      await expect(input(page)).toHaveCount(0);
    };
    await expectPrivate();

    await menu(page);
    await page.getByRole("button", { name: "Renommer", exact: true }).click();
    await page.getByRole("textbox", { name: "Nom du fil" }).fill("Salon du quartier");
    await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(tab(page, "Salon du quartier")).toHaveAttribute("aria-pressed", "true");
    await expectPrivate();
  } finally {
    await lab.close();
  }
});
test("le journal avancé distingue les messages personnels, privés et de salon dans le fil et la recherche", async ({ page }) => {
  const lab = await openLab(page, async context => {
    await fromRoom(context);
    await fromPrivateChat(context);
  });
  try {
    await page.goto(lab.url + "advanced");
    const sent = page.locator(".user-message");
    await expect(sent.filter({ hasText: PRIVATE })).toHaveAccessibleName("Votre message à " + lab.botName);
    for (const [request, source] of [[ASKED, "Salon"], [ASKED_PRIVATELY, "Conversation privée"]] as const) {
      const message = sent.filter({ hasText: request });
      await expect(message).toHaveAccessibleName(new RegExp("^" + source));
      await expect(message).toContainText(source);
    }
    await page.keyboard.press("Control+k");
    await page.locator("#search-input").fill("Camille");
    const hits = page.locator(".search-hit-row small");
    await expect(hits.filter({ hasText: "Conversation privée" })).toHaveCount(1);
    await expect(hits.filter({ hasText: "Salon" })).toHaveCount(1);
    await expect(hits.filter({ hasText: "vous" })).toHaveCount(0);
    await page.locator("#search-input").fill("Réponse");
    for (const author of ["Conversation privée", "Salon"]) {
      await expect(hits.filter({ hasText: author })).toHaveCount(1);
      await expect(hits.filter({ hasText: author })).toHaveText(/réponse/);
    }
  } finally {
    await lab.close();
  }
});
