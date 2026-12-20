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

const threads = (page: Page) =>
  page.getByRole("navigation", {
    name: "Fils de conversation",
    includeHidden: true,
  });
const tab = (page: Page, name: string) =>
  threads(page).getByRole("button", { name, exact: true, includeHidden: true });
const said = (page: Page, text: string) =>
  page.locator(".ez-chat-scroll").getByText(text, { exact: true });
const input = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true });
const staged = (page: Page) =>
  page.getByRole("list", { name: "Fichiers joints" });
const remove = (page: Page, name: string) =>
  page.getByRole("button", { name: `Retirer ${name}`, exact: true });
const rich = (page: Page) =>
  page.getByLabel("Joindre une image, un PDF ou un DOCX", { exact: true });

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

async function send(page: Page, text: string) {
  const request = page.waitForRequest(
    (r) =>
      r.url().endsWith("/api/commands") &&
      r.postDataJSON()?.type === "message.say",
  );
  await input(page).fill(text);
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  const command = (await request).postDataJSON();
  await expect(said(page, text)).toBeVisible();
  return command;
}

async function uploaded(page: Page, count: number) {
  await expect(staged(page).getByRole("listitem")).toHaveCount(count);
  await expect(staged(page).locator('[aria-busy="true"]')).toHaveCount(0);
}

test("Entrée dans un autre fil envoie son propre message, jamais l’envoi incertain du premier fil", async ({
  page,
}) => {
  const mark = Date.now().toString(36);
  const title = `Incertain ${mark}`;
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await newThread(page, title);

  const commands: Record<string, unknown>[] = [];
  await page.route("**/api/commands", async (route) => {
    const body = route.request().postDataJSON();
    if (body?.type !== "message.say") return route.continue();
    commands.push(body);
    // The first send leaves no receipt: its outcome stays uncertain.
    if (commands.length === 1) return route.abort();
    return route.continue();
  });
  const first = `Envoi incertain ${mark}`;
  await input(page).fill(first);
  await input(page).press("Enter");
  await expect(page.getByText("Un envoi attend sa confirmation")).toBeVisible();

  await menu(page);
  await tab(page, "Fil principal").click();
  const second = `Message du fil principal ${mark}`;
  await input(page).fill(second);
  await input(page).press("Enter");
  await expect.poll(() => commands.length).toBe(2);
  expect(commands[1]).toMatchObject({ text: second });
  expect(commands[1]).not.toHaveProperty("threadId");
  await expect(said(page, second)).toBeVisible();
  await expect(said(page, first)).toHaveCount(0);
  await expect(page.getByText("Un envoi attend sa confirmation")).toHaveCount(
    0,
  );
  await expect(
    page.getByText(`Un message du fil « ${title} » attend sa confirmation`),
  ).toBeVisible();

  // The first thread keeps its uncertain send and retries the same command.
  await page.getByRole("button", { name: "Ouvrir ce fil" }).click();
  await expect(tab(page, title)).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Un envoi attend sa confirmation")).toBeVisible();
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(said(page, first)).toBeVisible();
  expect(commands).toHaveLength(3);
  expect(commands[2]).toEqual(commands[0]);
});

test("une réponse en direct d’un fil secondaire n’apparaît jamais dans le fil principal quand le relevé tarde", async ({
  page,
  request,
}) => {
  // This QA server runs the fake App Server: « réponse lente » streams its reply in 16 pieces.
  const BASE = "http://127.0.0.1:4398";
  const HEADERS = { origin: BASE, "x-mino-csrf": "test-only-token" };
  const command = async (data: Record<string, unknown>) => {
    const response = await request.post(`${BASE}/api/commands`, {
      headers: HEADERS,
      data: { requestId: crypto.randomUUID(), ...data },
    });
    expect(response.status(), await response.text()).toBe(200);
    return (await response.json()).result;
  };
  const name = `Routage ${Date.now().toString(36)}`;
  const model = (await (await request.get(`${BASE}/api/view`)).json()).bots[0];
  const { botId } = await command({
    type: "bot.create",
    name,
    title: "réponses en direct",
    shape: model?.shape,
    color: model?.color,
  });
  const { threadId } = await command({
    type: "thread.create",
    botId,
    title: "Fil secondaire",
  });

  await page.goto(BASE);
  await page
    .locator(".threads")
    .getByRole("button", { name: new RegExp(`^${name}`) })
    .click();
  await expect(tab(page, "Fil principal")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.evaluate(() => {
    const seen: { workId: string; final: boolean }[] = [];
    const leaked = { live: false };
    Object.assign(window, { seen, leaked });
    new EventSource("/api/stream").addEventListener("reply", (event) =>
      seen.push(JSON.parse((event as MessageEvent<string>).data)),
    );
    // A bubble shown for a moment is already a leak: the check must not wait for it to leave.
    new MutationObserver(() => {
      if (document.querySelector(".ez-chat-live")) leaked.live = true;
    }).observe(document.body, { subtree: true, childList: true });
  });
  // From now on the page learns about new works only from the stream.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/view**", async (route) => {
    await held;
    await route.continue();
  });

  const { workId } = await command({
    type: "message.send",
    botId,
    threadId,
    text: `réponse lente pour ${name}`,
    attachments: [],
  });
  await expect
    .poll(() =>
      page.evaluate(
        (id) =>
          (
            window as unknown as { seen: { workId: string; final: boolean }[] }
          ).seen.filter((event) => event.workId === id && !event.final).length,
        workId,
      ),
    )
    .toBeGreaterThanOrEqual(3);
  expect(
    await page.evaluate(
      () => (window as unknown as { leaked: { live: boolean } }).leaked.live,
    ),
    "the reply of the other thread never shows in the default thread",
  ).toBe(false);

  release();
  await menu(page);
  await tab(page, "Fil secondaire").click();
  await expect(
    page
      .locator(".ez-chat-assistant")
      .filter({ hasText: "Phrase 8 écrite pas à pas." }),
  ).toBeVisible({ timeout: 15_000 });
  await menu(page);
  await tab(page, "Fil principal").click();
  await expect(page.locator(".ez-chat-assistant")).toHaveCount(0);
});

test("chaque fil garde son propre brouillon et ses propres pièces jointes", async ({
  page,
}) => {
  const mark = Date.now().toString(36);
  const title = `Brouillons ${mark}`;
  const main = `Brouillon principal ${mark}`;
  const other = `Brouillon secondaire ${mark}`;
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await newThread(page, title);
  await menu(page);
  await tab(page, "Fil principal").click();

  await input(page).fill(main);
  await page
    .getByLabel("Joindre des fichiers texte", { exact: true })
    .setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("bonjour"),
    });
  await rich(page).setInputFiles({
    name: "principal.png",
    mimeType: "image/png",
    buffer: png({ color: 0x21 }),
  });
  await uploaded(page, 1);
  await expect(remove(page, "notes.txt")).toBeVisible();

  await menu(page);
  await tab(page, title).click();
  await expect(input(page)).toHaveValue("");
  await expect(page.getByRole("button", { name: /^Retirer / })).toHaveCount(0);
  await input(page).fill(other);

  await menu(page);
  await tab(page, "Fil principal").click();
  await expect(input(page)).toHaveValue(main);
  await expect(remove(page, "principal.png")).toBeVisible();
  await expect(remove(page, "notes.txt")).toBeVisible();

  await menu(page);
  await tab(page, title).click();
  await expect(input(page)).toHaveValue(other);
  const command = await send(page, other);
  expect(command.threadId).toMatch(/^th/);
  expect(command).not.toHaveProperty("files");
  expect(command.attachments).toEqual([]);

  await menu(page);
  await tab(page, "Fil principal").click();
  await expect(input(page)).toHaveValue(main);
  await expect(remove(page, "principal.png")).toBeVisible();
});

test("après un rechargement, les fichiers déjà joints restent dans le compositeur et partent avec le message", async ({
  page,
}) => {
  const mark = Date.now().toString(36);
  const title = `Rechargement ${mark}`;
  const draft = `Message avec fichiers ${mark}`;
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await newThread(page, title);
  await input(page).fill(draft);
  await rich(page).setInputFiles([
    { name: "garde.png", mimeType: "image/png", buffer: png({ color: 0x31 }) },
    {
      name: "retire.pdf",
      mimeType: "application/pdf",
      buffer: pdf(["BT /F1 12 Tf 72 720 Td (Page) Tj ET"]),
    },
  ]);
  await uploaded(page, 2);

  await page.reload();
  await expect(tab(page, title)).toHaveAttribute("aria-pressed", "true");
  await expect(input(page)).toHaveValue(draft);
  await expect(remove(page, "garde.png")).toBeVisible();
  await expect(remove(page, "retire.pdf")).toBeVisible();
  const stored = await page.evaluate(() =>
    Object.keys(localStorage)
      .map((key) => localStorage.getItem(key) ?? "")
      .join("\n"),
  );
  expect(stored).not.toContain("data:");

  await remove(page, "retire.pdf").click();
  await page.reload();
  await expect(remove(page, "garde.png")).toBeVisible();
  await expect(remove(page, "retire.pdf")).toHaveCount(0);

  const command = await send(page, draft);
  expect(command.files).toHaveLength(1);
  await expect(staged(page)).toHaveCount(0);
  await expect(
    page
      .locator("article")
      .filter({ hasText: draft })
      .getByRole("link", { name: "garde.png", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(input(page)).toHaveValue("");
  await expect(staged(page)).toHaveCount(0);
});

test("un dépôt mixte de plus de 8 fichiers est refusé en entier, 8 fichiers mélangés passent", async ({
  page,
}) => {
  const uploads: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/api/attachments"))
      uploads.push(r.url());
  });
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  const drop = (images: number, texts: number, mark: string) =>
    page.locator(".ez-chat-compose-area").evaluate(
      (node, { images, texts, mark, bytes }) => {
        const data = new DataTransfer();
        for (let i = 0; i < images; i++)
          data.items.add(
            new File([new Uint8Array(bytes)], `${mark}-image-${i}.png`, {
              type: "image/png",
            }),
          );
        for (let i = 0; i < texts; i++)
          data.items.add(
            new File([`texte ${i}`], `${mark}-texte-${i}.txt`, {
              type: "text/plain",
            }),
          );
        node.dispatchEvent(
          new DragEvent("drop", {
            dataTransfer: data,
            bubbles: true,
            cancelable: true,
          }),
        );
      },
      { images, texts, mark, bytes: Array.from(png({ color: 0x41 })) },
    );
  const chips = page.getByRole("button", { name: /^Retirer / });

  await drop(5, 4, "trop");
  await expect(page.getByRole("alert")).toContainText(
    "Maximum 8 fichiers par message",
  );
  await expect(chips).toHaveCount(0);
  expect(uploads).toHaveLength(0);

  await drop(4, 4, "juste");
  await uploaded(page, 4);
  await expect(chips).toHaveCount(8);
  await expect(page.getByRole("alert")).toHaveCount(0);

  await drop(0, 1, "encore");
  await expect(page.getByRole("alert")).toContainText(
    "Maximum 8 fichiers par message",
  );
  await expect(chips).toHaveCount(8);
});

test("à 390 × 720, huit images aux noms longs et un brouillon de plusieurs lignes laissent l’historique visible", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 720 });
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await input(page).fill(
    Array.from({ length: 8 }, (_, i) => `Ligne ${i + 1} du brouillon`).join(
      "\n",
    ),
  );
  await rich(page).setInputFiles(
    Array.from({ length: 8 }, (_, i) => ({
      name: `capture-d-ecran-avec-un-nom-vraiment-tres-long-numero-${i + 1}.png`,
      mimeType: "image/png",
      buffer: png({ color: 0x50 + i }),
    })),
  );
  await uploaded(page, 8);

  const area = await page.locator(".ez-chat-compose-area").boundingBox();
  const history = await page.locator(".ez-chat-scroll").boundingBox();
  // The files scroll inside their tray.
  const tray = await staged(page).locator("..").boundingBox();
  expect(area!.y + area!.height).toBeLessThanOrEqual(720);
  expect(history!.height).toBeGreaterThanOrEqual(100);
  expect(tray!.height).toBeLessThanOrEqual(112);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

test("un nom de fichier texte sans espaces revient à la ligne à 320, 390 et 1280 px, se retire puis part avec le message", async ({
  page,
}) => {
  const name =
    "Compte_rendu_de_la_reunion_de_preparation_du_projet_de_renovation_du_quartier_2026-12-01.txt";
  const texts = page.getByLabel("Joindre des fichiers texte", { exact: true });
  const tray = page.getByRole("list", { name: "Fichiers texte joints" });
  const attach = () =>
    texts.setInputFiles({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from("Ordre du jour"),
    });
  await page.goto("/");
  await expect(input(page)).toBeEnabled();

  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 720 });
    if (width === 320) {
      await rich(page).setInputFiles({
        name: "photo.png",
        mimeType: "image/png",
        buffer: png({ color: 0x61 }),
      });
      await uploaded(page, 1);
    }
    await attach();
    await expect(tray.getByRole("listitem")).toHaveText(
      `${name}Texte · 13 caractères`,
    );
    const layout = await tray.evaluate((node) => ({
      scroll: node.scrollWidth,
      client: node.clientWidth,
      scrollHeight: node.scrollHeight,
      height: node.clientHeight,
      right: node.getBoundingClientRect().right,
    }));
    expect(layout.scroll, `${width} px`).toBeLessThanOrEqual(layout.client);
    expect(layout.scrollHeight, `${width} px`).toBeLessThanOrEqual(
      layout.height,
    );
    const button = (await remove(page, name).boundingBox())!;
    expect(button.width, `${width} px`).toBeGreaterThanOrEqual(32);
    expect(button.height, `${width} px`).toBeGreaterThanOrEqual(32);
    expect(button.x + button.width, `${width} px`).toBeLessThanOrEqual(
      layout.right,
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await remove(page, name).click();
    await expect(tray.getByRole("listitem")).toHaveCount(0);
    if (width === 320) {
      await remove(page, "photo.png").click();
      await expect(staged(page).getByRole("listitem")).toHaveCount(0);
    }
  }

  await page.setViewportSize({ width: 390, height: 720 });
  await attach();
  const draft = `Compte rendu ${Date.now().toString(36)}`;
  const command = await send(page, draft);
  expect(command.attachments).toEqual([{ name, text: "Ordre du jour" }]);
  await expect(tray.getByRole("listitem")).toHaveCount(0);
  await expect(
    page
      .locator("article")
      .filter({ hasText: draft })
      .locator(".ez-chat-files li"),
  ).toHaveText(`${name} · 13 caractères`);
});

test("un fichier texte lu après un aller-retour entre fils rejoint le brouillon récent sans remettre l’ancien texte", async ({
  page,
}) => {
  const mark = Date.now().toString(36);
  const title = `Lecture lente ${mark}`;
  const older = `ancienne version ${mark}`;
  const newer = `version plus récente ${mark}`;
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await newThread(page, title);
  await input(page).fill(older);

  // The read of « differe.txt » waits until the test releases it.
  await page.evaluate(() => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    Object.assign(window, { releaseRead: release });
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function (this: Blob) {
      if (this instanceof File && this.name === "differe.txt") await held;
      return read.call(this);
    };
  });
  await page
    .getByLabel("Joindre des fichiers texte", { exact: true })
    .setInputFiles({
      name: "differe.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("contenu différé"),
    });

  await menu(page);
  await tab(page, "Fil principal").click();
  await menu(page);
  await tab(page, title).click();
  await expect(input(page)).toHaveValue(older);
  await input(page).fill(newer);
  await page.evaluate(() =>
    (window as unknown as { releaseRead(): void }).releaseRead(),
  );

  await expect(remove(page, "differe.txt")).toBeVisible();
  await expect(input(page)).toHaveValue(newer);
  await menu(page);
  await tab(page, "Fil principal").click();
  await menu(page);
  await tab(page, title).click();
  await expect(input(page)).toHaveValue(newer);
  await expect(remove(page, "differe.txt")).toBeVisible();
  await page.reload();
  await expect(tab(page, title)).toHaveAttribute("aria-pressed", "true");
  await expect(input(page)).toHaveValue(newer);
  await expect(remove(page, "differe.txt")).toBeVisible();
});

test("un envoi accepté après un aller-retour entre fils ne laisse pas « Un envoi attend sa confirmation »", async ({
  page,
}) => {
  const mark = Date.now().toString(36);
  const title = `Envoi lent ${mark}`;
  const text = `Envoi retenu ${mark}`;
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await newThread(page, title);

  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let seen = 0;
  await page.route("**/api/commands", async (route) => {
    if (route.request().postDataJSON()?.type !== "message.say")
      return route.continue();
    seen++;
    await held;
    await route.continue();
  });
  await input(page).fill(text);
  await input(page).press("Enter");
  await expect.poll(() => seen).toBe(1);

  await menu(page);
  await tab(page, "Fil principal").click();
  await menu(page);
  await tab(page, title).click();
  const waiting = page.getByText("Un envoi attend sa confirmation");
  await expect(waiting).toBeVisible();

  release();
  await expect(said(page, text)).toBeVisible();
  await expect(waiting).toHaveCount(0);
  await expect(input(page)).toHaveValue("");
  // With nothing left to send, « Envoyer » leaves the composer and the microphone stays (#355).
  await expect(
    page.getByRole("button", { name: "Envoyer le message" }),
  ).toBeHidden();
  expect(seen).toBe(1);
  await page.reload();
  await expect(tab(page, title)).toHaveAttribute("aria-pressed", "true");
  await expect(input(page)).toHaveValue("");
  await expect(page.getByText("Un envoi attend sa confirmation")).toHaveCount(
    0,
  );
});

test("un refus d’un fichier lu après un aller-retour entre fils s’affiche dans le compositeur ouvert de ce fil", async ({
  page,
}) => {
  const mark = Date.now().toString(36);
  const title = `Refus différé ${mark}`;
  const newer = `version plus récente ${mark}`;
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await newThread(page, title);

  // The read of « differe.txt » waits until the test releases it.
  await page.evaluate(() => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    Object.assign(window, { releaseRead: release });
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function (this: Blob) {
      if (this instanceof File && this.name === "differe.txt") await held;
      return read.call(this);
    };
  });
  await page
    .getByLabel("Joindre des fichiers texte", { exact: true })
    .setInputFiles({
      name: "differe.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("contenu différé"),
    });

  await menu(page);
  await tab(page, "Fil principal").click();
  await menu(page);
  await tab(page, title).click();
  await input(page).fill(newer);
  await rich(page).setInputFiles(
    Array.from({ length: 8 }, (_, i) => ({
      name: `image-${i + 1}.png`,
      mimeType: "image/png",
      buffer: png({ color: 0x60 + i }),
    })),
  );
  await uploaded(page, 8);
  await page.evaluate(() =>
    (window as unknown as { releaseRead(): void }).releaseRead(),
  );

  await expect(page.getByRole("alert")).toContainText(
    "Maximum 8 fichiers par message",
  );
  await expect(input(page)).toHaveValue(newer);
  await uploaded(page, 8);
  await expect(remove(page, "differe.txt")).toHaveCount(0);
});
