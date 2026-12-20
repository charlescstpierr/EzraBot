import { expect, type Page } from "@playwright/test";

/** The page of a Bot, opened beside its thread. */
export const botPage = (page: Page, name: string) =>
  page.getByRole("complementary", { name: `Page de ${name}`, exact: true });

/** Opens the settings of a Bot from its page: the pencil under its mascot. */
export async function openBotSettings(page: Page, name: string) {
  await botPage(page, name)
    .getByRole("button", {
      name: `Modifier la forme, la couleur et les réglages de ${name}`,
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("heading", { name: `Réglages de ${name}`, exact: true }),
  ).toBeVisible();
}

/** Opens the settings of a Bot from the list of the Bots page. */
export async function chooseBotSettings(page: Page, name: string) {
  await page
    .getByRole("list", { name: "Bots", exact: true })
    .getByRole("button", { name, exact: true })
    .click();
  await openBotSettings(page, name);
}
