import { test, expect, type Page } from "@playwright/test";
import type { AgentCommand, MissionDetail } from "../server/src/agent-protocol";
import {
  budgetBlocksNext,
  budgetReached,
  nextOf,
  stepsOf,
  tallyOf,
} from "../src/missions/track";
import {
  missionOf,
  ROOT_ID,
  viewOf,
  type CharlevoixState,
} from "./fixtures/charlevoix-mission";

const ROOT_TITLE = /Guide de voyage · Baie-Saint-Paul et La Malbaie/;
const STEP_TITLE = /Calculer les trajets entre les arrêts/;

/** Serves missions the test can change; the page sees a change at its next poll. Opens the coordinated mission. */
async function serve(
  page: Page,
  initial: CharlevoixState,
  edit: (mission: MissionDetail) => void = () => {},
) {
  const ref = { state: initial, commands: [] as AgentCommand[] };
  const read = (id: string) => {
    const mission = missionOf(id, ref.state);
    if (id === ROOT_ID) edit(mission);
    return mission;
  };
  await page.route("**/api/agents/view*", (route) => {
    const view = viewOf(ref.state);
    view.missions = [read(ROOT_ID), ...view.missions.slice(1)];
    return route.fulfill({ json: view });
  });
  await page.route("**/api/agents/missions/*", (route) => {
    const id = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").pop() ?? "",
    );
    return route.fulfill({
      json: {
        rev: 1,
        mission: read(id),
        project: viewOf(ref.state).projects[0],
      },
    });
  });
  await page.route("**/api/agents/commands", (route) => {
    ref.commands.push(route.request().postDataJSON());
    return route.fulfill({
      status: 409,
      json: { ok: false, code: "state", message: "Aucune commande attendue" },
    });
  });
  await page.goto("/");
  const menu = page.getByRole("button", { name: "Ouvrir le menu" });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("button", { name: "Missions", exact: true }).click();
  await page.getByRole("button", { name: ROOT_TITLE }).first().click();
  await expect(
    page.getByRole("heading", { level: 1, name: ROOT_TITLE }),
  ).toBeVisible();
  return ref;
}

test("les étapes se rangent par version de l’objectif et le récapitulatif compte les états observés", () => {
  const mission = missionOf(ROOT_ID, "decision");
  const { current, earlier } = stepsOf(mission);
  expect(current.map((step) => step.mission.id)).toEqual([
    "cx-arrets",
    "cx-vues",
    "cx-trajets",
  ]);
  expect(earlier.map((step) => [step.mission.id, step.decisionN])).toEqual([
    ["cx-journee", 1],
  ]);
  // An interruption is counted apart from a result to review, and nothing is counted as validated.
  expect(tallyOf(current)).toEqual([
    { status: "review", count: 2 },
    { status: "interrupted", count: 1 },
  ]);
  expect(nextOf(mission)).toBe(mission.waiting);
  expect(nextOf(missionOf(ROOT_ID, "resultat"))).toContain(
    "Vérifiez la synthèse",
  );
  expect(budgetReached(mission)).toBe(false);
  expect(budgetReached({ ...mission, tree: { used: 12, max: 12 } })).toBe(true);
});

test("la fiche suit les statuts réels sans fin inventée ni validation automatique", async ({
  page,
}) => {
  const ref = await serve(page, "cours");
  const next = page.getByRole("region", {
    name: "En cours",
  });
  await expect(next).toContainText("Calculer les trajets entre les arrêts");
  await expect(page.locator(".missions-head .missions-pill")).toHaveText(
    "En cours",
  );
  const steps = page.getByRole("list", {
    name: "Étapes de l’objectif courant",
  });
  await expect(steps.getByRole("listitem")).toHaveCount(3);
  await expect(page.getByRole("list", { name: "États observés" })).toHaveText(
    /En cours · 1\s*À examiner · 2/,
  );
  // No percentage and no total of future steps.
  await expect(page.locator(".missions-page")).not.toContainText(/\d\s*%/);
  await expect(page.locator(".missions-track")).not.toContainText(
    /\d+ sur \d+/,
  );
  // The step of the previous goal stays apart, folded, with its own state.
  const earlier = page.getByText("Étapes d’un objectif précédent · 1");
  await earlier.click();
  await expect(
    page.getByRole("list", { name: "Étapes d’un objectif précédent" }),
  ).toContainText(/Tracer un itinéraire d’une journée.*Objectif modifié/);

  ref.state = "decision";
  const decision = page.getByRole("region", { name: "Décision attendue" });
  await expect(decision).toContainText(
    "« Calculer les trajets entre les arrêts » s’est arrêtée sans résultat confirmé.",
  );
  await expect(steps).toContainText("Résultat inconnu");
  await expect(
    page.getByRole("button", { name: "Arrêter", exact: true }),
  ).toBeVisible();

  ref.state = "resultat";
  const review = page.getByRole("region", { name: "À examiner" });
  await expect(review).toContainText(
    "Vérifiez la synthèse et les preuves avant de valider.",
  );
  await expect(page.locator(".missions-head .missions-pill")).toHaveText(
    "À examiner",
  );
  await expect(page.locator(".missions-page")).not.toContainText("Validé");
  await expect(
    review.getByRole("button", { name: "Valider la synthèse", exact: true }),
  ).toBeVisible();
  await expect(steps.getByRole("listitem")).toHaveCount(4);
  await page.waitForResponse((response) =>
    response.url().endsWith("/api/agents/missions/" + ROOT_ID),
  );
  expect(ref.commands).toEqual([]);
});

test("une étape s’ouvre au clavier et le retour ramène à la mission coordonnée", async ({
  page,
}) => {
  await serve(page, "decision");
  const step = page.getByRole("button", { name: STEP_TITLE });
  await step.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { level: 1, name: STEP_TITLE }),
  ).toBeVisible();
  await expect(page.locator(".missions-eyebrow").first()).toContainText(
    "Étape · décision 4 · objectif courant",
  );
  await expect(
    page.getByRole("region", { name: "Résultat inconnu" }),
  ).toBeVisible();
  // The resume stays a button for the person; nothing starts by itself.
  await expect(
    page.getByRole("button", {
      name: "Reprendre après vérification du dossier",
    }),
  ).toBeVisible();
  const back = page.getByRole("button", { name: /Mission coordonnée · Guide/ });
  await back.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { level: 1, name: ROOT_TITLE }),
  ).toBeVisible();
});

test("les compteurs se replient mais un budget atteint reste affiché", async ({
  page,
}) => {
  await serve(page, "decision", (mission) => {
    mission.tree = { used: 12, max: 12 };
    mission.children = [];
    mission.waiting = "Budget commun atteint.";
  });
  await expect(
    page.getByRole("status").filter({ hasText: "Budget d’essais atteint" }),
  ).toContainText("12/12 pour toute la mission");
  await expect(
    page.getByRole("button", { name: "Accorder 4 essais" }),
  ).toHaveClass(/ez-btn-primary/);
  await expect(
    page.getByText("Budget partagé de l’arbre · 12/12"),
  ).toBeHidden();
  await page
    .getByText(
      /Détails techniques · essais 12\/12 · 48210 tokens · inconnus pour 1 essai/,
    )
    .click();
  await expect(
    page.getByText("Budget partagé de l’arbre · 12/12"),
  ).toBeVisible();
  await expect(
    page.getByText(/consommation inconnue pour 1 essai/),
  ).toBeVisible();
});

test("une mission directe n’affiche pas de section d’étapes vide", async ({
  page,
}) => {
  await serve(page, "cours", (mission) =>
    Object.assign(mission, {
      mode: "direct",
      lead: null,
      tree: null,
      children: [],
      decisions: [],
    }),
  );
  await expect(page.locator(".missions-eyebrow").first()).toContainText(
    "Mission directe",
  );
  await expect(page.getByRole("heading", { name: "Étapes" })).toHaveCount(0);
});

test("à 320 px la fiche reste dans l’écran", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await serve(page, "decision");
  await expect(
    page.getByRole("region", { name: "Décision attendue" }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    ),
  ).toBe(0);
});

test("une étape d’un ancien objectif ne confond pas sa révision avec celle du parent", async ({
  page,
}) => {
  await serve(page, "decision");
  await page.getByText(/Étapes d’un objectif précédent · 1/).click();
  await page
    .getByRole("button", { name: /Tracer un itinéraire d’une journée/ })
    .click();
  await expect(
    page.getByRole("region", { name: "Objectif modifié" }),
  ).toContainText("objectif précédent de la mission coordonnée");
  await expect(page.locator(".missions-page")).not.toContainText(
    "antérieure à la version 1",
  );
});

test("un essai en attente après plusieurs étapes ne remet pas la mission au début", async ({
  page,
}) => {
  await serve(page, "cours", (m) => {
    m.status = "queued";
  });
  await expect(page.locator(".missions-head .missions-pill")).toHaveText(
    "En attente",
  );
  await expect(page.locator(".missions-page")).not.toContainText(
    "Rien n’a encore démarré",
  );
});

test("une validation bloquée ne suggère pas de valider", async ({ page }) => {
  await serve(page, "resultat", (m) => {
    m.can.accept = null;
    m.acceptBlocked = "Le contrôle final du dossier intégré n’a pas réussi.";
  });
  const review = page.getByRole("region", { name: "À examiner" });
  await expect(review).toContainText("Validation bloquée");
  await expect(review).not.toContainText("avant de valider");
  await expect(
    review.getByRole("button", { name: "Valider la synthèse" }),
  ).toHaveCount(0);
});

test("la décision permet de lire l’étape interrompue sans la relancer", async ({
  page,
}) => {
  const ref = await serve(page, "decision");
  const review = page.getByRole("region", { name: "Décision attendue" });
  await review
    .getByRole("button", { name: "Voir l’étape interrompue" })
    .click();
  await expect(
    page.getByRole("heading", { level: 1, name: STEP_TITLE }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: "Reprendre après vérification du dossier",
    }),
  ).toBeVisible();
  expect(ref.commands).toEqual([]);
});

test("au plafond la synthèse reste validable et accorder des essais reste secondaire", async ({
  page,
}) => {
  const ref = await serve(page, "resultat", (m) => {
    m.tree = { used: 12, max: 12 };
  });
  const budget = page.getByRole("button", { name: "Accorder 4 essais" });
  await expect(
    page.getByRole("button", { name: "Valider la synthèse" }),
  ).toBeEnabled();
  await expect(budget).not.toHaveClass(/ez-btn-primary/);
  await expect(page.locator(".missions-next")).not.toContainText(
    "Rien ne repart",
  );
  expect(ref.commands).toEqual([]);
});

test("au plafond, le contrôle final et la validation acquise ne réclament pas d’essais", () => {
  const m = missionOf(ROOT_ID, "resultat");
  m.tree = { used: 12, max: 12 };
  for (const status of ["running", "accepted"] as const) {
    expect(budgetBlocksNext({ ...m, status })).toBe(false);
  }
  const waiting = missionOf(ROOT_ID, "decision");
  expect(budgetBlocksNext({ ...waiting, tree: m.tree })).toBe(false);
});
