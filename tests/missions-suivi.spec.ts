import { test, expect, type Page } from "@playwright/test";
import type { AgentCommand, MissionDetail } from "../server/src/agent-protocol";
import { stepsOf } from "../src/missions/track";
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

test("un fil contradictoire explique le refus avant les actions de reprise", async ({
  page,
}) => {
  const reason = "Les fils enregistrés ne concordent pas. Aucun tour envoyé.";
  const ref = await serve(page, "decision", (mission) => {
    mission.children = mission.children.filter((step) => step.status !== "interrupted");
    mission.waiting = "Le tour du responsable reste sans résultat confirmé.";
    mission.attempts.at(-2)!.state = "interrupted";
    const last = mission.attempts.at(-1)!;
    last.state = "failed";
    last.startedAt = null;
    last.turnId = null;
    last.errorCode = "thread_refused";
    last.errorMessage = reason;
  });
  await expect(page.getByRole("alert").filter({ hasText: reason })).toBeVisible();
  await expect(page.getByText("Le tour du responsable reste sans résultat confirmé.")).toBeVisible();
  expect(ref.commands).toHaveLength(0);
});

test("le refus précédent du responsable laisse la place au résultat inconnu de l’étape", async ({
  page,
}) => {
  const reason = "Codex a refusé le fil du responsable.";
  const ref = await serve(page, "decision", (mission) => {
    const last = mission.attempts.at(-1)!;
    last.state = "failed";
    last.errorCode = "thread_refused";
    last.errorMessage = reason;
  });
  await expect(page.getByRole("heading", { name: "Décision attendue" })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: reason })).toHaveCount(0);
  expect(ref.commands).toHaveLength(0);
});

test("les étapes se rangent par version de l’objectif", () => {
  const { current, earlier } = stepsOf(missionOf(ROOT_ID, "decision"));
  expect(current.map((step) => step.id)).toEqual([
    "cx-arrets",
    "cx-vues",
    "cx-trajets",
  ]);
  expect(earlier.map((step) => step.id)).toEqual(["cx-journee"]);
});

test("en cours, le premier écran suit la hiérarchie du prototype : titre, contexte, étapes, commandes", async ({
  page,
}) => {
  for (const [width, height, title] of [
    [390, 844, "22px"],
    [1280, 800, "28px"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await serve(page, "cours");
    const h1 = page.getByRole("heading", { level: 1, name: ROOT_TITLE });
    await expect(h1).toHaveCSS("font-size", title);
    const context = page.locator(".missions-context");
    await expect(context).toHaveText("Guide de Charlevoix · avec Nova");
    const state = page.locator(".missions-run-state");
    await expect(state).toHaveText("En cours");
    const steps = page.getByRole("list", {
      name: "Étapes de l’objectif courant",
    });
    await expect(steps.getByRole("listitem")).toHaveCount(3);
    const active = steps.locator('[aria-current="step"]');
    await expect(active).toHaveCount(1);
    await expect(active).toContainText(STEP_TITLE);
    const stop = page.getByRole("button", { name: "Arrêter", exact: true });
    const order = [h1, context, state, steps, stop];
    const boxes = [];
    for (const item of order) {
      const box = await item.boundingBox();
      expect(box).not.toBeNull();
      boxes.push(box!);
    }
    for (let i = 1; i < boxes.length; i++)
      expect(boxes[i].y).toBeGreaterThan(boxes[i - 1].y);
    expect(boxes.at(-1)!.y + boxes.at(-1)!.height).toBeLessThanOrEqual(height);
    await expect(page.locator(".missions-run")).toHaveCount(1);
    await expect(page.locator(".missions-run")).toContainText("Arrêter");
    await expect(page.getByText(/^Essais locaux/)).toBeHidden();
    await expect(page.getByText(/Un guide de deux jours/)).toBeHidden();
    await expect(
      page.getByRole("list", { name: "États observés" }),
    ).toHaveCount(0);
    await page.getByText("Détails", { exact: true }).click();
    await expect(
      page.getByText("Budget partagé de l’arbre · 6/12"),
    ).toBeVisible();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("la fiche suit les statuts réels sans fin inventée ni validation automatique", async ({
  page,
}) => {
  const ref = await serve(page, "cours");
  await expect(page.locator(".missions-run-state")).toHaveText("En cours");
  const steps = page.getByRole("list", {
    name: "Étapes de l’objectif courant",
  });
  await expect(steps.getByRole("listitem")).toHaveCount(3);
  await expect(steps.getByText("À examiner", { exact: true })).toHaveCount(2);
  await expect(steps.locator('[aria-current="step"]')).toHaveText(
    /Calculer les trajets entre les arrêts\s*En cours/,
  );
  await expect(page.locator(".missions-page")).not.toContainText(/\d\s*%/);
  await expect(page.locator(".missions-track")).not.toContainText(
    /\d+ sur \d+/,
  );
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
  await page.getByText("Détails", { exact: true }).click();
  await expect(
    page.getByText(/^Mission directe · Objectif révision/),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Étapes" })).toHaveCount(0);
  await expect(page.getByRole("list", { name: /Étapes/ })).toHaveCount(0);
  await expect(page.locator(".missions-run")).not.toContainText("confiée");
  await expect(
    page.getByRole("button", { name: "Arrêter", exact: true }),
  ).toBeVisible();
});

test("à 320 px la fiche reste dans l’écran", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await serve(page, "decision");
  await expect(card(page, "Décision attendue")).toBeVisible();
  await expect(page.getByRole("heading", { name: ROOT_TITLE })).toHaveCSS(
    "font-size",
    "34px",
  );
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
  await expect(page.locator(".missions-run-state")).toHaveText("En attente");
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

test("sur téléphone, le formulaire et le refus précèdent les étapes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const ref = await serve(page, "decision");
  const steps = page.getByRole("heading", { name: "Étapes", exact: true });
  const edit = page.getByRole("button", { name: "Modifier l’objectif" });
  await edit.click();
  const field = page.getByLabel("Nouvel objectif");
  await expect(field).toBeVisible();
  expect((await field.boundingBox())!.y).toBeLessThan(
    (await steps.boundingBox())!.y,
  );
  await page.getByRole("button", { name: "Annuler la modification" }).click();
  await page.getByRole("button", { name: "Accorder 4 essais" }).click();
  const alert = page
    .getByRole("alert")
    .filter({ hasText: "Aucune commande attendue" });
  await expect(alert).toBeVisible();
  expect((await alert.boundingBox())!.y).toBeLessThan(
    (await steps.boundingBox())!.y,
  );
  expect(ref.commands.map((command) => command.type)).toEqual([
    "mission.budget",
  ]);
});

test.describe("quand la mission en cours attend une décision", () => {
  async function decide(page: Page, ref: { state: CharlevoixState }) {
    ref.state = "decision";
    await expect(card(page, "Décision attendue")).toBeVisible();
  }

  test("l’étape sélectionnée garde le focus et s’ouvre avec Entrée", async ({
    page,
  }) => {
    const ref = await serve(page, "cours");
    await page.getByRole("button", { name: STEP_TITLE }).focus();
    await decide(page, ref);
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { level: 1, name: STEP_TITLE }),
    ).toBeVisible();
    expect(ref.commands).toEqual([]);
  });

  test("« Modifier l’objectif » garde le focus et s’ouvre avec Entrée", async ({
    page,
  }) => {
    const ref = await serve(page, "cours");
    await page.getByRole("button", { name: "Modifier l’objectif" }).focus();
    await decide(page, ref);
    const action = await page
      .getByRole("button", { name: "Modifier l’objectif" })
      .boundingBox();
    const steps = await page
      .getByRole("heading", { name: "Étapes", exact: true })
      .boundingBox();
    expect(action!.y + action!.height).toBeLessThanOrEqual(steps!.y);
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Nouvel objectif")).toBeVisible();
    expect(ref.commands).toEqual([]);
  });

  test("l’objectif en cours de saisie garde son texte, la relance cochée et le focus", async ({
    page,
  }) => {
    const ref = await serve(page, "cours");
    await page.getByRole("button", { name: "Modifier l’objectif" }).click();
    const goal = page.getByLabel("Nouvel objectif");
    await goal.fill("objectif pour demain");
    await page.getByLabel("Relancer après enregistrement").check();
    await goal.focus();
    await decide(page, ref);
    await expect(goal).toHaveValue("objectif pour demain");
    await expect(
      page.getByLabel("Relancer après enregistrement"),
    ).toBeChecked();
    await expect(goal).toBeFocused();
    expect(ref.commands).toEqual([]);
  });

  test("l’activité des outils ouverte reste ouverte", async ({ page }) => {
    const ref = await serve(page, "cours");
    await page.getByText("Détails", { exact: true }).click();
    await page.getByText(/Activité des outils ·/).click();
    const event = page.getByText(/command ·/);
    await expect(event).toBeVisible();
    await decide(page, ref);
    await expect(page.getByText("Détails", { exact: true })).toBeHidden();
    await expect(page.getByRole("heading", { name: "Essais" })).toBeVisible();
    await expect(event).toBeVisible();
    expect(ref.commands).toEqual([]);
  });
});
