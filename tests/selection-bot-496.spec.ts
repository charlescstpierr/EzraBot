import {
  expect,
  test,
  type APIRequestContext,
  type Page,
  type Route,
} from "@playwright/test";
import type { CommandOf } from "../server/src/protocol";
import type { PcView } from "../server/src/tools-protocol";

type Select = CommandOf<"bot.select">;

const readView = async (request: APIRequestContext) =>
  (await (await request.get("/api/view")).json()) as PcView;

async function command(
  request: APIRequestContext,
  data: Record<string, unknown>,
) {
  const response = await request.post("/api/commands", {
    headers: {
      origin: "http://127.0.0.1:4399",
      "x-mino-csrf": "test-only-token",
    },
    data: { requestId: crypto.randomUUID(), ...data },
  });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()).result as { botId: string };
}

async function botNamed(request: APIRequestContext, name: string) {
  const bot = (await readView(request)).bots.find((b) => b.name === name);
  if (!bot) throw Error(`Bot absent : ${name}`);
  return bot;
}

async function activeName(request: APIRequestContext) {
  const view = await readView(request);
  return view.bots.find((b) => b.id === view.activeBotId)?.name;
}

async function selectOnServerAndOpen(page: Page, name: string) {
  const { id } = await botNamed(page.request, name);
  await command(page.request, { type: "bot.select", botId: id });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
  await expect(title(page)).toContainText(name);
}

async function holdSelections(
  page: Page,
  answer: (route: Route, sent: Select[]) => Promise<void> = (route) =>
    route.continue(),
) {
  const sent: Select[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/commands", async (route) => {
    const body = route.request().postDataJSON();
    if (body.type !== "bot.select") return route.continue();
    sent.push(body);
    await gate;
    await answer(route, sent);
  });
  return { sent, release };
}

const title = (page: Page) => page.locator(".ez-chat-head-bot");
const pageTitle = (page: Page) => page.locator("main > header strong").first();
const menu = (page: Page) => page.locator(".sidebar");
const entry = (page: Page, name: string) =>
  menu(page).getByRole("button", { name, exact: true });
const bot = (page: Page, name: string) =>
  menu(page).locator(".bot-row").getByRole("button", { name });
const retry = (page: Page) =>
  page.getByRole("button", { name: "Réessayer la sélection" });

test.afterEach(async ({ request }) => {
  const { id } = await botNamed(request, "Mino");
  await command(request, { type: "bot.select", botId: id });
});

async function expectMenu(page: Page, name: string) {
  await expect(menu(page).locator(".menu-bot")).toHaveText(name);
  await expect(menu(page).locator(".bot-row [aria-current]")).toHaveText(name);
}

for (const [from, to] of [
  ["Mino", "Nova"],
  ["Nova", "Mino"],
] as const) {
  test(`de ${from} à ${to}, Carnet puis Fil avant la décision gardent ${to}`, async ({
    page,
  }) => {
    await selectOnServerAndOpen(page, from);
    const { sent, release } = await holdSelections(page);
    await bot(page, to).click();
    await expect(title(page)).toContainText(to);
    await expect.poll(() => sent.length).toBe(1);

    await entry(page, "Carnet").click();
    await expect(pageTitle(page)).toHaveText("Carnet");
    await expectMenu(page, to);
    await entry(page, "Fil").click();
    await expect(title(page)).toContainText(to);

    release();
    await expect.poll(() => activeName(page.request)).toBe(to);
    await expect(title(page)).toContainText(to);
    await expectMenu(page, to);
    await entry(page, "Carnet").click();
    await expectMenu(page, to);
    await entry(page, "Fil").click();
    await expect(title(page)).toContainText(to);
    expect(sent).toHaveLength(1);
  });
}

test("revenir au premier Bot avant la décision le garde, sur la page et sur le serveur", async ({
  page,
}) => {
  await selectOnServerAndOpen(page, "Mino");
  const { sent, release } = await holdSelections(page);
  await bot(page, "Nova").click();
  await expect.poll(() => sent.length).toBe(1);
  await bot(page, "Mino").click();
  await entry(page, "Carnet").click();
  await expectMenu(page, "Mino");
  await entry(page, "Fil").click();
  await expect(title(page)).toContainText("Mino");

  const mino = await botNamed(page.request, "Mino");
  const nova = await botNamed(page.request, "Nova");
  release();
  await expect.poll(() => sent.map((s) => s.botId)).toEqual([nova.id, mino.id]);
  await expect.poll(() => activeName(page.request)).toBe("Mino");
  await expect(title(page)).toContainText("Mino");
  await entry(page, "Carnet").click();
  await expectMenu(page, "Mino");
  expect(sent).toHaveLength(2);
});

test("Nova, Mino puis Nova avant la décision n’envoient qu’une sélection", async ({
  page,
}) => {
  await selectOnServerAndOpen(page, "Mino");
  const { sent, release } = await holdSelections(page);
  for (const name of ["Nova", "Mino", "Nova"]) {
    await bot(page, name).click();
    await expect(title(page)).toContainText(name);
  }
  await entry(page, "Carnet").click();
  await expectMenu(page, "Nova");
  release();
  await expect.poll(() => activeName(page.request)).toBe("Nova");
  await entry(page, "Fil").click();
  await expect(title(page)).toContainText("Nova");
  await expectMenu(page, "Nova");
  expect(sent).toHaveLength(1);
});

test("« Fil » dans la recherche et le retour des préférences gardent le Bot en attente", async ({
  page,
}) => {
  await selectOnServerAndOpen(page, "Mino");
  const { sent, release } = await holdSelections(page);
  await bot(page, "Nova").click();
  await expect.poll(() => sent.length).toBe(1);
  await entry(page, "Carnet").click();
  await entry(page, "Rechercher").click();
  await page
    .locator(".ez-search-results > button")
    .filter({ hasText: /^Fil$/ })
    .click();
  await expect(title(page)).toContainText("Nova");

  await entry(page, "Carnet").click();
  await page.getByRole("button", { name: "Ouvrir les préférences" }).click();
  await page.getByRole("button", { name: /^Découvrir EzraBot/ }).click();
  await page.getByRole("button", { name: "Essayer moi-même" }).click();
  await expect(title(page)).toContainText("Nova");

  release();
  await expect.poll(() => activeName(page.request)).toBe("Nova");
  await expect(title(page)).toContainText("Nova");
  expect(sent).toHaveLength(1);
});

test("un refus rend le Bot du serveur sans quitter la page ouverte", async ({
  page,
}) => {
  await selectOnServerAndOpen(page, "Mino");
  const { sent, release } = await holdSelections(page, async (route) =>
    route.fulfill({
      status: 409,
      json: {
        ok: false,
        code: "busy",
        message: "Sélection refusée par le test.",
        view: await readView(page.request),
      },
    }),
  );
  await bot(page, "Nova").click();
  await expect.poll(() => sent.length).toBe(1);
  await entry(page, "Carnet").click();
  await expectMenu(page, "Nova");
  release();
  await expect(page.getByRole("alert")).toContainText(
    "Sélection refusée par le test.",
  );
  await expect(retry(page)).toHaveCount(0);
  await expectMenu(page, "Mino");
  await expect(pageTitle(page)).toHaveText("Carnet");
  await entry(page, "Fil").click();
  await expect(title(page)).toContainText("Mino");
  expect(sent).toHaveLength(1);
});

test("une réponse perdue garde le choix à confirmer, et la reprise renvoie la même sélection", async ({
  page,
}) => {
  await selectOnServerAndOpen(page, "Mino");
  const { sent, release } = await holdSelections(page, (route, sent) =>
    sent.length === 1 ? route.abort() : route.continue(),
  );
  await bot(page, "Nova").click();
  await expect.poll(() => sent.length).toBe(1);
  await entry(page, "Carnet").click();
  release();
  await expect(retry(page)).toBeVisible();
  await expectMenu(page, "Nova");
  await entry(page, "Fil").click();
  await expect(title(page)).toContainText("Nova");
  await expect(retry(page)).toBeVisible();
  expect(await activeName(page.request)).toBe("Mino");
  expect(sent).toHaveLength(1);

  await retry(page).click();
  await expect.poll(() => activeName(page.request)).toBe("Nova");
  await expect(retry(page)).toHaveCount(0);
  await expect(title(page)).toContainText("Nova");
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
});

test("après une réponse perdue, choisir le Bot du serveur l’envoie, et un choix fait ailleurs l’emporte", async ({
  page,
}) => {
  await selectOnServerAndOpen(page, "Mino");
  const { sent, release } = await holdSelections(page, (route, sent) =>
    sent.length === 2 ? route.continue() : route.abort(),
  );
  release();
  const mino = await botNamed(page.request, "Mino");
  const pixel = await botNamed(page.request, "Pixel");
  await bot(page, "Nova").click();
  await expect(retry(page)).toBeVisible();
  await bot(page, "Mino").click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]!.botId).toBe(mino.id);
  await expect(retry(page)).toHaveCount(0);

  await bot(page, "Nova").click();
  await expect(retry(page)).toBeVisible();
  await entry(page, "Carnet").click();
  await expectMenu(page, "Nova");
  await command(page.request, { type: "bot.select", botId: pixel.id });
  await expectMenu(page, "Pixel");
  await entry(page, "Fil").click();
  await expect(title(page)).toContainText("Pixel");
  expect(sent).toHaveLength(3);
});

test("une erreur fermée laisse choisir de nouveau le Bot non confirmé", async ({
  page,
}) => {
  await selectOnServerAndOpen(page, "Mino");
  const { sent, release } = await holdSelections(page, (route, sent) =>
    sent.length === 1 ? route.abort() : route.continue(),
  );
  release();
  await bot(page, "Nova").click();
  await page.getByRole("button", { name: "Fermer l’erreur" }).click();
  await bot(page, "Nova").click();
  await expect.poll(() => activeName(page.request)).toBe("Nova");
  await expect(title(page)).toContainText("Nova");
  expect(sent).toHaveLength(2);
});

test("une réponse perdue après l’enregistrement se confirme avec la même sélection", async ({
  page,
}) => {
  await selectOnServerAndOpen(page, "Mino");
  const { sent, release } = await holdSelections(page, async (route, sent) => {
    if (sent.length > 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  release();
  await bot(page, "Nova").click();
  await expect(retry(page)).toBeVisible();
  await expect.poll(() => activeName(page.request)).toBe("Nova");
  await entry(page, "Carnet").click();
  await expectMenu(page, "Nova");
  const answered = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/commands" &&
      r.request().postDataJSON().type === "bot.select",
  );
  await retry(page).click();
  expect((await (await answered).json()).replayed).toBe(true);
  await expect(retry(page)).toHaveCount(0);
  await expectMenu(page, "Nova");
  await expect(pageTitle(page)).toHaveText("Carnet");
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
});

async function refreshViewWhileCommandWaits(page: Page) {
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
}

async function createBot(page: Page) {
  const name = `Bref ${Date.now().toString(36)}`;
  const model = await botNamed(page.request, "Mino");
  await command(page.request, {
    type: "bot.create",
    name,
    title: "sélection",
    shape: model.shape,
    color: model.color,
  });
  return name;
}

async function deleteBot(page: Page, name: string) {
  const doomed = await botNamed(page.request, name);
  await command(page.request, {
    type: "bot.delete",
    botId: doomed.id,
    confirmName: name,
    expected: doomed.deletion,
  });
}

test("le refus d’un Bot supprimé ramène son fil au Bot du serveur", async ({
  page,
}) => {
  const name = await createBot(page);
  await selectOnServerAndOpen(page, "Mino");
  const { sent, release } = await holdSelections(page);
  await bot(page, name).click();
  await expect.poll(() => sent.length).toBe(1);
  await deleteBot(page, name);
  await expect(title(page)).toContainText(name);
  release();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(title(page)).toContainText("Mino");
  await expectMenu(page, "Mino");
  expect(sent).toHaveLength(1);
});

test("un Bot supprimé avant la décision ne reste pas choisi, et son refus ne quitte pas la page", async ({
  page,
}) => {
  const name = await createBot(page);
  await selectOnServerAndOpen(page, "Mino");
  const { sent, release } = await holdSelections(page);
  await bot(page, name).click();
  await expect.poll(() => sent.length).toBe(1);
  await entry(page, "Carnet").click();
  await expectMenu(page, name);
  await deleteBot(page, name);
  await refreshViewWhileCommandWaits(page);
  await expect(bot(page, name)).toHaveCount(0);
  await expectMenu(page, "Mino");
  release();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(pageTitle(page)).toHaveText("Carnet");
  await entry(page, "Fil").click();
  await expect(title(page)).toContainText("Mino");
  expect(await activeName(page.request)).toBe("Mino");
  expect(sent).toHaveLength(1);
});

test("après la confirmation, un choix fait ailleurs devient celui du menu et du Fil", async ({
  page,
}) => {
  await selectOnServerAndOpen(page, "Mino");
  const answered = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/commands" &&
      r.request().postDataJSON().type === "bot.select",
  );
  await bot(page, "Nova").click();
  expect((await answered).ok()).toBe(true);
  await entry(page, "Carnet").click();
  await expectMenu(page, "Nova");
  const mino = await botNamed(page.request, "Mino");
  await command(page.request, { type: "bot.select", botId: mino.id });
  await expectMenu(page, "Mino");
  await entry(page, "Fil").click();
  await expect(title(page)).toContainText("Mino");
});
test("choisir le Bot actif dans l’autre onglet ne renvoie pas le choix perdu", async ({
  page,
}) => {
  await selectOnServerAndOpen(page, "Mino");
  const { sent, release } = await holdSelections(page, (route, sent) =>
    sent.length === 1 ? route.abort() : route.continue(),
  );
  release();
  await bot(page, "Nova").click();
  await expect(retry(page)).toBeVisible();
  await entry(page, "Carnet").click();
  const pixel = await botNamed(page.request, "Pixel");
  await command(page.request, { type: "bot.select", botId: pixel.id });
  await expectMenu(page, "Pixel");

  await bot(page, "Pixel").click();
  await expect(title(page)).toContainText("Pixel");
  await entry(page, "Carnet").click();
  await expectMenu(page, "Pixel");
  await expect(retry(page)).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await activeName(page.request)).toBe("Pixel");
  expect(sent).toHaveLength(1);
});
