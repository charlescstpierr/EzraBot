import { test, expect } from "@playwright/test";
test("React assets, original mascot and local navigation work", async ({
  page,
  request,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  for (const asset of [
    "/",
    "/react-app.js",
    "/react-app.css",
    "/assets/symbols.svg",
    "/advanced",
  ])
    expect((await request.get(asset)).ok()).toBeTruthy();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  // Une conversation vide n’affiche rien : seulement le Bot en haut et la barre d’écriture.
  await expect(page.locator(".ez-chat-head .mascot")).toBeVisible();
  // One mascot at the top of the thread: the bar above it keeps its buttons, without a second Bot title.
  await expect(page.locator("main > header .mascot")).toHaveCount(0);
  await expect(page.locator("main > header")).not.toContainText("Mino");
  await expect(page.locator(".ez-chat-scroll > :not(.ez-chat-browser)")).toHaveCount(0);
  await expect(page.locator(".ez-chat-head-name")).toHaveText("Mino");
  await expect(message).toHaveAttribute("placeholder", "Message");
  const composerGap = await page
    .locator(".ez-chat-composer")
    .evaluate((node) => innerHeight - node.getBoundingClientRect().bottom);
  expect(composerGap).toBeLessThan(40);
  await message.fill("Peux-tu m’aider à structurer mes idées ?");
  await page.reload();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue("Peux-tu m’aider à structurer mes idées ?");
  await page.getByRole("button", { name: "Projets", exact: true }).click();
  await expect(page.getByText(/^Aucun dossier\./)).toBeVisible();
  await page
    .getByRole("button", { name: "Ajouter un dossier" })
    .first()
    .click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Fermer", exact: true }).click();
  // The menu names the Bots; Governance opens from the Preferences only.
  const sidebar = page.locator(".sidebar");
  await expect(
    sidebar.getByRole("button", { name: "Bots", exact: true }),
  ).toBeVisible();
  for (const gone of ["Personnages", "Gouvernance", "Poste isolé"])
    await expect(
      sidebar.getByRole("button", { name: gone, exact: true }),
    ).toHaveCount(0);
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await page.getByRole("button", { name: /^Gouvernance/ }).click();
  await expect(page.locator("header strong")).toHaveText("Gouvernance");
  await expect(
    page.getByRole("heading", { name: "Gouvernance", level: 1 }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("sur téléphone, les Préférences rangent les réglages par action et mènent au clavier jusqu’aux onglets de la Gouvernance", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await page.getByRole("button", { name: /^Préférences/ }).click();
  const dialog = page.getByRole("dialog", { name: "Préférences et connexion" });
  for (const group of [
    "Apparence",
    "Conversation",
    "Droits et sécurité",
    "Connexion et moteurs",
  ])
    await expect(dialog.getByRole("region", { name: group })).toBeVisible();
  const rights = dialog.getByRole("region", { name: "Droits et sécurité" });
  await expect(
    rights.getByRole("button", {
      name: "Gouvernance Droits, journal et coûts",
    }),
  ).toBeVisible();
  await expect(
    dialog
      .getByRole("region", { name: "Réglages courants" })
      .getByRole("button", {
        name: "Navigateur des Bots Chaque clic ou saisie du Bot exige votre accord",
      }),
  ).toBeVisible();
  await expect(dialog).toContainText(
    "Aucun secret n’est stocké dans ce navigateur.",
  );
  const fits = () =>
    page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  expect(await fits()).toBe(true);

  await rights.getByRole("button", { name: /^Gouvernance/ }).focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Gouvernance", level: 1 }),
  ).toBeVisible();
  const tabs = page.getByRole("tablist", { name: "Sections" });
  await expect(tabs.getByRole("tab")).toHaveText([
    "Règles",
    "Journal",
    "Coûts et budgets",
    "Fournisseurs IA",
    "Compétences",
    "Canaux",
    "Intégrations",
  ]);
  await tabs.getByRole("tab", { name: "Règles" }).focus();
  await page.keyboard.press("Tab");
  await expect(tabs.getByRole("tab", { name: "Journal" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(tabs.getByRole("tab", { name: "Journal" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(
    await tabs.evaluate((el) => el.getBoundingClientRect().right <= innerWidth),
  ).toBe(true);
  expect(await fits()).toBe(true);
});
test("drafts stay separate and mobile fits the screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  await input.fill("Brouillon de Mino");
  await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await page.locator(".threads").getByRole("button", { name: /Nova/ }).click();
  await expect(input).toHaveValue("");
  await input.fill("Brouillon de Nova");
  await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await page.locator(".threads").getByRole("button", { name: /Mino/ }).click();
  await expect(input).toHaveValue("Brouillon de Mino");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBeTruthy();
  // The only animated mascot left is the preview of a new character: it moves, unless motion is reduced.
  await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page
    .getByRole("button", { name: "Nouveau Bot", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Choisir Bot vierge", exact: true })
    .click();
  const preview = page.locator('.mascot[data-mascot-state="idle"]');
  await expect(preview).toHaveCount(1);
  await expect(page.locator("canvas")).toHaveCount(0);
  // Out of sight it rests; in sight it moves. The form is in the sheet « Nouveau Bot » (#370), whose preview starts
  // in sight: on a short phone, the bottom of the form puts it out of sight first.
  await page.setViewportSize({ width: 390, height: 560 });
  await page
    .getByRole("button", { name: "Créer le Bot" })
    .scrollIntoViewIfNeeded();
  await expect(preview).not.toBeInViewport();
  await expect(preview).toHaveAttribute("data-paused", "");
  await preview.scrollIntoViewIfNeeded();
  await expect(preview).not.toHaveAttribute("data-paused");
  const turns = () =>
    preview.evaluate((el) => getComputedStyle(el).transform);
  const first = await turns();
  await page.waitForTimeout(400);
  expect(await turns()).not.toBe(first);
  // The faces come from one copy of the sheet in the page, not from one request each.
  const sheets: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/assets/symbols.svg")) sheets.push(r.url());
  });
  await page.getByLabel("Sa forme").selectOption({ index: 1 });
  await expect(preview.locator("use")).toHaveAttribute(
    "href",
    /^#profile-/,
  );
  expect(sheets).toEqual([]);
  // It rests while the window has no focus, and moves again with it.
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(preview).toHaveAttribute("data-paused", "");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(preview).not.toHaveAttribute("data-paused");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(preview).toHaveCount(0);
  await expect(
    page.locator('.mascot[data-mascot-state="static"]').first(),
  ).toHaveCSS("animation-name", "none");
});
test("an accepted retry keeps a newer draft and changing threads during send is safe", async ({
  page,
}) => {
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  await input.fill("Premier message");
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  await page.route("**/api/commands", async (route) => {
    if (route.request().postDataJSON().type !== "message.say")
      return route.continue();
    await hold;
    await route.fulfill({ response: await route.fetch() });
  });
  const sent = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/commands") &&
      r.request().postDataJSON().type === "message.say",
  );
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await input.fill("Brouillon suivant");
  await page.locator(".threads").getByRole("button", { name: /Nova/ }).click();
  await input.fill("Texte privé de Nova");
  release();
  await sent;
  await expect(
    page.getByRole("button", { name: "Envoyer le message" }),
  ).toBeEnabled();
  await expect(input).toHaveValue("Texte privé de Nova");
  await page.locator(".threads").getByRole("button", { name: /Mino/ }).click();
  await expect(input).toHaveValue("Brouillon suivant");
  await page.reload();
  await expect(input).toHaveValue("Brouillon suivant");
});
test("a confirmed refusal does not trap the next message in the outbox", async ({
  page,
}) => {
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  const payloads: string[] = [];
  await page.route("**/api/commands", async (route) => {
    payloads.push(route.request().postDataJSON().text);
    await route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({ ok: false, message: "Refus contrôlé" }),
    });
  });
  await input.fill("Ancien message refusé");
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(page.getByRole("alert")).toContainText("Refus contrôlé");
  await input.fill("Nouveau message");
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect.poll(() => payloads.length).toBe(2);
  expect(payloads).toEqual(["Ancien message refusé", "Nouveau message"]);
});
test("inviting a bot sends exact mention spans in the current thread", async ({
  page,
}) => {
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  await input.fill("Bonjour");
  await page.getByRole("button", { name: "Ajouter" }).click();
  await page.getByRole("button", { name: "Inviter un Bot" }).click();
  await page
    .locator(".bot-fan")
    .getByRole("button", { name: "Nova", exact: true })
    .click();
  await expect(input).toHaveValue("Bonjour @Nova ");
  const req = page.waitForRequest((r) => r.url().endsWith("/api/commands"));
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  const data = (await req).postDataJSON();
  expect(data.botId).toBe("mino");
  expect(data.mentions).toEqual([{ botId: "nova", start: 8, end: 13 }]);
});
