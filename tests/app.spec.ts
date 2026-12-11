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
  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  // Une conversation vide n’affiche rien : seulement le Bot en haut et la barre d’écriture.
  await expect(page.locator(".bot-title .mascot")).toBeVisible();
  await expect(page.locator(".ez-chat-scroll")).toHaveText("");
  await expect(message).toHaveAttribute("placeholder", "Demander à Mino…");
  await message.fill("Peux-tu m’aider à structurer mes idées ?");
  await page.reload();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue("Peux-tu m’aider à structurer mes idées ?");
  await page.getByRole("button", { name: "Projets", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Tout commence par un dossier." }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Ajouter un dossier" })
    .first()
    .click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Fermer", exact: true }).click();
  expect(errors).toEqual([]);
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
  const preview = page.locator('.mascot[data-mascot-state="idle"]');
  await expect(preview).toHaveCount(1);
  await expect(page.locator("canvas")).toHaveCount(0);
  // Out of sight it rests; in sight it moves.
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
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(preview).toHaveCount(0);
  await expect(
    page.locator('.mascot[data-mascot-state="static"]').first(),
  ).toHaveCSS("animation-name", "none");
});
test("the idle mascot rests while the window has no focus, and moves again with it", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page.getByRole("button", { name: "Nouveau Bot", exact: true }).click();
  const preview = page.locator('.mascot[data-mascot-state="idle"]');
  // A moving element is never stable: Playwright's own scroll would wait for it forever.
  await preview.evaluate((el) => el.scrollIntoView({ block: "center" }));
  // A page that starts without focus still moves: only a blur after mount pauses it.
  await expect(preview).not.toHaveAttribute("data-paused");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(preview).toHaveAttribute("data-paused", "");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(preview).not.toHaveAttribute("data-paused");
});
test("a failed or uncertain send preserves the text and retry identity", async ({
  page,
}) => {
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  await input.fill("Message pour vérifier la reprise");
  const ids: string[] = [];
  await page.route("**/api/commands", async (route) => {
    ids.push(route.request().postDataJSON().requestId);
    await route.abort();
  });
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await input.fill("Un nouveau brouillon à garder");
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect.poll(() => ids.length).toBe(2);
  expect(ids[0]).toBe(ids[1]);
  await expect(input).toHaveValue("Un nouveau brouillon à garder");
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
