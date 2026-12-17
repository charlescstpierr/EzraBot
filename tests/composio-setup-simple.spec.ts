import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import type { PcView } from "../server/src/tools-protocol";
import { qaReady, qaServerTest, qaStorageWith } from "./fixtures/pc-login";

// The QA server on 4389 starts without a Composio key. Its fake key manager accepts one synthetic key,
// keeps it in session RAM only (never writing a plaintext file to disk) and connects synthetic accounts only.
const BASE = "http://127.0.0.1:4389";
// This spec starts its own QA server: each test signs in on it through its login route.
const test = qaServerTest(startQaServer, stopQaServer);
test.use({ storageState: async ({}, use) => use(await qaStorageWith(4389)) });
const VALID_KEY = "ak_qa_synthetique_valide_0001";
const REFUSED_KEY = "ak_qa_synthetique_refusee_0002";
const EVIDENCE = "test-results/composio-setup-simple";

let server: ChildProcess | null = null;
async function startQaServer(): Promise<void> {
  server = spawn(process.execPath, ["scripts/test-server.mjs"], {
    env: { ...process.env, MINO_QA_PORT: "4389", MINO_QA_KEY_SETUP: "1" },
    stdio: "ignore",
  });
  await expect
    .poll(
      () =>
        qaReady(4389),
      { timeout: 30_000 },
    )
    .toBe(true);
}
async function stopQaServer(): Promise<void> {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise((done) => server!.once("exit", done));
  server.kill("SIGTERM");
  await Promise.race([exited, new Promise((done) => setTimeout(done, 5_000))]);
  if (server.exitCode === null && server.signalCode === null)
    server.kill("SIGKILL");
}

const connections = (page: Page) =>
  page.getByRole("dialog").getByRole("region", { name: "Services connectés" });
const pcView = async (request: APIRequestContext) =>
  (await (await request.get(`${BASE}/api/view`)).json()) as PcView;
const keyFile = async (request: APIRequestContext) =>
  (await (await request.get(`${BASE}/qa/key-file`)).json()) as {
    active: boolean;
    hasPlaintextFile: boolean;
  };
async function openPreferences(page: Page) {
  if ((page.viewportSize()?.width ?? 1280) < 600)
    await page
      .getByRole("button", { name: "Ouvrir le menu", exact: true })
      .click();
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await expect(connections(page)).toBeVisible();
}
/** The key must never reach the page: not the storage, not the DOM, not the view. */
async function expectNoKeyInPage(page: Page, request: APIRequestContext) {
  const exposed = await page.evaluate(() =>
    JSON.stringify([
      { ...localStorage },
      { ...sessionStorage },
      document.documentElement.outerHTML,
      Array.from(document.querySelectorAll("input")).map(
        (input) => input.value,
      ),
    ]),
  );
  const view = JSON.stringify(await pcView(request));
  for (const key of [VALID_KEY, REFUSED_KEY]) {
    expect(exposed).not.toContain(key);
    expect(view).not.toContain(key);
  }
}
async function evidence(page: Page, name: string) {
  if (process.env.MINO_QA_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({
      path: `${EVIDENCE}/${name}-${colorScheme}.png`,
      fullPage: true,
    });
  }
  await page.emulateMedia({ colorScheme: "light" });
}

test("clé tapée dans la page : refus, activation à chaud, service géré, lecture seule en un clic, filtre après remplacement, quota et retrait", async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await context.route("https://connexion-synthetique.invalid/**", (route) =>
    route.fulfill({
      body: "<p>Fournisseur simulé. Revenez dans EzraBot.</p>",
      contentType: "text/html",
    }),
  );
  await page.goto(BASE);
  await openPreferences(page);

  // No key yet: the notice stays, and the form asks for one.
  await expect(connections(page)).toContainText(
    "Aucune clé Composio n’est configurée sur ce serveur.",
  );
  const keyField = connections(page).getByLabel("Clé API Composio", {
    exact: true,
  });
  await expect(keyField).toHaveAttribute("type", "password");
  await expect(keyField).toHaveAttribute("autocomplete", "off");
  const getKey = connections(page).getByRole("link", {
    name: "Obtenir une clé sur Composio",
  });
  await expect(getKey).toHaveAttribute(
    "href",
    "https://app.composio.dev/settings",
  );
  await expect(getKey).toHaveAttribute("target", "_blank");
  await expect(getKey).toHaveAttribute("rel", "noopener noreferrer");
  await evidence(page, "1-sans-cle-1280");

  // A refused key: a clear alert, nothing saved, still no key.
  await keyField.fill(REFUSED_KEY);
  await connections(page)
    .getByRole("button", { name: "Tester et activer" })
    .click();
  await expect(connections(page).getByRole("alert")).toContainText(
    "Clé Composio refusée par le fournisseur",
  );
  expect((await pcView(request)).tools.status).toEqual({
    state: "missing_key",
    configurable: true,
  });
  expect(await keyFile(request)).toEqual({
    active: false,
    hasPlaintextFile: false,
  });
  await evidence(page, "2-cle-refusee-1280");

  // The valid key turns the services on without a reload and writes zero plaintext file to disk.
  await keyField.fill(VALID_KEY);
  await connections(page)
    .getByRole("button", { name: "Tester et activer" })
    .click();
  await expect(connections(page)).toContainText(
    "Clé Composio activée. Choisissez un service à relier.",
  );
  await expect(connections(page).getByLabel("Service à relier")).toBeVisible();
  await expect(
    connections(page).getByLabel("Clé API Composio", { exact: true }),
  ).toHaveCount(0);
  expect(await keyFile(request)).toEqual({
    active: true,
    hasPlaintextFile: false,
  });
  expect((await pcView(request)).tools.status).toEqual({
    state: "ready",
    source: "session",
  });
  await expectNoKeyInPage(page, request);

  // Filter to Linear, replace the key while filtered, and verify Connecter still sends the displayed option (Linear, not Gmail).
  const service = connections(page).getByLabel("Service à relier");
  await connections(page).getByLabel("Rechercher un service").fill("linear");
  await expect(service.locator("option")).toHaveText(["Linear (synthétique)"]);
  await expect(service).toHaveValue("managed:linear");
  await connections(page)
    .getByText("Clé Composio active (session)", { exact: true })
    .click();
  await connections(page)
    .getByLabel("Nouvelle clé API Composio", { exact: true })
    .fill(VALID_KEY);
  await connections(page)
    .getByRole("button", { name: "Tester et activer" })
    .click();
  await expect(connections(page)).toContainText(
    "Nouvelle clé Composio activée.",
  );
  await expect(service).toHaveValue("managed:linear");

  const linkPayloads: Array<{ serviceId?: string }> = [];
  page.on("request", (req) => {
    if (req.url().endsWith("/api/tools/link") && req.method() === "POST") {
      try {
        linkPayloads.push(req.postDataJSON() as { serviceId?: string });
      } catch {}
    }
  });
  const linearPopupPromise = page.waitForEvent("popup");
  await connections(page)
    .getByRole("button", { name: "Connecter", exact: true })
    .click();
  const linearPopup = await linearPopupPromise;
  await linearPopup.close();
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(connections(page)).toContainText("Compte connecté.");
  expect(linkPayloads.at(-1)?.serviceId).toBe("managed:linear");

  // Popular shortcuts clear the filter and select Gmail.
  await connections(page)
    .getByRole("group", { name: "Services populaires" })
    .getByRole("button", { name: "Gmail (synthétique)" })
    .click();
  await expect(
    connections(page).getByLabel("Rechercher un service"),
  ).toHaveValue("");
  await expect(service).toHaveValue("managed:gmail");
  await expect(
    connections(page).getByRole("button", { name: "Connecter", exact: true }),
  ).toHaveCount(1);
  await evidence(page, "3-catalogue-1280");

  const opened = page.waitForEvent("popup");
  await connections(page)
    .getByRole("button", { name: "Connecter", exact: true })
    .click();
  const popup = await opened;
  await expect(popup).toHaveURL(/connexion-synthetique/);
  await popup.close();
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(connections(page)).toContainText("Compte connecté.");
  expect(linkPayloads.at(-1)?.serviceId).toBe("managed:gmail");

  // One click: the reads only, never writes or unknown actions.
  const quick = connections(page).getByRole("region", {
    name: "Donner accès rapidement",
  });
  await quick
    .getByLabel("Compte à autoriser")
    .selectOption({ label: "Gmail (synthétique) · gmail" });
  await quick.getByLabel("Bot").selectOption({ label: "Mino" });
  await quick
    .getByRole("button", { name: "Autoriser la lecture seule" })
    .click();
  await expect(quick).toContainText("1 outil en lecture seule accordé à Mino.");
  const granted = (await pcView(request)).tools.grants.mino ?? [];
  expect(granted.map((grant) => grant.toolSlug)).toEqual([
    "GMAIL_FETCH_EMAILS",
  ]);
  await evidence(page, "4-lecture-seule-1280");

  // Connect Slack too so we can check remaining quota (19) on Mino's second toolkit.
  await service.selectOption("managed:slack");
  const slackPopupPromise = page.waitForEvent("popup");
  await connections(page)
    .getByRole("button", { name: "Connecter", exact: true })
    .click();
  const slackPopup = await slackPopupPromise;
  await slackPopup.close();
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(
    connections(page)
      .getByRole("listitem")
      .filter({ hasText: "Slack (synthétique)" }),
  ).toContainText("Connecté");

  // After a reload the session key, accounts and rights are still active.
  await page.reload();
  await openPreferences(page);
  await expect(
    connections(page).getByText("Clé Composio active (session)", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    connections(page)
      .getByRole("listitem")
      .filter({ hasText: "Gmail (synthétique)" }),
  ).toContainText("Connecté");
  expect(
    ((await pcView(request)).tools.grants.mino ?? []).map((g) => g.toolSlug),
  ).toEqual(["GMAIL_FETCH_EMAILS"]);
  await expectNoKeyInPage(page, request);

  // Phone width: the single Connecter button and QuickGrant stay reachable with no horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await service.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(
    connections(page).getByRole("button", { name: "Connecter", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await evidence(page, "5-catalogue-390");
  const quickRegion = connections(page).getByRole("region", {
    name: "Donner accès rapidement",
  });
  await quickRegion.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(quickRegion).toBeVisible();
  await evidence(page, "6-acces-rapide-390");
  await page.setViewportSize({ width: 1280, height: 900 });

  // The character page excludes unknown tools from Tout sélectionner and respects remaining quota.
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Fermer" })
    .click();
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page
    .getByRole("list", { name: "Bots", exact: true })
    .getByRole("button", { name: "Nova" })
    .click();
  const rights = page.getByRole("region", { name: "Services connectés" });
  await rights
    .getByLabel("Compte à utiliser")
    .selectOption({ label: "Gmail (synthétique) · gmail" });
  await rights
    .getByRole("button", { name: "Voir les outils de ce compte" })
    .click();
  await rights
    .getByRole("button", { name: "Sélectionner les lectures" })
    .click();
  await expect(
    rights.getByRole("checkbox", { name: /GMAIL_FETCH_EMAILS/ }),
  ).toBeChecked();
  await expect(
    rights.getByRole("checkbox", { name: /GMAIL_SEND_EMAIL/ }),
  ).not.toBeChecked();
  await expect(
    rights.getByRole("checkbox", { name: /GMAIL_TRIAGE_INBOX/ }),
  ).not.toBeChecked();

  // Saving after "Sélectionner les lectures" sends grantScope: "read_only" for server-side enforcement.
  const grantPayloads: Array<{ grantScope?: string; toolSlugs?: string[] }> =
    [];
  page.on("request", (req) => {
    if (req.url().endsWith("/api/tools/commands") && req.method() === "POST") {
      try {
        const body = req.postDataJSON() as {
          type?: string;
          grantScope?: string;
          toolSlugs?: string[];
        };
        if (body.type === "tools.grant") grantPayloads.push(body);
      } catch {}
    }
  });
  await rights.getByRole("button", { name: "Enregistrer" }).click();
  await expect(
    rights.getByRole("listitem").filter({ hasText: "GMAIL_FETCH_EMAILS" }),
  ).toBeVisible();
  expect(grantPayloads.at(-1)?.grantScope).toBe("read_only");

  // Re-open tools and click "Lectures + écritures (max 20)": excludes unknown & sends grantScope: "known".
  await rights
    .getByRole("button", { name: "Voir les outils de ce compte" })
    .click();
  await rights
    .getByRole("button", { name: "Lectures + écritures (max 20)" })
    .click();
  await expect(
    rights.getByRole("checkbox", { name: /GMAIL_SEND_EMAIL/ }),
  ).toBeChecked();
  await expect(
    rights.getByRole("checkbox", { name: /GMAIL_TRIAGE_INBOX/ }),
  ).not.toBeChecked();
  await expect(
    rights.getByRole("checkbox", { name: /GMAIL_LIST_LABELS/ }),
  ).not.toBeChecked();
  await evidence(page, "7-Bot-1280");
  await rights.getByRole("button", { name: "Enregistrer" }).click();
  await expect(
    rights.getByRole("listitem").filter({ hasText: "GMAIL_SEND_EMAIL" }),
  ).toBeVisible();
  expect(grantPayloads.at(-1)?.grantScope).toBe("known");

  // Mino already has 1 Gmail grant, so opening Slack shows remaining quota max 19.
  await page
    .getByRole("list", { name: "Bots", exact: true })
    .getByRole("button", { name: "Mino" })
    .click();
  await rights
    .getByLabel("Compte à utiliser")
    .selectOption({ label: "Slack (synthétique) · slack" });
  await rights
    .getByRole("button", { name: "Voir les outils de ce compte" })
    .click();
  await expect(
    rights.getByRole("button", { name: "Lectures + écritures (max 19)" }),
  ).toBeVisible();

  // Removing the key while a link is waiting resets the link flow so re-activating never stays locked.
  await page.goto(BASE);
  await openPreferences(page);
  await connections(page).getByText("Nom du compte (facultatif)").click();
  await connections(page)
    .getByLabel("Nom de ce compte")
    .fill("Compte en attente");
  const waitingPopupPromise = page.waitForEvent("popup");
  await connections(page)
    .getByRole("button", { name: "Connecter", exact: true })
    .click();
  const waitingPopup = await waitingPopupPromise;
  await waitingPopup.close();
  await expect(
    connections(page).getByRole("button", { name: "Connecter", exact: true }),
  ).toBeDisabled();
  await connections(page)
    .getByText("Clé Composio active (session)", { exact: true })
    .click();
  await connections(page)
    .getByRole("button", { name: "Retirer la clé Composio" })
    .click();
  await connections(page)
    .getByRole("button", { name: "Confirmer le retrait" })
    .click();
  await expect(connections(page)).toContainText("Clé Composio retirée.");
  await expect(
    connections(page).getByLabel("Clé API Composio", { exact: true }),
  ).toBeVisible();
  expect((await pcView(request)).tools.status).toEqual({
    state: "missing_key",
    configurable: true,
  });
  expect(await keyFile(request)).toEqual({
    active: false,
    hasPlaintextFile: false,
  });
  await expectNoKeyInPage(page, request);
  await evidence(page, "8-cle-retiree-1280");

  // Re-activating without closing Préférences starts clean: Connecter is enabled, no stale waiting banner.
  await connections(page)
    .getByLabel("Clé API Composio", { exact: true })
    .fill(VALID_KEY);
  await connections(page)
    .getByRole("button", { name: "Tester et activer" })
    .click();
  await expect(
    connections(page).getByRole("button", { name: "Connecter", exact: true }),
  ).toBeEnabled();
  await expect(connections(page)).not.toContainText("Compte connecté.");
  // Leave the QA server clean (key removed) as at the end of the scenario.
  await connections(page)
    .getByText("Clé Composio active (session)", { exact: true })
    .click();
  await connections(page)
    .getByRole("button", { name: "Retirer la clé Composio" })
    .click();
  await connections(page)
    .getByRole("button", { name: "Confirmer le retrait" })
    .click();
  await expect(connections(page)).toContainText("Clé Composio retirée.");
});

test("une clé activée hors de la page s’affiche sans recharger, même juste après une commande de la page", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(BASE);
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
  // A command of the page: its own announcement is skipped once. The key's announcement keeps the same revision.
  const selected = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/commands" &&
      r.request().postDataJSON().type === "bot.select",
  );
  const view = await pcView(request);
  const target = view.bots.find((b) => b.id !== view.activeBotId)!;
  await page
    .locator(".threads")
    .getByRole("button", { name: new RegExp(`^${target.name}`) })
    .click();
  expect((await selected).ok()).toBe(true);
  await page.waitForTimeout(500);
  await openPreferences(page);
  await expect(connections(page)).toContainText(
    "Aucune clé Composio n’est configurée sur ce serveur.",
  );
  const rev = (await pcView(request)).rev;
  const headers = { origin: BASE, "x-mino-csrf": "test-only-token" };
  const saved = await request.post(`${BASE}/api/tools/provider-key`, {
    headers,
    data: { apiKey: VALID_KEY },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  expect((await pcView(request)).rev).toBe(rev);
  await expect(connections(page)).toContainText(
    "Clé Composio active (session)",
  );
  const removed = await request.post(`${BASE}/api/tools/provider-key/remove`, {
    headers,
    data: {},
  });
  expect(removed.ok(), await removed.text()).toBe(true);
  await expect(connections(page)).toContainText(
    "Aucune clé Composio n’est configurée sur ce serveur.",
  );
});
