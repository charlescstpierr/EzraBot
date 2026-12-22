import { spawn, type ChildProcess } from "node:child_process";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import type { ChannelStatus } from "../server/src/channel-protocol";
import type { PcView, ToolsReplyOf } from "../server/src/tools-protocol";
import { qaReady, qaServerTest, qaStorageWith } from "./fixtures/pc-login";

// The real store, worker, memory desk and HTTP server of scripts/test-server.mjs, with its fake Composio and fake Honcho.
// That server has no provider, integration or channel desk, so this spec answers those three reads and the engine part
// of the diagnostics with fictitious settings. Every value is synthetic and nothing leaves this machine.

const PORT = Number(process.env.EZRA_ACCESS_QA_PORT ?? 4384);
const QA = `http://127.0.0.1:${PORT}`;
// This spec starts its own QA server: each test signs in on it through its login route.
const test = qaServerTest(startQaServer, stopQaServer);
test.use({ storageState: async ({}, use) => use(await qaStorageWith(PORT)) });
const HEADERS = { origin: QA, "x-mino-csrf": "test-only-token" };

let server: ChildProcess;
async function startQaServer(): Promise<void> {
  server = spawn(process.execPath, ["scripts/test-server.mjs"], {
    stdio: "inherit",
    env: {
      ...process.env,
      MINO_QA_PORT: String(PORT),
      MINO_QA_TOOLS: "1",
      MINO_QA_HONCHO: "1",
    },
  });
  await expect
    .poll(
      () =>
        qaReady(PORT),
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
});
test.afterEach(() => expect(errors).toEqual([]));

const channel = (
  kind: ChannelStatus["kind"],
  change: Partial<ChannelStatus>,
): ChannelStatus => ({
  kind,
  configured: true,
  running: false,
  state: "stopped",
  allowlistCount: 1,
  maskedAllowlist: ["chat:12…34"],
  reason: null,
  lastError: null,
  enabled: true,
  botId: null,
  unknownOutboxCount: 0,
  accountRef: null,
  personalCount: 0,
  maskedPersonal: [],
  ...change,
});

/** The fictitious settings this spec serves. A test changes them, then the page must read them again. */
function settings() {
  return {
    failIntegrations: false,
    /** The integrations read never answers. */
    hangIntegrations: false,
    /** The diagnostics and channels reads fail. */
    failReads: false,
    engines: { compatible: true, local: true, openai: false },
    webSearch: true,
    channels: [
      channel("telegram", { running: true, state: "running", botId: "atlas" }),
      channel("slack", {
        configured: false,
        state: "unconfigured",
        enabled: false,
      }),
    ],
  };
}
type Settings = ReturnType<typeof settings>;

async function serve(page: Page, s: Settings) {
  await page.route("**/api/providers/config", (route) =>
    route.fulfill({
      json: {
        ok: true,
        vaultPersistent: true,
        decision: {
          configured: false,
          source: null,
          persistent: false,
          screenshots: false,
        },
        providers: (
          [
            "openai",
            "anthropic",
            "gemini",
            "local",
            "xai",
            "compatible",
          ] as const
        ).map((provider) => {
          const on = s.engines[provider as keyof Settings["engines"]] ?? false;
          return {
            provider,
            configured: on,
            source: on ? "settings" : null,
            persistent: true,
            ...(on && provider === "local"
              ? { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen-synth" }
              : {}),
            ...(on && provider === "compatible"
              ? {
                  baseUrl: "https://llm.exemple-distant.net/v1",
                  preset: "custom",
                }
              : {}),
          };
        }),
      },
    }),
  );
  await page.route("**/api/integrations/config", (route) =>
    s.hangIntegrations
      ? new Promise<void>(() => {})
      : s.failIntegrations
        ? route.fulfill({
            status: 503,
            json: { ok: false, message: "Indisponible." },
          })
        : route.fulfill({
            json: {
              ok: true,
              vaultPersistent: true,
              channels: {
                telegram: {
                  configured: true,
                  source: "session",
                  persistent: false,
                },
                slack: { configured: false, source: null, persistent: false },
              },
              honcho: {
                configured: true,
                source: "settings",
                persistent: true,
                baseUrl: "https://memoire.exemple-distant.net",
                workspacePrefix: "ezra-qa",
              },
              webSearch: s.webSearch
                ? {
                    configured: true,
                    source: "settings",
                    persistent: true,
                    provider: "searxng",
                    baseUrl: "http://127.0.0.1:8888",
                    local: true,
                  }
                : { configured: false, source: null, persistent: false },
              budgets: [],
              podman: {
                configured: false,
                source: null,
                podmanBin: "podman",
                podmanAvailable: null,
              },
              mobile: {
                configured: false,
                source: null,
                running: false,
                allowedOrigins: [],
                lastError: null,
              },
            },
          }),
  );
  await page.route("**/api/channels", (route) =>
    s.failReads
      ? route.fulfill({
          status: 503,
          json: { ok: false, message: "Indisponible." },
        })
      : route.fulfill({ json: { ok: true, channels: s.channels } }),
  );
  await page.route("**/api/diagnostics*", async (route) => {
    if (s.failReads)
      return route.fulfill({
        status: 503,
        json: { ok: false, message: "Indisponible." },
      });
    const real = (await (await route.fetch()).json()) as Record<
      string,
      unknown
    >;
    const engines = s.engines as Record<string, boolean>;
    route.fulfill({
      json: {
        ...real,
        providers: [
          "codex",
          "claude",
          "openai",
          "anthropic",
          "gemini",
          "local",
          "xai",
          "compatible",
        ].map((engine) => ({
          engine,
          configured: engines[engine] ?? false,
          isDefault: engine === "compatible",
          state: engines[engine] ? "ready" : null,
          models: [],
        })),
        reads: {
          mcp: false,
          webSearch: s.webSearch,
          browser: true,
          composio: true,
        },
      },
    });
  });
}

async function pcView(request: APIRequestContext): Promise<PcView> {
  return (await request.get(`${QA}/api/view`)).json();
}

/** A synthetic Gmail account and one right for Atlas, through the real PC routes. */
async function grantAtlas(request: APIRequestContext) {
  if ((await pcView(request)).tools.grants.atlas?.length) return;
  const link: ToolsReplyOf<"link"> = await (
    await request.post(`${QA}/api/tools/link`, {
      headers: HEADERS,
      data: { serviceId: "ac_synthetique_gmail", alias: "Compte d’Atlas" },
    })
  ).json();
  await request.post(`${QA}/api/tools/links/${link.linkId}/check`, {
    headers: HEADERS,
    data: {},
  });
  const account = (await pcView(request)).tools.accounts.find(
    (a) => a.alias === "Compte d’Atlas",
  );
  const granted = await request.post(`${QA}/api/tools/commands`, {
    headers: HEADERS,
    data: {
      type: "tools.grant",
      requestId: crypto.randomUUID(),
      botId: "atlas",
      accountId: account?.id,
      toolSlugs: ["GMAIL_SEND_EMAIL"],
    },
  });
  expect(granted.status()).toBe(200);
}

async function openAccess(page: Page, phone = false) {
  await page.goto(QA);
  if (phone) await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await page.getByRole("button", { name: /^Droits et accès/ }).click();
  await expect(
    page.getByRole("heading", { name: "Droits et accès" }),
  ).toBeVisible();
}

const rowOf = (page: Page, name: string | RegExp) =>
  page.getByRole("article", { name });

test("Préférences › Droits et accès montre, pour chaque service, son état, sa destination, ses données et son réglage", async ({
  page,
  request,
}) => {
  await grantAtlas(request);
  await serve(page, settings());
  await openAccess(page);

  const engine = rowOf(page, /^Moteur de Mino/);
  await expect(engine).toContainText("Passerelle API");
  await expect(engine).toContainText(
    "Actif pour les conversations, moteur par défaut",
  );
  await expect(rowOf(page, "Documents de Mino : Codex")).toContainText(
    "Non configuré : aucun envoi",
  );
  await expect(engine).toContainText("llm.exemple-distant.net");
  await expect(engine).toContainText("Messages du fil");
  await expect(rowOf(page, "Local (Ollama / vLLM)")).toContainText("Ce PC");
  await expect(
    page.getByText(
      "Non configurés, donc sans envoi : Codex, Claude (CLI), OpenAI",
    ),
  ).toBeVisible();
  await expect(rowOf(page, /^Mémoire longue de Mino/)).toContainText(
    "Coupée pour Mino",
  );
  await expect(rowOf(page, /^Mémoire longue de Mino/)).toContainText(
    "memoire.exemple-distant.net",
  );
  await expect(page.locator(".ez-access > p")).toHaveText(
    "Ce qui peut quitter ce PC, service par service.",
  );
  await expect(rowOf(page, "Recherche web")).toContainText("Ce PC");
  await expect(rowOf(page, "Navigateur des Bots")).toContainText("Disponible");
  await expect(rowOf(page, "Dictée vocale")).toContainText(
    "Inconnue, service vocal du navigateur",
  );
  await expect(rowOf(page, "Telegram")).toContainText("Actif, Atlas répond");
  await expect(rowOf(page, "Telegram")).toContainText("api.telegram.org");
  await expect(rowOf(page, "Slack")).toContainText("Non configuré");
  await expect(rowOf(page, "Services connectés (Composio)")).toContainText(
    "Aucun droit pour Mino",
  );
  for (const article of await page.getByRole("article").all()) {
    await expect(article.getByText("Vers", { exact: true })).toBeVisible();
    await expect(article.getByText("Données", { exact: true })).toBeVisible();
    await expect(article.locator(".ez-access-control")).toBeVisible();
  }
  // No content, key or token: the page shows hosts only.
  const text = await page.locator(".modal").innerText();
  expect(text).not.toMatch(/\/v1|test-only-token|whsec|sk-/);
});

test("la vue suit le Bot choisi, une activation faite ailleurs et une lecture qui échoue, sans garder l’ancien état", async ({
  page,
  request,
}) => {
  await grantAtlas(request);
  const s = settings();
  await serve(page, s);
  await openAccess(page);

  await page.getByRole("combobox", { name: "Bot" }).selectOption("atlas");
  await expect(rowOf(page, "Services connectés (Composio)")).toContainText(
    "Atlas peut agir sur gmail",
  );
  await expect(rowOf(page, /^Mémoire longue d’Atlas/)).toContainText(
    "Coupée pour Atlas",
  );

  // An activation from another window: the view changes without a reload.
  const enabled = await request.post(`${QA}/api/memory/commands`, {
    headers: HEADERS,
    data: {
      type: "memory.enable",
      requestId: crypto.randomUUID(),
      botId: "atlas",
      label: "Atlas synthétique",
      acknowledged: true,
    },
  });
  expect(enabled.status(), await enabled.text()).toBe(200);
  await expect(rowOf(page, /^Mémoire longue d’Atlas/)).toContainText(
    /Active|En préparation/,
  );

  // A deactivation and a stop: the next reading shows them.
  s.webSearch = false;
  s.channels = [
    channel("telegram", { botId: "atlas" }),
    channel("slack", {
      configured: false,
      state: "unconfigured",
      enabled: false,
    }),
  ];
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(rowOf(page, "Recherche web")).toContainText("Coupée");
  await expect(rowOf(page, "Recherche web")).not.toContainText("Ce PC");
  await expect(rowOf(page, "Telegram")).toContainText("Arrêté");

  // A read that fails: unknown, never the previous answer.
  s.failIntegrations = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(rowOf(page, /^Mémoire longue d’Atlas/)).toContainText(
    "Inconnue, réglage illisible",
  );
  await expect(rowOf(page, /^Mémoire longue d’Atlas/)).not.toContainText(
    "memoire.exemple-distant.net",
  );
});

const refresh = (page: Page) =>
  page.evaluate(() => window.dispatchEvent(new Event("focus")));

test("une lecture bloquée ou un diagnostic illisible deviennent inconnus, jamais l’ancien état ni Actif ou Inactif", async ({
  page,
}) => {
  const s = settings();
  await serve(page, s);
  await openAccess(page);
  const memory = rowOf(page, /^Mémoire longue de Mino/);
  await expect(memory).toContainText("memoire.exemple-distant.net");

  // A read that never answers: after its deadline it is unknown, never the previous answer.
  s.hangIntegrations = true;
  await refresh(page);
  await expect(memory).toContainText("Inconnue, réglage illisible", {
    timeout: 15_000,
  });
  await expect(memory).not.toContainText("memoire.exemple-distant.net");

  s.hangIntegrations = false;
  s.failReads = true;
  await refresh(page);
  for (const name of [
    /^Moteur de Mino/,
    "Recherche web",
    "Navigateur des Bots",
    "Telegram",
    "Slack",
  ]) {
    const line = rowOf(page, name);
    await expect(line.locator(".ez-access-state")).toHaveText("Inconnu");
    await expect(line).not.toContainText(/Actif|Inactif|Aucune|Rien/);
  }
});

test("sur téléphone, le retour et chaque lien de réglage offrent une cible de 44 px", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serve(page, settings());
  await openAccess(page, true);
  const targets = page.locator(
    ".modal .ez-access-back, .modal button.ez-access-control",
  );
  await expect(targets.first()).toBeVisible();
  for (const target of await targets.all()) {
    const box = await target.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
});

test("chaque réglage s’ouvre depuis sa ligne", async ({ page }) => {
  await serve(page, settings());
  await openAccess(page);
  await rowOf(page, "Telegram")
    .getByRole("button", { name: "Canaux externes" })
    .click();
  await expect(page.locator("#ez-gov-tab-channels")).toHaveAttribute(
    "aria-selected",
    "true",
  );

  await openAccess(page);
  await rowOf(page, "Local (Ollama / vLLM)")
    .getByRole("button", { name: "Fournisseurs IA" })
    .click();
  await expect(page.locator("#ez-gov-tab-providers")).toHaveAttribute(
    "aria-selected",
    "true",
  );

  // The Bots' browser runs in Podman, set in Gouvernance › Intégrations.
  await openAccess(page);
  await rowOf(page, "Navigateur des Bots")
    .getByRole("button", { name: "Intégrations › Podman" })
    .click();
  await expect(page.locator("#ez-gov-tab-integrations")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(
    page.getByText("Podman (Navigateur isolé et bac à sable)"),
  ).toBeVisible();

  await openAccess(page);
  await rowOf(page, /^Moteur de Mino/)
    .getByRole("button", { name: "Choisir le moteur de Mino" })
    .click();
  await expect(page.locator(".modal")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: /Mino/ }).first(),
  ).toBeVisible();

  await openAccess(page);
  await page
    .locator(".modal")
    .getByRole("button", { name: "Préférences" })
    .click();
  await expect(
    page.getByRole("button", { name: /^Droits et accès/ }),
  ).toBeVisible();
});

test("une révision puis un retour au premier plan ne prolongent pas une lecture bloquée", async ({
  page,
  request,
}) => {
  const s = settings();
  await serve(page, s);
  await openAccess(page);
  const memory = rowOf(page, /^Mémoire longue/);
  await expect(memory).toContainText("memoire.exemple-distant.net");
  s.hangIntegrations = true;
  s.webSearch = false;
  const pending = page.waitForRequest("**/api/integrations/config");
  await refresh(page);
  await pending;
  await page.waitForTimeout(2000);
  const response = await request.post(QA + "/api/commands", {
    headers: HEADERS,
    data: {
      requestId: crypto.randomUUID(),
      type: "bot.select",
      botId: "atlas",
    },
  });
  expect(response.status()).toBe(200);
  await page.waitForTimeout(1500);
  await refresh(page);
  await expect(memory).toContainText("Inconnue, réglage illisible", {
    timeout: 3000,
  });
  await expect(rowOf(page, "Recherche web")).not.toContainText("Active");
  s.hangIntegrations = false;
  await refresh(page);
  await expect(memory).toContainText("memoire.exemple-distant.net");
});
