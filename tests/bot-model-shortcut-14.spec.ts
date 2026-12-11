import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import type { PcView } from "../server/src/tools-protocol";

const FAKE_ENGINE_QA = "http://127.0.0.1:4398";
const FAKE_MODEL = { id: "fake-sol", name: "Fake Sol" };
const HEADERS = { origin: FAKE_ENGINE_QA, "x-mino-csrf": "test-only-token" };

const view = async (request: APIRequestContext): Promise<PcView> =>
  (await request.get(`${FAKE_ENGINE_QA}/api/view`)).json();

function sentCommands(page: Page) {
  const types: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url() === `${FAKE_ENGINE_QA}/api/commands`)
      types.push(r.postDataJSON().type);
  });
  return types;
}

async function openCreate(page: Page, request: APIRequestContext) {
  expect(
    (await (await request.get(`${FAKE_ENGINE_QA}/api/catalog`)).json()).state,
  ).toBe("ready");
  await page.goto(FAKE_ENGINE_QA);
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page.getByRole("button", { name: "Nouveau Bot", exact: true }).click();
}

const settings = (page: Page) =>
  page.getByRole("heading", { name: "Un Bot à votre image." });

const created: string[] = [];
test.afterEach(async ({ request }) => {
  for (const name of created.splice(0)) {
    for (const bot of (await view(request)).bots.filter(
      (b) => b.name === name,
    )) {
      const response = await request.post(`${FAKE_ENGINE_QA}/api/commands`, {
        headers: HEADERS,
        data: {
          type: "bot.delete",
          requestId: crypto.randomUUID(),
          botId: bot.id,
          confirmName: bot.name,
          expected: bot.deletion,
        },
      });
      expect(response.status()).toBe(200);
    }
  }
});

test("le nom du Bot dans l’en-tête du chat ouvre ses réglages, à la souris et au clavier", async ({
  page,
}) => {
  await page.goto(FAKE_ENGINE_QA);
  const header = page.getByRole("button", {
    name: /^Ouvrir les réglages (et le modèle )?de /,
  });
  const name = (await header.getAttribute("title")) ?? "";
  expect(name).not.toBe("");
  await header.click();
  await expect(settings(page)).toBeVisible();
  await expect(page.getByLabel("Son petit nom", { exact: true })).toHaveValue(
    name,
  );
  await expect(
    page.getByRole("region", { name: "Moteur de réponse" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Ouvrir son fil" }).click();
  await header.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Son petit nom", { exact: true })).toHaveValue(
    name,
  );
});

test("un Bot créé avec un modèle choisi garde ce modèle après un rechargement", async ({
  page,
  request,
}) => {
  const name = "Modèle choisi";
  created.push(name);
  await openCreate(page, request);
  const commands = sentCommands(page);
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page
    .getByRole("combobox", { name: "Modèle", exact: true })
    .selectOption(FAKE_MODEL.id);
  await page.getByRole("button", { name: "Créer le Bot", exact: true }).click();
  await expect(settings(page)).toBeVisible();

  const engine = page.getByRole("region", { name: "Moteur de réponse" });
  await expect(page.getByLabel("Son petit nom", { exact: true })).toHaveValue(
    name,
  );
  await expect(
    engine.getByRole("combobox", { name: "Modèle", exact: true }),
  ).toHaveValue(FAKE_MODEL.id);
  expect(commands).toEqual(["bot.create", "bot.configure"]);
  const bot = (await view(request)).bots.filter((b) => b.name === name);
  expect(bot.map((b) => [b.engine, b.choice.model])).toEqual([
    [null, FAKE_MODEL.id],
  ]);

  await page.reload();
  await page
    .getByRole("complementary")
    .getByRole("button", { name, exact: true })
    .click();
  const header = page.getByRole("button", {
    name: `Ouvrir les réglages de ${name} (modèle ${FAKE_MODEL.name})`,
  });
  await expect(header).toContainText(FAKE_MODEL.name);
  await header.click();
  await expect(
    engine.getByRole("combobox", { name: "Modèle", exact: true }),
  ).toHaveValue(FAKE_MODEL.id);
});

test("un Bot créé sans changer le modèle n’envoie que bot.create", async ({
  page,
  request,
}) => {
  const name = "Modèle par défaut";
  created.push(name);
  await openCreate(page, request);
  const commands = sentCommands(page);
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await expect(
    page.getByRole("combobox", { name: "Modèle", exact: true }),
  ).toHaveValue("");
  await page.getByRole("button", { name: "Créer le Bot", exact: true }).click();
  await expect(settings(page)).toBeVisible();

  await expect(page.getByLabel("Son petit nom", { exact: true })).toHaveValue(
    name,
  );
  expect(commands).toEqual(["bot.create"]);
  const bot = (await view(request)).bots.filter((b) => b.name === name);
  expect(bot.map((b) => b.choice.model)).toEqual([null]);
});

test("un modèle refusé après la création ouvre le Bot créé et affiche le refus exact", async ({
  page,
  request,
}) => {
  const name = "Modèle refusé";
  const REFUSAL =
    "Le catalogue de ce moteur est indisponible. Le réglage n’a pas été changé.";
  created.push(name);
  await openCreate(page, request);
  await page.route(`${FAKE_ENGINE_QA}/api/commands`, async (route) => {
    if (route.request().postDataJSON().type !== "bot.configure")
      return route.continue();
    await route.fulfill({
      status: 409,
      json: {
        ok: false,
        code: "choice_unavailable",
        message: REFUSAL,
        view: await view(request),
      },
    });
  });
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page
    .getByRole("combobox", { name: "Modèle", exact: true })
    .selectOption(FAKE_MODEL.id);
  await page.getByRole("button", { name: "Créer le Bot", exact: true }).click();
  await expect(settings(page)).toBeVisible();

  await expect(page.getByLabel("Son petit nom", { exact: true })).toHaveValue(
    name,
  );
  await expect(page.locator(".error[role=alert]")).toContainText(
    `${name} est créé, mais son modèle n’a pas été enregistré : ${REFUSAL} Vous pouvez le choisir sous « Moteur de réponse ».`,
  );
  const bot = (await view(request)).bots.filter((b) => b.name === name);
  expect(bot.map((b) => b.choice.model)).toEqual([null]);
});

test("une connexion coupée pendant le réglage du modèle ouvre le Bot créé et dit que le résultat est incertain", async ({
  page,
  request,
}) => {
  const name = "Modèle incertain";
  created.push(name);
  await openCreate(page, request);
  await page.route(`${FAKE_ENGINE_QA}/api/commands`, (route) =>
    route.request().postDataJSON().type === "bot.configure"
      ? route.abort("connectionreset")
      : route.continue(),
  );
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page
    .getByRole("combobox", { name: "Modèle", exact: true })
    .selectOption(FAKE_MODEL.id);
  await page.getByRole("button", { name: "Créer le Bot", exact: true }).click();
  await expect(settings(page)).toBeVisible();

  await expect(page.getByLabel("Son petit nom", { exact: true })).toHaveValue(
    name,
  );
  await expect(page.locator(".error[role=alert]")).toHaveText(
    new RegExp(
      `^${name} est créé, mais la confirmation du modèle est incertaine. Vérifiez son choix sous « Moteur de réponse ».`,
    ),
  );
  const bots = (await view(request)).bots.filter((b) => b.name === name);
  expect(bots).toHaveLength(1);
});

test("un modèle enregistré dont la réponse se perd apparaît dans les réglages du Bot et n’est pas effacé à l’enregistrement", async ({
  page,
  request,
}) => {
  const name = "Réponse perdue";
  created.push(name);
  await openCreate(page, request);
  let lost: object | undefined;
  await page.route(`${FAKE_ENGINE_QA}/api/commands`, (route) => {
    const body = route.request().postDataJSON();
    if (body.type !== "bot.configure") return route.continue();
    lost = body;
    return route.abort("connectionreset");
  });
  await page.getByLabel("Son petit nom", { exact: true }).fill(name);
  await page
    .getByRole("combobox", { name: "Modèle", exact: true })
    .selectOption(FAKE_MODEL.id);
  await page.getByRole("button", { name: "Créer le Bot", exact: true }).click();
  await expect(settings(page)).toBeVisible();
  const engine = page.getByRole("region", { name: "Moteur de réponse" });
  const model = engine.getByRole("combobox", { name: "Modèle", exact: true });
  const effort = engine.getByRole("combobox", { name: "Effort", exact: true });
  await expect(model).toHaveValue("");
  await effort.selectOption("high");

  const saved = await request.post(`${FAKE_ENGINE_QA}/api/commands`, {
    headers: HEADERS,
    data: lost,
  });
  expect(saved.status()).toBe(200);
  await expect(model).toHaveValue(FAKE_MODEL.id);
  await expect(effort).toHaveValue("high");

  await page.unroute(`${FAKE_ENGINE_QA}/api/commands`);
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.url() === `${FAKE_ENGINE_QA}/api/commands` &&
        r.request().postDataJSON().type === "bot.configure",
    ),
    engine
      .getByRole("button", { name: "Enregistrer le choix du moteur" })
      .click(),
  ]);
  expect(response.status()).toBe(200);
  const bot = (await view(request)).bots.find((b) => b.name === name);
  expect(bot?.choice).toMatchObject({ model: FAKE_MODEL.id, effort: "high" });
});

test("un modèle venu de la vue qui refuse l’effort et la vitesse choisis remet les deux par défaut, à l’écran comme à l’envoi", async ({
  page,
  request,
}) => {
  const name = "Effort restreint";
  created.push(name);
  expect(
    (await (await request.get(`${FAKE_ENGINE_QA}/api/catalog`)).json()).state,
  ).toBe("ready");
  const restrict = (engine: PcView["engine"]): PcView["engine"] =>
    engine.state === "ready"
      ? {
          ...engine,
          models: [
            {
              id: "fake-lune",
              displayName: "Fake Lune",
              isDefault: true,
              efforts: ["low", "high"],
              defaultEffort: "low",
              speeds: [{ id: "priority", name: "Fast", description: "2x" }],
            },
            ...engine.models.map((m) =>
              m.id === FAKE_MODEL.id
                ? { ...m, isDefault: false, efforts: ["low"], speeds: [] }
                : m,
            ),
          ],
        }
      : engine;
  await page.route(new RegExp(`^${FAKE_ENGINE_QA}/api/view`), async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({
      response,
      json: { ...json, engine: restrict(json.engine) },
    });
  });
  await page.route(`${FAKE_ENGINE_QA}/api/commands`, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    if (json.view)
      json.view = { ...json.view, engine: restrict(json.view.engine) };
    await route.fulfill({ response, json });
  });
  const create = await request.post(`${FAKE_ENGINE_QA}/api/commands`, {
    headers: HEADERS,
    data: {
      type: "bot.create",
      requestId: crypto.randomUUID(),
      name,
      title: "",
      shape: "sprout",
      color: "#8de343",
    },
  });
  expect(create.status()).toBe(200);
  const botId = (await create.json()).result.botId;

  await page.goto(FAKE_ENGINE_QA);
  await page
    .getByRole("complementary")
    .getByRole("button", { name, exact: true })
    .click();
  await page
    .getByRole("button", {
      name: `Ouvrir les réglages et le modèle de ${name}`,
    })
    .click();
  const engine = page.getByRole("region", { name: "Moteur de réponse" });
  const model = engine.getByRole("combobox", { name: "Modèle", exact: true });
  const effort = engine.getByRole("combobox", { name: "Effort", exact: true });
  const speed = engine.getByRole("combobox", { name: "Vitesse", exact: true });
  await expect(model).toHaveValue("");
  await effort.selectOption("high");
  await speed.selectOption("priority");

  const configured = await request.post(`${FAKE_ENGINE_QA}/api/commands`, {
    headers: HEADERS,
    data: {
      type: "bot.configure",
      requestId: crypto.randomUUID(),
      botId,
      model: FAKE_MODEL.id,
      effort: null,
      speed: "standard",
    },
  });
  expect(configured.status()).toBe(200);
  await expect(model).toHaveValue(FAKE_MODEL.id);
  await expect(effort).toHaveValue("");
  await expect(speed).toHaveValue("standard");

  const isConfigure = (r: {
    url(): string;
    postDataJSON(): { type?: string };
  }) =>
    r.url() === `${FAKE_ENGINE_QA}/api/commands` &&
    r.postDataJSON().type === "bot.configure";
  const [sent, response] = await Promise.all([
    page.waitForRequest(isConfigure),
    page.waitForResponse((r) => isConfigure(r.request())),
    engine
      .getByRole("button", { name: "Enregistrer le choix du moteur" })
      .click(),
  ]);
  expect(sent.postDataJSON()).toMatchObject({
    model: FAKE_MODEL.id,
    effort: null,
    speed: "standard",
  });
  expect(response.status()).toBe(200);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
