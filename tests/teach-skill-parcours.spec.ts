import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, type Page } from "@playwright/test";

/** Les fils et leurs actions sont dans le menu « Options de la conversation » de l’en-tête. */
async function menu(page: Page) {
  const button = page.getByRole("button", {
    name: "Options de la conversation",
  });
  if ((await button.getAttribute("aria-expanded")) !== "true")
    await button.click();
}

// The real compiled store, skills registry and HTTP server with a synthetic data folder and one seeded request.
// No engine runs: the thread is captured, saved as a draft, then approved on the PC.
const PORT = 4393;
const QA = `http://127.0.0.1:${PORT}`;
const EVIDENCE = "test-results/teach-skill-parcours";
const dist = (file: string) =>
  pathToFileURL(resolve("server/dist/src", file)).href;
const SERVER = `
const { createHttpServer } = await import(${JSON.stringify(dist("http.js"))});
const { openStore } = await import(${JSON.stringify(dist("store.js"))});
const { loadMascots } = await import(${JSON.stringify(dist("domain.js"))});
const { createSkillRegistry } = await import(${JSON.stringify(dist("skills.js"))});
const dataDir = process.env.MINO_QA_DATA;
const store = openStore({ path: dataDir + "/mino.sqlite", mascots: loadMascots(${JSON.stringify(resolve("server/assets/mascots.json"))}) });
store.dispatch({ type: "message.send", requestId: crypto.randomUUID(), botId: store.view().activeBotId, text: "Résume le ticket 12 en trois lignes et cite les sources.", attachments: [] });
const idle = { state: "unavailable", message: "Moteur désactivé pour ce parcours." };
const server = createHttpServer({
  store, port: ${PORT}, root: ${JSON.stringify(resolve("server"))}, csrfToken: "test-only-token",
  worker: { activeWorkIds: new Set(), sync() {}, kick() {} },
  engine: { status: () => idle, catalog: async () => idle },
  skills: createSkillRegistry({ dataDir }),
});
server.listen(${PORT}, "127.0.0.1");
process.on("SIGTERM", () => { server.closeAllConnections(); server.close(); store.close(); process.exit(0); });
`;

test.use({ viewport: { width: 1280, height: 1400 } });

let server: ChildProcess;
let data: string;
test.beforeAll(async () => {
  data = mkdtempSync(join(tmpdir(), "mino-teach-qa-"));
  server = spawn(process.execPath, ["--input-type=module", "-e", SERVER], {
    stdio: "inherit",
    env: { ...process.env, MINO_QA_DATA: data },
  });
  await expect
    .poll(
      () =>
        fetch(`${QA}/api/view`).then(
          (r) => r.ok,
          () => false,
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
});
test.afterAll(async () => {
  if (server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((done) => server.once("exit", done));
    server.kill("SIGTERM");
    await exited;
  }
  rmSync(data, { recursive: true, force: true });
});

const activeSkills = async (page: import("@playwright/test").Page) =>
  (
    await (
      await page.request.get(`${QA}/api/skills`, {
        headers: { "x-mino-csrf": "test-only-token" },
      })
    ).json()
  ).skills as { slug: string; status: string }[];

test("un fil se capture en brouillon inactif, se relit dans Gouvernance, puis devient actif après approbation par empreinte", async ({
  page,
}) => {
  await page.goto(QA);
  await expect(
    page.getByRole("main").getByText("Résume le ticket 12"),
  ).toBeVisible();
  await page.screenshot({ path: `${EVIDENCE}/1-fil.png` });

  await menu(page);
  await page.getByRole("button", { name: "Enseigner une compétence" }).click();
  const dialog = page.getByRole("dialog", { name: "Enseigner une compétence" });
  const text = dialog.getByLabel("Contenu de SKILL.md");
  await expect(text).toHaveValue(/^---\nname: /);
  await expect(text).toHaveValue(/> Résume le ticket 12 en trois lignes/);
  await expect(dialog).toContainText("approuvé par son empreinte SHA-256");
  await dialog.getByLabel("Nom du dossier").fill("revue-ticket");
  await text.fill(
    (await text.inputValue()).replace(
      "1. Reprendre la demande",
      "1. Lire le ticket, puis reprendre la demande",
    ),
  );
  await dialog.screenshot({ path: `${EVIDENCE}/2-brouillon.png` });
  await dialog
    .getByRole("button", { name: "Enregistrer le brouillon" })
    .click();
  await expect(dialog.getByRole("status")).toContainText(
    "Brouillon enregistré : revue-ticket. Il est inactif.",
  );
  expect(await activeSkills(page)).toEqual([
    expect.objectContaining({ slug: "revue-ticket", status: "draft" }),
  ]);

  await dialog
    .getByRole("button", { name: "Relire dans Gouvernance → Compétences" })
    .click();
  await expect(page.getByRole("tab", { name: "Compétences" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const card = page.getByRole("article", { name: "Compétences confirmées" });
  const row = card
    .getByRole("table", { name: "Compétences" })
    .getByRole("row")
    .filter({ hasText: "revue-ticket" });
  await expect(row).toContainText("Brouillon");
  await row.getByRole("button", { name: "Relire revue-ticket" }).click();
  const review = page.getByRole("region", {
    name: "Relecture de revue-ticket",
  });
  await expect(review.getByLabel("Texte complet de SKILL.md")).toContainText(
    "1. Lire le ticket, puis reprendre la demande",
  );
  const sha =
    (await review
      .locator("p", { hasText: "SHA-256 relu" })
      .locator("code")
      .textContent()) ?? "";
  expect(sha).toMatch(/^[0-9a-f]{64}$/);
  await card.screenshot({ path: `${EVIDENCE}/3-relecture.png` });

  await review.getByRole("button", { name: "Approuver cette version" }).click();
  await expect(card.getByRole("status")).toContainText(
    `Compétence approuvée : revue-ticket, empreinte ${sha.slice(0, 12)}`,
  );
  await expect(row).toContainText("Approuvée");
  expect(await activeSkills(page)).toEqual([
    expect.objectContaining({ slug: "revue-ticket", status: "approved" }),
  ]);
  await card.screenshot({ path: `${EVIDENCE}/4-approuvee.png` });
});
