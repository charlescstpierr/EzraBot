import {
  test,
  expect,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import type { WorkView } from "../server/src/protocol";
import type { PcView, ToolProposalView } from "../server/src/tools-protocol";
import { botPage, chooseBotSettings } from "./fixtures/bot-page";

// Every work, approval and Bot added here is synthetic.
const QA = "http://127.0.0.1:4399";
const HEADERS = { origin: QA, "x-mino-csrf": "test-only-token" };

const botList = (page: Page) =>
  page.getByRole("list", { name: "Bots", exact: true });
async function openBots(page: Page, width: number) {
  if (width < 701)
    await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await page
    .getByRole("button", { name: "Bots", exact: true })
    .filter({ visible: true })
    .click();
}

for (const viewport of [
  { width: 1280, height: 860 },
  { width: 390, height: 844 },
  { width: 320, height: 740 },
]) {
  test(`au clavier, une ligne ouvre la page du Bot à côté de son fil, sans rien envoyer (${viewport.width} px)`, async ({
    page,
  }) => {
    const sent: string[] = [];
    page.on("request", (request) => {
      if (
        request.url().endsWith("/api/commands") &&
        request.method() === "POST"
      )
        sent.push(request.postDataJSON().type);
    });
    await page.setViewportSize(viewport);
    await page.goto("/");
    await openBots(page, viewport.width);
    const pixel = botList(page).getByRole("button", {
      name: "Pixel",
      exact: true,
    });
    // The card says what the Bot does now (the QA server has no engine), then its role. The engine stays in its
    // settings.
    await expect(pixel).toHaveAccessibleDescription(
      "Moteur indisponible votre regard design",
    );
    await expect(botList(page)).not.toContainText("Moteur :");

    await pixel.focus();
    await page.keyboard.press("Enter");
    const panel = botPage(page, "Pixel");
    await expect(panel).toBeVisible();
    await expect(
      panel.getByRole("button", { name: "Fermer la page du Bot" }),
    ).toBeFocused();
    await expect(panel.getByRole("heading", { level: 2 })).toHaveText("Pixel");
    await expect(page.locator(".ez-chat-head-name")).toHaveText("Pixel");
    await expect(
      page.locator(".ez-chat-scroll > :not(.ez-chat-browser)"),
    ).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    // On a PC the thread stays beside the page; on a phone the page covers it.
    await expect(
      page.getByRole("textbox", { name: "Message", exact: true }),
    ).toBeVisible({ visible: viewport.width > 700 });

    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(page.locator(".ez-chat-head-name")).toHaveText("Pixel");
    await expect(
      page.getByRole("textbox", { name: "Message", exact: true }),
    ).toBeVisible();
    expect(sent.filter((type) => type !== "bot.select")).toEqual([]);
    // The specs after this one start on Mino, as on a fresh server.
    await openBots(page, viewport.width);
    await botList(page)
      .getByRole("button", { name: "Mino", exact: true })
      .click();
    await page.getByRole("button", { name: "Fermer la page du Bot" }).click();
    await expect(page.locator(".ez-chat-head-name")).toHaveText("Mino");
  });
}

test("Nouveau Bot ouvre la feuille « Choisir un modèle » et la ferme sans rien créer", async ({
  page,
}) => {
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/commands") && request.method() === "POST")
      sent.push(request.postDataJSON().type);
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  // The long section « Créer un Bot » has left the page.
  await expect(page.getByLabel("Son petit nom", { exact: true })).toBeHidden();
  const create = botList(page).getByRole("button", {
    name: "Nouveau Bot",
    exact: true,
  });
  await create.click();
  const sheet = page.getByRole("dialog", { name: "Choisir un modèle" });
  await expect(sheet).toBeVisible();
  const tiles = sheet
    .getByRole("list", { name: "Modèles" })
    .getByRole("listitem");
  await expect(tiles).toHaveCount(6);
  await expect(tiles.first()).toContainText("Bot vierge");
  await expect(
    page.getByRole("complementary", { name: /^Page de / }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(create).toBeFocused();
  expect(sent.filter((type) => type !== "bot.select")).toEqual([]);
});

async function openSheet(page: Page) {
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await botList(page)
    .getByRole("button", { name: "Nouveau Bot", exact: true })
    .click();
  const sheet = page.getByRole("dialog", { name: "Choisir un modèle" });
  await expect(sheet).toBeVisible();
  await sheet.evaluate((el) =>
    Promise.all(el.getAnimations().map((animation) => animation.finished)),
  );
  return sheet;
}

test("à la souris sur PC, les flèches et les points atteignent chaque modèle", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/");
  const sheet = await openSheet(page);
  const previous = sheet.getByRole("button", { name: "Modèle précédent" });
  const next = sheet.getByRole("button", { name: "Modèle suivant" });
  const dot = (name: string) =>
    sheet.getByRole("button", { name: `Voir ${name}`, exact: true });
  await expect(previous).toBeDisabled();
  await expect(dot("Bot vierge")).toHaveAttribute("aria-current", "true");
  const names = ["Veilleuse", "Briefing", "Boussole", "Point fixe", "Clarté"];
  for (const name of names) {
    await next.click();
    await expect(dot(name)).toHaveAttribute("aria-current", "true");
    await expect(
      sheet.getByRole("button", { name: `Choisir ${name}`, exact: true }),
    ).toBeInViewport({ ratio: 1 });
  }
  await expect(next).toBeDisabled();
  await expect(previous).toBeEnabled();
  // A dot goes straight to its template.
  await dot("Briefing").click();
  await expect(dot("Briefing")).toHaveAttribute("aria-current", "true");
  await expect(
    sheet.getByRole("button", { name: "Choisir Briefing", exact: true }),
  ).toBeInViewport({ ratio: 1 });
  await dot("Clarté").click();
  await sheet
    .getByRole("button", { name: "Choisir Clarté", exact: true })
    .click();
  const form = page.getByRole("dialog", { name: "Créer un Bot" });
  await expect(form.getByLabel("Son petit nom", { exact: true })).toHaveValue(
    "Clarté",
  );
  // A form left as the template filled it closes without a question.
  await form.getByRole("button", { name: "Fermer", exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(
    botList(page).getByRole("button", { name: "Nouveau Bot", exact: true }),
  ).toBeFocused();
});

test("un brouillon changé n’est jamais jeté sans demander", async ({
  page,
}) => {
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/commands") && request.method() === "POST")
      sent.push(request.postDataJSON().type);
  });
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/");
  const sheet = await openSheet(page);
  await sheet
    .getByRole("button", { name: "Choisir Bot vierge", exact: true })
    .click();
  const form = page.getByRole("dialog", { name: "Créer un Bot" });
  const field = form.getByLabel("Son petit nom", { exact: true });
  await field.fill("Brouillon fictif");
  const ask = page.getByRole("alertdialog", { name: "Jeter ce brouillon ?" });
  const keep = ask.getByRole("button", {
    name: "Continuer la saisie",
    exact: true,
  });
  async function kept() {
    await expect(keep).toBeFocused();
    await keep.click();
    await expect(ask).toHaveCount(0);
    await expect(field).toHaveValue("Brouillon fictif");
  }

  // A text selection that starts in the field and ends beside the sheet is not a click beside it.
  const box = (await field.boundingBox())!;
  await page.mouse.move(box.x + 8, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(6, 6, { steps: 4 });
  await page.mouse.up();
  await expect(form).toBeVisible();
  await expect(ask).toHaveCount(0);

  // Échap in the field asks first.
  await field.focus();
  await page.keyboard.press("Escape");
  await expect(ask).toBeVisible();
  await expect(ask).toContainText("Le Bot n’est pas créé.");
  await kept();
  await expect(field).toBeFocused();
  // A click beside the sheet asks first.
  await page.mouse.click(6, 6);
  await expect(ask).toBeVisible();
  await kept();
  // « Fermer » asks first.
  await form.getByRole("button", { name: "Fermer", exact: true }).click();
  await kept();
  // « Changer de modèle » asks first; dropping the draft comes back to the templates.
  await form
    .getByRole("button", { name: "Changer de modèle", exact: true })
    .click();
  await expect(ask).toContainText("Un autre modèle");
  await ask
    .getByRole("button", { name: "Jeter le brouillon", exact: true })
    .click();
  await expect(
    sheet.getByRole("button", { name: "Choisir Bot vierge", exact: true }),
  ).toBeFocused();
  await sheet
    .getByRole("button", { name: "Choisir Bot vierge", exact: true })
    .click();
  await expect(field).toHaveValue("");

  // Dropping the draft from « Fermer » closes the sheet and gives the focus back to « Nouveau Bot ».
  await field.fill("Brouillon fictif");
  await form.getByRole("button", { name: "Fermer", exact: true }).click();
  await ask
    .getByRole("button", { name: "Jeter le brouillon", exact: true })
    .click();
  await expect(form).toHaveCount(0);
  await expect(
    botList(page).getByRole("button", { name: "Nouveau Bot", exact: true }),
  ).toBeFocused();
  expect(sent.filter((type) => type !== "bot.select")).toEqual([]);
});

const work = (botId: string, state: "running" | "pending"): WorkView => ({
  next: { kind: "none", reason: "" },
  lastFact: { kind: "none" },
  threadBotId: botId,
  id: `w_carte_${botId}`,
  taskId: null,
  botId,
  requestMessageId: `m_carte_${botId}`,
  state,
  title: "Demande fictive",
  createdAt: "2026-12-20T09:00:00.000Z",
  updatedAt: "2026-12-20T09:01:00.000Z",
  attempt:
    state === "running"
      ? {
          n: 1,
          lane: "chat",
          step: null,
          state: "running",
          stage: "writing",
          requested: { model: null, effort: null, speed: "standard" },
          engine: null,
          used: null,
          threadId: null,
          turnId: null,
          error: null,
          startedAt: "2026-12-20T09:00:30.000Z",
          finishedAt: null,
          plan: null,
          usage: null,
        }
      : null,
  attempts: state === "running" ? 1 : 0,
  versions: [],
  proposals: [],
});
const openApproval = (botId: string): ToolProposalView => ({
  id: `tp_carte_${botId}`,
  botId,
  threadBotId: botId,
  threadId: botId,
  workId: `w_carte_${botId}`,
  messageId: `m_carte_${botId}`,
  toolkit: "gmail",
  accountId: "acc_fictif",
  accountAlias: "Compte fictif",
  toolSlug: "GMAIL_SEND_EMAIL",
  version: "1",
  schemaSha256: "0".repeat(64),
  arguments: {},
  fingerprint: "fp_carte",
  actionClass: "send",
  state: "open",
  staleReason: null,
  createdAt: "2026-12-20T09:02:00.000Z",
  execution: null,
  source: null,
});

test("chaque carte montre l’état en direct de son Bot et ses approbations en attente", async ({
  page,
}) => {
  await page.route("**/api/view*", async (route) => {
    const response = await route.fetch();
    if (response.status() !== 200) return route.fulfill({ response });
    const json = (await response.json()) as PcView;
    json.works = [
      ...json.works,
      work("pixel", "running"),
      work("atlas", "pending"),
    ];
    json.tools.proposals = [...json.tools.proposals, openApproval("atlas")];
    // Nova has its own engine: it does not wait for the server's one, so it is « Connecté ».
    json.bots = json.bots.map((bot) =>
      bot.id === "nova" ? { ...bot, engine: "claude" } : bot,
    );
    await route.fulfill({ response, json });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  const card = (name: string) =>
    botList(page).getByRole("group", { name, exact: true });
  await expect(card("Pixel")).toContainText("Rédaction en cours");
  await expect(card("Pixel").locator(".ez-bot-card-dot.working")).toHaveCount(
    1,
  );
  await expect(
    card("Pixel").getByRole("button", { name: "Pixel", exact: true }),
  ).toHaveAccessibleDescription("Rédaction en cours votre regard design");
  await expect(card("Atlas")).toContainText("Demande en attente");
  await expect(card("Atlas").locator(".ez-bot-card-dot.waiting")).toHaveCount(
    1,
  );
  // A Bot at rest shows its real state, without a dot: here the QA server has no engine.
  await expect(card("Mino")).toContainText("Moteur indisponible");
  await expect(card("Mino").locator(".ez-bot-card-dot")).toHaveCount(0);
  await expect(card("Nova")).toContainText("Connecté");
  await expect(card("Nova").locator(".ez-bot-card-dot")).toHaveCount(0);
  // The shortcuts are named buttons, not tabs. Approbations counts what waits for a decision.
  await expect(card("Atlas").getByRole("tab")).toHaveCount(0);
  await expect(
    card("Atlas").getByRole("button", {
      name: "Approbations d’Atlas, 1 en attente",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    card("Pixel").getByRole("button", {
      name: "Approbations de Pixel",
      exact: true,
    }),
  ).toBeVisible();
});

for (const width of [1280, 390]) {
  test(`chaque raccourci de la carte ouvre la page du Bot sur son segment (${width} px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 860 });
    await page.goto("/");
    for (const [label, tab] of [
      ["Activité", "Activité"],
      ["Approbations", "Approbations"],
      ["Navigateur", "Navigateur"],
      ["Routines", "Routines"],
      ["Mémoire", "Mémoire"],
    ]) {
      await openBots(page, width);
      await botList(page)
        .getByRole("group", { name: "Pixel", exact: true })
        .getByRole("button", { name: `${label} de Pixel`, exact: true })
        .click();
      const panel = botPage(page, "Pixel");
      await expect(panel).toBeVisible();
      await expect(
        panel.getByRole("tab", { name: tab, exact: true }),
      ).toHaveAttribute("aria-selected", "true");
      await expect(panel.getByRole("tabpanel")).toContainText(tab);
    }
    await page.getByRole("button", { name: "Fermer la page du Bot" }).click();
    await openBots(page, width);
    await botList(page)
      .getByRole("button", { name: "Mino", exact: true })
      .click();
    await page.getByRole("button", { name: "Fermer la page du Bot" }).click();
    await expect(page.locator(".ez-chat-head-name")).toHaveText("Mino");
  });
}

test("le crayon de la carte crée et ouvre un nouveau fil du bon Bot", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  const created = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/commands") &&
      response.request().postDataJSON().type === "thread.create",
  );
  await botList(page)
    .getByRole("button", { name: "Nouveau fil avec Pixel", exact: true })
    .click();
  const response = await created;
  expect(response.request().postDataJSON().botId).toBe("pixel");
  const { result } = await response.json();
  expect(result.kind).toBe("thread");
  await expect(page.locator(".ez-chat-head-name")).toHaveText("Pixel");
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeVisible();
  const shown = await page.evaluate(() =>
    Object.entries(localStorage).find(([key]) => key.endsWith(":pixel:thread")),
  );
  expect(shown?.[1]).toContain(result.threadId);
  // The thread is archived, so the specs after this one see Pixel as on a fresh server.
  const archived = await page.request.post(`${QA}/api/commands`, {
    headers: HEADERS,
    data: {
      type: "thread.archive",
      requestId: crypto.randomUUID(),
      threadId: result.threadId,
      archived: true,
    },
  });
  expect(archived.status()).toBe(200);
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage))
      if (key.endsWith(":pixel:thread")) localStorage.removeItem(key);
  });
});

test("un double clic sur le crayon crée un seul fil", async ({ page }) => {
  const creates: string[] = [];
  // The server answers late, so the second click lands while the first creation runs.
  await page.route("**/api/commands", async (route) => {
    if (route.request().postDataJSON().type === "thread.create") {
      creates.push(route.request().postDataJSON().requestId);
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    await route.continue();
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  const pencil = botList(page).getByRole("button", {
    name: "Nouveau fil avec Pixel",
    exact: true,
  });
  const created = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/commands") &&
      response.request().postDataJSON().type === "thread.create",
  );
  await pencil.dblclick();
  await expect(pencil).toBeDisabled();
  const { result } = await (await created).json();
  await expect(page.locator(".ez-chat-head-name")).toHaveText("Pixel");
  await page.waitForTimeout(600);
  expect(creates).toHaveLength(1);
  const archived = await page.request.post(`${QA}/api/commands`, {
    headers: HEADERS,
    data: {
      type: "thread.archive",
      requestId: crypto.randomUUID(),
      threadId: result.threadId,
      archived: true,
    },
  });
  expect(archived.status()).toBe(200);
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage))
      if (key.endsWith(":pixel:thread")) localStorage.removeItem(key);
  });
});

test("le micro de la carte ouvre le fil du Bot avec la dictée lancée", async ({
  page,
}) => {
  // A synthetic recognizer: no microphone and no speech service.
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
  await page.goto("/");
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await botList(page)
    .getByRole("button", { name: "Parler à Pixel", exact: true })
    .click();
  await expect(page.locator(".ez-chat-head-name")).toHaveText("Pixel");
  await expect(
    page.getByRole("button", { name: "Arrêter la dictée", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => (window as unknown as { __starts: number }).__starts,
    ),
  ).toBe(1);
  await page
    .getByRole("button", { name: "Arrêter la dictée", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Dicter", exact: true }),
  ).toBeVisible();
  // Going back to Pixel's thread later does not start the dictation again.
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await botList(page)
    .getByRole("button", { name: "Pixel", exact: true })
    .click();
  await page.getByRole("button", { name: "Fermer la page du Bot" }).click();
  await expect(page.locator(".ez-chat-head-name")).toHaveText("Pixel");
  await expect(
    page.getByRole("button", { name: "Dicter", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => (window as unknown as { __starts: number }).__starts,
    ),
  ).toBe(1);
  // The specs after this one start on Mino, as on a fresh server.
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await botList(page)
    .getByRole("button", { name: "Mino", exact: true })
    .click();
  await page.getByRole("button", { name: "Fermer la page du Bot" }).click();
  await expect(page.locator(".ez-chat-head-name")).toHaveText("Mino");
});

async function deleteBot(request: APIRequestContext, name: string) {
  const view: PcView = await (await request.get(`${QA}/api/view`)).json();
  const bot = view.bots.find((b) => b.name === name);
  if (!bot) return;
  const response = await request.post(`${QA}/api/commands`, {
    headers: HEADERS,
    data: {
      type: "bot.delete",
      requestId: crypto.randomUUID(),
      botId: bot.id,
      confirmName: bot.name,
      expected: bot.deletion,
    },
  });
  expect(response.status()).toBe(200);
}

for (const width of [1280, 390]) {
  test(`un modèle choisi dans la feuille crée le Bot de bout en bout (${width} px)`, async ({
    page,
    request,
  }) => {
    const name = `Veilleuse carte ${width}`;
    await page.setViewportSize({ width, height: 860 });
    await page.goto("/");
    await openBots(page, width);
    await botList(page)
      .getByRole("button", { name: "Nouveau Bot", exact: true })
      .click();
    const sheet = page.getByRole("dialog", { name: "Choisir un modèle" });
    await expect(sheet).toBeVisible();
    // A sheet at the bottom of a phone, a dialog in the middle of a PC, once it has slid in.
    await sheet.evaluate((el) =>
      Promise.all(el.getAnimations().map((animation) => animation.finished)),
    );
    const box = (await sheet.boundingBox())!;
    if (width < 701) {
      expect(box.width).toBe(width);
      expect(Math.round(box.y + box.height)).toBe(860);
    } else {
      expect(box.width).toBeLessThan(600);
      expect(box.y).toBeGreaterThan(0);
      expect(Math.round(box.y + box.height)).toBeLessThan(860);
    }
    await sheet
      .getByRole("button", { name: "Choisir Veilleuse", exact: true })
      .click();
    const form = page.getByRole("dialog", { name: "Créer un Bot" });
    await expect(
      form.getByLabel("Son petit nom", { exact: true }),
    ).toBeFocused();
    await expect(form.getByLabel("Son petit nom", { exact: true })).toHaveValue(
      "Veilleuse",
    );
    await expect(
      form.getByRole("combobox", { name: "Sa forme", exact: true }),
    ).toHaveValue("turnip");
    // « Changer de modèle » comes back to the tiles, on the tile it left.
    await form
      .getByRole("button", { name: "Changer de modèle", exact: true })
      .click();
    await expect(
      sheet.getByRole("button", { name: "Choisir Veilleuse", exact: true }),
    ).toBeFocused();
    await sheet
      .getByRole("button", { name: "Choisir Veilleuse", exact: true })
      .click();
    await form.getByLabel("Son petit nom", { exact: true }).fill(name);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    try {
      await form
        .getByRole("button", { name: "Créer le Bot", exact: true })
        .click();
      await expect(botPage(page, name)).toBeVisible();
      await expect(form).toHaveCount(0);
    } finally {
      await deleteBot(request, name);
    }
  });
}

test("les souvenirs concurrents restent distincts et la suppression purge les brouillons", async ({
  page,
  context,
}) => {
  const name = "Compagnon synthétique";
  await page.goto("/");
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page.getByRole("button", { name: "Nouveau Bot", exact: true }).click();
  await page
    .getByRole("button", { name: "Choisir Bot vierge", exact: true })
    .click();
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page.getByLabel("Son rôle", { exact: true }).fill("Données de recette");
  await page
    .getByRole("combobox", { name: "Sa forme", exact: true })
    .selectOption("radish");
  await page.getByRole("button", { name: "Créer le Bot", exact: true }).click();
  await expect(botPage(page, name)).toBeVisible();
  await page.getByRole("button", { name: "Fermer la page du Bot" }).click();
  await page
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Brouillon privé synthétique à effacer");
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await chooseBotSettings(page, name);
  await page
    .getByLabel("Un souvenir à garder", { exact: true })
    .fill("Valeur initiale");
  await page
    .getByRole("button", { name: "Ajouter à sa mémoire", exact: true })
    .click();
  await expect(page.locator(".ez-character-memory")).toContainText(
    "Valeur initiale",
  );
  const other = await context.newPage();
  await other.goto("/");
  await other.getByRole("button", { name: "Bots", exact: true }).click();
  await chooseBotSettings(other, name);
  await page
    .getByRole("button", { name: "Modifier le souvenir", exact: true })
    .click();
  await other
    .getByRole("button", { name: "Modifier le souvenir", exact: true })
    .click();
  await page
    .getByRole("textbox", { name: "Modifier le souvenir", exact: true })
    .fill("Première modification acceptée");
  await page
    .getByRole("button", { name: "Enregistrer ce souvenir", exact: true })
    .click();
  await expect(page.locator(".ez-character-memory")).toContainText(
    "Première modification acceptée",
  );
  await other
    .getByRole("textbox", { name: "Modifier le souvenir", exact: true })
    .fill("Deuxième modification non écrasante");
  await other
    .getByRole("button", { name: "Enregistrer ce souvenir", exact: true })
    .click();
  await expect(other.getByRole("alert")).toContainText("changé");
  await expect(
    other.getByRole("textbox", { name: "Modifier le souvenir", exact: true }),
  ).toHaveValue("Deuxième modification non écrasante");
  await page
    .getByRole("button", { name: "Examiner la suppression", exact: true })
    .click();
  await page
    .getByLabel(`Recopier le nom « ${name} »`, { exact: true })
    .fill(name);
  await other
    .getByRole("textbox", { name: "Un souvenir à garder", exact: true })
    .fill("Un second souvenir synthétique");
  await other
    .getByRole("button", { name: "Ajouter à sa mémoire", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Actualiser les décomptes", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: `Supprimer définitivement ${name}`,
      exact: true,
    }),
  ).toBeDisabled();
  await page
    .getByRole("button", { name: "Actualiser les décomptes", exact: true })
    .click();
  await expect(
    page.getByLabel(`Recopier le nom « ${name} »`, { exact: true }),
  ).toHaveValue("");
  await page
    .getByLabel(`Recopier le nom « ${name} »`, { exact: true })
    .fill(name);
  await page
    .getByRole("button", {
      name: `Supprimer définitivement ${name}`,
      exact: true,
    })
    .click();
  await expect(botPage(page, name)).toHaveCount(0);
  await expect(page.locator(".ez-chat-head-name")).not.toHaveText(name);
  // The other tab goes back to the list of the Bots, which no longer shows it.
  await expect(botPage(other, name)).toHaveCount(0);
  await expect(
    other
      .getByRole("list", { name: "Bots", exact: true })
      .getByRole("button", { name, exact: true }),
  ).toHaveCount(0);
  expect(
    await other.evaluate(() =>
      Object.values(localStorage).some(
        (value) =>
          typeof value === "string" &&
          value.includes("Brouillon privé synthétique à effacer"),
      ),
    ),
  ).toBeFalsy();
  await other.close();
});
