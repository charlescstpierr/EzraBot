import { test, expect, type Page } from "@playwright/test";
import { pdf, png } from "../server/test/fixtures/documents";

/** Les fils et leurs actions sont dans le menu « Options de la conversation » de l’en-tête. */
async function menu(page: Page) {
  const button = page.getByRole("button", {
    name: "Options de la conversation",
  });
  if ((await button.getAttribute("aria-expanded")) !== "true")
    await button.click();
}
const tab = (page: Page, name: string) =>
  page
    .getByRole("navigation", {
      name: "Fils de conversation",
      includeHidden: true,
    })
    .getByRole("button", { name, exact: true, includeHidden: true });
const input = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true });
const remove = (page: Page, name: string) =>
  page.getByRole("button", { name: `Retirer ${name}`, exact: true });
const note = (page: Page) => page.locator(".ez-attach-note");
const pendingNote = (page: Page) =>
  page
    .getByRole("status")
    .filter({ hasText: "Un envoi attend sa confirmation" });
const texts = (page: Page) =>
  page.getByLabel("Joindre des fichiers texte", { exact: true });
const rich = (page: Page) =>
  page.getByLabel("Joindre une image, un PDF ou un DOCX", { exact: true });
const TEXT = {
  name: "preferences.txt",
  mimeType: "text/plain",
  buffer: Buffer.from("Marche le matin."),
};
const IMAGE = {
  name: "carte.png",
  mimeType: "image/png",
  buffer: png({ color: 0x24 }),
};

async function newThread(page: Page, title: string) {
  await menu(page);
  await page.getByRole("button", { name: "+ Nouveau fil" }).click();
  await expect(tab(page, "Nouveau fil").last()).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await menu(page);
  await page.getByRole("button", { name: "Renommer", exact: true }).click();
  await page.getByRole("textbox", { name: "Nom du fil" }).fill(title);
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(tab(page, title)).toHaveAttribute("aria-pressed", "true");
}
async function open(page: Page, title: string) {
  await menu(page);
  await tab(page, title).click();
  await expect(tab(page, title)).toHaveAttribute("aria-pressed", "true");
}
/** Counts the messages the page sends: a draft found again never leaves by itself. */
function watchSends(page: Page) {
  const sent: unknown[] = [];
  page.on("request", (r) => {
    if (
      r.url().endsWith("/api/commands") &&
      /^message\./.test(r.postDataJSON()?.type ?? "")
    )
      sent.push(r.postDataJSON());
  });
  return sent;
}

test("chaque pièce jointe montre son type et son état réel, et se retire au clavier", async ({
  page,
}) => {
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/api/attachments", async (route) => {
    if (route.request().headers()["content-type"] === "application/pdf")
      await held;
    await route.continue();
  });
  await texts(page).setInputFiles(TEXT);
  await rich(page).setInputFiles([
    IMAGE,
    {
      name: "budget.pdf",
      mimeType: "application/pdf",
      buffer: pdf(["BT /F1 12 Tf 72 720 Td (Budget) Tj ET"]),
    },
  ]);
  const textChip = page
    .getByRole("list", { name: "Fichiers texte joints" })
    .getByRole("listitem");
  await expect(textChip).toContainText("preferences.txt");
  await expect(textChip).toContainText("Texte · 16 caractères");
  const staged = page
    .getByRole("list", { name: "Fichiers joints" })
    .getByRole("listitem");
  const pdfChip = staged.filter({ hasText: "budget.pdf" });
  await expect(pdfChip).toHaveAttribute("aria-busy", "true");
  await expect(pdfChip).toContainText("PDF ·");
  await expect(pdfChip).toContainText("dépôt en cours…");
  await expect(staged.filter({ hasText: "carte.png" })).toContainText(
    /PNG · \d+ o · temporaire/,
  );
  // A file still on its way can already be removed.
  await expect(remove(page, "budget.pdf")).toBeEnabled();
  release();
  await expect(pdfChip).toHaveAttribute("aria-busy", "false");
  await expect(pdfChip).toContainText(/PDF · \d+ o · 1 page · temporaire/);

  // Removing a file by keyboard keeps the focus in the files, then gives it back to the message.
  await remove(page, "carte.png").focus();
  await page.keyboard.press("Enter");
  await expect(remove(page, "carte.png")).toHaveCount(0);
  await expect(remove(page, "budget.pdf")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(remove(page, "budget.pdf")).toHaveCount(0);
  await expect(remove(page, "preferences.txt")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(remove(page, "preferences.txt")).toHaveCount(0);
  await expect(input(page)).toBeFocused();
});

test("après un rechargement, chaque fil retrouve son brouillon avec un rappel exact, sans rien envoyer", async ({
  page,
}) => {
  const mark = Date.now().toString(36);
  const first = `Reprise ${mark}`;
  const second = `Autre ${mark}`;
  const sent = watchSends(page);
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  // A draft typed and filed in this page shows no reminder.
  await newThread(page, second);
  await input(page).fill(`Brouillon du second fil ${mark}`);
  await newThread(page, first);
  await input(page).fill(`Brouillon du premier fil ${mark}`);
  await texts(page).setInputFiles(TEXT);
  await rich(page).setInputFiles(IMAGE);
  await expect(remove(page, "carte.png")).toBeVisible();
  await expect(
    page
      .getByRole("list", { name: "Fichiers joints" })
      .locator('[aria-busy="true"]'),
  ).toHaveCount(0);
  await expect(note(page)).toHaveCount(0);

  await page.reload();
  await expect(tab(page, first)).toHaveAttribute("aria-pressed", "true");
  await expect(input(page)).toHaveValue(`Brouillon du premier fil ${mark}`);
  await expect(note(page)).toHaveText(
    "Brouillon retrouvé sur cet appareil : le texte et 1 fichier texte. Seule la référence du fichier temporaire revient : joignez-le à nouveau s’il a expiré (24 h après son dépôt).",
  );
  await expect(note(page)).toHaveAttribute("role", "status");
  // The reminder stays with its own thread.
  await open(page, second);
  await expect(input(page)).toHaveValue(`Brouillon du second fil ${mark}`);
  await expect(note(page)).toHaveText(
    "Brouillon retrouvé sur cet appareil : le texte.",
  );
  await expect(remove(page, "carte.png")).toHaveCount(0);
  await page.getByRole("button", { name: "Masquer ce rappel" }).click();
  await expect(note(page)).toHaveCount(0);
  await expect(input(page)).toBeEnabled();
  // Back in a thread already shown in this page: no second reminder.
  await open(page, first);
  await expect(remove(page, "carte.png")).toBeVisible();
  await expect(note(page)).toHaveCount(0);

  // A removed file is gone from the next reminder.
  await remove(page, "carte.png").click();
  await page.reload();
  await expect(note(page)).toHaveText(
    "Brouillon retrouvé sur cet appareil : le texte et 1 fichier texte.",
  );
  // The first change of the draft ends the reminder.
  await input(page).press("End");
  await input(page).pressSequentially(" !");
  await expect(note(page)).toHaveCount(0);
  expect(sent).toHaveLength(0);
});

test("un envoi sans confirmation revient comme message en attente, distinct du rappel, sans nouvel envoi", async ({
  page,
}) => {
  const sent = watchSends(page);
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await newThread(page, `Incertain ${Date.now().toString(36)}`);
  await page.route("**/api/commands", (route) =>
    route.request().postDataJSON()?.type === "message.say"
      ? route.abort()
      : route.continue(),
  );
  await input(page).fill("Message sans réponse du serveur");
  await input(page).press("Enter");
  await expect(page.getByText("Un envoi attend sa confirmation")).toBeVisible();
  expect(sent).toHaveLength(1);

  await page.reload();
  await expect(input(page)).toHaveValue("Message sans réponse du serveur");
  await expect(note(page)).toHaveText(
    "Message retrouvé sur cet appareil : le texte.",
  );
  await expect(pendingNote(page)).toContainText(
    "Un envoi attend sa confirmation. « Réessayer » renvoie le message en attente tel quel.",
  );
  await expect(pendingNote(page)).not.toContainText("brouillon");
  await expect(
    page.getByRole("button", { name: "Envoyer le message" }),
  ).toHaveText("Réessayer");
  const retry = page.getByRole("button", { name: "Envoyer le message" });
  expect(await retry.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await page.waitForTimeout(300);
  expect(sent).toHaveLength(1);
});

test("un brouillon changé pendant un envoi incertain reste à part : Réessayer renvoie le message figé", async ({
  page,
}) => {
  const sent = watchSends(page);
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await newThread(page, `Figé ${Date.now().toString(36)}`);
  await page.route("**/api/commands", (route) =>
    route.request().postDataJSON()?.type === "message.say"
      ? route.abort()
      : route.continue(),
  );
  await input(page).fill("Texte A");
  await texts(page).setInputFiles({
    name: "A.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Contenu A"),
  });
  await expect(remove(page, "A.txt")).toBeVisible();
  await input(page).press("Enter");
  await expect(pendingNote(page)).toBeVisible();
  expect(sent).toHaveLength(1);

  // The draft changes while the send waits: A.txt out, text B and B.png in.
  await remove(page, "A.txt").click();
  const second = "Texte B ".repeat(12).trim();
  await input(page).fill(second);
  await rich(page).setInputFiles({ ...IMAGE, name: "B.png" });
  await expect(
    page
      .getByRole("list", { name: "Fichiers joints" })
      .locator('[aria-busy="true"]'),
  ).toHaveCount(0);
  await page.reload();
  await expect(input(page)).toHaveValue(second);

  await page.setViewportSize({ width: 320, height: 568 });
  // The reminder speaks of the draft, the pending note of the frozen message.
  await expect(note(page)).toHaveText(
    "Brouillon retrouvé sur cet appareil : le texte. Seule la référence du fichier temporaire revient : joignez-le à nouveau s’il a expiré (24 h après son dépôt).",
  );
  await expect(pendingNote(page)).toContainText(
    "« Réessayer » renvoie le message en attente, pas votre brouillon, qui reste ici.",
  );
  const chip = page
    .getByRole("list", { name: "Fichiers joints" })
    .getByRole("listitem")
    .filter({ hasText: "B.png" });
  await expect(chip).not.toContainText("lié à l’envoi en attente");
  await expect(remove(page, "B.png")).toBeEnabled();
  await pendingNote(page).getByText("Voir le message en attente").click();
  await expect(pendingNote(page).getByRole("blockquote")).toHaveText("Texte A");
  await expect(
    pendingNote(page).getByRole("list", {
      name: "Pièces du message en attente",
    }),
  ).toHaveText("A.txt · texte");
  await page.waitForTimeout(300);
  expect(sent).toHaveLength(1);

  await expect(input(page)).toBeInViewport({ ratio: 1 });
  const retry = page.getByRole("button", { name: "Envoyer le message" });
  await expect(retry).toBeInViewport({ ratio: 1 });
  expect(
    await retry.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return el.contains(
        document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
      );
    }),
  ).toBe(true);

  // Retry sends A with A.txt; draft B and B.png stay.
  await page.unroute("**/api/commands");
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(pendingNote(page)).toHaveCount(0);
  const retried = sent.at(-1) as {
    text: string;
    attachments: { name: string }[];
    files?: string[];
  };
  expect(retried.text).toBe("Texte A");
  expect(retried.attachments.map((a) => a.name)).toEqual(["A.txt"]);
  expect(retried.files ?? []).toEqual([]);
  await expect(input(page)).toHaveValue(second);
  await expect(remove(page, "B.png")).toBeEnabled();
});

test("seules les pièces citées par l’envoi en attente y sont liées, chacune nommée", async ({
  page,
}) => {
  const sent = watchSends(page);
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await newThread(page, `Liées ${Date.now().toString(36)}`);
  await page.route("**/api/commands", (route) =>
    route.request().postDataJSON()?.type === "message.say"
      ? route.abort()
      : route.continue(),
  );
  const files = page.getByRole("list", { name: "Fichiers joints" });
  await input(page).fill("Texte A");
  await rich(page).setInputFiles({ ...IMAGE, name: "A.png" });
  await expect(files.locator('[aria-busy="true"]')).toHaveCount(0);
  await input(page).press("Enter");
  await expect(pendingNote(page)).toBeVisible();
  await rich(page).setInputFiles({ ...IMAGE, name: "B.png" });
  await expect(files.locator('[aria-busy="true"]')).toHaveCount(0);
  await page.reload();

  await expect(note(page)).toHaveText(
    "Brouillon retrouvé sur cet appareil : le texte. Seule la référence des 2 fichiers temporaires revient : joignez-les à nouveau s’ils ont expiré (24 h après leur dépôt).",
  );
  const chip = (name: string) =>
    files.getByRole("listitem").filter({ hasText: name });
  await expect(chip("A.png")).toContainText("lié à l’envoi en attente");
  await expect(remove(page, "A.png")).toBeDisabled();
  await expect(chip("B.png")).not.toContainText("lié à l’envoi en attente");
  await expect(remove(page, "B.png")).toBeEnabled();
  await pendingNote(page).getByText("Voir le message en attente").click();
  await expect(
    pendingNote(page).getByRole("list", {
      name: "Pièces du message en attente",
    }),
  ).toHaveText("A.png · temporaire");
  // A is locked. Removing B should focus C, even when D is also available.
  await rich(page).setInputFiles([
    { ...IMAGE, name: "C.png" },
    { ...IMAGE, name: "D.png" },
  ]);
  await expect(remove(page, "D.png")).toBeVisible();
  await expect(files.locator('[aria-busy="true"]')).toHaveCount(0);
  await remove(page, "B.png").press("Enter");
  await expect(remove(page, "C.png")).toBeFocused();
  await page.waitForTimeout(300);
  expect(sent).toHaveLength(1);
});

test("un stockage plein est signalé et aucun brouillon n’est annoncé comme retrouvé", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (this === window.localStorage && key.startsWith("mino.draft"))
        throw new DOMException("plein", "QuotaExceededError");
      return set.call(this, key, value);
    };
  });
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await input(page).fill("Brouillon que le stockage refuse");
  await input(page).blur();
  await expect(
    page.getByText(
      "Le stockage local est indisponible ou plein : ce brouillon reste dans cette page seulement. Gardez cette page ouverte pour ne pas le perdre.",
    ),
  ).toBeVisible();
  await page.reload();
  await expect(input(page)).toBeEnabled();
  await expect(input(page)).toHaveValue("");
  await expect(note(page)).toHaveCount(0);
});

test("la coupure puis le retour du réseau gardent le texte sans envoyer", async ({
  page,
  context,
}) => {
  const sent = watchSends(page);
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto("/");
  await input(page).fill("On part samedi");
  await context.setOffline(true);
  await expect(
    page.getByText("Hors ligne. Votre texte reste dans cette page."),
  ).toBeVisible();
  await input(page).fill("On part samedi matin");
  await context.setOffline(false);
  await expect(
    page.getByText("Réseau rétabli. Votre texte est toujours là."),
  ).toBeVisible();
  await expect(input(page)).toHaveValue("On part samedi matin");
  await input(page).press("End");
  await input(page).press("!");
  await expect(page.getByText(/Réseau rétabli/)).toHaveCount(0);
  expect(sent).toHaveLength(0);
});

test("sur téléphone le brouillon reste modifiable pendant la coupure et au retour au fil", async ({
  page,
  context,
}) => {
  const sent = watchSends(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/");
  await input(page).fill("Depuis le train");
  await context.setOffline(true);
  const resume = page.getByRole("button", { name: "Reprendre mon message" });
  await expect(resume).toBeVisible();
  await resume.press("Enter");
  const heading = page.getByRole("heading", { name: "Reprendre mon message" });
  await expect(heading).toBeInViewport();
  await expect(input(page)).toBeFocused();
  await input(page).fill("Depuis le train de Québec");
  await context.setOffline(false);
  await expect(page.getByText(/Réseau rétabli/)).toBeVisible();
  await context.setOffline(true);
  await expect(page.getByText(/Hors ligne/)).toBeVisible();
  await expect(heading).toBeInViewport();
  const back = page.getByRole("button", { name: "Revenir au fil" });
  await expect(back).toBeInViewport();
  await back.click();
  await expect(heading).toHaveCount(0);
  await expect(input(page)).toBeFocused();
  await expect(input(page)).toHaveValue("Depuis le train de Québec");
  expect(sent).toHaveLength(0);
});

test("l’alerte de connexion reste en français jusqu’à la réponse du PC", async ({
  page,
}) => {
  await page.goto("/");
  await input(page).fill("Brouillon local");
  await page.route("**/api/view*", (route) => route.abort("failed"));
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  const alert = page
    .getByRole("alert")
    .filter({ hasText: "Connexion au PC interrompue." });
  await expect(alert).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(alert).toBeVisible();
  await page.unroute("**/api/view*");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(alert).toHaveCount(0);
  await expect(input(page)).toHaveValue("Brouillon local");
});

test.describe("Reprendre mon message", () => {
  test.use({ hasTouch: true });
  for (const width of [320, 390, 1280]) {
    test(`inviter un Bot au toucher à ${width} px`, async ({
      page,
      context,
    }) => {
      const sent = watchSends(page);
      await page.setViewportSize({ width, height: width === 320 ? 568 : 800 });
      await page.goto("/");
      await input(page).fill("Bonjour ");
      await context.setOffline(true);
      const touch = (name: string) =>
        page.getByRole("button", { name, exact: true }).tap();
      await touch("Reprendre mon message");
      await touch("Ajouter");
      await touch("Inviter un Bot");
      const bot = page
        .locator(".bot-fan")
        .getByRole("button", { name: "Nova", exact: true });
      await expect(bot).toBeInViewport();
      await bot.tap();
      await expect(input(page)).toHaveValue(/@Nova/);
      expect(sent).toHaveLength(0);
    });
  }
});
