import { test, expect, type Page } from "@playwright/test";
import type { AgentCommand, MissionDetail } from "../server/src/agent-protocol";
import { budgetReached, stepsOf, tallyOf } from "../src/missions/track";
import {
  missionOf,
  ROOT_ID,
  viewOf,
  type CharlevoixState,
} from "./fixtures/charlevoix-mission";

const ROOT_TITLE = /Guide de voyage · Baie-Saint-Paul et La Malbaie/;
const STEP_TITLE = /Calculer les trajets entre les arrêts/;

const card = (page: Page, heading: string) =>
  page
    .locator(".missions-card")
    .filter({ has: page.getByRole("heading", { name: heading }) });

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
  await expect(card(page, "Décision attendue")).toContainText(
    "« Calculer les trajets entre les arrêts » s’est arrêtée sans résultat confirmé.",
  );
  await expect(steps).toContainText("Résultat inconnu");
  await expect(
    page.getByRole("button", { name: "Arrêter", exact: true }),
  ).toBeVisible();

  await expect(page.locator(".missions-pill")).toHaveCount(0);

  ref.state = "resultat";
  await expect(page.locator(".missions-eyebrow")).toHaveText(
    "Guide de Charlevoix · À examiner",
  );
  await expect(page.locator(".missions-page")).not.toContainText("Validé");
  await expect(
    page.getByRole("button", { name: "Valider la synthèse", exact: true }),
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
  await expect(page.locator(".missions-eyebrow")).toHaveText(
    "Guide de Charlevoix · Résultat inconnu",
  );
  const parent = card(page, "Mission parente");
  await expect(parent).toContainText("Décision 4 · Objectif courant");
  // The resume stays a button for the person; nothing starts by itself.
  await expect(
    page.getByRole("button", {
      name: "Reprendre après vérification du dossier",
    }),
  ).toBeVisible();
  const back = parent.getByRole("button", { name: ROOT_TITLE });
  await back.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { level: 1, name: ROOT_TITLE }),
  ).toBeVisible();
});

test("en attente de décision, le budget chiffré reste affiché sans mise en avant", async ({
  page,
}) => {
  await serve(page, "decision", (mission) => {
    mission.tree = { used: 12, max: 12 };
    mission.children = [];
    mission.waiting = "Budget commun atteint.";
  });
  await expect(card(page, "Décision attendue")).toContainText(
    "Budget commun atteint.",
  );
  await expect(
    page.getByRole("button", { name: "Accorder 4 essais" }),
  ).not.toHaveClass(/ez-btn-primary/);
  await expect(
    page.getByText("Budget partagé de l’arbre · 12/12"),
  ).toBeVisible();
  await expect(page.getByText("Budget d’essais atteint")).toHaveCount(0);
  await expect(page.getByText(/Détails techniques/)).toHaveCount(0);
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
  await expect(card(page, "Décision attendue")).toBeVisible();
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
  await expect(card(page, "Mission parente")).toContainText(
    "Décision 1 · Objectif précédent",
  );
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
  await expect(page.locator(".missions-eyebrow")).toHaveText(
    "Guide de Charlevoix · En attente",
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
  await expect(page.getByRole("status")).toHaveText(
    "Validation bloquée · Le contrôle final du dossier intégré n’a pas réussi.",
  );
  await expect(
    page.getByRole("button", { name: "Valider la synthèse" }),
  ).toHaveCount(0);
});

test("la décision mène à l’étape interrompue par la liste des étapes, sans la relancer", async ({
  page,
}) => {
  const ref = await serve(page, "decision");
  await expect(
    page.getByRole("button", { name: "Voir l’étape interrompue" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: STEP_TITLE }).click();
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
  await expect(
    page.getByText("Budget partagé de l’arbre · 12/12"),
  ).toBeVisible();
  expect(ref.commands).toEqual([]);
});
