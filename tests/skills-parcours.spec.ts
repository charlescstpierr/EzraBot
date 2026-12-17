import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, type Page } from "@playwright/test";
import { qaReady, qaServerTest, qaStorageWith } from "./fixtures/pc-login";

// The real compiled store, skills registry and HTTP server on their own port, with a synthetic data folder
// and one seeded request. No engine runs: skills are drafted, captured from a thread, approved and revoked on the PC.
const PORT = 4394;
const QA = `http://127.0.0.1:${PORT}`;
// This spec starts its own QA server: each test signs in on it through its login route.
const test = qaServerTest(startQaServer, stopQaServer);
test.use({ storageState: async ({}, use) => use(await qaStorageWith(PORT)) });
const EVIDENCE = "test-results/skills-parcours";
const dist = (file: string) =>
  pathToFileURL(resolve("server/dist/src", file)).href;
const SERVER = `
const { createHttpServer } = await import(${JSON.stringify(dist("http.js"))});
const { openStore } = await import(${JSON.stringify(dist("store.js"))});
const { loadMascots } = await import(${JSON.stringify(dist("domain.js"))});
const { createSkillRegistry } = await import(${JSON.stringify(dist("skills.js"))});
const { qaSessions } = await import(${JSON.stringify(pathToFileURL(resolve("tests/fixtures/qa-login.mjs")).href)});
const login = qaSessions(${PORT});
const dataDir = process.env.MINO_QA_DATA;
const store = openStore({ path: dataDir + "/mino.sqlite", mascots: loadMascots(${JSON.stringify(resolve("server/assets/mascots.json"))}) });
store.dispatch({ type: "message.send", requestId: crypto.randomUUID(), botId: store.view().activeBotId, text: "Résume le ticket 12 en trois lignes et cite les sources.", attachments: [] });
const idle = { state: "unavailable", message: "Moteur désactivé pour ce parcours." };
const server = createHttpServer({
  store, port: ${PORT}, root: ${JSON.stringify(resolve("server"))}, csrfToken: "test-only-token", sessions: login.sessions,
  worker: { activeWorkIds: new Set(), sync() {}, kick() {} },
  engine: { status: () => idle, catalog: async () => idle },
  skills: createSkillRegistry({ dataDir }),
});
server.listen(${PORT}, "127.0.0.1", () => login.publish());
process.on("SIGTERM", () => { server.closeAllConnections(); server.close(); store.close(); login.remove(); process.exit(0); });
`;

const SKILL = `---
name: Revue de ticket
description: Résumer un ticket en trois lignes avec ses sources.
version: 1.0.0
allowedTools: [web_search, browser_read]
---
1. Lis le ticket.
2. Résume en trois lignes et cite les adresses.
`;

test.use({ viewport: { width: 1280, height: 1600 } });

let server: ChildProcess;
let data: string;
async function startQaServer(): Promise<void> {
  data = mkdtempSync(join(tmpdir(), "mino-skills-qa-"));
  server = spawn(process.execPath, ["--input-type=module", "-e", SERVER], {
    stdio: "inherit",
    env: { ...process.env, MINO_QA_DATA: data },
  });
  await expect
    .poll(
      () =>
        qaReady(PORT),
      {
        timeout: 30_000,
      },
    )
    .toBe(true);
}
async function stopQaServer(): Promise<void> {
  if (server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((done) => server.once("exit", done));
    server.kill("SIGTERM");
    await exited;
  }
  rmSync(data, { recursive: true, force: true });
}

/** Les fils et leurs actions sont dans le menu « Options de la conversation » de l’en-tête. */
async function menu(page: Page) {
  const button = page.getByRole("button", {
    name: "Options de la conversation",
  });
  if ((await button.getAttribute("aria-expanded")) !== "true")
    await button.click();
}

const skills = async (page: Page) =>
  (
    await (
      await page.request.get(`${QA}/api/skills`, {
        headers: { "x-mino-csrf": "test-only-token" },
      })
    ).json()
  ).skills as { slug: string; status: string; approval?: unknown }[];

const shot = (page: Page, name: string) =>
  page
    .getByRole("article", { name: "Compétences confirmées" })
    .screenshot({ path: `${EVIDENCE}/${name}.png` });
const row = (page: Page, slug: string) =>
  page
    .getByRole("table", { name: "Compétences" })
    .getByRole("row")
    .filter({ hasText: slug });

test("une compétence se crée en brouillon, se relit en entier, s’approuve pour l’empreinte relue, puis se révoque", async ({
  page,
}) => {
  await page.goto(QA);
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await page.getByRole("button", { name: /^Gouvernance/ }).click();
  await page.getByRole("tab", { name: "Compétences" }).click();
  const card = page.getByRole("article", { name: "Compétences confirmées" });
  await expect(
    card.getByText("Aucune compétence pour le moment."),
  ).toBeVisible();
  await shot(page, "1-vide");

  const form = page.getByRole("form", {
    name: "Nouveau brouillon de compétence",
  });
  await form.getByLabel("Nom du dossier").fill("revue-ticket");
  await form.getByLabel("Contenu de SKILL.md").fill(SKILL);
  await form.getByRole("button", { name: "Créer le brouillon" }).click();
  await expect(card.getByRole("status")).toContainText(
    "Brouillon créé : revue-ticket",
  );
  await expect(row(page, "revue-ticket")).toContainText("Brouillon");

  const review = page.getByRole("region", {
    name: "Relecture de revue-ticket",
  });
  await expect(review.getByLabel("Texte complet de SKILL.md")).toHaveText(
    SKILL,
  );
  const sha =
    (await review
      .locator("p", { hasText: "SHA-256 relu" })
      .locator("code")
      .textContent()) ?? "";
  expect(sha).toMatch(/^[0-9a-f]{64}$/);
  await expect(
    review.getByRole("checkbox", { name: "web_search" }),
  ).toBeChecked();
  await expect(
    review.getByRole("checkbox", { name: "browser_read" }),
  ).toBeChecked();
  await shot(page, "2-relecture");

  await review.getByRole("checkbox", { name: "browser_read" }).uncheck();
  await review.getByRole("button", { name: "Approuver cette version" }).click();
  await expect(card.getByRole("status")).toContainText(
    `Compétence approuvée : revue-ticket, empreinte ${sha.slice(0, 12)}`,
  );
  await expect(row(page, "revue-ticket")).toContainText("Approuvée");
  await expect(row(page, "revue-ticket")).toContainText(sha.slice(0, 12));
  const listed = await skills(page);
  expect(
    listed.find((skill) => skill.slug === "revue-ticket")?.approval,
  ).toMatchObject({
    sha256: sha,
    allowedTools: ["web_search"],
    approvedBy: "Personne (PC)",
    revokedAt: null,
  });
  await expect(
    review.getByRole("checkbox", { name: "browser_read" }),
  ).not.toBeChecked();
  await expect(
    review.getByRole("checkbox", { name: "web_search" }),
  ).toBeDisabled();
  await shot(page, "3-approuvee");

  await review.getByRole("button", { name: "Révoquer" }).click();
  await expect(card.getByRole("status")).toContainText(
    "Compétence révoquée : revue-ticket.",
  );
  await expect(row(page, "revue-ticket")).toContainText("Révoquée");
  await expect(
    review.getByRole("button", { name: "Approuver cette version" }),
  ).toBeVisible();
  await shot(page, "4-revoquee");
});

test("un fil se capture en brouillon inactif, se relit dans Gouvernance, puis devient actif après approbation par empreinte", async ({
  page,
}) => {
  const slug = "fil-ticket";
  const mine = async () =>
    (await skills(page)).filter((skill) => skill.slug === slug);
  await page.goto(QA);
  await expect(
    page.getByRole("main").getByText("Résume le ticket 12"),
  ).toBeVisible();

  await menu(page);
  await page.getByRole("button", { name: "Enseigner une compétence" }).click();
  const dialog = page.getByRole("dialog", { name: "Enseigner une compétence" });
  const text = dialog.getByLabel("Contenu de SKILL.md");
  await expect(text).toHaveValue(/^---\nname: /);
  await expect(text).toHaveValue(/> Résume le ticket 12 en trois lignes/);
  await expect(dialog).toContainText("approuvé par son empreinte SHA-256");
  await dialog.getByLabel("Nom du dossier").fill(slug);
  await text.fill(
    (await text.inputValue()).replace(
      "1. Reprendre la demande",
      "1. Lire le ticket, puis reprendre la demande",
    ),
  );
  await dialog.screenshot({ path: `${EVIDENCE}/5-fil-brouillon.png` });
  await dialog
    .getByRole("button", { name: "Enregistrer le brouillon" })
    .click();
  await expect(dialog.getByRole("status")).toContainText(
    `Brouillon enregistré : ${slug}. Il est inactif.`,
  );
  expect(await mine()).toEqual([
    expect.objectContaining({ slug, status: "draft" }),
  ]);

  await dialog
    .getByRole("button", { name: "Relire dans Gouvernance → Compétences" })
    .click();
  await expect(page.getByRole("tab", { name: "Compétences" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const card = page.getByRole("article", { name: "Compétences confirmées" });
  await expect(row(page, slug)).toContainText("Brouillon");
  await row(page, slug)
    .getByRole("button", { name: `Relire ${slug}` })
    .click();
  const review = page.getByRole("region", { name: `Relecture de ${slug}` });
  await expect(review.getByLabel("Texte complet de SKILL.md")).toContainText(
    "1. Lire le ticket, puis reprendre la demande",
  );
  const sha =
    (await review
      .locator("p", { hasText: "SHA-256 relu" })
      .locator("code")
      .textContent()) ?? "";
  expect(sha).toMatch(/^[0-9a-f]{64}$/);

  await review.getByRole("button", { name: "Approuver cette version" }).click();
  await expect(card.getByRole("status")).toContainText(
    `Compétence approuvée : ${slug}, empreinte ${sha.slice(0, 12)}`,
  );
  await expect(row(page, slug)).toContainText("Approuvée");
  expect(await mine()).toEqual([
    expect.objectContaining({ slug, status: "approved" }),
  ]);
  await shot(page, "6-fil-approuvee");
});
