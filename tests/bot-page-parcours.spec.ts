import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import type { PcView, ToolProposalView } from "../server/src/tools-protocol";
import { botPage, openBotSettings } from "./fixtures/bot-page";

// Every name, memory, routine and approval here is synthetic.
const QA = "http://127.0.0.1:4399";
const HEADERS = { origin: QA, "x-mino-csrf": "test-only-token" };
const NAME = "Page fictive";

const view = async (request: APIRequestContext): Promise<PcView> =>
  (await request.get(`${QA}/api/view`)).json();
async function command(
  request: APIRequestContext,
  data: Record<string, unknown>,
) {
  const response = await request.post(`${QA}/api/commands`, {
    headers: HEADERS,
    data: { requestId: crypto.randomUUID(), ...data },
  });
  expect(response.status()).toBe(200);
  return response.json();
}

/** A decided approval of this Bot. The QA server has no connected services, so the view carries it. */
const refused = (botId: string): ToolProposalView => ({
  id: "tp_page_fictive",
  botId,
  threadBotId: botId,
  threadId: botId,
  workId: "w_page_fictive",
  messageId: "m_page_fictive",
  toolkit: "gmail",
  accountId: "acc_fictif",
  accountAlias: "Compte fictif",
  toolSlug: "GMAIL_SEND_EMAIL",
  version: "1",
  schemaSha256: "0".repeat(64),
  arguments: {},
  fingerprint: "fp_fictive",
  actionClass: "send",
  state: "refused",
  staleReason: null,
  createdAt: "2026-12-18T15:00:00.000Z",
  execution: null,
  source: null,
});

let botId = "";
test.beforeAll(async ({ request }) => {
  botId = (
    await command(request, {
      type: "bot.create",
      name: NAME,
      title: "Données de recette",
      shape: "sprout",
      color: "#8de343",
    })
  ).result.botId;
  for (const text of [
    "Le rendez-vous fictif est mardi.",
    "Préfère des réponses courtes.",
  ])
    await command(request, { type: "memory.create", botId, text });
  await command(request, {
    type: "routine.create",
    botId,
    text: "Revue fictive du lundi.",
    time: "08:00",
    weekdays: [1],
    zone: "America/Toronto",
    endsOn: "2027-06-30",
    cap: 50,
  });
});
test.afterAll(async ({ request }) => {
  const bot = (await view(request)).bots.find((b) => b.id === botId);
  if (bot)
    await command(request, {
      type: "bot.delete",
      botId,
      confirmName: bot.name,
      expected: bot.deletion,
    });
});

async function openPage(page: Page, width: number) {
  await page.route("**/api/view*", async (route) => {
    const response = await route.fetch();
    if (response.status() !== 200) return route.fulfill({ response });
    const json = (await response.json()) as PcView;
    json.tools.proposals = [...json.tools.proposals, refused(botId)];
    await route.fulfill({ response, json });
  });
  await page.goto("/");
  // On a phone « Bots » is in the menu behind ☰ (#362).
  if (width < 701)
    await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await page
    .getByRole("button", { name: "Bots", exact: true })
    .filter({ visible: true })
    .click();
  await page
    .getByRole("list", { name: "Bots", exact: true })
    .getByRole("button", { name: NAME, exact: true })
    .click();
  return botPage(page, NAME);
}

for (const viewport of [
  { width: 1280, height: 860 },
  { width: 390, height: 844 },
]) {
  test(`la page du Bot montre ses cinq sections, ouvre une approbation et son éditeur (${viewport.width} px)`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const panel = await openPage(page, viewport.width);
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("heading", { level: 2 })).toHaveText(NAME);
    // Its status says what the Bot can do now: this QA server has no default engine.
    await expect(panel).toContainText("Moteur indisponible");
    // On a PC the page opens beside the thread; on a phone it covers it.
    await expect(page.locator(".ez-chat-head-name")).toHaveText(NAME);
    await expect(
      page.getByRole("textbox", { name: "Message", exact: true }),
    ).toBeVisible({ visible: viewport.width > 700 });

    // Five icons, each named for a screen reader.
    const tabs = panel.getByRole("tab");
    await expect(tabs).toHaveCount(5);
    for (const [index, label] of [
      "Activité",
      "Approbations",
      "Navigateur",
      "Routines",
      "Mémoire",
    ].entries())
      await expect(tabs.nth(index)).toHaveAccessibleName(label);
    const activity = panel.getByRole("tab", { name: "Activité" });
    await expect(activity).toHaveAttribute("aria-selected", "true");
    await expect(panel.getByRole("tabpanel")).toContainText(
      `${NAME} n’a encore rien fait.`,
    );

    // The arrows move between the sections, as in any tab list.
    await activity.focus();
    await page.keyboard.press("ArrowRight");
    const approvals = panel.getByRole("tab", { name: "Approbations" });
    await expect(approvals).toBeFocused();
    await expect(approvals).toHaveAttribute("aria-selected", "true");
    const row = panel.getByRole("button", {
      name: /^GMAIL_SEND_EMAIL · gmail/,
    });
    await expect(row).toContainText("Refusé");

    // An approval opens in a sheet that Escape and Fermer both close.
    await row.click();
    const sheet = page.getByRole("dialog");
    await expect(sheet).toContainText("Refusé");
    await expect(sheet).toContainText("Action sur le compte Compte fictif.");
    await expect(
      sheet.getByRole("button", { name: "Fermer", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(row).toBeFocused();
    await expect(panel).toBeVisible();
    await row.click();
    await sheet.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(sheet).toHaveCount(0);
    await expect(row).toBeFocused();

    await panel.getByRole("tab", { name: "Navigateur" }).click();
    await expect(panel.getByRole("tabpanel")).toContainText(
      /Le navigateur (des Bots n’est pas disponible sur ce PC|de Page fictive est fermé)/,
    );
    await panel.getByRole("tab", { name: "Routines" }).click();
    await expect(
      panel.getByRole("button", { name: /^Revue fictive du lundi/ }),
    ).toBeVisible();
    await panel.getByRole("tab", { name: "Mémoire" }).click();
    await expect(
      panel.getByRole("tabpanel").locator(".ez-botpage-row"),
    ).toHaveCount(2);

    // The pencil opens the settings of the Bot; Revenir goes back to its page.
    const pencil = panel.getByRole("button", {
      name: `Modifier la forme, la couleur et les réglages de ${NAME}`,
    });
    await pencil.click();
    await expect(
      panel.getByRole("heading", { name: `Réglages de ${NAME}` }),
    ).toBeVisible();
    await expect(
      panel.getByRole("combobox", { name: "Sa forme", exact: true }),
    ).toHaveValue("sprout");
    // Échap in a field keeps the editor and its draft.
    const nickname = panel.getByLabel("Son petit nom", { exact: true });
    await nickname.fill("Page brouillon");
    await page.keyboard.press("Escape");
    await expect(
      panel.getByRole("heading", { name: `Réglages de ${NAME}` }),
    ).toBeVisible();
    await expect(nickname).toHaveValue("Page brouillon");
    await panel
      .getByRole("button", { name: `Revenir à la page de ${NAME}` })
      .click();
    await expect(pencil).toBeFocused();
    // The page comes back on the segment it left.
    await expect(panel.getByRole("tab", { name: "Mémoire" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // Closed, the page gives the focus back: its line is gone, so the floating mascot of the thread takes it.
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(page.locator(".ez-chat-head-bot")).toBeFocused();
    await expect(
      page.getByRole("textbox", { name: "Message", exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });
}

test("fermée par la croix, la page rend le focus à la mascotte du fil qui l’a ouverte", async ({
  page,
}) => {
  await page.goto("/");
  const header = page.locator(".ez-chat-head-bot");
  const name = (await header.getAttribute("title")) ?? "";
  await header.click();
  const panel = botPage(page, name);
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Fermer la page du Bot" }).click();
  await expect(panel).toHaveCount(0);
  await expect(header).toBeFocused();
});

test("à côté de la page d’un autre Bot, le menu suit le fil affiché, pas le Bot actif", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const active = (await page
    .locator(".ez-chat-head-bot")
    .getAttribute("title"))!;
  await page.locator(".menu-label", { hasText: "Bots" }).click();
  // The name of another Bot's card opens its page.
  const other = page
    .getByRole("list", { name: "Bots" })
    .locator(".ez-bot-card-open")
    .filter({ hasNotText: active })
    .first();
  const name = (await other.textContent())!;
  await other.click();
  await expect(botPage(page, name)).toBeVisible();
  await expect(page.locator(".ez-chat-head-name")).toHaveText(name);
  await expect(page.locator(".menu-bot")).toHaveAccessibleName(
    `Page de ${name}`,
  );
});

test("au téléphone, la page ouverte depuis le menu rend le focus à ☰, comme un dialogue ouvert du menu", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const name = (await page.locator(".ez-chat-head-bot").getAttribute("title"))!;
  const menu = page.getByRole("button", { name: "Ouvrir le menu" });
  await menu.click();
  const fromMenu = page.getByRole("button", {
    name: `Page de ${name}`,
    exact: true,
  });
  await fromMenu.focus();
  await page.keyboard.press("Enter");
  const panel = botPage(page, name);
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Fermer la page du Bot" }).click();
  await expect(panel).toHaveCount(0);
  // The focus never falls on the page itself: the line of the closed menu is hidden, so ☰ takes it.
  await expect(menu).toBeFocused();
});

test("la recherche ouverte par-dessus la page du Bot garde le brouillon de ses réglages", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const mascot = page.locator(".ez-chat-head-bot");
  const name = (await mascot.getAttribute("title"))!;
  await mascot.click();
  await openBotSettings(page, name);
  const nickname = botPage(page, name).getByLabel("Son petit nom", {
    exact: true,
  });
  await nickname.fill("Brouillon gardé");
  await page
    .locator("main > header")
    .getByRole("button", { name: "Rechercher", exact: true })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Rechercher", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(nickname).toHaveValue("Brouillon gardé");
});
