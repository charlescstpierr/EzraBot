import { test, expect } from "@playwright/test";

const TABS = [
  "Fil, Conversation",
  "À toi, À votre tour",
  "Missions",
  "Tous mes résultats",
  "Plus, toutes les pages",
];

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
  for (const [index, name] of TABS.entries())
    await expect(bar.getByRole("button").nth(index)).toHaveAccessibleName(
      new RegExp(`^${name}(, \\d+ en attente)?$`),
    );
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
    ["À votre tour", "À votre tour"],
    ["Missions", "Missions"],
    ["Tous mes résultats", "Tous mes résultats"],
  ]) {
    await bar.getByRole("button", { name }).click();
    await expect(page.locator("main > header strong").first()).toHaveText(title);
    await expect(bar.getByRole("button", { name })).toHaveAttribute(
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
  await expect(bar.getByRole("button", { name: "À votre tour" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("main > header strong").first()).toHaveText("À votre tour");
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
      "Fil",
      "À toi",
      "Missions",
      "Résultats",
      "Plus",
    ]);
    for (const tab of tabs) {
      // The word on screen is a part of the name read aloud.
      expect(tab.name.toLowerCase()).toContain(tab.shown.toLowerCase());
      expect(tab.whole, tab.shown).toBe(true);
      expect(tab.top).toBe(tabs[0]!.top);
    }
  }
  // A count that comes or goes leaves the name of its tab in place.
  const inbox = bar.getByRole("button", { name: /À votre tour/ });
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

  await open.click();
  await sidebar.getByRole("button", { name: "Recherche", exact: true }).click();
  await expect(sidebar).toBeHidden();
  const search = page.getByRole("textbox", { name: "Rechercher" });
  await expect(search).toBeFocused();
  await search.fill("zzz-introuvable");
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  await open.click();
  await page.keyboard.press("Escape");
  await expect(sidebar).toBeHidden();
  await expect(search).toBeVisible();
  await search.focus();
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await expect(open).toBeFocused();
  await expect(message).toHaveValue("Brouillon à garder");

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

test("« Plus » ouvre le menu de toutes les pages et lui rend le focus ; l’en-tête ouvre la recherche et les préférences", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(message).toBeEnabled();
  const bar = page.getByRole("navigation", { name: "Onglets" });
  const more = bar.getByRole("button", { name: "Plus, toutes les pages" });
  const sidebar = page.locator(".sidebar");
  await expect(more).toHaveAttribute("aria-expanded", "false");

  await more.click();
  await expect(
    sidebar.getByRole("button", { name: "Fermer le menu" }),
  ).toBeFocused();
  for (const name of ["Conversation", "Projets", "Carnet", "Bots", "Routines"])
    await expect(
      sidebar.getByRole("button", { name, exact: true }),
    ).toBeVisible();
  await expect(
    sidebar.getByRole("button", { name: /^Préférences/ }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sidebar).toBeHidden();
  await expect(more).toBeFocused();
  await expect(more).toHaveAttribute("aria-expanded", "false");

  await more.click();
  await sidebar.getByRole("button", { name: "Projets", exact: true }).click();
  await expect(page.locator("main > header strong").first()).toHaveText(
    "Projets",
  );
  await expect(bar.locator("[aria-current]")).toHaveCount(0);

  const search = page
    .locator("main > header")
    .getByRole("button", { name: "Rechercher" });
  await search.click();
  await expect(sidebar).toBeHidden();
  await expect(
    page.getByRole("textbox", { name: "Rechercher" }),
  ).toBeFocused();
  await expect(bar.locator("[aria-current]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(search).toBeFocused();

  const dialog = page.getByRole("dialog", { name: "Préférences et connexion" });
  await page.getByRole("button", { name: "Ouvrir les préférences" }).click();
  await expect(dialog).toBeVisible();
  await page.getByRole("button", { name: "Fermer", exact: true }).click();
  await expect(dialog).toBeHidden();

  await page.setViewportSize({ width: 1280, height: 800 });
  await search.click();
  await expect(
    page.getByRole("textbox", { name: "Rechercher" }),
  ).toBeFocused();
  await expect(
    sidebar.getByRole("button", { name: "Recherche", exact: true }),
  ).toHaveAttribute("aria-current", "page");
});

test("les préférences restent fermables pendant le chargement et en cas d’échec", async ({
  page,
}) => {
  let fail!: () => void;
  const pending = new Promise<void>((resolve) => {
    fail = resolve;
  });
  await page.route("**/chunks/secondary-pages-*.js", async (route) => {
    await pending;
    await route.abort();
  });
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  const settings = page.getByRole("button", { name: "Ouvrir les préférences" });
  await settings.click();
  const close = page.getByRole("button", { name: "Fermer", exact: true });
  try {
    await expect(page.getByText("Chargement…", { exact: true })).toBeVisible();
    await expect(close).toBeVisible();
  } finally {
    fail();
  }
  await expect(
    page.getByText("Impossible de charger cette vue."),
  ).toBeVisible();
  await close.click();
  await expect(settings).toBeFocused();
});

test("ouvrir les préférences garde la hauteur disponible du fil", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  const thread = page.locator(".route-view");
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 740 });
    const height = await thread.evaluate((node) => node.clientHeight);
    await page.getByRole("button", { name: "Ouvrir les préférences" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(await thread.evaluate((node) => node.clientHeight)).toBe(height);
    await page.keyboard.press("Escape");
    await expect(thread).toBeVisible();
  }
});
