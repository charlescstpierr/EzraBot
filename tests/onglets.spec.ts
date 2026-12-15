import { test, expect } from "@playwright/test";

const TABS = ["Conversation", "Tous mes résultats", "Projets", "À votre tour", "Bots"];

test("la barre d’onglets n’existe que sur téléphone, ouvre chaque page à la souris et au clavier, et s’efface sous le menu ou sur un écran bas", async ({
  page,
}) => {
  // On a computer the left menu is enough.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(message).toBeEnabled();
  const bar = page.getByRole("navigation", { name: "Onglets" });
  await expect(bar).toBeHidden();

  await page.setViewportSize({ width: 390, height: 844 });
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

  // The tabs work from the keyboard.
  await bar.getByRole("button", { name: "Conversation" }).focus();
  await page.keyboard.press("Tab");
  await expect(bar.getByRole("button", { name: "Tous mes résultats" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("main > header strong").first()).toHaveText("Tous mes résultats");
  await bar.getByRole("button", { name: "Conversation" }).click();
  await expect(message).toBeVisible();

  // The open menu hides the tabs.
  await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await expect(bar).toBeHidden();
  await page.locator(".sidebar").getByRole("button", { name: "Fermer le menu" }).click();
  await expect(bar).toBeVisible();
  // The smallest Electron window (desktop/src/window.ts: minHeight 520) keeps its tabs; a lower screen drops them.
  await page.setViewportSize({ width: 600, height: 520 });
  await expect(bar).toBeVisible();
  await page.setViewportSize({ width: 320, height: 480 });
  await expect(bar).toBeHidden();
});

test("sur téléphone, chaque onglet montre son nom entier sous l’icône, et le compteur ne déplace aucun nom", async ({
  page,
}) => {
  await page.goto("/");
  const bar = page.getByRole("navigation", { name: "Onglets" });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(bar).toBeVisible();
    const tabs = await bar.getByRole("button").evaluateAll((buttons) =>
      buttons.map((button) => {
        const label = button.querySelector<HTMLElement>(".tab-label")!;
        const box = label.getBoundingClientRect();
        return {
          name: button.getAttribute("aria-label")!,
          shown: label.innerText,
          whole: label.scrollWidth <= label.clientWidth,
          top: Math.round(box.top),
        };
      }),
    );
    expect(tabs.map((t) => t.shown)).toEqual([
      "Conversation",
      "Résultats",
      "Projets",
      "À votre tour",
      "Bots",
    ]);
    for (const tab of tabs) {
      // The word on screen is a part of the name read aloud.
      expect(tab.name.toLowerCase()).toContain(tab.shown.toLowerCase());
      expect(tab.whole, tab.shown).toBe(true);
      expect(tab.top).toBe(tabs[0]!.top);
    }
  }
  // A count that comes or goes leaves the name of its tab in place.
  const inbox = bar.getByRole("button", { name: /^À votre tour/ });
  const place = () =>
    inbox.locator(".tab-label").evaluate((el) => {
      const box = el.getBoundingClientRect();
      return [box.left, box.top, box.width];
    });
  const withCount = await place();
  await inbox.evaluate((button) => {
    button.querySelector(".tab-count")?.remove();
    const count = document.createElement("span");
    count.className = "tab-count";
    count.textContent = "12";
    button.append(count);
  });
  expect(await place()).toEqual(withCount);
  await inbox.evaluate((button) => button.querySelector(".tab-count")?.remove());
  expect(await place()).toEqual(withCount);
});

test("le menu du téléphone prend le focus, garde la conversation hors d’atteinte, se ferme avec Échap et rend le focus à ☰ sans perdre la saisie", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(message).toBeEnabled();
  await message.fill("Brouillon à garder");
  const open = page.getByRole("button", { name: "Ouvrir le menu" });
  const sidebar = page.locator(".sidebar");
  const close = sidebar.getByRole("button", { name: "Fermer le menu" });

  await open.click();
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(sidebar.locator(":focus")).toHaveCount(1);
  // The conversation under the menu cannot take the focus.
  await message.focus();
  await expect(message).not.toBeFocused();

  await page.keyboard.press("Escape");
  await expect(sidebar).toBeHidden();
  await expect(open).toBeFocused();
  await expect(message).toHaveValue("Brouillon à garder");

  // Escape first closes the search results, then the menu.
  await open.click();
  const search = sidebar.getByRole("textbox", { name: "Rechercher" });
  await search.fill("zzz-introuvable");
  const results = sidebar.getByLabel("Résultats de recherche");
  await expect(results).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(results).toBeHidden();
  await expect(sidebar).toBeVisible();
  await search.fill("zzz-introuvable-2");
  await sidebar.getByRole("button", { name: "Fermer les résultats" }).focus();
  await page.keyboard.press("Escape");
  await expect(search).toBeFocused();
  await expect(results).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(sidebar).toBeHidden();
  await expect(open).toBeFocused();

  // A page chosen in the menu closes it and marks its tab.
  await open.click();
  await sidebar.getByRole("button", { name: "Carnet" }).click();
  await expect(sidebar).toBeHidden();
  await expect(open).toBeFocused();
  await page.getByRole("navigation", { name: "Onglets" }).getByRole("button", { name: "Conversation" }).click();
  await expect(message).toHaveValue("Brouillon à garder");
});

for (const mode of ["absent", "ancien"]) {
  test(`le menu reste utilisable avec matchMedia ${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript((mode) => {
      const native = window.matchMedia.bind(window);
      Object.defineProperty(window, "matchMedia", {
        value: mode === "absent" ? undefined : (query: string) =>
          Object.assign(native(query), { addEventListener: undefined, removeEventListener: undefined }),
      });
    }, mode);
    await page.goto("/");
    await page.getByRole("button", { name: "Ouvrir le menu" }).click();
    await expect(page.locator(".sidebar").getByRole("button", { name: "Fermer le menu" })).toBeFocused({ timeout: 2000 });
    await page.setViewportSize({ width: 701, height: 844 });
    await expect(page.locator(".sidebar.open")).toHaveCount(0);
    const message = page.getByRole("textbox", { name: "Message", exact: true });
    await message.focus();
    await expect(message).toBeFocused();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator(".sidebar")).toBeHidden();
  });
}
