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
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page.getByRole("button", { name: "Nouveau Bot", exact: true }).click();
}

async function deleteCharacter(page: Page, name: string) {
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page
    .getByRole("list", { name: "Bots", exact: true })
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
    page
      .getByRole("list", { name: "Bots", exact: true })
      .getByRole("button", { name, exact: true }),
  ).toHaveCount(0);
}

test("À votre tour classe les missions, filtre par Bot, revient à tous les Bots quand le Bot filtré est supprimé, et ouvre la mission", async ({
  page,
  context,
}) => {
  await page.route("**/api/agents/view*", (route) =>
    route.fulfill({ json: missionsView }),
  );
  const sent = commands(page);
  await page.goto("/");
  const name = "Sans tâche QA";
  await openNewCharacter(page);
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Créer le Bot", exact: true }).click();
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
    .getByRole("combobox", { name: "Bot", exact: true })
    .selectOption({ label: name });
  await expect(
    page.getByText("Rien à traiter pour ce Bot.", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("combobox", { name: "Bot", exact: true })
    .selectOption({ label: "Tous les Bots" });
  await expect(attention).toContainText("Mission synthétique en attente");

  // Deleting the filtered Bot elsewhere brings the list back to all Bots.
  await page
    .getByRole("combobox", { name: "Bot", exact: true })
    .selectOption({ label: name });
  await expect(
    page.getByText("Rien à traiter pour ce Bot.", { exact: true }),
  ).toBeVisible();
  const other = await context.newPage();
  await other.goto("/");
  await deleteCharacter(other, name);
  await other.close();
  await expect(attention).toContainText("Mission synthétique en attente");
  await expect(
    page.getByRole("combobox", { name: "Bot", exact: true }),
  ).toHaveValue("");

  // Each row is one button: the keyboard reaches it and opens it.
  const row = attention.getByRole("button", {
    name: /Mission synthétique en attente/,
  });
  await expect(row).toContainText("Répondre à la mission");
  await row.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("header strong")).toHaveText("Missions");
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

test("un modèle préremplit le Bot, enregistre ses consignes et ouvre un fil vide", async ({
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
  await page.getByLabel("Son rôle", { exact: true }).fill("W".repeat(60));
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  const custom = `${await instructions.inputValue()} Réponds en français.`;
  await instructions.fill(custom);
  await page.getByRole("button", { name: "Créer le Bot", exact: true }).click();

  await expect(
    page.getByRole("button", { name: "Ouvrir son fil", exact: true }),
  ).toBeVisible();
  const open = page.getByRole("button", {
    name: "Ouvrir son fil",
    exact: true,
  });
  await expect.soft(open).toBeFocused({ timeout: 1500 });
  await expect.soft(open).toBeInViewport({ ratio: 1, timeout: 1500 });
  await page.setViewportSize({ width: 1024, height: 800 });
  const role = page
    .getByRole("list", { name: "Bots", exact: true })
    .getByText("W".repeat(60), { exact: true });
  expect(
    await role.evaluate((el) => el.getBoundingClientRect().right),
  ).toBeLessThan(await open.evaluate((el) => el.getBoundingClientRect().left));
  await expect(instructions).toHaveValue(custom);
  await expect(
    page.getByRole("combobox", { name: "Style des réponses" }),
  ).toHaveValue("detailed");
  expect(sent.map((command) => command.type)).toEqual(["bot.create"]);

  await page
    .getByRole("button", { name: "Ouvrir son fil", exact: true })
    .click();
  await expect(page.locator(".ez-chat-head-name")).toHaveText(name);
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(page.locator(".ez-chat-head-name")).toHaveText(name);
  await expect(message).toHaveAttribute("placeholder", "Message");
  await expect(page.locator(".ez-chat-scroll > :not(.ez-chat-browser)")).toHaveCount(0);
  expect(sent.some((command) => command.type === "message.say")).toBe(false);

  await deleteCharacter(page, name);
});

test("une réponse perdue de bot.create rejoue le même identifiant sans doublon ni fuite locale", async ({
  page,
}) => {
  const sent = commands(page);
  let lost = false;
  await page.route("**/api/commands", async (route) => {
    if (route.request().postDataJSON().type !== "bot.create" || lost)
      return route.continue();
    lost = true;
    // The server applies the atomic creation; only its answer is lost.
    await route.fetch();
    await route.abort();
  });
  await page.goto("/");
  await openNewCharacter(page);
  await page.getByRole("button", { name: /Briefing/ }).click();
  const name = "Briefing QA";
  const secretNote = "Consigne atomique synthétique sans stockage local";
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page
    .getByRole("textbox", { name: /^Consignes personnelles/ })
    .fill(secretNote);
  await page.getByRole("button", { name: "Créer le Bot", exact: true }).click();

  await expect(page.getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "Réessayer la même action" }).click();
  await expect(
    page.getByRole("button", { name: "Ouvrir son fil", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: /^Consignes personnelles/ }),
  ).toHaveValue(secretNote);

  const creates = sent.filter((command) => command.type === "bot.create");
  expect(creates).toHaveLength(2);
  expect(creates[1].requestId).toBe(creates[0].requestId);
  expect(sent.filter((command) => command.type === "bot.update")).toHaveLength(
    0,
  );
  await expect(
    page
      .getByRole("list", { name: "Bots", exact: true })
      .getByRole("button", { name, exact: true }),
  ).toHaveCount(1);
  expect(
    await page.evaluate(
      (needle) =>
        Object.values(localStorage).some(
          (value) => typeof value === "string" && value.includes(needle),
        ),
      secretNote,
    ),
  ).toBe(false);

  await deleteCharacter(page, name);
});
