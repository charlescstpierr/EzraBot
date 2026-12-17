import { test, expect, type Page } from "@playwright/test";

const botList = (page: Page) =>
  page.getByRole("list", { name: "Bots", exact: true });
/** On a phone the Bots page sits behind « Plus », with every page that has no tab. */
async function openBots(page: Page, width: number) {
  if (width < 701)
    await page
      .getByRole("navigation", { name: "Onglets" })
      .getByRole("button", { name: "Plus, toutes les pages" })
      .click();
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
  test(`au clavier, une ligne choisit un Bot et son bouton ouvre son fil vide sans rien envoyer (${viewport.width} px)`, async ({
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
    const list = botList(page);
    await list.getByRole("button", { name: "Mino", exact: true }).click();
    const pixel = list.getByRole("button", { name: "Pixel", exact: true });
    await expect(pixel).toHaveAccessibleDescription(
      "votre regard design Moteur : par défaut du serveur",
    );
    await expect(pixel).not.toHaveAttribute("aria-current", "true");

    const position = () =>
      pixel.evaluate((el) => el.getBoundingClientRect().top);
    const before = await position();
    await pixel.focus();
    await page.keyboard.press("Enter");
    await expect(pixel).toHaveAttribute("aria-current", "true");
    await expect(pixel).toBeFocused();
    expect(await position()).toBeCloseTo(before, 0);
    expect(
      await page
        .locator(".app-page")
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await expect(list.locator('[aria-current="true"]')).toHaveCount(1);
    await expect(page.getByRole("heading", { level: 2 })).toHaveText(
      "Réglages de Pixel",
    );
    const open = page.getByRole("button", { name: "Ouvrir son fil" });
    await expect(open).toHaveCount(1);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);

    await page.keyboard.press("Tab");
    await expect(open).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".bot-title")).toHaveText("Pixel");
    await expect(page.locator(".ez-chat-scroll > :not(.ez-chat-browser)")).toHaveCount(0);
    expect(sent.filter((type) => type !== "bot.select")).toEqual([]);
    // The specs after this one start on Mino, as on a fresh server.
    await botList(page).waitFor({ state: "detached" });
    await openBots(page, viewport.width);
    await botList(page)
      .getByRole("button", { name: "Mino", exact: true })
      .click();
    await page.getByRole("button", { name: "Ouvrir son fil" }).click();
    await expect(page.locator(".bot-title")).toHaveText("Mino");
  });
}

test("Nouveau Bot est choisi dans la liste et ouvre la création sans phrase d’accroche", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  const create = botList(page).getByRole("button", {
    name: "Nouveau Bot",
    exact: true,
  });
  await create.click();
  await expect(
    page.getByRole("heading", { name: "Créer un Bot" }),
  ).toBeFocused();
  await expect(create).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(
    "Créer un Bot",
  );
  await expect(
    page.getByRole("group", { name: "Partir d’un modèle" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Ouvrir son fil" }),
  ).toHaveCount(0);
});

test("les souvenirs concurrents restent distincts et la suppression purge les brouillons", async ({
  page,
  context,
}) => {
  const name = "Compagnon synthétique";
  await page.goto("/");
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page.getByRole("button", { name: "Nouveau Bot", exact: true }).click();
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page.getByLabel("Son rôle", { exact: true }).fill("Données de recette");
  await page
    .getByRole("combobox", { name: "Sa forme", exact: true })
    .selectOption("radish");
  await page.getByRole("button", { name: "Créer le Bot", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Ouvrir son fil", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Ouvrir son fil", exact: true })
    .click();
  await page
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Brouillon privé synthétique à effacer");
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page
    .getByRole("list", { name: "Bots", exact: true })
    .getByRole("button", { name, exact: true })
    .click();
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
  await other
    .getByRole("list", { name: "Bots", exact: true })
    .getByRole("button", { name, exact: true })
    .click();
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
  await expect(
    page
      .getByRole("list", { name: "Bots", exact: true })
      .getByRole("button", { name, exact: true }),
  ).toHaveCount(0);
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
