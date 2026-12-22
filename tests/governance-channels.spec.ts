import { spawn, type ChildProcess } from "node:child_process";
import { expect, type Page } from "@playwright/test";
import { qaReady, qaServerTest, qaStorageWith } from "./fixtures/pc-login";

// The real compiled store, HTTP server and channel runtime, started by tests/fixtures/channels-server.mjs.
// Telegram runs against a local fake Bot API; Slack has tokens but an empty allowlist. Every value is synthetic.

const QA = "http://127.0.0.1:4394";
const TELEGRAM = "http://127.0.0.1:4374";
// This spec starts its own QA server: each test signs in on it through its login route.
const test = qaServerTest(startQaServer, stopQaServer);
test.use({ storageState: async ({}, use) => use(await qaStorageWith(4394)) });
const TOKENS = [
  "QA-synthetic-token",
  "xapp-1-QA-synthetic",
  "xoxb-1-QA-synthetic",
  "123456789",
  "-1001234567890",
  "QA-synthetic-token-b",
  "987654321",
];
// Set to save the full-window desktop capture outside the repository, e.g. in the agent's notes folder.
const SHOT = process.env.EZRABOT_CHANNELS_SHOT;

test.use({ viewport: { width: 1440, height: 1000 } });

let server: ChildProcess;
async function startQaServer(): Promise<void> {
  server = spawn(process.execPath, ["tests/fixtures/channels-server.mjs"], {
    stdio: "inherit",
  });
  await expect
    .poll(
      () =>
        qaReady(4394),
      { timeout: 30_000 },
    )
    .toBe(true);
}
async function stopQaServer(): Promise<void> {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise((done) => server.once("exit", done));
  server.kill("SIGTERM");
  const timer = setTimeout(() => server.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
}

async function openChannels(page: Page) {
  await page.goto(QA);
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await page.getByRole("button", { name: /^Gouvernance/ }).click();
  await page.getByRole("tab", { name: "Canaux" }).click();
}

test("la Gouvernance montre Telegram et Slack sans secret, et arrête puis redémarre Telegram", async ({
  page,
}) => {
  await openChannels(page);

  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  const slack = page.getByRole("article", { name: "Canal Slack" });
  await expect(telegram.getByText("En marche")).toBeVisible();
  await expect(telegram.getByText("2 identifiants autorisés")).toBeVisible();
  await expect(telegram.getByText("chat:-1••••90")).toBeVisible();
  await expect(telegram.getByText("user:12••••89")).toBeVisible();
  await expect(slack.getByText("Désactivé")).toBeVisible();
  await expect(slack.getByText(/Liste autorisée vide/)).toBeVisible();
  await expect(
    slack.getByRole("button", { name: /Démarrer|Arrêter/ }),
  ).toHaveCount(0);

  const html = await page.content();
  for (const secret of TOKENS) expect(html).not.toContain(secret);

  if (SHOT) await page.screenshot({ path: SHOT, fullPage: false });

  await telegram.getByRole("button", { name: "Arrêter" }).click();
  await expect(telegram.getByText("Arrêté")).toBeVisible();
  await telegram.getByRole("button", { name: "Démarrer" }).click();
  await expect(telegram.getByText("En marche")).toBeVisible();
});

test("la Gouvernance remplace la liste autorisée et choisit le Bot, sans renvoyer d’identifiant complet", async ({
  page,
}) => {
  await openChannels(page);

  const slack = page.getByRole("article", { name: "Canal Slack" });
  const field = slack.getByLabel(
    "Nouvelle liste autorisée (remplace toute la liste)",
  );
  // A Slack token pasted by mistake is refused, and the field forgets it.
  await field.fill("xoxb-1-QA-pasted");
  await slack.getByRole("button", { name: "Remplacer la liste" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "ressemble à un jeton Slack",
  );
  await expect(field).toHaveValue("");
  await expect(slack.getByText("Désactivé")).toBeVisible();
  expect(await page.content()).not.toContain("xoxb-1-QA-pasted");

  await field.fill("user:U0QA12345");
  await slack.getByRole("button", { name: "Remplacer la liste" }).click();
  await expect(slack.getByText("1 identifiant autorisé")).toBeVisible();
  await expect(slack.getByText("user:U0••••45")).toBeVisible();
  // Enabled and now allowed: the channel starts without a manual start.
  await expect(slack.getByText("En marche")).toBeVisible();
  await expect(slack.getByRole("button", { name: "Arrêter" })).toBeVisible();
  await expect(field).toHaveValue("");

  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  const character = telegram.getByLabel("Bot qui répond");
  await expect(character).toHaveValue("");
  const target = await character.locator("option").nth(1).getAttribute("value");
  expect(target).toBeTruthy();
  await character.selectOption(target!);
  await expect(character).toHaveValue(target!);
  await expect(telegram.getByText("En marche")).toBeVisible();

  await page.reload();
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await page.getByRole("button", { name: /^Gouvernance/ }).click();
  await page.getByRole("tab", { name: "Canaux" }).click();
  await expect(
    page
      .getByRole("article", { name: "Canal Telegram" })
      .getByLabel("Bot qui répond"),
  ).toHaveValue(target!);
  const html = await page.content();
  for (const secret of [...TOKENS, "U0QA12345"])
    expect(html).not.toContain(secret);
});

test("la Gouvernance désigne sur le compte vérifié qui utilise le contexte personnel, refuse un nom et retire tout", async ({
  page,
}) => {
  await openChannels(page);

  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  const personal = telegram.getByRole("region", { name: "Contexte personnel" });
  await expect(telegram.getByText("En marche")).toBeVisible();
  await expect(personal.getByText("0 personne désignée pour votre contexte personnel")).toBeVisible();
  const field = personal.getByLabel(/Personnes désignées sur ce compte du Bot/);
  const replace = personal.getByRole("button", { name: "Remplacer les personnes désignées" });

  await field.fill("@ada");
  await replace.click();
  await expect(page.getByRole("alert")).toContainText("sans @ ni préfixe");
  await expect(personal.getByText("0 personne désignée pour votre contexte personnel")).toBeVisible();

  await field.fill("123456789");
  await replace.click();
  await expect(personal.getByText("1 personne désignée pour votre contexte personnel")).toBeVisible();
  await expect(personal.getByRole("list", { name: "Personnes désignées" })).toContainText("user:12••••89");
  await expect(field).toHaveValue("");
  const html = await page.content();
  for (const secret of TOKENS) expect(html).not.toContain(secret);

  await replace.click();
  await expect(personal.getByText("0 personne désignée pour votre contexte personnel")).toBeVisible();
  await expect(personal.getByRole("list", { name: "Personnes désignées" })).toHaveCount(0);
});

test("une saisie préparée pour un compte ne désigne personne sur le compte suivant, même relue par une autre carte", async ({
  page,
}) => {
  await openChannels(page);

  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  const personal = telegram.getByRole("region", { name: "Contexte personnel" });
  const field = personal.getByLabel(/Personnes désignées sur ce compte du Bot/);
  const slackBot = page.getByRole("article", { name: "Canal Slack" }).getByLabel("Bot qui répond");
  const telegramRef = async () => {
    const response = await page.request.get(`${QA}/api/channels`, { headers: { "x-mino-csrf": "test-only-token" } });
    const { channels } = (await response.json()) as { channels: { kind: string; accountRef: string | null }[] };
    return channels.find((channel) => channel.kind === "telegram")?.accountRef ?? null;
  };
  const refreshFromSlack = async () => {
    const current = await slackBot.inputValue();
    const values = await slackBot.locator("option").evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
    await Promise.all([
      page.waitForResponse((response) => response.url().endsWith("/api/channels/slack/config") && response.ok()),
      slackBot.selectOption(values.find((value) => value !== current) ?? ""),
    ]);
  };
  await expect.poll(telegramRef).not.toBeNull();
  const first = await telegramRef();

  await field.fill("626262");
  await refreshFromSlack();
  await expect(field, "the same account keeps the draft").toHaveValue("626262");

  await control("/qa/switch");
  await expect.poll(telegramRef).not.toBe(first);
  await expect.poll(telegramRef).not.toBeNull();
  await refreshFromSlack();
  await expect(field, "another account starts from an empty field").toHaveValue("");
  const [posted] = await Promise.all([
    page.waitForRequest((request) => request.url().endsWith("/api/channels/telegram/personal")),
    personal.getByRole("button", { name: "Remplacer les personnes désignées" }).click(),
  ]);
  expect((posted.postDataJSON() as { senderIds: string[] }).senderIds).toEqual([]);
  await expect(personal.getByText("0 personne désignée pour votre contexte personnel")).toBeVisible();
});

async function control(path: string): Promise<unknown> {
  const response = await fetch(TELEGRAM + path, { method: "POST" });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: unknown }).result;
}

test("la carte suit l’identification du compte, puis refuse l’autorisation d’une carte périmée sans rien libérer", async ({
  page,
}) => {
  await control("/qa/hold");
  await openChannels(page);

  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  const blocked = telegram.getByText(/réponse bloquée/);
  const retry = telegram.getByRole("button", {
    name: "Autoriser une nouvelle tentative",
  });
  await expect(telegram.getByText("En marche")).toBeVisible();
  await expect(blocked).toHaveCount(0);

  await control("/qa/identify");
  await expect(blocked).toBeVisible();
  const reads: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/channels")
      reads.push(request.method());
  });
  await page.waitForTimeout(2_500);
  expect(reads, "le compte connu, la carte n’est plus relue").toEqual([]);

  await control("/qa/switch");
  await retry.click();
  await expect(page.getByRole("alert")).toContainText(
    "Le compte du canal a changé",
  );
  expect(await control("/qa/outbox")).toEqual({
    "123456789": "unknown",
    "987654321": "unknown",
  });
  await expect(blocked).toBeVisible();
  await retry.click();
  await expect(blocked).toHaveCount(0);
  expect(await control("/qa/outbox")).toEqual({
    "123456789": "unknown",
    "987654321": null,
  });
  const html = await page.content();
  for (const secret of TOKENS) expect(html).not.toContain(secret);
});

for (const [failure, response] of [
  [
    "une panne",
    {
      status: 503,
      json: { ok: false, message: "Canal temporairement indisponible." },
    },
  ],
  ["une réponse incomplète", { status: 200, body: '{"ok":' }],
] as const) {
  test(`la carte retrouve la réponse bloquée après ${failure} pendant l’identification`, async ({
    page,
  }) => {
    await control("/qa/hold");
    const otherError = "Le coffre de test est indisponible.";
    await page.route("**/api/integrations/config", (route) =>
      route.fulfill({ status: 503, json: { ok: false, message: otherError } }),
    );
    let reads = 0;
    await page.route("**/api/channels", (route) => {
      if (++reads !== 2) return route.continue();
      return route.fulfill(response);
    });
    await openChannels(page);
    const telegram = page.getByRole("article", { name: "Canal Telegram" });
    await expect(telegram.getByText("En marche")).toBeVisible();
    await control("/qa/identify");
    await expect(telegram.getByText(/réponse bloquée/)).toBeVisible();
    await expect(page.getByRole("alert")).toHaveText(otherError);
    expect(reads).toBeGreaterThanOrEqual(3);
  });
}

test("la première lecture des canaux reprend après une coupure", async ({
  page,
}) => {
  await control("/qa/hold");
  let reads = 0;
  await page.route("**/api/channels", (route) =>
    ++reads === 1
      ? route.fulfill({ status: 503, body: "indisponible" })
      : route.continue(),
  );
  await openChannels(page);
  await control("/qa/identify");
  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  await expect(telegram.getByText(/réponse bloquée/)).toBeVisible();
  await expect(page.getByText(/Nouvelle tentative en cours/)).toHaveCount(0);
});

test("la carte affiche le refus du PC même si le coffre est indisponible", async ({
  page,
}) => {
  await control("/qa/hold");
  const expired = "Session PC expirée.";
  const vault = "Coffre indisponible.";
  await page.route("**/api/integrations/config", (route) =>
    route.fulfill({ status: 503, json: { ok: false, message: vault } }),
  );
  let reads = 0;
  await page.route("**/api/channels", (route) =>
    ++reads === 1
      ? route.continue()
      : route.fulfill({ status: 403, json: { ok: false, message: expired } }),
  );
  await openChannels(page);
  const alert = page.getByRole("alert");
  await expect(alert).toContainText(expired);
  await expect(alert).toContainText(vault);
  await expect(alert).not.toContainText("Nouvelle tentative en cours");
  await control("/qa/identify");
});

test("la carte oublie la panne de lecture quand le canal redémarre", async ({
  page,
}) => {
  await control("/qa/hold");
  let reads = 0;
  await page.route("**/api/channels", (route) =>
    ++reads === 1
      ? route.continue()
      : route.fulfill({ status: 503, body: "indisponible" }),
  );
  const interruption = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/channels" &&
      response.status() === 503,
  );
  await openChannels(page);
  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  const retry = page.getByText(/Nouvelle tentative en cours/);
  await (await interruption).finished();
  let finishStop!: () => void;
  const stopped = new Promise<void>((resolve) => {
    finishStop = resolve;
  });
  await page.route("**/api/channels/telegram/stop", async (route) => {
    await stopped;
    await route.continue();
  });
  const stop = telegram.getByRole("button", { name: "Arrêter" });
  await stop.click();
  await expect(stop).toBeDisabled();
  const whileStopping = await retry.count();
  finishStop();
  expect(whileStopping).toBe(0);
  await expect(telegram.getByText("Arrêté")).toBeVisible();
  await expect(retry).toHaveCount(0);
  await page.unroute("**/api/channels");
  await telegram.getByRole("button", { name: "Démarrer" }).click();
  await expect(telegram.getByText("En marche")).toBeVisible();
  expect(await retry.count()).toBe(0);
  await control("/qa/identify");
});

test("après un refus de lecture, un arrêt refusé ne relance pas la lecture", async ({
  page,
}) => {
  await page.clock.install();
  await control("/qa/hold");
  const expired = "Session PC expirée.";
  const refusal = { status: 403, json: { ok: false, message: expired } };
  let reads = 0;
  await page.route("**/api/channels", (route) =>
    ++reads === 1 ? route.continue() : route.fulfill(refusal),
  );
  let finishStop!: () => void;
  const pending = new Promise<void>((resolve) => {
    finishStop = resolve;
  });
  await page.route("**/api/channels/telegram/stop", async (route) => {
    await pending;
    await route.fulfill(refusal);
  });
  await openChannels(page);
  const alert = page.getByRole("alert");
  await expect(alert).toContainText(expired);
  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  const stop = telegram.getByRole("button", { name: "Arrêter" });
  await stop.click();
  await expect(stop).toBeDisabled();
  const whileStopping = await alert.allTextContents();
  finishStop();
  await expect(stop).toBeEnabled();
  await expect(alert).toContainText(expired);
  await page.clock.fastForward(2_000);
  await control("/qa/identify");
  expect(reads).toBe(2);
  expect((await alert.innerText()).split(expired)).toHaveLength(2);
  expect(whileStopping.join(" ")).toContain(expired);
});

test("arrêter le canal conserve le diagnostic du coffre", async ({ page }) => {
  const vault = "Le coffre de test est indisponible.";
  await page.route("**/api/integrations/config", (route) =>
    route.fulfill({ status: 503, json: { ok: false, message: vault } }),
  );
  await openChannels(page);
  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  await expect(page.getByRole("alert")).toHaveText(vault);
  await telegram.getByRole("button", { name: "Arrêter" }).click();
  await expect(telegram.getByText("Arrêté")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveText(vault);
  await telegram.getByRole("button", { name: "Démarrer" }).click();
  await expect(telegram.getByText("En marche")).toBeVisible();
});

for (const action of ["libérer", "arrêter"] as const) {
  test(`la carte vérifie l’état du compte après un refus de lecture et une réponse incertaine à « ${action} »`, async ({ page }) => {
    await control("/qa/hold");
    await control("/qa/identify");
    let reads = 0;
    await page.route("**/api/channels", async (route) => {
      reads++;
      if (reads === 2) return route.fulfill({
        status: 403,
        json: { ok: false, message: "Session PC expirée." },
      });
      if (reads !== 1) return route.continue();
      const response = await route.fetch();
      const data = await response.json();
      for (const channel of data.channels) {
        if (channel.kind === "slack")
          Object.assign(channel, { running: true, state: "running", accountRef: null });
      }
      await route.fulfill({ response, json: data });
    });
    await openChannels(page);
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("Session PC expirée.");
    const telegram = page.getByRole("article", { name: "Canal Telegram" });
    let posts = 0;
    if (action === "libérer") {
      await control("/qa/switch");
      await page.route("**/api/channels/telegram/release-unknown", (route) => {
        posts++;
        return route.continue();
      });
      await telegram.getByRole("button", { name: "Autoriser une nouvelle tentative" }).click();
      await expect(alert).toContainText("Le compte du canal a changé");
      await expect(alert).not.toContainText("Session PC expirée.");
      expect(await control("/qa/outbox")).toEqual({
        "123456789": "unknown",
        "987654321": "unknown",
      });
    } else {
      await page.route("**/api/channels/telegram/stop", async (route) => {
        posts++;
        const response = await route.fetch();
        await route.fulfill({ response, body: '{"channels":' });
      });
      await telegram.getByRole("button", { name: "Arrêter" }).click();
      await expect(telegram.getByText("Arrêté")).toBeVisible();
      await telegram.getByRole("button", { name: "Démarrer" }).click();
      await expect(telegram.getByText("En marche")).toBeVisible();
    }
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(posts).toBe(1);
  });
}

test("une réponse d’arrêt incomplète déclenche une lecture, sans répéter l’arrêt", async ({
  page,
}) => {
  await openChannels(page);
  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  await expect(telegram.getByText("En marche")).toBeVisible();
  let stops = 0;
  await page.route("**/api/channels/telegram/stop", async (route) => {
    stops++;
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.fulfill({ response, body: '{"channels":' });
  });
  await telegram.getByRole("button", { name: "Arrêter" }).click();
  await expect(telegram.getByText("Arrêté")).toBeVisible();
  expect(stops).toBe(1);
});
