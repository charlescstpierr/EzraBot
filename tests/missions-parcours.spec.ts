import { test, expect, type Page } from "@playwright/test";
import type {
  AgentCommand,
  AgentsView,
  MissionDetail,
  MissionResponse,
} from "../server/src/agent-protocol";
import type { AppView, MessageView } from "../server/src/protocol";

const project = {
  id: "qa-project",
  name: "Projet de recette",
  path: "/tmp/ezra-qa-project",
  git: true,
  checkCommand: ["npm", "test"],
  archived: false,
  createdAt: "2026-01-01",
  leadBotId: null,
};
function mission(): MissionDetail {
  return {
    id: "qa-mission",
    projectId: project.id,
    title: "Mission de recette contrôlée",
    originMessageId: null,
    status: "waiting",
    goalRev: 1,
    attemptsUsed: 1,
    maxAttempts: 3,
    threadId: null,
    acceptedAttemptId: null,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    mode: "coordinated",
    parentId: null,
    lead: null,
    waiting: "Choisir la prochaine étape",
    tree: { used: 4, max: 8 },
    goals: [
      {
        rev: 1,
        text: "Un objectif explicite",
        createdAt: "2026-01-01",
        origin: "person",
        decisionId: null,
      },
    ],
    attempts: [],
    events: [
      {
        id: "qa-event",
        attemptId: "qa-attempt",
        seq: 1,
        at: "2026-01-01",
        kind: "blocked_tool",
        data: { message: "Outil refusé dans cette fixture" },
      },
    ],
    eventsOmitted: 2,
    can: {
      stop: false,
      resume: false,
      continue: true,
      revise: true,
      review: false,
      accept: null,
      budget: true,
      authorize: null,
      inspect: null,
    },
    authorizeBlocked: null,
    inspectWarning: null,
    acceptBlocked: "Contrôle non confirmé",
    live: null,
    children: [],
    decisions: [
      {
        id: "qa-decision",
        n: 1,
        attemptId: "qa-attempt",
        attemptN: 1,
        goalRev: 1,
        kind: null,
        decision: null,
        raw: "Décision brute de recette",
        outcome: "refused",
        refusal: "Décision illisible",
        childId: null,
        createdAt: "2026-01-01",
      },
    ],
    origin: null,
    parent: null,
    tokens: { total: 12, unknownAttempts: 1 },
    synthesis: null,
  };
}
async function fixtures(page: Page, detail = mission()) {
  const view: AgentsView = {
    rev: 1,
    projects: [project],
    missions: [],
    engine: { state: "unavailable", message: "Fixture sans appel IA" },
    queue: [],
  };
  await page.route("**/api/agents/view*", (route) =>
    route.fulfill({ json: view }),
  );
  await page.route("**/api/agents/missions/*", (route) =>
    route.fulfill({
      json: {
        rev: view.rev,
        mission: detail,
        project,
      } satisfies MissionResponse,
    }),
  );
  return view;
}
async function newMission(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Missions", exact: true }).click();
  await page
    .getByRole("button", { name: "Nouvelle mission", exact: true })
    .click();
}

async function propose(page: Page, coordinated = false) {
  const proposal: MessageView = {
    id: "qa-proposal",
    threadBotId: "mino",
    role: "assistant",
    botId: "mino",
    text: "Proposition de recette",
    workId: "",
    attachments: [],
    mentions: [],
    createdAt: "2026-01-01",
    stamp: null,
    taskStep: null,
    trigger: null,
    handoff: {
      goal: "Vérifier une proposition",
      coordinated,
      why: "Travail dans le dossier autorisé",
    },
    visualsAllowed: false,
  };
  await page.route("**/api/view*", async (route) => {
    const response = await route.fetch();
    const app: AppView = await response.json();
    app.activeBotId = proposal.threadBotId;
    app.messages = [proposal];
    await route.fulfill({ json: app });
  });
  return proposal;
}

test("préparer ne démarre rien et un résultat inconnu garde la même commande", async ({
  page,
}) => {
  const detail = mission();
  const view = await fixtures(page, detail);
  const commands: AgentCommand[] = [];
  await page.route("**/api/agents/commands", async (route) => {
    commands.push(route.request().postDataJSON());
    if (commands.length === 1) return route.abort();
    view.missions = [detail];
    view.rev++;
    return route.fulfill({
      json: { ok: true, id: detail.id, replayed: true, view },
    });
  });
  await newMission(page);
  expect(commands).toHaveLength(0);
  await expect(page.getByLabel("Dossier de la mission")).toHaveValue("");
  await page.getByLabel("Dossier de la mission").selectOption(project.id);
  await page.getByLabel("Objectif à confier").fill("Préparer la recette");
  await page
    .getByLabel("Organisation de la mission")
    .selectOption("coordinated");
  const lead = page.getByLabel("Responsable de la mission");
  await expect(lead.locator('option[value="mino"]')).toHaveCount(0);
  await lead.selectOption({ label: "Nova" });
  // A double click on « Vérifier » shows the summary and confirms nothing.
  await page.getByRole("button", { name: "Vérifier", exact: true }).dblclick();
  await expect(
    page.getByRole("heading", { name: /Étape 2 sur 2/ }),
  ).toBeVisible();
  const review = page.locator(".missions-review");
  await expect(review).toContainText("Préparer la recette");
  await expect(review).toContainText(project.name);
  await expect(review).toContainText(project.path);
  await expect(review).toContainText("Nova responsable");
  expect(commands).toHaveLength(0);
  await page.locator(".missions-form").evaluate((form: HTMLFormElement) => {
    form.requestSubmit();
    form.requestSubmit();
  });
  await expect(page.getByRole("alert")).toContainText("inconnu");
  await expect(
    page.getByRole("button", { name: "Modifier", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Confier la mission", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Fermer la préparation" }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Réessayer le même envoi" }).click();
  await expect(
    page.getByRole("heading", { name: detail.title, exact: true }),
  ).toBeVisible();
  expect(commands).toHaveLength(2);
  expect(commands[1]).toEqual(commands[0]);
  expect(commands[0]).toMatchObject({
    type: "mission.create",
    mode: "coordinated",
    leadBotId: "nova",
  });
  await expect(page.getByText("Essais locaux · 1/3")).toBeVisible();
  await expect(page.getByText("Budget partagé de l’arbre · 4/8")).toBeVisible();
  await expect(page.getByText(/consommation inconnue pour 1/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Arrêter", exact: true }),
  ).toHaveCount(0);
  await page
    .getByText("Décision 1 · illisible · refusée", { exact: true })
    .click();
  await expect(
    page.getByText("Décision brute de recette", { exact: true }),
  ).toBeVisible();
  await page
    .getByText("Activité des outils · 1 événements", { exact: true })
    .click();
  await page
    .getByText("blocked_tool · 2026-01-01 · #1", { exact: true })
    .click();
  await expect(page.getByText(/Outil refusé dans cette fixture/)).toBeVisible();
});

test("une précision, une révision sans relance et un refus restent distincts", async ({
  page,
}) => {
  const detail = mission();
  const view = await fixtures(page, detail);
  view.missions = [detail];
  const commands: AgentCommand[] = [];
  await page.route("**/api/agents/commands", (route) => {
    commands.push(route.request().postDataJSON());
    return route.fulfill({
      status: 409,
      json: {
        ok: false,
        code: "state",
        message: "Refus de recette persistant",
        view,
      },
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Missions", exact: true }).click();
  await page.getByRole("button", { name: new RegExp(detail.title) }).click();
  await page
    .getByRole("button", { name: "Préciser à Mino", exact: true })
    .click();
  await page.getByLabel("Précision pour Mino").fill("Garder la contrainte");
  await page
    .getByRole("button", { name: "Envoyer la précision", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText(
    "state · Refus de recette persistant",
  );
  expect(commands[0]).toMatchObject({
    type: "mission.continue",
    note: "Garder la contrainte",
  });
  await page
    .getByRole("button", { name: "Modifier l’objectif", exact: true })
    .click();
  await page.getByLabel("Nouvel objectif").fill("Objectif révisé");
  await expect(
    page.getByLabel("Relancer après enregistrement"),
  ).not.toBeChecked();
  await page
    .getByRole("button", { name: "Enregistrer l’objectif", exact: true })
    .click();
  await expect.poll(() => commands.length).toBe(2);
  expect(commands[1]).toMatchObject({
    type: "mission.revise",
    goal: "Objectif révisé",
    start: false,
  });
  await expect(page.getByLabel("Nouvel objectif")).toHaveValue(
    "Objectif révisé",
  );
});

test("la proposition conserve son origine et ouvre la mission dédupliquée", async ({
  page,
}) => {
  const detail = mission();
  detail.originMessageId = "qa-proposal";
  const view = await fixtures(page, detail);
  const proposal = await propose(page);
  const commands: AgentCommand[] = [];
  await page.route("**/api/agents/commands", (route) => {
    commands.push(route.request().postDataJSON());
    view.missions = [detail];
    view.rev++;
    return route.fulfill({ json: { ok: true, id: detail.id, view } });
  });
  await page.goto("/");
  const card = page.getByRole("region", { name: "Mission avec Mino" });
  await expect(
    card.getByRole("heading", { name: "Vérifier une proposition" }),
  ).toBeVisible();
  await expect(card.getByLabel("Objectif à confier")).toHaveCount(0);
  const prepare = card.getByRole("button", { name: "Préparer la mission" });
  await prepare.click();
  await expect(
    card.getByRole("heading", { name: /^Étape 1 sur 2/ }),
  ).toBeFocused();
  await card.getByRole("button", { name: "Fermer la préparation" }).click();
  await expect(card.getByLabel("Objectif à confier")).toHaveCount(0);
  await expect(prepare).toBeFocused();
  await prepare.click();
  await expect(card.getByLabel("Objectif à confier")).toHaveValue(
    "Vérifier une proposition",
  );
  await expect(
    card.getByRole("button", { name: "Confier la mission", exact: true }),
  ).toHaveCount(0);
  await card.getByLabel("Dossier de la mission").selectOption(project.id);
  await card.getByRole("button", { name: "Vérifier", exact: true }).click();
  await expect(card.locator(".missions-review")).toContainText(
    "Vérifier une proposition",
  );
  await expect(card.locator(".missions-review")).toContainText("Un exécutant");
  expect(commands).toHaveLength(0);
  await page.waitForTimeout(600);
  await card
    .getByRole("button", { name: "Confier la mission", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: detail.title, exact: true }),
  ).toBeVisible();
  expect(commands[0]).toMatchObject({
    type: "mission.create",
    origin: { messageId: proposal.id },
  });
  await page.locator(".threads").getByRole("button", { name: /Mino/ }).click();
  await expect(
    card.getByRole("button", { name: /Consulter la mission/ }),
  ).toBeVisible();
  await expect(
    card.getByRole("button", { name: "Confier la mission", exact: true }),
  ).toHaveCount(0);
});

test("le retour garde la saisie et un dossier retiré bloque la confirmation", async ({
  page,
}) => {
  const view = await fixtures(page);
  const commands: AgentCommand[] = [];
  await page.route("**/api/agents/commands", (route) => {
    commands.push(route.request().postDataJSON());
    view.projects = [{ ...project, archived: true }];
    view.rev++;
    return route.fulfill({
      status: 409,
      json: {
        ok: false,
        code: "state",
        message: "Ce projet est retiré de Mino.",
        view,
      },
    });
  });
  await newMission(page);
  const goal = page.getByLabel("Objectif à confier");
  const folder = page.getByLabel("Dossier de la mission");
  const verify = page.getByRole("button", { name: "Vérifier", exact: true });
  const prepare = page.getByRole("heading", { name: /Étape 1 sur 2/ });
  await verify.click();
  await expect(prepare).toBeVisible();
  await folder.selectOption(project.id);
  await goal.fill("   ");
  await verify.click();
  await expect(prepare).toBeVisible();
  expect(
    await goal.evaluate((field: HTMLTextAreaElement) => field.validity.valid),
  ).toBe(false);
  await page
    .getByLabel("Organisation de la mission")
    .selectOption("coordinated");
  await goal.fill("Préparer le guide de Charlevoix");
  await verify.click();
  await expect(prepare).toBeVisible();
  await page.getByLabel("Organisation de la mission").selectOption("direct");
  await verify.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: /Étape 2 sur 2/ }),
  ).toBeFocused();
  await page.getByRole("button", { name: "Modifier", exact: true }).click();
  await expect(prepare).toBeFocused();
  await expect(goal).toHaveValue("Préparer le guide de Charlevoix");
  await expect(folder).toHaveValue(project.id);
  await expect(page.getByLabel("Organisation de la mission")).toHaveValue(
    "direct",
  );
  await verify.click();
  expect(commands).toHaveLength(0);
  const confirm = page.getByRole("button", {
    name: "Confier la mission",
    exact: true,
  });
  await confirm.click();
  await expect(page.getByRole("alert")).toContainText(
    "state · Ce projet est retiré de Mino.",
  );
  await expect(
    page.locator(".missions-form").getByRole("status"),
  ).toContainText("Ce dossier n’est plus disponible");
  await expect(confirm).toBeDisabled();
  await page.getByRole("button", { name: "Modifier", exact: true }).click();
  await expect(folder.locator(`option[value="${project.id}"]`)).toHaveCount(0);
  expect(commands).toHaveLength(1);
});

test.describe("au toucher", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("ouvrir la préparation dans le fil montre le champ de l’objectif", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await fixtures(page);
    const proposal = await propose(page, true);
    proposal.text =
      "Je vous propose deux journées au bord du fleuve. Voici le trajet que je peux préparer, avec les arrêts et les horaires pour chaque visite.";
    await page.goto("/");
    const prepare = page.getByRole("button", { name: "Préparer la mission" });
    await prepare.tap();
    await expect(page.getByLabel("Objectif à confier")).toBeInViewport({
      ratio: 1,
    });
    await page.getByRole("button", { name: "Fermer la préparation" }).tap();
    await expect(prepare).toBeFocused();
    await expect(prepare).toBeInViewport({ ratio: 1 });
  });

  async function doubleTap(page: Page, shift = 0) {
    const verify = page.getByRole("button", { name: "Vérifier", exact: true });
    await verify.scrollIntoViewIfNeeded();
    const box = await verify.boundingBox();
    const x = box!.x + box!.width / 2,
      y = box!.y + box!.height / 2;
    await page.touchscreen.tap(x, y);
    await page.waitForTimeout(120);
    await page.touchscreen.tap(x + shift, y);
    return { x, y };
  }

  for (const coordinated of [false, true])
    test(`deux touchers sur « Vérifier » ne confient rien depuis le fil (${coordinated ? "coordonnée" : "directe"})`, async ({
      page,
    }) => {
      await fixtures(page);
      await propose(page, coordinated);
      const commands: AgentCommand[] = [];
      await page.route("**/api/agents/commands", (route) => {
        commands.push(route.request().postDataJSON());
        return route.abort();
      });
      await page.goto("/");
      const card = page.getByRole("region", { name: "Mission avec Mino" });
      await card.getByRole("button", { name: "Préparer la mission" }).tap();
      await card.getByLabel("Dossier de la mission").selectOption(project.id);
      if (coordinated)
        await card
          .getByLabel("Responsable de la mission")
          .selectOption({ label: "Nova" });
      const confirm = card.getByRole("button", {
        name: "Confier la mission",
        exact: true,
      });
      const { x, y } = await doubleTap(page, 21);
      await expect(confirm).toBeVisible();
      await page.waitForTimeout(200);
      expect(commands).toHaveLength(0);
      await page.waitForTimeout(600);
      await page.touchscreen.tap(x + 21, y);
      await expect.poll(() => commands.length).toBe(1);
      expect(commands[0]).toMatchObject({
        type: "mission.create",
        mode: coordinated ? "coordinated" : "direct",
      });
    });

  test("deux touchers sur « Vérifier » ne ferment pas la préparation depuis Missions", async ({
    page,
  }) => {
    await fixtures(page);
    await page.goto("/");
    await page.getByRole("button", { name: "Ouvrir le menu" }).click();
    await page.getByRole("button", { name: "Missions", exact: true }).click();
    await page
      .getByRole("button", { name: "Nouvelle mission", exact: true })
      .click();
    await page.getByLabel("Objectif à confier").fill("Préparer la recette");
    await page.getByLabel("Dossier de la mission").selectOption(project.id);
    await page
      .getByLabel("Organisation de la mission")
      .selectOption("coordinated");
    await page
      .getByLabel("Responsable de la mission")
      .selectOption({ label: "Nova" });
    await doubleTap(page);
    await expect(
      page.getByRole("heading", { name: /Étape 2 sur 2/ }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Fermer la préparation" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Modifier", exact: true }).tap();
    await expect(page.getByLabel("Objectif à confier")).toHaveValue(
      "Préparer la recette",
    );
    await expect(page.getByLabel("Dossier de la mission")).toHaveValue(
      project.id,
    );
  });
});
