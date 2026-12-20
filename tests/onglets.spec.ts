import { test, expect } from "@playwright/test";

const TABS = ["Fil", "À votre tour", "Missions", "Carnet", "Résultats"];

test("la pilule d’onglets n’existe que sur téléphone, ouvre chaque page à la souris et au clavier, et s’efface sur un écran bas", async ({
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
  // The pill floats under the composer, inside the screen's side margins.
  const composer = await page.locator(".ez-chat-composer").boundingBox();
  const tabs = await bar.boundingBox();
  expect(tabs!.y).toBeGreaterThan(composer!.y + composer!.height);
  expect(tabs!.y + tabs!.height).toBeLessThanOrEqual(844);
  expect(tabs!.x).toBeGreaterThanOrEqual(16);
  expect(tabs!.x + tabs!.width).toBeLessThanOrEqual(390 - 16);
  await expect(bar.getByRole("button", { name: "Fil" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  for (const [name, title] of [
    ["À votre tour", "À votre tour"],
    ["Missions", "Missions"],
    ["Carnet", "Carnet"],
    ["Résultats", "Tous mes résultats"],
  ]) {
    await bar.getByRole("button", { name }).click();
    await expect(page.locator("main > header strong").first()).toHaveText(title);
    await expect(bar.getByRole("button", { name })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(bar.locator("[aria-current]")).toHaveCount(1);
  }
  await bar.getByRole("button", { name: "Fil" }).click();
  await expect(message).toBeVisible();

  // The tabs work from the keyboard.
  await bar.getByRole("button", { name: "Fil" }).focus();
  await page.keyboard.press("Tab");
  await expect(bar.getByRole("button", { name: /^À votre tour/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("main > header strong").first()).toHaveText("À votre tour");
  await bar.getByRole("button", { name: "Fil" }).click();
  await expect(message).toBeVisible();

  // The open menu pushes the screen aside: its tabs go with it, out of reach.
  await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await expect(page.locator("main")).toHaveAttribute("inert", "");
  await page.locator(".sidebar").getByRole("button", { name: "Fermer le menu" }).click();
  await expect(page.locator("main")).not.toHaveAttribute("inert", "");
  await expect(bar).toBeVisible();
  // The smallest Electron window (desktop/src/window.ts: minHeight 520) keeps its tabs; a lower screen drops them.
  await page.setViewportSize({ width: 600, height: 520 });
  await expect(bar).toBeVisible();
  await page.setViewportSize({ width: 320, height: 480 });
  await expect(bar).toBeHidden();
});

test("sur téléphone, chaque onglet est une icône nommée d’au moins 44 px, et la pastille ne déplace aucune icône", async ({
  page,
}) => {
  await page.goto("/");
  const bar = page.getByRole("navigation", { name: "Onglets" });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(bar).toBeVisible();
    const tabs = await bar.getByRole("button").evaluateAll((buttons) =>
      buttons.map((button) => {
        const box = button.getBoundingClientRect();
        const icon = button.querySelector("svg")!.getBoundingClientRect();
        return {
          name: button.getAttribute("aria-label")!,
          title: button.getAttribute("title")!,
          width: box.width,
          height: box.height,
          top: Math.round(icon.top),
          right: box.right,
        };
      }),
    );
    expect(tabs.map((t) => t.title)).toEqual(TABS);
    for (const tab of tabs) {
      // The tooltip is the start of the name read aloud.
      expect(tab.name.startsWith(tab.title)).toBe(true);
      expect(tab.width).toBeGreaterThanOrEqual(44);
      expect(tab.height).toBeGreaterThanOrEqual(44);
      expect(tab.top).toBe(tabs[0]!.top);
      expect(tab.right).toBeLessThanOrEqual(width);
    }
  }
  // A dot that comes or goes leaves the icon of its tab in place.
  const inbox = bar.getByRole("button", { name: /^À votre tour/ });
  const place = () =>
    inbox.locator("svg").evaluate((el) => {
      const box = el.getBoundingClientRect();
      return [box.left, box.top, box.width];
    });
  const before = await place();
  await inbox.evaluate((button) => {
    button.querySelector(".tab-dot")?.remove();
    const dot = document.createElement("span");
    dot.className = "tab-dot";
    button.append(dot);
  });
  expect(await place()).toEqual(before);
  await inbox.evaluate((button) => button.querySelector(".tab-dot")?.remove());
  expect(await place()).toEqual(before);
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

  await expect(open).toHaveAttribute("aria-expanded", "false");
  await open.click();
  // Open, the pushed screen and its ☰ leave the accessibility tree.
  await expect(page.locator("main > header .menu")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("main")).toHaveAttribute("aria-hidden", "true");
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(sidebar.locator(":focus")).toHaveCount(1);
  // The conversation under the menu cannot take the focus.
  const hiddenMessage = page.locator('textarea[aria-label="Message"]');
  await hiddenMessage.focus();
  await expect(hiddenMessage).not.toBeFocused();

  await page.keyboard.press("Escape");
  await expect(sidebar).toBeHidden();
  await expect(open).toBeFocused();
  await expect(open).toHaveAttribute("aria-expanded", "false");
  await expect(message).toHaveValue("Brouillon à garder");

  // The keyboard alone opens it too.
  await open.focus();
  await page.keyboard.press("Enter");
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();

  await open.click();
  await sidebar.getByRole("button", { name: "Rechercher", exact: true }).click();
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
  const bar = page.getByRole("navigation", { name: "Onglets" });
  await expect(bar.getByRole("button", { name: "Carnet" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await bar.getByRole("button", { name: "Fil" }).click();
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

test("le menu s’ouvre au bouton rond et range le Bot actif, les Bots, les pages et le pied ; l’en-tête ouvre la recherche et les préférences", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(message).toBeEnabled();
  const bar = page.getByRole("navigation", { name: "Onglets" });
  const open = page.getByRole("button", { name: "Ouvrir le menu" });
  const sidebar = page.locator(".sidebar");

  // Other specs share this server: the active Bot is the one the mascot at the top of the thread shows.
  const active = (await page.locator(".ez-chat-head-bot").getAttribute("title"))!;
  await open.click();
  await expect(sidebar.getByRole("button", { name: "Fermer le menu" })).toBeFocused();
  await expect(sidebar.locator(".menu-bot")).toHaveText(active);
  await expect(
    sidebar.locator(".bot-row").getByRole("button", { name: active, exact: true }),
  ).toHaveAttribute("aria-current", "true");
  await expect(
    sidebar.getByRole("navigation", { name: "Pages" }).getByRole("button"),
  ).toHaveText(
    // « À votre tour » may carry its count.
    [...TABS, "Projets", "Routines"].map((name) => new RegExp(`^${name}\\d*$`)),
  );
  await expect(sidebar.getByRole("button", { name: "Bots", exact: true })).toBeVisible();
  const foot = sidebar.locator(".menu-foot");
  for (const name of ["Rechercher", "Créer un fil"])
    await expect(foot.getByRole("button", { name, exact: true })).toBeVisible();
  await expect(sidebar.getByRole("button", { name: /^Préférences/ })).toBeVisible();
  for (const gone of ["Gouvernance", "Plus"])
    await expect(sidebar.getByRole("button", { name: gone, exact: true })).toHaveCount(0);
  // The screen slides right: it stays in view beside the menu, and nothing widens the page.
  await expect
    .poll(async () => (await page.locator("main").boundingBox())!.x)
    .toBeGreaterThan(390 * 0.7);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  ).toBe(true);
  await page.keyboard.press("Escape");
  await expect(sidebar).toBeHidden();
  await expect(open).toBeFocused();

  await open.click();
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
    sidebar.getByRole("button", { name: "Rechercher", exact: true }),
  ).toHaveAttribute("aria-current", "page");
});

test("le menu change de Bot, crée un fil et revient au fil principal", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeEnabled();
  const sidebar = page.locator(".sidebar");
  const row = sidebar.locator(".bot-row");
  const title = page.locator(".ez-chat-head-bot");

  await row.getByRole("button", { name: "Nova" }).click();
  await expect(title).toContainText("Nova");
  await expect(title.locator(".mascot")).toBeVisible();
  await expect(sidebar.locator(".menu-bot")).toContainText("Nova");
  await expect(row.getByRole("button", { name: "Nova" })).toHaveAttribute("aria-current", "true");
  await expect(row.locator("[aria-current]")).toHaveCount(1);

  // « Fil » keeps the Bot chosen in the menu.
  await sidebar.getByRole("button", { name: "Carnet", exact: true }).click();
  await sidebar.getByRole("button", { name: "Fil", exact: true }).click();
  await expect(title).toContainText("Nova");

  // Other specs share this server: Nova may already have side threads, listed after « Fil principal ».
  const threads = sidebar.getByRole("group", { name: "Fils secondaires" });
  const before = await threads.getByRole("button").count();
  await sidebar.getByRole("button", { name: "Créer un fil", exact: true }).click();
  await expect(threads.getByRole("button")).toHaveCount(before ? before + 1 : 2);
  const created = threads.getByRole("button").last();
  await expect(created).toHaveAttribute("aria-current", "page");
  await expect(threads.locator("[aria-current]")).toHaveCount(1);
  // The chat shows the new thread: its own thread picker marks it.
  await expect(created).toHaveText("Nouveau fil");
  await expect(page.locator('.ez-thread-tab[aria-pressed="true"]')).toHaveText("Nouveau fil");
  await threads.getByRole("button", { name: "Fil principal" }).click();
  await expect(threads.getByRole("button", { name: "Fil principal" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(title).toContainText("Nova");
  await expect(page.locator('.ez-thread-tab[aria-pressed="true"]')).not.toHaveText("Nouveau fil");

  // A thread chosen in the chat's own picker moves the menu's mark too.
  await page.getByRole("button", { name: "Options de la conversation" }).click();
  await page
    .getByRole("navigation", { name: "Fils de conversation" })
    .getByRole("button", { name: "Nouveau fil", exact: true })
    .last()
    .click();
  await expect(page.locator('.ez-thread-tab[aria-pressed="true"]')).toHaveText("Nouveau fil");
  await expect(created).toHaveAttribute("aria-current", "page");
  await expect(threads.locator("[aria-current]")).toHaveCount(1);

  // « Fil » in the search leads to the same Bot as « Fil » in the menu.
  await sidebar.getByRole("button", { name: "Carnet", exact: true }).click();
  await sidebar.getByRole("button", { name: "Rechercher", exact: true }).click();
  await page.locator(".ez-search-results > button").filter({ hasText: /^Fil$/ }).click();
  await expect(title).toContainText("Nova");

  await row.getByRole("button", { name: "Mino" }).click();
  await expect(title).toContainText("Mino");
  await expect(sidebar.locator(".menu-bot")).toContainText("Mino");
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
