import { test, expect } from "@playwright/test";

const TABS = ["Conversation", "Tous mes résultats", "Projets", "À votre tour", "Bots"];

test("sur téléphone, la barre d’onglets sous la barre d’écriture ouvre chaque page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(message).toBeEnabled();
  const bar = page.getByRole("navigation", { name: "Onglets" });
  await expect(bar).toBeVisible();
  await expect(bar.getByRole("button")).toHaveCount(TABS.length);
  // The bar sits under the composer, at the foot of the screen.
  const composer = await page.locator(".ez-chat-composer").boundingBox();
  const tabs = await bar.boundingBox();
  expect(tabs!.y).toBeGreaterThan(composer!.y + composer!.height);
  expect(tabs!.y + tabs!.height).toBeLessThanOrEqual(844);
  await expect(bar.getByRole("button", { name: "Conversation" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  for (const [name, title] of [
    ["Tous mes résultats", "Tous mes résultats"],
    ["Projets", "Projets"],
    ["À votre tour", "À votre tour"],
    ["Bots", "Bots"],
  ]) {
    await bar.getByRole("button", { name: new RegExp(`^${name}`) }).click();
    await expect(page.locator("main > header strong").first()).toHaveText(title);
    await expect(bar.getByRole("button", { name: new RegExp(`^${name}`) })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(bar.locator("[aria-current]")).toHaveCount(1);
  }
  await bar.getByRole("button", { name: "Conversation" }).click();
  await expect(message).toBeVisible();
});

test("les onglets se parcourent au clavier", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeEnabled();
  const bar = page.getByRole("navigation", { name: "Onglets" });
  await bar.getByRole("button", { name: "Conversation" }).focus();
  await page.keyboard.press("Tab");
  await expect(bar.getByRole("button", { name: "Tous mes résultats" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("main > header strong").first()).toHaveText("Tous mes résultats");
});

test("sur ordinateur, pas de barre d’onglets : le menu de gauche suffit", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeEnabled();
  await expect(page.getByRole("navigation", { name: "Onglets" })).toBeHidden();
});

test("le menu ouvert cache les onglets, et un écran bas les retire", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeEnabled();
  const bar = page.getByRole("navigation", { name: "Onglets" });
  await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await expect(bar).toBeHidden();
  await page.locator(".sidebar").getByRole("button", { name: "Fermer le menu" }).click();
  await expect(bar).toBeVisible();
  // The smallest Electron window (desktop/src/window.ts: minHeight 520) keeps its tabs.
  await page.setViewportSize({ width: 600, height: 520 });
  await expect(bar).toBeVisible();
  await page.setViewportSize({ width: 320, height: 480 });
  await expect(bar).toBeHidden();
});
