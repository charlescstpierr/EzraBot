import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { docx, paragraph, pdf, png } from "../server/test/fixtures/documents";

/** Les fils et leurs actions sont dans le menu « Options de la conversation » de l’en-tête. */
async function menu(page: Page) {
  const button = page.getByRole("button", {
    name: "Options de la conversation",
  });
  if ((await button.getAttribute("aria-expanded")) !== "true")
    await button.click();
}

const DOCX_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const threads = (page: Page) =>
  page.getByRole("navigation", {
    name: "Fils de conversation",
    includeHidden: true,
  });
const tab = (page: Page, name: string) =>
  threads(page).getByRole("button", { name, exact: true, includeHidden: true });
/** The sidebar also previews each character's last message: text checks stay inside the conversation. */
const said = (page: Page, text: string) =>
  page.locator(".ez-chat-scroll").getByText(text, { exact: true });
const input = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true });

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

test("chaque fil garde son historique et le fil principal reste ouvert", async ({
  page,
}) => {
  const mark = Date.now().toString(36);
  const title = `Recherche ${mark}`;
  const second = `Message du second fil ${mark}`;
  const first = `Message du fil principal ${mark}`;
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await expect(tab(page, "Fil principal")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await menu(page);
  await expect(
    page.getByRole("button", { name: "Archiver", exact: true }),
  ).toBeDisabled();

  await newThread(page, title);
  const inThread = await send(page, second);
  expect(inThread.threadId).toMatch(/^th/);

  await menu(page);
  await tab(page, "Fil principal").click();
  await expect(said(page, second)).toHaveCount(0);
  const inDefault = await send(page, first);
  expect(inDefault).not.toHaveProperty("threadId");

  await page.reload();
  await expect(tab(page, "Fil principal")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(said(page, first)).toBeVisible();
  await expect(said(page, second)).toHaveCount(0);
  await menu(page);
  await tab(page, title).click();
  await expect(said(page, second)).toBeVisible();
  await expect(said(page, first)).toHaveCount(0);

  // The chosen thread survives a reload.
  await page.reload();
  await expect(tab(page, title)).toHaveAttribute("aria-pressed", "true");
  await expect(said(page, second)).toBeVisible();

  await menu(page);
  await page.getByRole("button", { name: "Archiver", exact: true }).click();
  await expect(tab(page, title)).toHaveCount(0);
  await expect(tab(page, "Fil principal")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await menu(page);
  await page.getByRole("button", { name: /^Fils archivés/ }).click();
  await menu(page);
  await tab(page, title).click();
  await expect(said(page, second)).toBeVisible();
  await expect(
    page.getByText("Ce fil est archivé. Désarchivez-le pour y écrire."),
  ).toBeVisible();
  await menu(page);
  await page.getByRole("button", { name: "Désarchiver", exact: true }).click();
  await menu(page);
  await expect(
    page.getByRole("button", { name: "Archiver", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByText("Ce fil est archivé. Désarchivez-le pour y écrire."),
  ).toHaveCount(0);

  // The server refuses to archive the default thread even without the page.
  const refused = await page.evaluate(async () => {
    const response = await fetch("/api/commands", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mino-csrf":
          document.querySelector<HTMLMetaElement>('meta[name="mino-csrf"]')
            ?.content ?? "",
      },
      body: JSON.stringify({
        type: "thread.archive",
        requestId: crypto.randomUUID(),
        threadId: "mino",
        archived: true,
      }),
    });
    return { status: response.status, body: await response.json() };
  });
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect(refused.body.message).toContain("Le fil principal reste ouvert");
});

test("une image, un PDF et un DOCX partent avec le message et se téléchargent à l’identique", async ({
  page,
}) => {
  const mark = Date.now().toString(36);
  const files = [
    { name: "schema.png", mimeType: "image/png", buffer: png() },
    {
      name: "rapport.pdf",
      mimeType: "application/pdf",
      buffer: pdf([
        "BT /F1 12 Tf 72 720 Td (Page un) Tj ET",
        "BT /F1 12 Tf 72 720 Td (Page deux) Tj ET",
      ]),
    },
    {
      name: "notes.docx",
      mimeType: DOCX_TYPE,
      buffer: docx(paragraph("Bonjour DOCX")),
    },
  ];
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await newThread(page, `Pièces ${mark}`);

  await page
    .getByLabel("Joindre une image, un PDF ou un DOCX", { exact: true })
    .setInputFiles(files);
  const staged = page.getByRole("list", { name: "Fichiers joints" });
  await expect(staged.getByRole("listitem")).toHaveCount(3);
  await expect(staged.locator('[aria-busy="true"]')).toHaveCount(0);
  await expect(staged.locator("img")).toHaveAttribute(
    "src",
    /^data:image\/png;base64,/,
  );
  await expect(staged.getByText(/2 pages/)).toBeVisible();
  for (const file of files)
    await expect(
      page.getByRole("button", { name: `Retirer ${file.name}` }),
    ).toBeVisible();

  const text = `Voici trois fichiers ${mark}`;
  const command = await send(page, text);
  expect(command.files).toHaveLength(3);
  await expect(staged).toHaveCount(0);

  const check = async () => {
    const bubble = page
      .locator("article")
      .filter({ hasText: text })
      .getByRole("list", { name: "Fichiers de ce message" });
    for (const file of files)
      await expect(
        bubble.getByRole("link", { name: file.name, exact: true }),
      ).toHaveAttribute(
        "href",
        /^\/api\/attachments\/[A-Za-z0-9_-]+\/download$/,
      );
    await expect(bubble.getByText("PNG", { exact: true })).toBeVisible();
    await expect(bubble.getByText("PDF", { exact: true })).toBeVisible();
    await expect(bubble.getByText("DOCX", { exact: true })).toBeVisible();
    await expect(bubble.getByText(/2 pages/)).toBeVisible();
    await expect(bubble.locator("img")).toHaveCount(0);
    return bubble;
  };
  await check();
  await page.reload();
  const bubble = await check();

  for (const file of files) {
    const href = await bubble
      .getByRole("link", { name: file.name, exact: true })
      .getAttribute("href");
    const fetched = await page.evaluate(async (url) => {
      const response = await fetch(url!);
      return {
        status: response.status,
        type: response.headers.get("content-type"),
        nosniff: response.headers.get("x-content-type-options"),
        disposition: response.headers.get("content-disposition"),
        bytes: Array.from(new Uint8Array(await response.arrayBuffer())),
      };
    }, href);
    expect(fetched.status).toBe(200);
    expect(fetched.type).toBe(file.mimeType);
    expect(fetched.nosniff).toBe("nosniff");
    expect(fetched.disposition).toMatch(/^attachment;/);
    expect(Buffer.from(fetched.bytes).equals(file.buffer)).toBe(true);
  }

  const download = page.waitForEvent("download");
  await bubble.getByRole("link", { name: "rapport.pdf", exact: true }).click();
  const saved = await (await download).path();
  expect(readFileSync(saved).equals(files[1]!.buffer)).toBe(true);
});

test("un faux PNG est refusé en français sans perdre le brouillon, un collage d’image est joint", async ({
  page,
}) => {
  const draft = `Brouillon à garder ${Date.now().toString(36)}`;
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await input(page).fill(draft);
  await page
    .getByLabel("Joindre une image, un PDF ou un DOCX", { exact: true })
    .setInputFiles({
      name: "piege.png",
      mimeType: "image/png",
      buffer: Buffer.from("<html><script>alert(1)</script></html>"),
    });
  await expect(page.getByRole("alert")).toContainText(
    "piege.png : Ce type de fichier n’est pas accepté.",
  );
  await expect(input(page)).toHaveValue(draft);
  await expect(page.getByRole("list", { name: "Fichiers joints" })).toHaveCount(
    0,
  );

  await input(page).evaluate(
    (node, bytes) => {
      const data = new DataTransfer();
      data.items.add(
        new File([new Uint8Array(bytes)], "collage.png", { type: "image/png" }),
      );
      node.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
    },
    Array.from(png({ color: 0x10 })),
  );
  await expect(
    page.getByRole("button", { name: "Retirer collage.png" }),
  ).toBeVisible();
  await expect(input(page)).toHaveValue(draft);
  await page.getByRole("button", { name: "Retirer collage.png" }).click();
  await expect(page.getByRole("list", { name: "Fichiers joints" })).toHaveCount(
    0,
  );
});
