import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS } from "../server/src/protocol";
import { png } from "../server/test/fixtures/documents";
import { FOLDER_LIMITS, pickFolder } from "../src/chat/files";

/** Les fils et leurs actions sont dans le menu « Options de la conversation » de l’en-tête. */
async function menu(page: Page) {
  const button = page.getByRole("button", {
    name: "Options de la conversation",
  });
  if ((await button.getAttribute("aria-expanded")) !== "true")
    await button.click();
}

test("un envoi accepté acquitte les espaces du brouillon, et un nom dans du code ne crée pas d’invitation", async ({
  page,
}) => {
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  const said = () =>
    page.waitForResponse(
      (r) =>
        r.url().endsWith("/api/commands") &&
        r.request().postDataJSON().type === "message.say",
    );
  await input.fill("  Bonjour avec des espaces  ");
  let response = said();
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  expect((await response).ok()).toBeTruthy();
  await expect(input).toHaveValue("");

  await input.fill("Explique ce code :\n```ts\n@Nova\n```");
  response = said();
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  const submitted = (await response).request().postDataJSON();
  expect(submitted.mentions ?? []).toEqual([]);
});

test("la zone d’écriture grandit avec le texte, plafonne, puis reprend sa taille", async ({
  page,
}) => {
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  const height = () => input.evaluate((el) => el.getBoundingClientRect().height);
  await input.click();
  await page.keyboard.type("Une ligne");
  const one = await height();
  for (const line of ["deux", "trois", "quatre"]) {
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type(line);
  }
  const four = await height();
  expect(four).toBeGreaterThan(one);
  // A long line typed at the end wraps: the box follows it up to its ceiling.
  await page.keyboard.type(" mot".repeat(200));
  await expect.poll(height).toBe(160);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Court");
  await expect.poll(height).toBe(one);
});

test("la reprise après rechargement conserve la commande inconnue entière", async ({
  page,
}) => {
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  const commands: unknown[] = [];
  await page.route("**/api/commands", async (route) => {
    commands.push(route.request().postDataJSON());
    await route.abort();
  });
  await input.fill("  Message à reprendre  ");
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await input.fill("Brouillon plus récent");
  await page.reload();
  await expect(input).toHaveValue("Brouillon plus récent");
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect.poll(() => commands.length).toBe(2);
  expect(commands[1]).toEqual(commands[0]);
  await expect(input).toHaveValue("Brouillon plus récent");
});

test("une pièce textuelle est jointe puis retirée et un binaire est refusé", async ({
  page,
}) => {
  await page.goto("/");
  const files = page.getByLabel("Joindre des fichiers texte", { exact: true });
  await files.setInputFiles({
    name: "notes.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Notes\nTexte local"),
  });
  await expect(
    page.getByRole("button", { name: "Retirer notes.md" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Retirer notes.md" }).click();
  await expect(
    page.getByRole("button", { name: "Retirer notes.md" }),
  ).toHaveCount(0);
  await files.setInputFiles({
    name: "image.png",
    mimeType: "image/png",
    buffer: Buffer.from([0, 1, 2]),
  });
  await expect(page.getByRole("alert")).toContainText("fichier texte");
});

test("une invitation choisie au curseur garde son ID après insertion de texte", async ({
  page,
}) => {
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  await input.fill("  Bonjour @No");
  await input.press("End");
  await page
    .locator(".ez-chat-fan")
    .getByRole("button", { name: "Nova", exact: true })
    .click();
  await input.press("Home");
  await input.press("Control+Home");
  await input.pressSequentially("Préfixe ");
  const request = page.waitForRequest(
    (r) =>
      r.url().endsWith("/api/commands") &&
      r.postDataJSON().type === "message.say",
  );
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  const command = (await request).postDataJSON();
  expect(command.mentions).toHaveLength(1);
  expect(command.mentions[0].botId).toBe("nova");
  expect(
    command.text.slice(command.mentions[0].start, command.mentions[0].end),
  ).toBe("@Nova");
});

const entry = (path: string, bytes = 10, type = "") => ({
  name: path.split("/").pop() ?? path,
  size: bytes,
  type,
  webkitRelativePath: path,
});

test("un dossier garde ses fichiers lisibles sous leur chemin relatif, sans fichiers cachés ni node_modules, et un dossier hors limites est refusé en entier", () => {
  const folder = pickFolder(
    [
      entry("projet/notes.md", 10, "text/markdown"),
      entry("projet/images/photo.png", 20, "image/png"),
      entry("projet/.git/config"),
      entry("projet/src/.env"),
      entry("projet/node_modules/lib/index.js", 10, "text/javascript"),
      entry("projet/programme.exe", 10, "application/x-msdownload"),
    ],
    8,
    1000,
  );
  expect(folder).toEqual({
    ok: true,
    files: [
      { file: expect.anything(), name: "projet/notes.md" },
      { file: expect.anything(), name: "projet/images/photo.png" },
    ],
    skipped: 4,
  });
  // A folder too large, too deep, too heavy or too long is refused whole.
  const many = Array.from({ length: FOLDER_LIMITS.entries + 1 }, (_, i) =>
    entry(`projet/n${i}.md`),
  );
  expect(pickFolder(many, 8, 1e9)).toEqual({
    ok: false,
    message: expect.stringContaining(
      `${FOLDER_LIMITS.entries} fichiers au plus`,
    ),
  });
  const hidden = [
    ...Array.from({ length: 500 }, (_, i) => entry(`projet/.git/o${i}`)),
    entry("projet/notes.md"),
  ];
  expect(pickFolder(hidden, 8, 1e9)).toMatchObject({ ok: true, skipped: 500 });
  expect(pickFolder([entry("projet/a/b/c/d/notes.md")], 8, 1e9)).toMatchObject({
    ok: true,
  });
  expect(pickFolder([entry("projet/a/b/c/d/e/notes.md")], 8, 1e9)).toEqual({
    ok: false,
    message: expect.stringContaining("niveaux sous le dossier choisi"),
  });
  expect(
    pickFolder(
      [entry(`projet/${"n".repeat(LIMITS.attachmentNameChars)}.md`)],
      8,
      1e9,
    ),
  ).toEqual({ ok: false, message: expect.stringContaining("trop long") });
  const three = [
    entry("projet/a.md"),
    entry("projet/b.md"),
    entry("projet/c.md"),
  ];
  expect(pickFolder(three, 3, 30)).toMatchObject({ ok: true });
  expect(pickFolder(three, 2, 30)).toEqual({
    ok: false,
    message: expect.stringContaining("Il reste 2 places"),
  });
  expect(pickFolder(three, 3, 29)).toEqual({
    ok: false,
    message: expect.stringContaining("Ce dossier pèse"),
  });
  expect(pickFolder([entry("projet/.git/config")], 8, 1e9)).toEqual({
    ok: false,
    message: expect.stringContaining("aucun fichier"),
  });
  expect(pickFolder([entry("projet/no\x7fte.md")], 8, 1e9)).toEqual({
    ok: false,
    message: expect.stringContaining("invalide"),
  });
  const huge = Array.from({ length: FOLDER_LIMITS.raw + 1 }, (_, i) =>
    entry(`projet/node_modules/o${i}.js`),
  );
  expect(pickFolder([...huge, entry("projet/notes.md")], 8, 1e9)).toEqual({
    ok: false,
    message: expect.stringContaining(`${FOLDER_LIMITS.raw} éléments au plus`),
  });
});

test("un dossier choisi joint ses fichiers lisibles et un binaire retiré libère sa place avant l’envoi", async ({
  page,
}) => {
  const root = mkdtempSync(join(tmpdir(), "ezrabot-dossier-"));
  try {
    const folder = join(root, "projet");
    for (const dir of ["images", ".git", "node_modules/lib"])
      mkdirSync(join(folder, dir), { recursive: true });
    writeFileSync(join(folder, "notes.md"), "# Notes du dossier");
    writeFileSync(join(folder, "images/photo.png"), png());
    writeFileSync(join(folder, ".git/config"), "[core]");
    writeFileSync(join(folder, "node_modules/lib/index.js"), "export {}");

    await page.goto("/");
    const input = page.getByRole("textbox", { name: "Message", exact: true });
    await expect(input).toBeEnabled();
    await page
      .getByLabel("Joindre une image, un PDF ou un DOCX", { exact: true })
      .setInputFiles({
        name: "seule.png",
        mimeType: "image/png",
        buffer: png(),
      });
    const staged = page.getByRole("list", { name: "Fichiers joints" });
    await expect(staged.getByRole("listitem")).toHaveAttribute(
      "aria-busy",
      "false",
    );
    const discarded = page.waitForResponse(
      (r) =>
        r.request().method() === "DELETE" &&
        /\/api\/attachments\/[A-Za-z0-9_-]+$/.test(r.url()),
    );
    await page.getByRole("button", { name: "Retirer seule.png" }).click();
    const response = await discarded;
    expect(response.status()).toBe(200);
    await expect(staged).toHaveCount(0);

    await page
      .getByLabel("Joindre un dossier", { exact: true })
      .setInputFiles(folder);
    await expect(
      page.getByRole("button", { name: "Retirer projet/notes.md" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Retirer projet/images/photo.png" }),
    ).toBeVisible();
    await expect(staged.getByRole("listitem")).toHaveAttribute(
      "aria-busy",
      "false",
    );
    await expect(
      page.getByRole("button", { name: /^Retirer .*(config|index\.js)$/ }),
    ).toHaveCount(0);

    const request = page.waitForRequest(
      (r) =>
        r.url().endsWith("/api/commands") &&
        r.postDataJSON()?.type === "message.say",
    );
    await input.fill("Voici le dossier");
    await page.getByRole("button", { name: "Envoyer le message" }).click();
    const command = (await request).postDataJSON();
    expect(command.attachments).toEqual([
      { name: "projet/notes.md", text: "# Notes du dossier" },
    ]);
    expect(command.files).toHaveLength(1);
    await expect(staged).toHaveCount(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("supprimer un Bot efface le brouillon de son second fil, le fil choisi et ses fichiers en attente", async ({
  page,
}) => {
  const name = "Fil synthétique";
  const draft = "Brouillon privé du second fil à effacer";
  await page.goto("/");
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page
    .getByRole("button", { name: "Nouveau Bot", exact: true })
    .click();
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page.getByLabel("Son rôle", { exact: true }).fill("Données de recette");
  await page
    .getByRole("button", { name: "Créer le Bot", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Ouvrir son fil", exact: true })
    .click();
  await menu(page);
  await page.getByRole("button", { name: "+ Nouveau fil" }).click();
  await expect(
    page
      .getByRole("navigation", {
        name: "Fils de conversation",
        includeHidden: true,
      })
      .getByRole("button", {
        name: "Nouveau fil",
        exact: true,
        includeHidden: true,
      }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("textbox", { name: "Message", exact: true }).fill(draft);
  await page
    .getByLabel("Joindre une image, un PDF ou un DOCX", { exact: true })
    .setInputFiles({
      name: "privee.png",
      mimeType: "image/png",
      buffer: png(),
    });
  await expect(
    page.getByRole("list", { name: "Fichiers joints" }).getByRole("listitem"),
  ).toHaveAttribute("aria-busy", "false");
  const stored = () =>
    page.evaluate(() =>
      Object.entries(localStorage).map(([k, v]) => `${k}=${v}`),
    );
  await expect.poll(async () => (await stored()).join("\n")).toContain(draft);
  const threadKey = (await stored())
    .map((entry) => entry.slice(0, entry.indexOf("=")))
    .find((key) => key.endsWith(":thread"));
  expect(threadKey).toBeTruthy();

  const discarded = page.waitForRequest(
    (r) =>
      r.method() === "DELETE" &&
      /\/api\/attachments\/[A-Za-z0-9_-]+$/.test(r.url()),
  );
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page
    .getByRole("list", { name: "Bots", exact: true })
    .getByRole("button", { name, exact: true })
    .click();
  await page
    .getByRole("button", { name: "Examiner la suppression", exact: true })
    .click();
  await page
    .getByLabel(`Recopier le nom « ${name} »`, { exact: true })
    .fill(name);
  await page
    .getByRole("button", {
      name: `Supprimer définitivement ${name}`,
      exact: true,
    })
    .click();
  await discarded;
  await expect(
    page
      .getByRole("list", { name: "Bots", exact: true })
      .getByRole("button", { name, exact: true }),
  ).toHaveCount(0);
  const left = (await stored()).join("\n");
  expect(left).not.toContain(draft);
  expect(left).not.toContain(`${threadKey}=`);
  expect(left).not.toContain("privee.png");
});

const uploaded = (r: { request(): { method(): string }; url(): string }) =>
  r.request().method() === "POST" && r.url().endsWith("/api/attachments");
const discardOf = (id: string) => (r: { method(): string; url(): string }) =>
  r.method() === "DELETE" && r.url().endsWith(`/api/attachments/${id}`);
const download = (page: import("@playwright/test").Page, id: string) =>
  page.evaluate(
    async (id) => (await fetch(`/api/attachments/${id}/download`)).status,
    id,
  );

test("un dossier dont un binaire est refusé par le serveur n’est pas joint du tout et libère les fichiers déjà reçus", async ({
  page,
}) => {
  const root = mkdtempSync(join(tmpdir(), "ezrabot-dossier-"));
  try {
    const folder = join(root, "projet");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "notes.md"), "# Notes du dossier");
    writeFileSync(join(folder, "a.png"), png());
    writeFileSync(join(folder, "b.png"), png());

    let posts = 0;
    let id = "";
    await page.route("**/api/attachments", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      posts += 1;
      if (posts === 1) {
        const response = await route.fetch();
        id = (await response.json()).file.id;
        return route.fulfill({ response });
      }
      await route.fulfill({
        status: 413,
        contentType: "application/json",
        body: JSON.stringify({
          ok: false,
          message: "Trop de fichiers en attente.",
        }),
      });
    });
    await page.goto("/");
    const input = page.getByRole("textbox", { name: "Message", exact: true });
    await expect(input).toBeEnabled();
    await input.fill("Brouillon gardé");
    const discarded = page.waitForRequest(
      (r) =>
        /\/api\/attachments\/[A-Za-z0-9_-]+$/.test(r.url()) &&
        r.method() === "DELETE",
    );
    await page
      .getByLabel("Joindre un dossier", { exact: true })
      .setInputFiles(folder);
    expect((await discarded).url()).toContain(`/api/attachments/${id}`);

    await expect(
      page.getByText(/Dossier non joint\. .*Trop de fichiers en attente\./),
    ).toBeVisible();
    await expect(
      page.getByRole("list", { name: "Fichiers joints" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /^Retirer projet\// }),
    ).toHaveCount(0);
    await expect(input).toHaveValue("Brouillon gardé");
    expect(posts).toBe(2);
    await expect.poll(() => download(page, id)).toBe(404);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("supprimer un Bot retire du serveur un fichier en attente gardé en mémoire quand localStorage est plein", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key.includes(":files:"))
        throw new DOMException("Plein", "QuotaExceededError");
      return setItem.call(this, key, value);
    };
  });
  const name = "Fil mémoire seule";
  await page.goto("/");
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page
    .getByRole("button", { name: "Nouveau Bot", exact: true })
    .click();
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page.getByLabel("Son rôle", { exact: true }).fill("Données de recette");
  await page
    .getByRole("button", { name: "Créer le Bot", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Ouvrir son fil", exact: true })
    .click();
  const received = page.waitForResponse((r) => uploaded(r) && r.ok());
  await page
    .getByLabel("Joindre une image, un PDF ou un DOCX", { exact: true })
    .setInputFiles({
      name: "memoire.png",
      mimeType: "image/png",
      buffer: png(),
    });
  const id: string = (await (await received).json()).file.id;
  await expect(
    page.getByRole("list", { name: "Fichiers joints" }).getByRole("listitem"),
  ).toHaveAttribute("aria-busy", "false");
  expect(
    await page.evaluate(() =>
      Object.keys(localStorage).filter((key) => key.includes(":files:")),
    ),
  ).toEqual([]);
  expect(await download(page, id)).toBe(200);

  const discarded = page.waitForRequest(discardOf(id));
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page
    .getByRole("list", { name: "Bots", exact: true })
    .getByRole("button", { name, exact: true })
    .click();
  await page
    .getByRole("button", { name: "Examiner la suppression", exact: true })
    .click();
  await page
    .getByLabel(`Recopier le nom « ${name} »`, { exact: true })
    .fill(name);
  await page
    .getByRole("button", {
      name: `Supprimer définitivement ${name}`,
      exact: true,
    })
    .click();
  await discarded;
  await expect.poll(() => download(page, id)).toBe(404);
});
