import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openStore } from "../server/src/store";
import { engineFailure, loadMascots } from "../server/src/domain";
import { createServer } from "node:net";
import { createHttpServer } from "../server/src/http";
import { createWorker } from "../server/src/worker";
import type { Engine } from "../server/src/engine";
import { createPcSessions } from "../server/src/pc-session";
import { openSession } from "./fixtures/pc-login";

const dirs: string[] = [];
const ownedDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
test.afterAll(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const testResults = test.extend<{ lab: Awaited<ReturnType<typeof openLab>> }>({
  lab: async ({ page }, use) => {
    await page.route("**/api/agents/view*", (route) =>
      route.fulfill({
        json: {
          rev: 1,
          projects: [],
          missions: [],
          engine: { state: "unavailable", message: "Fixture sans appel IA" },
          queue: [],
        },
      }),
    );
    const lab = await openLab();
    await openSession(page.context(), lab.sessions);
    try {
      await use(lab);
    } finally {
      await lab.close();
    }
  },
});

async function openLab() {
  const store = openStore({
    path: join(ownedDir("ezra-results-"), "store.sqlite"),
    mascots: loadMascots(resolve("server/assets/mascots.json")),
  });
  const engine: Engine = {
    status: () => ({ state: "unavailable", message: "Moteur QA désactivé" }),
    catalog: async () => ({
      state: "unavailable",
      message: "Moteur QA désactivé",
    }),
    onUsage: () => () => {},
    run: async () => ({ kind: "cancelled" }),
    close: async () => {},
  };
  const worker = createWorker({
    store,
    engines: { chat: engine, doc: engine },
  });
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const bound = probe.address();
  if (!bound || typeof bound === "string") throw Error("Port QA absent");
  const port = bound.port;
  await new Promise<void>((done) => probe.close(() => done()));
  const sessions = createPcSessions({ port });
  const server = createHttpServer({
    sessions,
    store,
    worker,
    engine,
    root: resolve("server"),
    port,
    csrfToken: "results-qa-only",
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Port QA absent");
  function document(botId: string, title: string, body: string) {
    const sent = store.dispatch({
      type: "message.send",
      requestId: randomUUID(),
      botId,
      text: title,
      attachments: [],
    });
    if (!sent.ok || sent.result.kind !== "message")
      throw Error("Demande absente");
    const workId = sent.result.workId;
    const claim = store.claimNext("chat");
    if (!claim) throw Error("Tentative absente");
    store.finishJob(claim, {
      kind: "succeeded",
      reply: { reply: "Document synthétique", deliverable: { title, body } },
      used: { model: "qa", effort: "low", speed: "standard" },
      threadId: "qa-thread",
      turnId: randomUUID(),
    });
    const work = store.view().works.find((work) => work.id === workId);
    if (!work?.versions[0]) throw Error("Version absente");
    return work;
  }
  return {
    store,
    sessions,
    document,
    origin: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await worker.close();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      store.close();
    },
  };
}

testResults(
  "ouvre la version précise de plusieurs Bots et la publication",
  async ({ page, lab }, testInfo) => {
    const bots = lab.store.view().bots;
    const other = bots.find((bot) => bot.id !== "mino");
    if (!other) throw Error("Bot de test absent");
    const first = lab.document(
      "mino",
      "Plan du jardin",
      "Version originale du jardin.",
    );
    const original = first.versions[0];
    if (!original) throw Error("Version absente");
    const edited = lab.store.dispatch({
      type: "version.edit",
      requestId: randomUUID(),
      workId: first.id,
      baseVersionId: original.id,
      title: "Plan du jardin corrigé",
      body: "Version corrigée du jardin.",
    });
    expect(edited.ok).toBe(true);
    lab.document(other.id, "Liste de graines", "Tomates et carottes.");
    const proposal = lab.store.dispatch({
      type: "publication.propose",
      requestId: randomUUID(),
      workId: first.id,
      versionId:
        edited.ok && edited.result.kind === "version"
          ? edited.result.versionId
          : original.id,
      destination: "carnet",
    });
    expect(proposal.ok).toBe(true);
    const pending = lab.store
      .view()
      .works.find((work) => work.id === first.id)
      ?.proposals.at(-1);
    if (!pending) throw Error("Proposition absente");
    expect(
      lab.store.dispatch({
        type: "publication.approve",
        requestId: randomUUID(),
        proposalId: pending.id,
        action: pending.action,
        destination: pending.destination,
        versionId: pending.versionId,
        payloadSha256: pending.payloadSha256,
      }).ok,
    ).toBe(true);
    await page.goto(lab.origin);
    await page
      .getByRole("button", { name: "Résultats", exact: true })
      .click();
    const list = page.getByRole("list", { name: "Résultats enregistrés" });
    await expect(list.getByRole("button")).toHaveCount(4);
    await expect(list).toContainText(other.name);
    const featured = page.locator(".results-featured");
    await expect(featured).toContainText("Document · 1 version");
    await expect(featured.getByRole("heading")).toHaveText("Liste de graines");
    await expect(
      page.getByText("Consommation non disponible").first(),
    ).not.toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("apres.png"),
      fullPage: true,
    });
    await list.getByRole("button", { name: /^Plan du jardin Version/ }).click();
    await expect(
      page.getByRole("heading", { name: "Version 1 · ancienne", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Version originale du jardin.", { exact: true }).first(),
    ).toBeVisible();
    const paragraph = page.locator(".ez-doc-reader .markdown p").first();
    await expect(paragraph).toHaveCSS("font-size", "17px");
    await page.emulateMedia({ media: "print" });
    await expect(paragraph).toHaveCSS("font-size", "13px");
    await page.emulateMedia({ media: "screen" });
    // A document belongs to the results: the menu keeps that section current.
    await expect(page.locator(".sidebar [aria-current=page]")).toHaveText(
      "Résultats",
    );
    await page
      .getByRole("button", { name: "Résultats", exact: true })
      .click();
    await list.getByRole("button", { name: /Publication/ }).click();
    await expect(
      page.getByRole("heading", { name: "Version 2 · actuelle", exact: true }),
    ).toBeVisible();
    // The Carnet keeps the published version, its number and where it came from.
    await page.getByRole("button", { name: "Carnet", exact: true }).click();
    const publication = page.locator(".publication");
    await expect(publication).toHaveCount(1);
    await expect(publication.locator(".markdown p").first()).toHaveCSS(
      "font-size",
      "17px",
    );
    await expect(publication.locator(".publication-meta")).toContainText(
      "Publié localement · version 2",
    );
    await expect(
      publication.getByRole("link", { name: "Télécharger" }),
    ).toBeVisible();
    await publication
      .getByRole("button", { name: "Ouvrir la version publiée" })
      .focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Version 2 · actuelle", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Résultats", exact: true })
      .click();
    await page.getByRole("combobox", { name: /Bot/ }).selectOption(other.id);
    await expect(list.getByRole("button")).toHaveCount(1);
    await page.setViewportSize({ width: 390, height: 844 });
    await page
      .getByRole("button", { name: "Ouvrir le menu", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Résultats", exact: true })
      .click();
    await page.getByRole("combobox", { name: /Bot/ }).selectOption("");
    const activity = page.getByText("Activité des travaux", { exact: true });
    await activity.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByText("Détails de l’activité").first()).toBeVisible();
    await page.getByText("Détails de l’activité").first().click();
    await expect(
      page.getByText("Consommation non disponible").first(),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath("mobile.png"),
      fullPage: true,
    });
  },
);

testResults(
  "distingue vide, erreur réseau et tentative active sans annoncer une réussite",
  async ({ page, lab }, testInfo) => {
    await page.goto(lab.origin);
    await page
      .getByRole("button", { name: "Résultats", exact: true })
      .click();
    await expect(
      page.getByText("Aucun résultat pour le moment.", { exact: true }),
    ).toBeVisible();
    // An empty Carnet leads to the results, where a version is chosen.
    await page.getByRole("button", { name: "Carnet", exact: true }).click();
    await expect(page.getByText(/^Aucune publication locale\./)).toBeVisible();
    await page
      .getByRole("button", { name: "Choisir une version", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Mes résultats", exact: true }),
    ).toBeVisible();
    const sent = lab.store.dispatch({
      type: "message.send",
      requestId: randomUUID(),
      botId: "mino",
      text: "Document en cours",
      attachments: [],
    });
    expect(sent.ok).toBe(true);
    const claim = lab.store.claimNext("chat");
    if (!claim) throw Error("Tentative absente");
    lab.store.setStage(claim, "writing");
    await page.getByText("Activité des travaux", { exact: true }).click();
    await page.getByText("Détails de l’activité", { exact: true }).click();
    await expect(
      page.getByText("Tentative 1 · Rédaction en cours", { exact: true }),
    ).toBeVisible();
    await expect(page.locator(".results-activity")).not.toContainText("Validé");
    await expect(
      page
        .getByRole("list", { name: "Résultats enregistrés" })
        .getByRole("button"),
    ).toHaveCount(0);
    lab.store.finishJob(claim, {
      kind: "succeeded",
      reply: {
        reply: "Une simple réponse, sans validation.",
        deliverable: null,
      },
      used: { model: "qa", effort: "low", speed: "standard" },
      threadId: "qa-thread",
      turnId: randomUUID(),
    });
    await expect(page.locator(".results-activity")).not.toContainText(
      "Rédaction en cours",
    );
    await page.screenshot({
      path: testInfo.outputPath("conversation-terminee.png"),
      fullPage: true,
    });
    await expect(page.locator(".results-activity")).toContainText("Terminé");
    await expect(page.locator(".results-activity")).not.toContainText("Validé");
    await page.route("**/api/view*", (route) =>
      route.fulfill({ status: 503, body: "indisponible" }),
    );
    await expect(
      page.getByText(
        "Connexion interrompue. Les résultats affichés peuvent ne plus être à jour.",
      ),
    ).toBeVisible();
  },
);

for (const state of ["cancelled", "failed"] as const) {
  testResults(
    `distingue la tentative ${state} du document encore à examiner`,
    async ({ page, lab }, testInfo) => {
      const sent = lab.store.dispatch({
        type: "message.send",
        requestId: randomUUID(),
        botId: "mino",
        text: "Document à reprendre",
        attachments: [],
        document: { reviewerBotId: null },
      });
      if (!sent.ok || sent.result.kind !== "message" || !sent.result.taskId)
        throw Error("Tâche documentaire absente");
      const first = lab.store.claimNext("doc");
      if (!first) throw Error("Première tentative absente");
      lab.store.finishJob(first, {
        kind: "succeeded",
        reply: {
          reply: "Version enregistrée.",
          deliverable: { title: "Plan enregistré", body: "Texte à examiner." },
        },
        used: { model: "qa", effort: "low", speed: "standard" },
        threadId: "qa-thread",
        turnId: randomUUID(),
      });
      expect(
        lab.store.dispatch({
          type: "task.continue",
          requestId: randomUUID(),
          taskId: sent.result.taskId,
        }).ok,
      ).toBe(true);
      const next = lab.store.claimNext("doc");
      if (!next) throw Error("Seconde tentative absente");
      lab.store.finishJob(
        next,
        state === "cancelled"
          ? { kind: "cancelled" }
          : engineFailure("timeout"),
      );
      await page.goto(lab.origin);
      await page
        .getByRole("button", { name: "Résultats", exact: true })
        .click();
      await page.getByText("Activité des travaux", { exact: true }).click();
      await page.getByText("Détails de l’activité", { exact: true }).click();
      await page.screenshot({
        path: testInfo.outputPath(`tentative-${state}.png`),
        fullPage: true,
      });
      await expect(
        page.getByText(
          `Tentative 2 · ${state === "cancelled" ? "annulé" : "échec"}`,
          { exact: true },
        ),
      ).toBeVisible();
      await expect(page.locator(".results-activity")).toContainText(
        "À examiner",
      );
      await expect(
        page.getByRole("list", { name: "Résultats enregistrés" }),
      ).toContainText("Plan enregistré");
    },
  );
}

testResults(
  "ouvre le résultat de mission dans la coordination existante",
  async ({ page, lab }) => {
    const mission = {
      id: "qa-mission-result",
      projectId: "qa-project",
      title: "Synthèse du potager",
      originMessageId: null,
      status: "review",
      goalRev: 1,
      attemptsUsed: 1,
      maxAttempts: 3,
      threadId: null,
      acceptedAttemptId: null,
      createdAt: "2026-11-14T12:00:00Z",
      updatedAt: "2026-11-14T12:05:00Z",
      mode: "coordinated",
      parentId: null,
      lead: { botId: "nova", name: "Nova", shape: "mino", color: "#335444" },
      waiting: null,
      tree: { used: 1, max: 8 },
      goals: [],
      attempts: [],
      events: [],
      eventsOmitted: 0,
      can: {
        stop: false,
        resume: false,
        continue: false,
        revise: false,
        review: false,
        accept: null,
        budget: false,
        authorize: null,
        inspect: null,
      },
      authorizeBlocked: null,
      inspectWarning: null,
      acceptBlocked: null,
      live: null,
      children: [],
      decisions: [],
      origin: null,
      parent: null,
      tokens: { total: 0, unknownAttempts: 1 },
      synthesis: null,
    } satisfies import("../server/src/agent-protocol").MissionDetail;
    await page.route("**/api/agents/view*", (route) =>
      route.fulfill({
        json: {
          rev: 1,
          missions: [
            mission,
            ...["12:43", "13:43"].map((hour) => ({
              ...mission,
              id: `qa-accepted-${hour}`,
              title: "Bilan du jardin",
              status: "accepted",
              updatedAt: `2026-11-13T${hour}:00Z`,
            })),
            {
              ...mission,
              id: "qa-active",
              title: "Travail actif",
              status: "running",
            },
          ],
          projects: [],
          engine: { state: "unavailable" },
          queue: [],
        },
      }),
    );
    await page.route("**/api/agents/missions/qa-mission-result", (route) =>
      route.fulfill({ json: { rev: 1, mission, project: null } }),
    );
    await page.goto(lab.origin);
    await page
      .getByRole("button", { name: "Résultats", exact: true })
      .click();
    const list = page.getByRole("list", { name: "Résultats enregistrés" });
    await expect(list).toContainText("Nova");
    await expect(list).not.toContainText("Travail actif");
    const reports = list.getByRole("button", { name: /Bilan du jardin/ });
    await expect(reports).toHaveCount(2);
    expect(await reports.first().innerText()).not.toBe(
      await reports.last().innerText(),
    );
    await list.getByRole("button", { name: /Synthèse du potager/ }).click();
    await expect(
      page.getByRole("heading", { name: "Synthèse du potager", exact: true }),
    ).toBeVisible();
  },
);

testResults(
  "le dernier document garde son titre entier à 320 px",
  async ({ page, lab }) => {
    const title = "W".repeat(48);
    lab.document("mino", title, "Guide");
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto(lab.origin);
    await page
      .getByRole("navigation", { name: "Onglets" })
      .getByRole("button", { name: "Résultats" })
      .click();
    const heading = page.getByRole("heading", { name: title, exact: true });
    await expect(heading).toBeVisible();
    expect(await heading.evaluate((h) => h.scrollWidth <= h.clientWidth)).toBe(
      true,
    );
  },
);

testResults(
  "un long nom de Bot tient dans les filtres à 320 px",
  async ({ page, lab }) => {
    const bot = lab.store.view().bots[0]!;
    const name = "W".repeat(24);
    expect(
      lab.store.dispatch({
        type: "bot.create",
        requestId: randomUUID(),
        name,
        title: "Jardin",
        shape: bot.shape,
        color: bot.color,
      }).ok,
    ).toBe(true);
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto(lab.origin);
    const tabs = page.getByRole("navigation", { name: "Onglets" });
    for (const label of ["À votre tour", "Résultats"]) {
      await tabs.getByRole("button", { name: label }).click();
      const filter = page.getByRole("combobox", { name: "Bot" });
      await filter.selectOption({ label: name });
      await expect(filter).toBeInViewport({ ratio: 1 });
      expect(
        await page
          .locator(".app-page")
          .evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(0);
    }
  },
);
