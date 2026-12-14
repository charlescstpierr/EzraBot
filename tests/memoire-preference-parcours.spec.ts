import { mkdirSync } from "node:fs";
import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
} from "@playwright/test";
import type { PcView } from "../server/src/tools-protocol";

const BASE = process.env.MINO_QA_PREFERENCE_URL ?? "http://127.0.0.1:4397";
const EVIDENCE =
  process.env.MINO_QA_EVIDENCE ?? "test-results/memoire-preference";
const HEADERS = { origin: BASE, "x-mino-csrf": "test-only-token" };

const pcView = async (request: APIRequestContext): Promise<PcView> =>
  (await request.get(`${BASE}/api/view`)).json();

async function command(
  request: APIRequestContext,
  route: "commands" | "memory/commands",
  data: Record<string, unknown>,
) {
  const response = await request.post(`${BASE}/api/${route}`, {
    headers: HEADERS,
    data: { requestId: crypto.randomUUID(), ...data },
  });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

async function newCharacter(request: APIRequestContext, name: string) {
  const created = await command(request, "commands", {
    type: "bot.create",
    name,
    title: "Bot de recette",
    shape: "radish",
    color: "#8de343",
  });
  return created.result.botId as string;
}

const botOf = async (request: APIRequestContext, botId: string) =>
  (await pcView(request)).bots.find((bot) => bot.id === botId);
const scopeOf = async (request: APIRequestContext, botId: string) =>
  (await pcView(request)).memory.scopes.find((scope) => scope.botId === botId);

async function enable(
  request: APIRequestContext,
  botId: string,
  label: string,
) {
  await command(request, "memory/commands", {
    type: "memory.enable",
    botId,
    label,
    acknowledged: true,
  });
  await expect
    .poll(async () => (await scopeOf(request, botId))?.state)
    .toBe("active");
}

async function switchTo(page: Page, name: string) {
  await page
    .locator(".threads")
    .getByRole("button", { name: new RegExp(`^${name}`) })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
}
async function openThread(page: Page, name: string) {
  await page.goto(BASE);
  await switchTo(page, name);
}

async function ask(page: Page, text: string): Promise<Locator> {
  const replies = page.locator(".ez-chat-assistant");
  const before = await replies.count();
  await page.getByRole("textbox", { name: "Message", exact: true }).fill(text);
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(replies).toHaveCount(before + 1);
  return page.locator(".ez-chat-user").filter({ hasText: text }).last();
}

const cardOf = (bubble: Locator) =>
  bubble.getByRole("region", { name: /^Retenir cette préférence pour/ });
const SIZE = { width: 1280, height: 1100 };
test.use({ viewport: SIZE, video: { mode: "on", size: SIZE } });
test.beforeAll(() => mkdirSync(EVIDENCE, { recursive: true }));

test("mémoire locale : une correction propose une préférence modifiable, écrite une seule fois même après un double clic et un changement de page", async ({
  page,
  request,
}) => {
  const botId = await newCharacter(request, "Pimprenelle");
  await openThread(page, "Pimprenelle");

  const ordinary = await ask(
    page,
    "Fais-moi un tableau des légumes de saison.",
  );
  await expect(cardOf(ordinary)).toHaveCount(0);

  const asked = await ask(page, "Non, je préfère les réponses courtes");
  const card = cardOf(asked);
  await expect(card).toContainText("Je préfère les réponses courtes");
  await expect(card).toContainText("après votre confirmation.");
  for (const name of [
    "Retenir pour ce personnage",
    "Modifier",
    "Juste cette fois",
  ])
    await expect(card.getByRole("button", { name, exact: true })).toBeEnabled();
  await page
    .locator(".ez-chat-scroll")
    .screenshot({ path: `${EVIDENCE}/apres-01-proposition-locale.png` });

  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await expect(page.locator(".ez-chat")).toHaveCount(0);
  await switchTo(page, "Pimprenelle");
  const again = cardOf(
    page.locator(".ez-chat-user").filter({ hasText: "Non, je préfère" }),
  );
  await again.getByRole("button", { name: "Modifier", exact: true }).click();
  await again
    .getByRole("textbox", { name: "Texte de la préférence" })
    .fill("Je préfère les réponses courtes, en trois phrases au plus.");
  await again
    .getByRole("button", { name: "Retenir pour ce personnage" })
    .dblclick();
  const done = page
    .locator(".ez-chat-user")
    .filter({ hasText: "Non, je préfère" })
    .getByRole("status");
  await expect(done).toContainText(
    "Retenu pour Pimprenelle dans ses souvenirs.",
  );
  expect((await botOf(request, botId))?.memories.map((m) => m.text)).toEqual([
    "Je préfère les réponses courtes, en trois phrases au plus.",
  ]);
  await page
    .locator(".ez-chat-scroll")
    .screenshot({ path: `${EVIDENCE}/apres-02-retenu-local.png` });
});

test("remplacement : les deux formulations sont montrées, et une modification concurrente n’écrase rien", async ({
  page,
  request,
}) => {
  const botId = await newCharacter(request, "Ciboulette");
  await command(request, "commands", {
    type: "memory.create",
    botId,
    text: "Préfère les réponses longues.",
  });
  await openThread(page, "Ciboulette");
  const asked = await ask(
    page,
    "Arrête de me faire des réponses aussi longues. Je préfère des réponses courtes avec des tableaux.",
  );
  const card = cardOf(asked);
  await card
    .getByRole("combobox", { name: "Souvenir concerné" })
    .selectOption({ label: "Remplacer : Préfère les réponses longues." });
  await expect(card.locator(".ez-preference-change")).toContainText(
    "AvantPréfère les réponses longues.AprèsArrête de me faire des réponses aussi longues. Je préfère des réponses courtes avec des tableaux.",
  );
  await card.screenshot({ path: `${EVIDENCE}/apres-03-remplacement.png` });

  const [memory] = (await botOf(request, botId))?.memories ?? [];
  await command(request, "commands", {
    type: "memory.update",
    botId,
    memoryId: memory?.id,
    text: "Préfère les réponses moyennes.",
    baseUpdatedAt: memory?.updatedAt,
  });
  await card
    .getByRole("button", { name: "Retenir pour ce personnage" })
    .click();
  await expect(card.getByRole("alert")).toContainText("Rien n’a été écrasé.");
  await expect(card.locator(".ez-preference-change")).toContainText(
    "AvantPréfère les réponses moyennes.",
  );
  expect((await botOf(request, botId))?.memories.map((m) => m.text)).toEqual([
    "Préfère les réponses moyennes.",
  ]);
  await card
    .getByRole("button", { name: "Retenir pour ce personnage" })
    .click();
  await expect(asked.getByRole("status")).toContainText(
    "Retenu pour Ciboulette",
  );
  expect((await botOf(request, botId))?.memories.map((m) => m.text)).toEqual([
    "Arrête de me faire des réponses aussi longues. Je préfère des réponses courtes avec des tableaux.",
  ]);
});

test("Honcho : le refus n’écrit rien, la confirmation crée une déclaration rappelée au tour suivant, et rien ne passe à un autre Bot", async ({
  page,
  request,
}) => {
  const botId = await newCharacter(request, "Estragon");
  const otherId = await newCharacter(request, "Aneth");
  await enable(request, botId, "Cuisine d’Estragon");
  await openThread(page, "Estragon");

  const declined = await ask(page, "Je préfère les réponses détaillées.");
  const declinedCard = cardOf(declined);
  await expect(declinedCard).toContainText(
    "Même si vous refusez, votre message suit le traitement habituel de Honcho.",
  );
  await declinedCard.getByRole("button", { name: "Juste cette fois" }).click();
  await expect(declined.getByRole("status")).toContainText(
    "Honcho traite toujours votre message.",
  );
  expect((await scopeOf(request, botId))?.declarations).toEqual([]);

  const asked = await ask(page, "Pour les comparaisons, présente un tableau");
  const card = cardOf(asked);
  await expect(card).toContainText("mémoire Honcho « Cuisine d’Estragon »");
  await card.screenshot({
    path: `${EVIDENCE}/apres-04-proposition-honcho.png`,
  });

  await switchTo(page, "Aneth");
  await expect(page.locator(".ez-preference")).toHaveCount(0);
  await switchTo(page, "Estragon");
  await cardOf(asked)
    .getByRole("button", { name: "Retenir pour ce personnage" })
    .click();
  await expect(asked.getByRole("status")).toContainText(
    "Retenu pour Estragon comme déclaration Honcho.",
  );
  await expect
    .poll(async () =>
      (await scopeOf(request, botId))?.declarations.map((d) => [
        d.text,
        d.sync,
      ]),
    )
    .toEqual([["Pour les comparaisons, présente un tableau", "verified"]]);
  expect((await botOf(request, otherId))?.memories).toEqual([]);
  expect(await scopeOf(request, otherId)).toBeUndefined();

  await ask(page, "Compare deux potagers synthétiques.");
  const reply = page.locator(".ez-chat-assistant").last();
  await reply.getByRole("button", { name: /^Mémoire utilisée/ }).click();
  await expect(
    reply.getByRole("list", { name: "Sources de mémoire de cette réponse" }),
  ).toContainText("Pour les comparaisons, présente un tableau");
  await page
    .locator(".ez-chat-scroll")
    .screenshot({ path: `${EVIDENCE}/apres-05-rappel-honcho.png` });
});

test("Honcho : après un oubli puis un nouvel espace vide, la proposition ouverte n’écrit rien, ni chez Honcho ni en local", async ({
  page,
  request,
}) => {
  const LABEL = "Potager de Livèche";
  const botId = await newCharacter(request, "Livèche");
  await enable(request, botId, LABEL);
  await openThread(page, "Livèche");
  const asked = await ask(page, "Réponds-moi toujours en français.");
  await expect(cardOf(asked)).toBeVisible();

  await command(request, "memory/commands", {
    type: "memory.forget",
    botId,
    confirmLabel: LABEL,
  });
  await expect
    .poll(async () => (await scopeOf(request, botId))?.state)
    .toBe("withdrawal_unverified");
  await command(request, "memory/commands", {
    type: "memory.reset",
    botId,
    confirmLabel: LABEL,
    acknowledged: true,
  });
  await expect
    .poll(async () => (await scopeOf(request, botId))?.state)
    .toBe("active");

  await cardOf(asked)
    .getByRole("button", { name: "Retenir pour ce personnage" })
    .click();
  await expect(asked.getByRole("alert")).toContainText("Rien n’a été retenu.");
  expect((await scopeOf(request, botId))?.declarations).toEqual([]);
  expect((await botOf(request, botId))?.memories).toEqual([]);
  await asked.screenshot({ path: `${EVIDENCE}/apres-06-oubli.png` });
});

for (const mode of ["local", "Honcho"]) {
  test(`deux onglets qui confirment la même correction en mode ${mode} ne créent qu’une préférence`, async ({
    page,
    context,
    request,
  }) => {
    const name = mode === "local" ? "Bourrache" : "Menthe";
    const botId = await newCharacter(request, name);
    if (mode === "Honcho") await enable(request, botId, "Projet Menthe");
    await openThread(page, name);
    const text = "Non, je préfère les réponses courtes.";
    const send = { name: "Envoyer le message" };
    const save = { name: "Retenir pour ce personnage" };
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let accepted!: () => void;
    const sent = new Promise<void>((resolve) => {
      accepted = resolve;
    });
    await page.route("**/api/commands", async (route) => {
      if (route.request().postDataJSON().text !== text) return route.continue();
      const response = await route.fetch();
      accepted();
      await held;
      await route.fulfill({ response });
    });
    const other = await context.newPage();
    try {
      await page
        .getByRole("textbox", { name: "Message", exact: true })
        .fill(text);
      await page.getByRole("button", send).click();
      await sent;
      await other.goto(BASE);
      await other
        .locator(".threads")
        .getByRole("button", { name: new RegExp(`^${name}`) })
        .click();
      await expect(other.getByRole("button", send)).toHaveText("Réessayer");
      await other.getByRole("button", send).click();
      await expect(other.getByRole("button", save)).toBeEnabled();
    } finally {
      release();
    }
    for (const tab of [page, other]) {
      await tab.getByRole("button", save).click();
      await expect(
        tab.getByText(`Retenu pour ${name}`, { exact: false }),
      ).toBeVisible();
    }
    const entries =
      mode === "local"
        ? (await botOf(request, botId))?.memories
        : (await scopeOf(request, botId))?.declarations;
    expect(entries?.map((m) => m.text)).toEqual([
      "Je préfère les réponses courtes.",
    ]);
  });
}
