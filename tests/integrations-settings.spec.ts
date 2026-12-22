import { spawn, type ChildProcess } from "node:child_process";
import {
  expect,
  type APIResponse,
  type Locator,
  type Page,
  type Request,
  type Response,
  type Route,
} from "@playwright/test";
import { ChannelsReplySchema } from "../server/src/channel-protocol";
import {
  IntegrationSaveInputSchema,
  IntegrationsConfigReplySchema,
} from "../server/src/integrations-config-protocol";
import { qaCookie, qaReady, qaServerTest, qaStorageWith } from "./fixtures/pc-login";

// The real compiled store, channel runtime, integrations desk and HTTP server, started by
// tests/fixtures/integrations-server.mjs. Secrets stay in session memory; every value is synthetic.

const QA = "http://127.0.0.1:4385";
// This spec starts its own QA server: each test signs in on it through its login route.
const test = qaServerTest(startQaServer, stopQaServer);
test.use({ storageState: async ({}, use) => use(await qaStorageWith(4385)) });
const HEADERS = { "x-mino-csrf": "test-only-token" };
const TOKEN = "123456789:QA-synthetic-integrations-token";

test.use({ viewport: { width: 1440, height: 1000 } });

let server: ChildProcess;
async function startQaServer(): Promise<void> {
  server = spawn(process.execPath, ["tests/fixtures/integrations-server.mjs"], {
    stdio: "inherit",
  });
  await expect
    .poll(
      () =>
        qaReady(4385),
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

const errors: string[] = [];
test.beforeEach(({ page }) => {
  errors.length = 0;
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error")
      errors.push(`console: ${message.text()} ${message.location().url}`);
  });
});
test.afterEach(() => expect(errors).toEqual([]));

async function governance(page: Page, tab: string) {
  await page.goto(QA);
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await page.getByRole("button", { name: /^Gouvernance/ }).click();
  await page.getByRole("tab", { name: tab }).click();
}

/**
 * Verify the submitted value and the receipt without printing either. Return the first read as a request:
 * one test refuses it and another holds its response until after the token has been removed.
 */
async function submitTelegram(
  page: Page,
  options: { update?: boolean; whilePending?: () => Promise<void> } = {},
): Promise<Request> {
  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  const token = options.update ? TOKEN + "-bis" : TOKEN;
  const name = options.update
    ? "Mettre à jour le jeton"
    : "Enregistrer le jeton";
  await telegram.getByLabel("Jeton du bot").fill(token);
  const isSave = (request: Request) =>
    request.url() === QA + "/api/integrations/config" &&
    request.method() === "POST";
  const isRead = (request: Request) =>
    request.url() === QA + "/api/channels" && request.method() === "GET";
  // Both requests may have left before click() returns. A read started before the receipt cannot confirm the save.
  let save: Request | undefined;
  let firstRead: Request | undefined;
  const record = (request: Request) => {
    if (isSave(request)) save ??= request;
    // Headers alone can arrive while another channel read is already starting.
    if (isRead(request) && save && save.timing().responseEnd >= 0)
      firstRead ??= request;
  };
  page.on("request", record);
  try {
    await telegram.getByRole("button", { name }).click();
    const sent = save ?? (await page.waitForRequest(isSave));
    let body: unknown;
    try {
      body = sent.postDataJSON();
    } catch {
      throw Error("Invalid Telegram token command");
    }
    const input = IntegrationSaveInputSchema.safeParse(body);
    expect(
      input.success &&
        input.data.section === "telegram" &&
        input.data.token === token,
      "the form sent the token entered for Telegram",
    ).toBe(true);
    await options.whilePending?.();
    const receipt = IntegrationsConfigReplySchema.safeParse(
      await telegramReply(await sent.response(), "Telegram token save"),
    );
    if (!receipt.success) throw Error("Invalid Telegram token receipt");
    const { configured, source } = receipt.data.channels.telegram;
    expect({ configured, source }).toEqual({
      configured: true,
      source: "session",
    });
    return firstRead ?? (await page.waitForRequest(isRead));
  } finally {
    page.off("request", record);
  }
}

async function telegramReply(
  response: Response | APIResponse | null,
  step: string,
): Promise<unknown> {
  if (!response) throw Error(step + " failed before an HTTP response");
  expect(response.status(), step).toBe(200);
  return response.json().catch(() => null);
}

async function checkTelegramStatus(
  response: Response | APIResponse | null,
  allowlistCount: 0 | 1 = 0,
) {
  const status = ChannelsReplySchema.safeParse(
    await telegramReply(response, "first channel read after save"),
  );
  if (!status.success)
    throw Error("Invalid channel status after Telegram token save");
  const channels = status.data.channels.filter(
    ({ kind }) => kind === "telegram",
  );
  expect(channels.length).toBe(1);
  const channel = channels[0]!;
  expect(channel.configured).toBe(true);
  expect(channel.allowlistCount).toBe(allowlistCount);
  expect(channel.maskedAllowlist.length).toBe(allowlistCount);
  expect(channel.lastError === null, "no channel error").toBe(true);
  if (allowlistCount === 0) {
    expect(channel.state).toBe("disabled");
    expect(channel.running).toBe(false);
    expect(Boolean(channel.reason), "empty allowlist prevents startup").toBe(
      true,
    );
  } else {
    expect(channel.running).toBe(channel.enabled);
    expect(channel.state).toBe(channel.running ? "running" : "stopped");
    expect(channel.reason === null, "startup is allowed").toBe(true);
  }
  if (!channel.running)
    expect(channel.accountRef === null, "no account identified").toBe(true);
}

async function saveTelegramToken(page: Page): Promise<Locator> {
  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  const read = await submitTelegram(page);
  await checkTelegramStatus(await read.response());
  await expect(telegram.getByText("Désactivé")).toBeVisible();
  return telegram;
}

const reads = async () => {
  const response = await fetch(`${QA}/api/diagnostics`, { headers: { ...HEADERS, cookie: await qaCookie(4385) } });
  return ((await response.json()) as { reads: { webSearch: boolean } }).reads;
};

test("les Préférences ouvrent les Intégrations, qui activent puis retirent une recherche SearXNG locale", async ({
  page,
}) => {
  await page.goto(QA);
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await page
    .getByRole("button", { name: /^Intégrations Mémoire, recherche web/ })
    .click();
  await expect(page.locator("#ez-gov-tab-integrations")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  for (const name of [
    "Mémoire longue (Honcho)",
    "Recherche web",
    "Podman (Navigateur isolé et bac à sable)",
    "Connexion téléphone (HTTPS / Tailscale)",
  ])
    await expect(page.getByRole("article", { name })).toBeVisible();
  await expect(
    page.getByRole("note", { name: "Stockage des clés" }),
  ).toContainText("Mémoire de session uniquement");
  await expect(
    page
      .getByRole("article", { name: /^Podman/ })
      .getByRole("status")
      .first(),
  ).toHaveText("Non vérifié");
  const podman = page.getByRole("article", { name: /^Podman/ });
  await expect(podman.getByText("Binaire Podman")).toBeVisible();
  await expect(podman.locator("code", { hasText: /^podman$/ })).toBeVisible();
  await expect(podman.getByLabel(/binaire/i)).toHaveCount(0);

  const search = page.getByRole("article", { name: "Recherche web" });
  await expect(search.getByText("Non configurée")).toBeVisible();
  expect((await reads()).webSearch).toBe(false);
  await search
    .getByLabel("Adresse de l’instance SearXNG")
    .fill("http://127.0.0.1:8888");
  await search.getByLabel(/Instance locale/).check();
  await search.getByRole("button", { name: "Enregistrer" }).click();
  await expect(search.getByText("Active : SearXNG")).toBeVisible();
  await expect(search.getByText("Réglages locaux")).toBeVisible();
  await expect(search.getByRole("status")).toHaveText("Recherche web activée.");
  expect((await reads()).webSearch).toBe(true);

  await search
    .getByRole("button", { name: "Retirer la recherche web" })
    .click();
  await search.getByRole("button", { name: "Confirmer" }).click();
  await expect(search.getByText("Non configurée")).toBeVisible();
  expect((await reads()).webSearch).toBe(false);
});

test("un budget prend un nombre d’appels et un plafond en dollars, les garde au rechargement, puis revient par défaut", async ({
  page,
}) => {
  await governance(page, "Coûts et budgets");
  const codex = () => page.getByRole("article", { name: "Budget codex" });
  await expect(codex().getByText("Par défaut", { exact: true })).toBeVisible();
  await codex().getByLabel("Appels par jour").fill("750");
  await codex()
    .getByLabel(/Plafond USD/)
    .fill("2.50");
  await codex().getByRole("button", { name: "Enregistrer" }).click();
  await expect(codex().getByText("Réglages", { exact: true })).toBeVisible();
  await expect(
    codex().getByText(/Plafond : 2,50\s\$\sUS \/ jour/),
  ).toBeVisible();
  await expect(codex().getByText(/\/ 750 appels/)).toBeVisible();

  await governance(page, "Coûts et budgets");
  await expect(
    codex().getByText(/Plafond : 2,50\s\$\sUS \/ jour/),
  ).toBeVisible();
  await expect(codex().getByLabel("Appels par jour")).toHaveValue("750");
  await expect(codex().getByLabel(/Plafond USD/)).toHaveValue("2.5");

  await codex().getByRole("button", { name: "Réinitialiser" }).click();
  await expect(codex().getByText("Par défaut", { exact: true })).toBeVisible();
  await expect(codex().getByText(/Plafond :/)).toHaveCount(0);
  await expect(codex().getByText(/\/ 1\s000 appels/)).toBeVisible();
  await expect(codex().getByLabel("Appels par jour")).toHaveValue("1000");
  await expect(codex().getByLabel(/Plafond USD/)).toHaveValue("");
});

test("un jeton Telegram saisi dans les Canaux s’efface aussitôt, n’est jamais réaffiché, puis se retire", async ({
  page,
}) => {
  await governance(page, "Canaux");
  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  await expect(telegram.getByText("Non configuré")).toBeVisible();
  const field = telegram.getByLabel("Jeton du bot");
  // The field must already be empty before the server can answer.
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  await page.route(QA + "/api/integrations/config", async (route) => {
    if (route.request().method() === "POST") await held;
    await route.continue();
  });
  try {
    const read = await submitTelegram(page, {
      async whilePending() {
        await expect(
          telegram.getByRole("button", { name: "Enregistrement…" }),
        ).toBeVisible();
        await expect
          .poll(async () => (await field.inputValue()) === "")
          .toBe(true);
        release();
      },
    });
    await checkTelegramStatus(await read.response());
  } finally {
    release();
  }
  await expect(telegram.getByText("Session", { exact: true })).toBeVisible();
  await expect(telegram.getByRole("status")).toHaveText(
    "Jeton Telegram enregistré.",
  );
  await expect(
    telegram.getByRole("button", { name: "Mettre à jour le jeton" }),
  ).toBeVisible();
  await expect(telegram.getByText("Non configuré")).toHaveCount(0);

  expect((await page.content()).includes(TOKEN)).toBe(false);
  expect(
    (await page.evaluate(() => document.body.innerText)).includes(TOKEN),
  ).toBe(false);
  const inputs = await page
    .locator("input")
    .evaluateAll((all) =>
      all.map((input) => (input as HTMLInputElement).value),
    );
  expect(inputs.includes(TOKEN)).toBe(false);
  const config = await fetch(`${QA}/api/integrations/config`, {
    headers: { ...HEADERS, cookie: await qaCookie(4385) },
  }).then((r) => r.text());
  expect(
    config.includes('"telegram":{"configured":true,"source":"session"'),
  ).toBe(true);
  expect(config.includes(TOKEN)).toBe(false);

  await telegram.getByRole("button", { name: "Retirer le jeton" }).click();
  await telegram.getByRole("button", { name: "Confirmer" }).click();
  await expect(telegram.getByText("Non configuré")).toBeVisible();
  await expect(telegram.getByText("Session", { exact: true })).toHaveCount(0);
});

test("la fenêtre Ordinateur cache les réglages de bureau hors de l’application, les montre sous l’application de bureau, et mène à l’accès HTTPS", async ({
  page,
}) => {
  const computer = async () => {
    await page.getByRole("button", { name: /^Préférences/ }).click();
    await page
      .getByRole("button", { name: "Ordinateur et connexion téléphone" })
      .click();
  };
  // This server runs alone: no desktop parent, so the section stays out of the page.
  await page.goto(QA);
  await computer();
  await expect(page.getByRole("heading", { name: "Ordinateur" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Configurer l’accès HTTPS téléphone" }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Application de bureau" }),
  ).toHaveCount(0);

  // The desktop parent's replies are simulated here; the desktop tests cover the parent itself.
  let settings = {
    keepInBackground: true,
    notifications: true,
    startAtLogin: false,
    localDictation: false,
  };
  const patches: unknown[] = [];
  let opened = 0;
  await page.route(`${QA}/api/desktop/**`, async (route) => {
    const request = route.request();
    if (request.url().endsWith("/logs/open")) opened += 1;
    else if (request.method() === "POST") {
      const patch = request.postDataJSON() as Partial<typeof settings>;
      patches.push(patch);
      settings = { ...settings, ...patch };
    }
    await route.fulfill({
      json: request.url().endsWith("/logs/open")
        ? { ok: true }
        : { ok: true, available: true, settings, logsDir: "/qa/ezrabot/logs" },
    });
  });
  await page.goto(QA);
  await computer();
  const desktop = page.getByRole("region", { name: "Application de bureau" });
  await expect(
    desktop.getByLabel("Rester en arrière-plan à la fermeture"),
  ).toBeChecked();
  await expect(desktop.getByLabel("Démarrer à la connexion")).not.toBeChecked();
  await expect(desktop.getByText("/qa/ezrabot/logs")).toBeVisible();
  await desktop.getByLabel("Notifications système").uncheck();
  await expect(desktop.getByLabel("Notifications système")).not.toBeChecked();
  await expect(desktop.getByRole("status")).toHaveText("Réglage enregistré.");
  expect(patches).toEqual([{ notifications: false }]);
  await desktop
    .getByRole("button", { name: "Ouvrir le dossier des journaux" })
    .click();
  await expect(desktop.getByRole("status")).toHaveText(
    "Dossier des journaux ouvert.",
  );
  expect(opened).toBe(1);

  await page
    .getByRole("button", { name: "Configurer l’accès HTTPS téléphone" })
    .click();
  await expect(page.locator("#ez-gov-tab-integrations")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(
    page.getByRole("article", {
      name: "Connexion téléphone (HTTPS / Tailscale)",
    }),
  ).toBeVisible();
});

test("le retrait du jeton remplace la lecture en cours sans attendre son retour", async ({
  page,
}) => {
  await governance(page, "Canaux");
  const telegram = await saveTelegramToken(page);

  let intercept!: (route: Route) => void;
  const pending = new Promise<Route>((resolve) => (intercept = resolve));
  await page.route(QA + "/api/channels", intercept, { times: 1 });
  const read = await submitTelegram(page, { update: true });
  const route = await pending;
  if (route.request() !== read) {
    await route.abort();
    throw Error("Expected to hold the first read after the update");
  }
  const response = await route.fetch().catch(() => null);
  if (!response) {
    await route.abort();
    throw Error("Could not read the updated Telegram status");
  }
  try {
    await checkTelegramStatus(response);
    await telegram.getByRole("button", { name: "Retirer le jeton" }).click();
    await telegram.getByRole("button", { name: "Confirmer" }).click();
    await expect(telegram.getByRole("status")).toHaveText("Jeton Telegram retiré.");
    await expect(telegram.getByText("Non configuré")).toBeVisible();
  } finally {
    await route.fulfill({ response });
  }
  await expect(telegram.getByText("Non configuré")).toBeVisible();
});

test("un nouvel enregistrement du jeton relit le canal après un refus de lecture", async ({
  page,
}) => {
  await governance(page, "Canaux");
  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  await expect(telegram.getByText("Non configuré")).toBeVisible();
  let reads = 0;
  await page.route("**/api/channels", (route) =>
    ++reads === 1
      ? route.fulfill({
          status: 403,
          json: { ok: false, message: "Session PC expirée." },
        })
      : route.continue(),
  );
  const refused = await submitTelegram(page);
  expect((await refused.response())?.status()).toBe(403);
  await expect(page.getByRole("alert")).toHaveText("Session PC expirée.");
  if (errors.length) expect(errors.shift()).toMatch(/^console: .*403 .*\/api\/channels$/);
  const retried = await submitTelegram(page, { update: true });
  await checkTelegramStatus(await retried.response());
  await expect(telegram.getByText("Non configuré")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(reads).toBe(2);
  await telegram.getByRole("button", { name: "Retirer le jeton" }).click();
  await telegram.getByRole("button", { name: "Confirmer" }).click();
  await expect(telegram.getByRole("status")).toHaveText("Jeton Telegram retiré.");
});

test("le refus d’une liste Slack reste visible quand le jeton Telegram change", async ({
  page,
}) => {
  await governance(page, "Canaux");
  const telegram = await saveTelegramToken(page);
  const slack = page.getByRole("article", { name: "Canal Slack" });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let status: number | undefined;
  await page.route("**/api/channels/slack/config", async (route) => {
    const response = await route.fetch();
    status = response.status();
    await held;
    await route.fulfill({ response });
  });
  await slack.getByLabel("Nouvelle liste autorisée (remplace toute la liste)").fill("user:");
  await slack.getByRole("button", { name: "Remplacer la liste" }).click();
  try {
    await expect.poll(() => status).toBe(400);
    await telegram.getByRole("button", { name: "Retirer le jeton" }).click();
    await telegram.getByRole("button", { name: "Confirmer" }).click();
    await expect(telegram.getByText("Non configuré")).toBeVisible();
  } finally {
    release();
  }
  await expect(slack.getByRole("button", { name: "Remplacer la liste" })).toBeEnabled();
  if (errors.length) expect(errors.shift()).toMatch(/^console: .*400 .*\/api\/channels\/slack\/config$/);
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("Une entrée de la liste autorisée doit être");
  await expect(telegram.getByText("Non configuré")).toBeVisible();
  await saveTelegramToken(page);
  await expect(telegram.getByRole("status")).toHaveText("Jeton Telegram enregistré.");
  await expect(alert).toContainText("Une entrée de la liste autorisée doit être");
  await telegram.getByRole("button", { name: "Retirer le jeton" }).click();
  await telegram.getByRole("button", { name: "Confirmer" }).click();
  await expect(telegram.getByRole("status")).toHaveText("Jeton Telegram retiré.");
  await expect(alert).toContainText("Une entrée de la liste autorisée doit être");
});

for (const refused of [false, true]) {
  test(`un arrêt ${refused ? "refusé" : "confirmé"} trop tard ne masque pas le retrait du jeton`, async ({
    page,
  }) => {
    await governance(page, "Canaux");
    const telegram = page.getByRole("article", { name: "Canal Telegram" });
    await telegram.getByLabel("Nouvelle liste autorisée (remplace toute la liste)").fill("user:123456789");
    await telegram.getByRole("button", { name: "Remplacer la liste" }).click();
    await expect(telegram.getByText("1 identifiant autorisé")).toBeVisible();
    const read = await submitTelegram(page);
    await checkTelegramStatus(await read.response(), 1);
    await expect(telegram.getByRole("button", { name: /^(Arrêter|Démarrer)$/ })).toBeEnabled();
    const start = telegram.getByRole("button", { name: "Démarrer" });
    if (await start.isVisible()) await start.click();
    await expect(telegram.getByText("En marche")).toBeVisible();

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let stopped = false;
    await page.route("**/api/channels/telegram/stop", async (route) => {
      const response = refused ? undefined : await route.fetch();
      stopped = true;
      await held;
      if (response) await route.fulfill({ response });
      else await route.fulfill({ status: 403, json: { message: "Ancien compte du canal." } });
    });
    await telegram.getByRole("button", { name: "Arrêter" }).click();
    try {
      await expect.poll(() => stopped).toBe(true);
      await telegram.getByRole("button", { name: "Retirer le jeton" }).click();
      await telegram.getByRole("button", { name: "Confirmer" }).click();
      await expect(telegram.getByRole("status")).toHaveText("Jeton Telegram retiré.");
      await expect(telegram.getByText("Non configuré")).toBeVisible();
    } finally {
      release();
    }
    const replace = telegram.getByRole("button", { name: "Remplacer la liste" });
    await expect(replace).toBeEnabled();
    await expect(telegram.getByText("Non configuré")).toBeVisible();
    await expect(telegram.getByRole("button", { name: "Démarrer" })).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    if (refused && errors.length)
      expect(errors.shift()).toMatch(/^console: .*403 .*\/api\/channels\/telegram\/stop$/);
    await replace.click();
    await expect(telegram.getByText("0 identifiant autorisé")).toBeVisible();
  });
}

for (const result of ["acceptée", "refusée", "sans réponse complète"] as const) {
  test(`le retrait précède la réponse de liste Telegram ${result}`, async ({ page }) => {
    await governance(page, "Canaux");
    const telegram = await saveTelegramToken(page);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let posts = 0;
    await page.route("**/api/channels/telegram/config", async (route) => {
      if (++posts > 1) return route.continue();
      await held;
      const response = await route.fetch();
      if (result === "sans réponse complète") await route.fulfill({ response, body: "{" });
      else await route.fulfill({ response });
    });
    const replace = telegram.getByRole("button", { name: "Remplacer la liste" });
    await telegram.getByLabel("Nouvelle liste autorisée (remplace toute la liste)")
      .fill(result === "refusée" ? "user:" : "user:123456789");
    await replace.click();
    try {
      await expect.poll(() => posts).toBe(1);
      await telegram.getByRole("button", { name: "Retirer le jeton" }).click();
      await telegram.getByRole("button", { name: "Confirmer" }).click();
      await expect(telegram.getByText("Non configuré")).toBeVisible();
    } finally {
      release();
    }
    await expect(replace).toBeEnabled();
    if (result === "refusée") {
      if (errors.length) expect(errors.shift()).toMatch(/^console: .*400 .*\/api\/channels\/telegram\/config$/);
      await expect(page.getByRole("alert")).toContainText("Une entrée de la liste autorisée doit être");
    } else {
      await expect(telegram.getByText("1 identifiant autorisé")).toBeVisible();
    }
    expect(posts).toBe(1);
    await expect(telegram.getByText("Non configuré")).toBeVisible();
    await replace.click();
    await expect(telegram.getByText("0 identifiant autorisé")).toBeVisible();
    await expect(replace).toBeEnabled();
  });
}

const listResponses = [
  { channel: "telegram", status: 403, message: "Session PC expirée.", expired: true },
  { channel: "slack", status: 401, message: "Session PC expirée.", expired: true },
  { channel: "telegram", status: 413, message: "Ce message est trop volumineux.", expired: false },
  { channel: "telegram", status: 503, message: "Enregistrement indisponible.", expired: false },
  { channel: "telegram", status: null, message: "Le PC n’a pas confirmé l’enregistrement.", expired: false },
] as const;

for (const { channel, status, message, expired } of listResponses) {
  for (const late of [false, true]) {
    test(`liste ${channel} • ${status ?? "coupure"} ${late ? "après" : "avant"} le retrait du jeton Telegram`, async ({ page }) => {
      await governance(page, "Canaux");
      const telegram = await saveTelegramToken(page);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let posts = 0;
      const card = channel === "telegram" ? telegram : page.getByRole("article", { name: "Canal Slack" });
      await page.route(`**/api/channels/${channel}/config`, async (route) => {
        posts++;
        if (late) await held;
        if (status === null) return route.abort("connectionreset");
        if (status !== 413) return route.fulfill({ status, json: { ok: false, message } });
        const response = await route.fetch();
        expect(response.status()).toBe(413);
        await route.fulfill({ response });
      });
      const replace = card.getByRole("button", { name: "Remplacer la liste" });
      const entry = "user:123456789";
      await card.getByLabel("Nouvelle liste autorisée (remplace toute la liste)").fill(status === 413 ? (entry + " ").repeat(18_000) : entry);
      await replace.click();
      try {
        await expect.poll(() => posts).toBe(1);
        if (!late) await expect(page.getByRole("alert")).toHaveText(message);
        await telegram.getByRole("button", { name: "Retirer le jeton" }).click();
        await telegram.getByRole("button", { name: "Confirmer" }).click();
        await expect(telegram.getByText("Non configuré")).toBeVisible();
      } finally {
        release();
      }
      await expect(replace).toBeEnabled();
      if (errors.length) {
        const error = errors.shift();
        expect(error).toContain(status === null ? "ERR_CONNECTION_RESET" : String(status));
        expect(error).toContain(`/api/channels/${channel}/config`);
      }
      expect(posts).toBe(1);
      await expect(card.getByText("0 identifiant autorisé")).toBeVisible();
      if (expired) await expect(page.getByRole("alert")).toHaveCount(0);
      else await expect(page.getByRole("alert")).toHaveText(message);
    });
  }
}

test("un refus tardif après le retrait du jeton vérifie si la session PC est encore valide", async ({ page }) => {
  await governance(page, "Canaux");
  const telegram = await saveTelegramToken(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let posts = 0;
  await page.route("**/api/channels/slack/config", async (route) => {
    posts++;
    await held;
    await route.fulfill({ status: 401, json: { message: "Refus de la première demande." } });
  });
  const slack = page.getByRole("article", { name: "Canal Slack" });
  await slack.getByLabel("Nouvelle liste autorisée (remplace toute la liste)").fill("user:123");
  await slack.getByRole("button", { name: "Remplacer la liste" }).click();
  let reads = 0;
  try {
    await expect.poll(() => posts).toBe(1);
    await telegram.getByRole("button", { name: "Retirer le jeton" }).click();
    await telegram.getByRole("button", { name: "Confirmer" }).click();
    await expect(telegram.getByText("Non configuré")).toBeVisible();
    await page.route("**/api/channels", async (route) => {
      reads++;
      await route.fulfill({ status: 401, json: { message: "Connexion requise sur ce PC." } });
    });
  } finally {
    release();
  }
  await expect(page.getByRole("alert")).toHaveText("Connexion requise sur ce PC.");
  expect(reads).toBe(1);
  expect(posts).toBe(1);
  for (const error of errors.splice(0)) expect(error).toMatch(/^console: .*401 .*\/api\/channels(\/slack\/config)?$/);
});
