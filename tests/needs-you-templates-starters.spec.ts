import { expect, test, type Page } from "@playwright/test";

type Sent = { type: string; requestId: string };
/** Every app command the page posts, in order. */
function commands(page: Page) {
  const sent: Sent[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/commands") && request.method() === "POST")
      sent.push(request.postDataJSON());
  });
  return sent;
}

const missionsView = {
  rev: 1,
  projects: [],
  engine: { state: "unavailable", message: "Fixture sans appel IA" },
  queue: [],
  missions: [
    ["mission-attente", "Mission synthétique en attente", "waiting", null],
    ["mission-examen", "Mission synthétique à examiner", "review", null],
    ["mission-cours", "Mission synthétique en cours", "running", null],
    ["mission-etape", "Étape synthétique cachée", "waiting", "mission-attente"],
  ].map(([id, title, status, parentId]) => ({
    id,
    title,
    status,
    parentId,
    waiting: status === "waiting" ? "Choisir la source à garder." : null,
    originMessageId: null,
    projectId: "projet-synthetique",
    goalRev: 1,
    attemptsUsed: 0,
    maxAttempts: 3,
    threadId: null,
    acceptedAttemptId: null,
    createdAt: "2026-01-01T10:00:00.000Z",
    updatedAt: "2026-01-01T10:00:00.000Z",
    mode: "direct",
    lead: null,
    tree: null,
  })),
};

async function openNewCharacter(page: Page) {
  await page.getByRole("button", { name: "Personnages", exact: true }).click();
  await page
    .getByRole("button", { name: "Nouveau personnage", exact: true })
    .click();
}

async function deleteCharacter(page: Page, name: string) {
  await page.getByRole("button", { name: "Personnages", exact: true }).click();
  await page
    .locator(".character-tabs")
    .getByRole("button", { name, exact: true })
    .click();
  await page
    .getByRole("button", { name: "Examiner la suppression", exact: true })
    .click();
  await page
    .getByLabel(`Recopier le nom « ${name} »`, { exact: true })
    .fill(name);
  await page
    .getByRole("button", { name: `Supprimer définitivement ${name}` })
    .click();
  await expect(
    page.locator(".character-tabs").getByRole("button", { name, exact: true }),
  ).toHaveCount(0);
}

test("À votre tour classe les missions, filtre par personnage et ouvre la mission", async ({
  page,
}) => {
  await page.route("**/api/agents/view*", (route) =>
    route.fulfill({ json: missionsView }),
  );
  const sent = commands(page);
  await page.goto("/");
  const name = "Sans tâche QA";
  await openNewCharacter(page);
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page
    .getByRole("button", { name: "Créer le personnage", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Ouvrir son fil", exact: true }),
  ).toBeVisible();
  // A blank character keeps the single command it always had.
  expect(sent.map((command) => command.type)).toEqual(["bot.create"]);

  const inbox = page.getByRole("button", { name: /^À votre tour/ });
  await expect(inbox.locator(".count")).toHaveText(/^[1-9]\d*$/);
  await inbox.click();
  await expect(inbox).toHaveAttribute("aria-current", "page");
  await expect(
    page.getByRole("heading", { name: "À votre tour", exact: true }),
  ).toBeVisible();
  const attention = page.getByRole("list", { name: "À traiter" });
  const titles = await attention.locator("strong").allTextContents();
  const waiting = titles.indexOf("Mission synthétique en attente");
  expect(waiting).toBeGreaterThanOrEqual(0);
  expect(titles.indexOf("Mission synthétique à examiner")).toBeGreaterThan(
    waiting,
  );
  await expect(attention).toContainText("Choisir la source à garder.");
  await expect(page.getByRole("list", { name: "En cours" })).toContainText(
    "Mission synthétique en cours",
  );
  await expect(page.getByText("Étape synthétique cachée")).toHaveCount(0);

  await page
    .getByRole("combobox", { name: "Personnage", exact: true })
    .selectOption({ label: name });
  await expect(
    page.getByRole("heading", { name: "Tout est à jour.", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("combobox", { name: "Personnage", exact: true })
    .selectOption({ label: "Tous les personnages" });

  await attention
    .getByRole("button", { name: /Mission synthétique en attente/ })
    .click();
  await expect(page.locator("header strong")).toHaveText("Missions");

  await deleteCharacter(page, name);
});

test("À votre tour signale des missions indisponibles", async ({ page }) => {
  await page.route("**/api/agents/view*", (route) => route.abort());
  await page.goto("/");
  await page.getByRole("button", { name: /^À votre tour/ }).click();
  await expect(
    page.getByText("Les missions ne sont pas encore disponibles."),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Connexion interrompue. Cette liste peut ne plus être à jour.",
    ),
  ).toBeVisible();
});

test("un modèle préremplit le personnage, enregistre ses consignes et propose ses exemples", async ({
  page,
}) => {
  const sent = commands(page);
  await page.goto("/");
  await openNewCharacter(page);
  await page.getByRole("button", { name: /Veilleuse/ }).click();
  await expect(page.getByLabel("Son petit nom", { exact: true })).toHaveValue(
    "Veilleuse",
  );
  await expect(page.getByLabel("Son rôle", { exact: true })).toHaveValue(
    "Recherche sourcée et synthèses",
  );
  await expect(
    page.getByRole("combobox", { name: "Sa forme", exact: true }),
  ).toHaveValue("turnip");
  await expect(page.getByLabel("Sa couleur", { exact: true })).toHaveValue(
    "#2054f5",
  );
  await expect(
    page.getByRole("combobox", { name: "Style des réponses" }),
  ).toHaveValue("detailed");
  await expect(
    page.getByRole("combobox", { name: "Contexte relu" }),
  ).toHaveValue("long");
  const instructions = page.getByRole("textbox", {
    name: /^Consignes personnelles/,
  });
  await expect(instructions).toHaveValue(/^Tu fais des recherches fiables\./);
  const name = "Veilleuse QA";
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  const custom = `${await instructions.inputValue()} Réponds en français.`;
  await instructions.fill(custom);
  await page
    .getByRole("button", { name: "Créer le personnage", exact: true })
    .click();

  await expect(
    page.getByRole("button", { name: "Ouvrir son fil", exact: true }),
  ).toBeVisible();
  await expect(instructions).toHaveValue(custom);
  await expect(
    page.getByRole("combobox", { name: "Style des réponses" }),
  ).toHaveValue("detailed");
  expect(sent.map((command) => command.type)).toEqual([
    "bot.create",
    "bot.update",
  ]);

  await page
    .getByRole("button", { name: "Ouvrir son fil", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: `Salut, moi c’est ${name}.` }),
  ).toBeVisible();
  const example =
    "Fais une synthèse sourcée des tendances actuelles du télétravail au Québec.";
  await expect(
    page.locator(".ez-chat-suggestions").getByRole("button"),
  ).toHaveCount(4);
  await page.getByRole("button", { name: example }).click();
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(message).toHaveValue(example);
  await expect(message).toBeFocused();
  expect(sent.some((command) => command.type === "message.say")).toBe(false);
  await expect(
    page.getByRole("heading", { name: `Salut, moi c’est ${name}.` }),
  ).toBeVisible();
  await message.fill("");

  await deleteCharacter(page, name);
});

test("une réponse perdue après la création ne crée jamais un second personnage", async ({
  page,
}) => {
  const sent = commands(page);
  let lost = false;
  await page.route("**/api/commands", async (route) => {
    if (route.request().postDataJSON().type !== "bot.update" || lost)
      return route.continue();
    lost = true;
    // The server applies the change; only its answer is lost.
    await route.fetch();
    await route.abort();
  });
  await page.goto("/");
  await openNewCharacter(page);
  await page.getByRole("button", { name: /Briefing/ }).click();
  const name = "Briefing QA";
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page
    .getByRole("button", { name: "Créer le personnage", exact: true })
    .click();

  const alert = page.getByRole("alert").filter({ hasText: name });
  await expect(alert).toContainText(
    `${name} est créé, mais ses consignes ne sont pas encore enregistrées.`,
  );
  await expect(
    alert.getByRole("button", { name: "Ouvrir le personnage", exact: true }),
  ).toBeVisible();
  await alert.getByRole("button", { name: "Réessayer la même action" }).click();
  await expect(
    page.getByRole("button", { name: "Ouvrir son fil", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: /^Consignes personnelles/ }),
  ).toHaveValue(/^Tu aides à préparer et à résumer des réunions\./);

  const creates = sent.filter((command) => command.type === "bot.create");
  const updates = sent.filter((command) => command.type === "bot.update");
  expect(creates).toHaveLength(1);
  expect(updates).toHaveLength(2);
  expect(updates[1].requestId).toBe(updates[0].requestId);
  await expect(
    page.locator(".character-tabs").getByRole("button", { name, exact: true }),
  ).toHaveCount(1);

  await deleteCharacter(page, name);
});

test("la reprise de création survit au rechargement après une réponse perdue de bot.create", async ({
  page,
}) => {
  const sent = commands(page);
  let lost = false;
  await page.route("**/api/commands", async (route) => {
    if (route.request().postDataJSON().type !== "bot.create" || lost)
      return route.continue();
    lost = true;
    await route.fetch();
    await route.abort();
  });
  await page.goto("/");
  await openNewCharacter(page);
  await page.getByRole("button", { name: /Boussole/ }).click();
  const name = "Boussole Reload";
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page
    .getByRole("button", { name: "Créer le personnage", exact: true })
    .click();

  await expect(page.getByRole("alert")).toContainText(
    `Création de ${name} en attente de confirmation.`,
  );

  await page.reload();
  await openNewCharacter(page);
  const recovery = page.getByRole("alert");
  await expect(recovery).toContainText(
    `Création de ${name} en attente de confirmation.`,
  );
  await recovery
    .getByRole("button", { name: "Réessayer la même action" })
    .click();
  await expect(
    page.getByRole("button", { name: "Ouvrir son fil", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: /^Consignes personnelles/ }),
  ).toHaveValue(/^Tu aides à organiser la journée/);

  const creates = sent.filter((command) => command.type === "bot.create");
  expect(creates).toHaveLength(2);
  expect(creates[1].requestId).toBe(creates[0].requestId);
  await expect(
    page.locator(".character-tabs").getByRole("button", { name, exact: true }),
  ).toHaveCount(1);

  await deleteCharacter(page, name);
});

test("supprimer le personnage filtré dans À votre tour revient à tous les personnages", async ({
  page,
  context,
}) => {
  await page.route("**/api/agents/view*", (route) =>
    route.fulfill({ json: missionsView }),
  );
  await page.goto("/");
  const name = "Filtre Éphémère";
  await openNewCharacter(page);
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page
    .getByRole("button", { name: "Créer le personnage", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Ouvrir son fil", exact: true }),
  ).toBeVisible();

  await page.getByRole("button", { name: /^À votre tour/ }).click();
  await page
    .getByRole("combobox", { name: "Personnage", exact: true })
    .selectOption({ label: name });
  await expect(
    page.getByRole("heading", { name: "Tout est à jour.", exact: true }),
  ).toBeVisible();

  const other = await context.newPage();
  await other.goto("/");
  await deleteCharacter(other, name);
  await other.close();

  await expect(page.getByRole("list", { name: "À traiter" })).toContainText(
    "Mission synthétique en attente",
  );
  await expect(
    page.getByRole("combobox", { name: "Personnage", exact: true }),
  ).toHaveValue("");
});

test("une création dans un autre onglet n’efface pas la reprise en attente", async ({
  page,
  context,
}) => {
  const sent = commands(page);
  let lost = false;
  await page.route("**/api/commands", async (route) => {
    if (route.request().postDataJSON().type !== "bot.create" || lost)
      return route.continue();
    lost = true;
    await route.fetch();
    await route.abort();
  });

  const other = await context.newPage();
  await Promise.all([page.goto("/"), other.goto("/")]);
  await Promise.all([openNewCharacter(page), openNewCharacter(other)]);

  const nameA = "Clarté Onglet A";
  const nameB = "Compagnon Onglet B";
  await page.getByRole("button", { name: /Clarté/ }).click();
  await page.getByLabel("Son petit nom", { exact: true }).fill(nameA);
  await page
    .getByRole("button", { name: "Créer le personnage", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText(
    `Création de ${nameA} en attente de confirmation.`,
  );

  await other.getByLabel("Son petit nom", { exact: true }).fill(nameB);
  await other
    .getByRole("button", { name: "Créer le personnage", exact: true })
    .click();
  await expect(
    other.getByRole("button", { name: "Ouvrir son fil", exact: true }),
  ).toBeVisible();
  await other.close();

  await page.reload();
  await openNewCharacter(page);
  const recovery = page.getByRole("alert").filter({ hasText: nameA });
  await expect(recovery).toContainText(
    `Création de ${nameA} en attente de confirmation.`,
  );
  await recovery
    .getByRole("button", { name: "Réessayer la même action" })
    .click();
  await expect(
    page.getByRole("button", { name: "Ouvrir son fil", exact: true }),
  ).toBeVisible();

  const createsA = sent.filter((command) => command.type === "bot.create");
  expect(createsA).toHaveLength(2);
  expect(createsA[1].requestId).toBe(createsA[0].requestId);
  await expect(
    page
      .locator(".character-tabs")
      .getByRole("button", { name: nameA, exact: true }),
  ).toHaveCount(1);

  await deleteCharacter(page, nameA);
  await deleteCharacter(page, nameB);
});

test("supprimer un personnage purge sa reprise et ses consignes locales même formulaire ouvert", async ({
  page,
  context,
}) => {
  let lost = false;
  await page.route("**/api/commands", async (route) => {
    if (route.request().postDataJSON().type !== "bot.update" || lost)
      return route.continue();
    lost = true;
    await route.abort();
  });
  await page.goto("/");
  await openNewCharacter(page);
  await page.getByRole("button", { name: /Point fixe/ }).click();
  const name = "Point fixe Purge";
  const secretNote = "Consigne synthétique à purger immédiatement";
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page
    .getByRole("textbox", { name: /^Consignes personnelles/ })
    .fill(secretNote);
  await page
    .getByRole("button", { name: "Créer le personnage", exact: true })
    .click();

  await expect(page.getByRole("alert")).toContainText(
    `${name} est créé, mais ses consignes ne sont pas encore enregistrées.`,
  );

  const other = await context.newPage();
  await other.goto("/");
  await deleteCharacter(other, name);
  await other.close();

  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(
    await page.evaluate(
      (needle) =>
        Object.values(localStorage).some(
          (value) => typeof value === "string" && value.includes(needle),
        ),
      secretNote,
    ),
  ).toBe(false);
});

test("supprimer un personnage créé après réponse perdue de bot.create purge aussi les consignes", async ({
  page,
  context,
}) => {
  let lost = false;
  await page.route("**/api/commands", async (route) => {
    if (route.request().postDataJSON().type !== "bot.create" || lost)
      return route.continue();
    lost = true;
    await route.fetch();
    await route.abort();
  });
  await page.goto("/");
  await openNewCharacter(page);
  await page.getByRole("button", { name: /Veilleuse/ }).click();
  const name = "Veilleuse Perdue";
  const secretNote = "Consigne non confirmée à purger après suppression";
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page
    .getByRole("textbox", { name: /^Consignes personnelles/ })
    .fill(secretNote);
  await page
    .getByRole("button", { name: "Créer le personnage", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText(
    `Création de ${name} en attente de confirmation.`,
  );

  const other = await context.newPage();
  await other.goto("/");
  await deleteCharacter(other, name);
  await other.close();

  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(
    await page.evaluate(
      (needle) =>
        Object.values(localStorage).some(
          (value) => typeof value === "string" && value.includes(needle),
        ),
      secretNote,
    ),
  ).toBe(false);
});

test("le stockage local bloqué garde la reprise en mémoire au retour sur le formulaire", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get: () => ({
        get length() {
          return 0;
        },
        key: blocked,
        getItem: blocked,
        setItem: blocked,
        removeItem: blocked,
        clear: blocked,
      }),
    });
  });
  let lost = false;
  await page.route("**/api/commands", async (route) => {
    if (route.request().postDataJSON().type !== "bot.create" || lost)
      return route.continue();
    lost = true;
    await route.abort();
  });
  await page.goto("/");
  await openNewCharacter(page);
  const name = "Mémoire Secours";
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page
    .getByRole("button", { name: "Créer le personnage", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText(
    `Création de ${name} en attente de confirmation.`,
  );

  await page.getByRole("button", { name: /^À votre tour/ }).click();
  await openNewCharacter(page);
  const recovery = page.getByRole("alert").filter({ hasText: name });
  await expect(recovery).toBeVisible();
  await recovery
    .getByRole("button", { name: "Abandonner cette reprise", exact: true })
    .click();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("une clé discordante est nettoyée et chaque erreur reste isolée à sa reprise", async ({
  page,
}) => {
  await page.goto("/");
  const spaceId = await page.evaluate(async () => {
    const view = await (await fetch("/api/view")).json();
    const knownBotIds = [
      ...view.bots.map((b: { id: string }) => b.id),
      ...view.purged.botIds,
    ];
    const make = (reqId: string, name: string) =>
      JSON.stringify({
        create: {
          type: "bot.create",
          requestId: reqId,
          name,
          title: "",
          shape: "sprout",
          color: "#8de343",
        },
        behavior: {
          instructions: "",
          replyStyle: "concise",
          contextSize: "short",
        },
        templateId: null,
        created: null,
        updateRequestId: `${reqId}-upd`,
        knownBotIds,
      });
    localStorage.setItem(
      `mimobot:${view.spaceId}:character-create:cle-fausse-1234`,
      make("req-different-9999", "Fantôme"),
    );
    localStorage.setItem(
      `mimobot:${view.spaceId}:character-create:req-alpha-1234`,
      make("req-alpha-1234", "Alpha Isolé"),
    );
    localStorage.setItem(
      `mimobot:${view.spaceId}:character-create:req-bravo-1234`,
      make("req-bravo-1234", "Bravo Isolé"),
    );
    return view.spaceId as string;
  });

  await page.route("**/api/commands", async (route) => {
    if (route.request().postDataJSON().requestId === "req-alpha-1234")
      return route.abort();
    return route.continue();
  });

  await openNewCharacter(page);
  await expect(page.getByText("Fantôme")).toHaveCount(0);
  expect(
    await page.evaluate(
      (id) =>
        localStorage.getItem(`mimobot:${id}:character-create:cle-fausse-1234`),
      spaceId,
    ),
  ).toBeNull();

  const alpha = page.getByRole("alert").filter({ hasText: "Alpha Isolé" });
  const bravo = page.getByRole("alert").filter({ hasText: "Bravo Isolé" });
  await expect(alpha).toBeVisible();
  await expect(bravo).toBeVisible();

  await alpha.getByRole("button", { name: "Réessayer la même action" }).click();
  await expect(alpha).toContainText("Connexion interrompue");
  await expect(bravo).not.toContainText("Connexion interrompue");

  await alpha
    .getByRole("button", { name: "Abandonner cette reprise", exact: true })
    .click();
  await bravo
    .getByRole("button", { name: "Abandonner cette reprise", exact: true })
    .click();
  await expect(page.getByRole("alert")).toHaveCount(0);
});
