import type { PcView } from "../server/src/tools-protocol";
import { expect, test, type Page } from "@playwright/test";
import { hexToRgb } from "../src/theme/contrast";
import { THEME_PALETTES } from "../src/theme/scheme";

const DRAFT = "Brouillon fictif : idées pour la fin de semaine";

/** Opens Préférences from the chat after typing a draft, and records every request that is not a read. */
async function openPreferences(page: Page, phone: boolean) {
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") writes.push(`${r.method()} ${r.url()}`);
  });
  await page.goto("/");
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(composer).toBeEnabled();
  await composer.fill(DRAFT);
  if (phone) await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await page.getByRole("button", { name: /^Préférences/ }).click();
  const dialog = page.getByRole("dialog", { name: "Préférences et connexion" });
  return { dialog, composer, writes };
}

const fits = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

test("au clavier sur PC, la visite se lance, se rejoue et rend le fil avec son brouillon sans rien envoyer", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const { dialog, composer, writes } = await openPreferences(page, false);
  const entry = dialog
    .getByRole("region", { name: "Réglages courants" })
    .getByRole("button", { name: /^Découvrir EzraBot/ });
  await entry.focus();
  await page.keyboard.press("Enter");
  await expect(
    dialog.getByRole("heading", { name: /^Bienvenue/ }),
  ).toBeFocused();

  // Back to Préférences puts focus on the row that opened the visit.
  await dialog.getByRole("button", { name: "Retour aux préférences" }).focus();
  await page.keyboard.press("Enter");
  await expect(entry).toBeFocused();
  await page.keyboard.press("Enter");

  const press = async (name: string, heading: string) => {
    await dialog.getByRole("button", { name }).focus();
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("heading", { name: heading })).toBeFocused();
  };
  await press("Commencer", "Vous écrivez une demande");
  await expect(dialog).toContainText("Étape 1 sur 3");
  await expect(dialog).toContainText("Exemple fictif");
  await press("Suivant", "Le Bot demande votre accord");
  await press("Refuser", "Vérifiez le résultat");
  await expect(dialog).toContainText("Notes.txt n’a pas été lu.");
  await expect(dialog).not.toContainText("pause photo");
  await press("Changer mon choix", "Le Bot demande votre accord");
  await press("Autoriser une fois", "Vérifiez le résultat");
  await expect(dialog).toContainText("Avec vos notes");
  await expect(dialog).toContainText("pause photo au belvédère");
  await press("Terminer", "À vous de jouer");
  await expect(dialog).toContainText("Vous avez autorisé la lecture");
  await press("Rejouer la visite", "Bienvenue");
  await press("Commencer", "Vous écrivez une demande");

  // Escape closes the window from inside the visit.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(composer).toHaveValue(DRAFT);

  await page.getByRole("button", { name: /^Préférences/ }).click();
  await dialog.getByRole("button", { name: /^Découvrir EzraBot/ }).click();
  for (const name of ["Commencer", "Suivant", "Refuser", "Terminer"])
    await dialog.getByRole("button", { name }).click();
  await dialog.getByRole("button", { name: "Retour au fil" }).click();
  await expect(dialog).toBeHidden();
  await expect(composer).toHaveValue(DRAFT);
  await expect(composer).toBeFocused();
  expect(writes).toEqual([]);
});

test.describe("au toucher", () => {
  test.use({ hasTouch: true });
  for (const width of [320, 390])
    test(`au toucher à ${width} px, la visite tient dans l’écran et garde le brouillon`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 760 });
      const { dialog, composer, writes } = await openPreferences(page, true);
      await dialog.getByRole("button", { name: /^Découvrir EzraBot/ }).tap();
      for (const name of ["Commencer", "Suivant"]) {
        await dialog.getByRole("button", { name }).tap();
        expect(await fits(page)).toBe(true);
      }
      await dialog.getByRole("button", { name: "Autoriser une fois" }).tap();
      expect(await fits(page)).toBe(true);
      await dialog.getByRole("button", { name: "Terminer" }).tap();
      expect(await fits(page)).toBe(true);
      await dialog.getByRole("button", { name: "Retour au fil" }).tap();
      await expect(dialog).toBeHidden();
      await expect(composer).toHaveValue(DRAFT);
      expect(writes).toEqual([]);
    });
});

test("la visite suit le thème sombre et le mouvement réduit", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 760 });
  const { dialog } = await openPreferences(page, true);
  await dialog.getByRole("button", { name: /^Découvrir EzraBot/ }).click();
  const screen = dialog.locator(".ez-tour-screen");
  await expect(screen).toHaveCSS("animation-name", "none");
  await expect(
    dialog.locator('.mascot[data-mascot-state="static"]'),
  ).toHaveCount(1);
  await dialog.getByRole("button", { name: "Commencer" }).click();
  // The example chat sits on the dark surface, not on a light block.
  const background = await dialog
    .locator(".ez-tour-chat")
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(background).toBe(
    `rgb(${hexToRgb(THEME_PALETTES.dark["surface-subtle"]).join(", ")})`,
  );
});

async function finishTour(page: Page) {
  const dialog = page.getByRole("dialog");
  for (const name of [
    /^Découvrir EzraBot/,
    /^Commencer/,
    /^Suivant/,
    /^Refuser/,
    /^Terminer/,
  ])
    await dialog.getByRole("button", { name }).click();
  return dialog;
}
test("le nom non enregistré reste dans les préférences", async ({ page }) => {
  const { dialog } = await openPreferences(page, false);
  const field = dialog.getByRole("textbox", { name: "Nom affiché" });
  await field.fill("Ana Brouillon");
  await dialog.getByRole("button", { name: /^Découvrir EzraBot/ }).click();
  await dialog.getByRole("button", { name: "Retour aux préférences" }).click();
  await expect(field).toHaveValue("Ana Brouillon");
});
test("sans connexion initiale la visite peut se fermer", async ({ page }) => {
  await page.route("**/api/**", (r) => r.abort());
  await page.goto("/");
  await page.getByRole("button", { name: /^Préférences/ }).click();
  const dialog = await finishTour(page);
  await dialog
    .getByRole("button", { name: "Fermer la visite" })
    .click({ timeout: 3000 });
  await expect(dialog).toBeHidden();
});
test("le retour garde le fil secondaire même si un autre onglet change de Bot", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page
    .getByRole("button", { name: "Options de la conversation" })
    .click();
  await page.getByRole("button", { name: "+ Nouveau fil" }).click();
  await expect(
    page
      .getByRole("button", {
        name: "Nouveau fil",
        exact: true,
        includeHidden: true,
      })
      .last(),
  ).toHaveAttribute("aria-pressed", "true");
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(DRAFT);
  await page.getByRole("button", { name: /^Préférences/ }).click();
  const dialog = await finishTour(page);
  const other = await context.newPage();
  await other.goto("/");
  const view: PcView = await (await other.request.get("/api/view")).json();
  const original = await page.locator(".thread.current strong").textContent();
  const target = view.bots.find(
    (bot) => bot.id !== view.activeBotId && bot.name !== original,
  )!;
  const changed = other.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      r.request().postDataJSON().type === "bot.select",
  );
  await other
    .locator(".threads")
    .getByText(target.name, { exact: true })
    .first()
    .click();
  expect((await changed).ok()).toBe(true);
  await expect(
    dialog.locator('a[href^="/api/export?threadBotId="]'),
  ).toHaveAttribute(
    "href",
    "/api/export?threadBotId=" + encodeURIComponent(target.id),
  );
  await other.close();
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") writes.push(r.url());
  });
  await dialog.getByRole("button", { name: "Retour au fil" }).click();
  await expect(composer).toHaveValue(DRAFT);
  await expect(composer).toBeFocused();
  expect(writes).toEqual([]);
});

test("au clavier, la visite masque les préférences : Tab ne passe par aucune ligne cachée", async ({
  page,
}) => {
  const { dialog } = await openPreferences(page, false);
  await dialog.getByRole("button", { name: /^Découvrir EzraBot/ }).click();
  await expect(page.locator("main > header strong").first()).toHaveText(
    "Bienvenue",
  );
  const back = dialog.getByRole("button", { name: "Retour aux préférences" });
  const start = dialog.getByRole("button", { name: "Commencer" });
  await back.focus();
  for (const name of ["Essayer moi-même", /^Commencer/]) {
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name })).toBeFocused();
  }
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(back).toBeFocused();
  await expect(start).toBeVisible();
  await expect(dialog.locator(".ez-pref-row:focus")).toHaveCount(0);
});
