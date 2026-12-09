import { spawn, type ChildProcess } from "node:child_process";
import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import type { AuditEntry } from "../server/src/approval-policy";
import type { DiagnosticsSnapshot } from "../server/src/protocol";
import type { PcView } from "../server/src/tools-protocol";

// The real compiled store, worker and HTTP server, started by tests/fixtures/governance-server.mjs on its own port.
// Codex is the fake App Server, OpenAI the real API engine against a local fake, Composio the fake provider:
// every account, action, token count and cost on these pages is synthetic.

const QA = "http://127.0.0.1:4395";
const HEADERS = { origin: QA, "x-mino-csrf": "test-only-token" };
const shot = (page: Page, name: string) =>
  page.screenshot({ path: `/tmp/ezrabot-wave6a-${name}.png`, fullPage: true });

// The pages scroll inside the app frame: a tall window keeps each whole section in the screenshots.
test.use({ viewport: { width: 1280, height: 1600 } });

let server: ChildProcess;
test.beforeAll(async () => {
  server = spawn(process.execPath, ["tests/fixtures/governance-server.mjs"], {
    stdio: "inherit",
  });
  await expect
    .poll(
      () =>
        fetch(`${QA}/api/view`).then(
          (r) => r.ok,
          () => false,
        ),
      {
        timeout: 30_000,
      },
    )
    .toBe(true);
});
test.afterAll(async () => {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise((done) => server.once("exit", done));
  server.kill("SIGTERM");
  // A server that never answers SIGTERM must not hold the run open.
  const timer = setTimeout(() => server.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
});

const view = async (request: APIRequestContext): Promise<PcView> =>
  (await request.get(`${QA}/api/view`)).json();
const diagnostics = async (
  request: APIRequestContext,
): Promise<DiagnosticsSnapshot> =>
  (await request.get(`${QA}/api/diagnostics`)).json();
const audit = async (request: APIRequestContext): Promise<AuditEntry[]> =>
  (
    await (
      await request.get(`${QA}/api/tools/audit`, { headers: HEADERS })
    ).json()
  ).entries;

async function command(request: APIRequestContext, data: object) {
  const response = await request.post(`${QA}/api/commands`, {
    headers: HEADERS,
    data: { requestId: crypto.randomUUID(), ...data },
  });
  expect(response.status()).toBe(200);
}

/** Connects a synthetic account and grants one action through the real PC routes. */
async function grant(
  request: APIRequestContext,
  botId: string,
  toolSlug: string,
) {
  const link = await (
    await request.post(`${QA}/api/tools/link`, {
      headers: HEADERS,
      data: { serviceId: "ac_synthetique_gmail", alias: `Compte de ${botId}` },
    })
  ).json();
  await request.post(`${QA}/api/tools/links/${link.linkId}/check`, {
    headers: HEADERS,
    data: {},
  });
  const account = (await view(request)).tools.accounts.find(
    (candidate) => candidate.alias === `Compte de ${botId}`,
  );
  const granted = await request.post(`${QA}/api/tools/commands`, {
    headers: HEADERS,
    data: {
      type: "tools.grant",
      requestId: crypto.randomUUID(),
      botId,
      accountId: account?.id,
      toolSlugs: [toolSlug],
    },
  });
  expect(granted.status()).toBe(200);
}

/** The pin of a bot's active grant, as a rule names it. */
async function pinOf(
  request: APIRequestContext,
  botId: string,
  toolSlug: string,
) {
  const grant = (await view(request)).tools.grants[botId]?.find(
    (candidate) => candidate.toolSlug === toolSlug,
  );
  expect(grant).toBeTruthy();
  return {
    toolkit: grant?.toolkit,
    toolSlug,
    accountId: grant?.accountId,
    toolVersion: grant?.version,
    schemaSha256: grant?.schemaSha256,
  };
}

async function openGovernance(page: Page, tab: string) {
  await page.goto(QA);
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await page.getByRole("button", { name: /^Gouvernance/ }).click();
  await page.getByRole("tab", { name: tab }).click();
  await expect(page.getByRole("tab", { name: tab })).toHaveAttribute(
    "aria-selected",
    "true",
  );
}

async function openCharacter(page: Page, name: string) {
  await page.goto(QA);
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await page
    .locator(".character-tabs")
    .getByRole("button", { name, exact: true })
    .click();
  return page.getByRole("region", { name: "Moteur de réponse" });
}

test("une règle de lecture se crée, reste après un rechargement et se révoque", async ({
  page,
  request,
}) => {
  await openGovernance(page, "Règles d’approbation");
  await expect(page.getByText("Aucune règle pour le moment.")).toBeVisible();
  const form = page.getByRole("form", { name: "Nouvelle règle de lecture" });
  await form.getByLabel("Service").fill("gmail");
  await form.getByLabel("Lecture autorisée").fill("gmail_send_email");
  await expect(form).toContainText(
    "GMAIL_SEND_EMAIL est classée envoi : une règle ne peut approuver qu’une lecture.",
  );
  await expect(
    form.getByRole("button", { name: "Créer la règle" }),
  ).toBeDisabled();

  await form.getByLabel("Lecture autorisée").fill("GMAIL_FETCH_EMAILS");
  await form
    .getByLabel("Portée")
    .selectOption({ label: "Ce fil : Nova · Fil principal" });
  await expect(form).toContainText(
    "Aucun droit actif ne donne GMAIL_FETCH_EMAILS à ce Bot.",
  );
  await expect(
    form.getByRole("button", { name: "Créer la règle" }),
  ).toBeDisabled();

  await grant(request, "nova", "GMAIL_FETCH_EMAILS");
  await expect(form).toContainText(/Épinglée sur Compte de nova · version/);
  await form.getByRole("button", { name: "Créer la règle" }).click();
  await expect(page.getByRole("status")).toHaveText(
    "Règle enregistrée : GMAIL_FETCH_EMAILS pour Nova.",
  );
  const rules = page.getByRole("table", { name: "Règles d’approbation" });
  await expect(rules.getByRole("row")).toHaveCount(2);
  await expect(rules.getByRole("row").nth(1)).toContainText(
    /gmail\s*GMAIL_FETCH_EMAILS\s*Ce fil : Nova · Fil principal\s*Compte de nova · version .*Active/,
  );

  await page.reload();
  await openGovernance(page, "Règles d’approbation");
  const revoke = rules.getByRole("button", {
    name: "Révoquer la règle GMAIL_FETCH_EMAILS (Ce fil : Nova · Fil principal)",
  });
  await expect(revoke).toBeVisible();
  await shot(page, "apres-regles-active");
  await revoke.click();
  await expect(page.getByRole("status")).toHaveText(
    "Règle révoquée : GMAIL_FETCH_EMAILS.",
  );
  await expect(rules.getByRole("row").nth(1)).toContainText("Révoquée le");
  await expect(rules.getByRole("button")).toHaveCount(0);
  const stored = await (
    await request.get(`${QA}/api/tools/rules`, { headers: HEADERS })
  ).json();
  expect(stored.rules).toHaveLength(1);
  expect(stored.rules[0]).toMatchObject({
    scope: "thread",
    botId: "nova",
    threadId: "nova",
  });
  expect(stored.rules[0].revokedAt).not.toBeNull();
  await shot(page, "apres-regles-revoquee");
});

test("le journal d’audit montre les vraies décisions et se filtre par décision, acteur et service", async ({
  page,
  request,
}) => {
  await grant(request, "pixel", "GMAIL_FETCH_EMAILS");
  const rule = await request.post(`${QA}/api/tools/rules`, {
    headers: HEADERS,
    data: {
      scope: "thread",
      botId: "pixel",
      threadId: "pixel",
      ...(await pinOf(request, "pixel", "GMAIL_FETCH_EMAILS")),
    },
  });
  expect(rule.status()).toBe(200);
  await command(request, {
    type: "message.send",
    botId: "pixel",
    text: "Cherche les relevés du mois",
    attachments: [],
  });
  await grant(request, "atlas", "GMAIL_SEND_EMAIL");
  await command(request, {
    type: "message.send",
    botId: "atlas",
    text: "Envoie le bilan du mois à l’équipe",
    attachments: [],
  });
  await expect
    .poll(
      async () =>
        (await view(request)).tools.proposals.find(
          (p) => p.botId === "atlas" && p.state === "open",
        )?.id,
    )
    .toBeTruthy();
  const proposal = (await view(request)).tools.proposals.find(
    (p) => p.botId === "atlas" && p.state === "open",
  );
  const refused = await request.post(`${QA}/api/tools/commands`, {
    headers: HEADERS,
    data: {
      type: "tools.refuse",
      requestId: crypto.randomUUID(),
      proposalId: proposal?.id,
    },
  });
  expect(refused.status()).toBe(200);
  await expect
    .poll(async () =>
      (await audit(request)).map((entry) => entry.decision).sort(),
    )
    .toEqual(["approved_rule", "refused_manual"]);

  await openGovernance(page, "Journal d’audit");
  const table = page.getByRole("table", { name: "Journal d’audit" });
  await expect(table.getByRole("row")).toHaveCount(3);
  await expect(table.getByRole("button")).toHaveCount(0);
  await expect(page.getByText("2 entrées sur 2")).toBeVisible();

  await page
    .getByLabel("Décision")
    .selectOption({ label: "Refusée sur le PC" });
  await expect(table.getByRole("row")).toHaveCount(2);
  await expect(table.getByRole("row").nth(1)).toContainText(
    /gmail\s*GMAIL_SEND_EMAIL\s*envoi\s*Refusée sur le PC\s*PC/,
  );
  await shot(page, "apres-audit-refus");

  await page.getByLabel("Décision").selectOption({ label: "Toutes" });
  await page
    .getByLabel("Acteur")
    .selectOption({ label: "Règle d’approbation" });
  await expect(table.getByRole("row")).toHaveCount(2);
  await expect(table.getByRole("row").nth(1)).toContainText(
    /GMAIL_FETCH_EMAILS\s*lecture\s*Approuvée par règle\s*Règle d’approbation/,
  );

  await page.getByLabel("Acteur").selectOption({ label: "Tous" });
  await page.getByLabel("Service ou action").fill("slack");
  await expect(
    page.getByText("Aucune entrée ne correspond à ces filtres."),
  ).toBeVisible();
  await page.getByLabel("Service ou action").fill("fetch");
  await expect(page.getByText("1 entrée sur 2")).toBeVisible();
  await shot(page, "apres-audit");
});

test("la simulation what-if d’une lecture en attente ne change rien et montre l’effet d’une règle sur la suivante", async ({
  page,
  request,
}) => {
  await command(request, {
    type: "message.send",
    botId: "nova",
    text: "Cherche les factures du mois",
    attachments: [],
  });
  const waiting = async () =>
    (await view(request)).tools.proposals.find(
      (p) => p.botId === "nova" && p.state === "open",
    );
  await expect.poll(async () => (await waiting())?.id).toBeTruthy();
  const proposal = await waiting();
  const rules = async () =>
    (
      await (
        await request.get(`${QA}/api/tools/rules`, { headers: HEADERS })
      ).json()
    ).rules;
  const before = { rules: await rules(), audit: await audit(request) };

  await openGovernance(page, "Règles d’approbation");
  await page
    .getByRole("button", {
      name: "Simuler (what-if) GMAIL_FETCH_EMAILS pour Nova",
    })
    .click();
  const result = page.getByLabel("Simulation de GMAIL_FETCH_EMAILS");
  await expect(result).toContainText(/Maintenant\s*Attend le PC/);
  await expect(result).toContainText(
    /Prochaine, avec une règle « Ce fil »\s*Approuvée par règle/,
  );
  await expect(result).toContainText(
    /Prochaine, avec une règle « Toujours \(épinglé\) »\s*Approuvée par règle/,
  );
  await expect(result).toContainText("Revérifié au départ");
  await shot(page, "apres-what-if");

  expect({ rules: await rules(), audit: await audit(request) }).toEqual(before);
  expect((await waiting())?.id).toBe(proposal?.id);
  const refused = await request.post(`${QA}/api/tools/commands`, {
    headers: HEADERS,
    data: {
      type: "tools.refuse",
      requestId: crypto.randomUUID(),
      proposalId: proposal?.id,
    },
  });
  expect(refused.status()).toBe(200);
});

test("les budgets, l’usage du jour et les lectures distinguent le coût inconnu de zéro", async ({
  page,
  request,
}) => {
  await command(request, {
    type: "bot.configure",
    botId: "nova",
    model: null,
    effort: null,
    speed: "standard",
    engine: "openai",
  });
  for (const text of ["Bonjour", "Bonjour sans compteur"])
    await command(request, {
      type: "message.send",
      botId: "nova",
      text,
      attachments: [],
    });
  await expect
    .poll(async () => (await diagnostics(request)).usageToday.providers)
    .toEqual([
      {
        provider: "openai",
        requests: 2,
        inputTokens: 1000,
        outputTokens: 200,
        unknownUsageCount: 1,
        knownCostUsdMicros: 3250,
        unknownCostCount: 1,
      },
    ]);

  await openGovernance(page, "Budgets, coûts et outils");
  const budget = page.getByRole("article", { name: "Budget openai" });
  await expect(budget).toContainText(/2\s*\/\s*200 appels/);
  await expect(budget.getByRole("progressbar")).toHaveAttribute(
    "aria-valuenow",
    "2",
  );
  await expect(budget).toContainText("198 restants aujourd’hui · openai.chat");
  await expect(budget).toContainText("+ 2 appels au coût inconnu");

  const usage = page.getByRole("article", { name: "Usage OpenAI" });
  await expect(usage).toContainText(/Requêtes\s*2/);
  await expect(usage).toContainText(/Jetons en entrée\s*1\s000/);
  await expect(usage).toContainText(/Coût connu\s*0,00325\s\$/);
  await expect(usage).toContainText("+ 1 appel au coût inconnu");
  await expect(usage).toContainText("1 requête sans compteur de jetons");
  await expect(page.getByLabel("Total du jour")).toContainText(
    /Total connu :\s*0,00325\s\$.*\+ 1 appel au coût inconnu/,
  );
  await expect(page.locator(".ez-gov")).not.toContainText(/(^|[^\d])0,00\s\$/);

  const engines = page.getByRole("article", { name: "Moteurs configurés" });
  await expect(
    engines.getByRole("listitem").filter({ hasText: "Codex" }),
  ).toContainText(/Par défaut.*Prêt/);
  await expect(
    engines.getByRole("listitem").filter({ hasText: "OpenAI" }),
  ).toContainText(/gpt-5\.1.*Prêt/);
  await expect(
    engines.getByRole("listitem").filter({ hasText: "Gemini" }),
  ).toContainText("Non configuré");
  const reads = page.getByRole("article", { name: "Lectures gouvernées" });
  await expect(
    reads
      .getByRole("listitem")
      .filter({ hasText: "Services connectés (Composio)" }),
  ).toContainText("Disponible");
  await expect(
    reads.getByRole("listitem").filter({ hasText: "Serveurs MCP" }),
  ).toContainText("Non configuré");
  await shot(page, "apres-budgets-couts");
});

test("le moteur d’un Bot change, reste après un rechargement, et un conflit s’affiche sans rien écraser", async ({
  page,
  context,
  request,
}) => {
  let engine = await openCharacter(page, "Mino");
  await expect(page.locator(".ez-character-engine")).toHaveText(
    "Moteur : par défaut du serveur",
  );
  await engine
    .getByRole("combobox", { name: "Moteur", exact: true })
    .selectOption("openai");
  await engine
    .getByRole("combobox", { name: "Modèle", exact: true })
    .selectOption("gpt-5-mini");
  await engine
    .getByRole("button", { name: "Enregistrer le choix du moteur" })
    .click();
  await expect(page.locator(".ez-character-engine")).toHaveText(
    "Moteur : OpenAI",
  );
  let mino = (await view(request)).bots.find((bot) => bot.id === "mino");
  expect([mino?.engine, mino?.choice.model]).toEqual(["openai", "gpt-5-mini"]);

  await page.reload();
  engine = await openCharacter(page, "Mino");
  await expect(
    engine.getByRole("combobox", { name: "Moteur", exact: true }),
  ).toHaveValue("openai");
  await expect(
    engine.getByRole("combobox", { name: "Modèle", exact: true }),
  ).toHaveValue("gpt-5-mini");
  await shot(page, "apres-moteur-openai");

  const other = await context.newPage();
  const elsewhere = await openCharacter(other, "Mino");
  await elsewhere
    .getByRole("combobox", { name: "Moteur", exact: true })
    .selectOption("codex");
  await elsewhere
    .getByRole("button", { name: "Enregistrer le choix du moteur" })
    .click();
  await expect(other.locator(".ez-character-engine")).toHaveText(
    "Moteur : Codex",
  );
  await other.close();

  const conflict = engine.getByRole("alert");
  await expect(conflict).toContainText(
    "Le moteur de Mino a changé ailleurs, par exemple dans un autre onglet.",
  );
  await expect(conflict).toContainText(
    "Moteur actuel : Codex. Rien n’a été écrasé.",
  );
  await expect(
    engine.getByRole("button", { name: "Enregistrer le choix du moteur" }),
  ).toBeDisabled();
  await shot(page, "apres-moteur-conflit");
  await conflict
    .getByRole("button", { name: "Reprendre le réglage actuel" })
    .click();
  await expect(conflict).toBeHidden();
  await expect(
    engine.getByRole("combobox", { name: "Moteur", exact: true }),
  ).toHaveValue("codex");

  // The server refuses with stale_base only when the engine moves during its catalog check, a window no test can hit on
  // purpose. This one answer is the server's own refusal, with its message and the real current view.
  const STALE =
    "Le moteur de ce Bot a changé pendant la vérification du modèle. Le réglage n’a pas été changé. Réessayez.";
  const current = await view(request);
  await page.route(
    `${QA}/api/commands`,
    (route) =>
      route.fulfill({
        status: 409,
        json: { ok: false, code: "stale_base", message: STALE, view: current },
      }),
    { times: 1 },
  );
  const sent = page.waitForRequest(`${QA}/api/commands`);
  await engine
    .getByRole("combobox", { name: "Modèle", exact: true })
    .selectOption("fake-sol");
  await engine
    .getByRole("button", { name: "Enregistrer le choix du moteur" })
    .click();
  expect((await sent).postDataJSON()).not.toHaveProperty("engine");
  await expect(engine.getByRole("alert")).toHaveText(STALE);
  await expect(
    engine.getByRole("button", { name: "Réessayer la même action" }),
  ).toHaveCount(0);
  mino = (await view(request)).bots.find((bot) => bot.id === "mino");
  expect([mino?.engine, mino?.choice.model]).toEqual(["codex", null]);
  await shot(page, "apres-moteur-stale-base");
});

test("un moteur secondaire encore froid s’enregistre avec son modèle par défaut", async ({
  page,
  request,
}) => {
  expect(
    (await diagnostics(request)).providers.find((p) => p.engine === "claude"),
  ).toMatchObject({ configured: true, state: "starting", models: [] });
  const engine = await openCharacter(page, "Atlas");
  await engine
    .getByRole("combobox", { name: "Moteur", exact: true })
    .selectOption("claude");
  await expect(engine).toContainText(
    "Modèle par défaut du moteur (catalogue chargé à la première utilisation).",
  );
  await shot(page, "apres-moteur-froid");
  const sent = page.waitForRequest(`${QA}/api/commands`);
  await engine
    .getByRole("button", { name: "Enregistrer le choix du moteur" })
    .click();
  expect((await sent).postDataJSON()).toMatchObject({
    engine: "claude",
    model: null,
    effort: null,
    speed: "standard",
  });
  await expect(page.locator(".ez-character-engine")).toHaveText(
    "Moteur : Claude (CLI)",
  );
  const atlas = (await view(request)).bots.find((bot) => bot.id === "atlas");
  expect([atlas?.engine, atlas?.choice.model]).toEqual(["claude", null]);
});

test("un coût connu nul à côté d’appels au coût inconnu s’affiche « Coût inconnu », jamais 0,00 $", async ({
  page,
  request,
}) => {
  const real = await diagnostics(request);
  await page.route(`${QA}/api/diagnostics`, (route) =>
    route.fulfill({
      json: {
        ...real,
        usageToday: {
          ...real.usageToday,
          providers: [
            {
              provider: "anthropic",
              requests: 3,
              inputTokens: 0,
              outputTokens: 0,
              unknownUsageCount: 0,
              knownCostUsdMicros: 0,
              unknownCostCount: 2,
            },
          ],
        },
      },
    }),
  );
  await openGovernance(page, "Budgets, coûts et outils");
  const usage = page.getByRole("article", { name: "Usage Anthropic" });
  await expect(usage).toContainText(/Coût connu\s*Coût inconnu/);
  await expect(usage).toContainText("+ 2 appels au coût inconnu");
  const total = page.getByLabel("Total du jour");
  await expect(total).toContainText(
    /Coût inconnu\s*\+ 2 appels au coût inconnu/,
  );
  await expect(total).not.toContainText("Total connu");
  await expect(page.locator(".ez-gov")).not.toContainText(/0,00\s\$/);
  await shot(page, "apres-cout-inconnu-seul");
});

test("un modèle local s’affiche « Local (0,00 $) » et ne change pas le coût inconnu du cloud", async ({
  page,
  request,
}) => {
  const real = await diagnostics(request);
  const row = {
    inputTokens: 0,
    outputTokens: 0,
    unknownUsageCount: 0,
    knownCostUsdMicros: 0,
  };
  await page.route(`${QA}/api/diagnostics`, (route) =>
    route.fulfill({
      json: {
        ...real,
        usageToday: {
          ...real.usageToday,
          providers: [
            { ...row, provider: "anthropic", requests: 3, unknownCostCount: 2 },
            {
              ...row,
              provider: "local",
              requests: 4,
              inputTokens: 900,
              outputTokens: 120,
              unknownUsageCount: 1,
              unknownCostCount: 1,
            },
          ],
        },
      },
    }),
  );
  await openGovernance(page, "Budgets, coûts et outils");
  const local = page.getByRole("article", {
    name: "Usage Local (Ollama / vLLM)",
  });
  await expect(local).toContainText("Coût connuLocal (0,00 $)");
  await expect(local).toContainText("1 requête sans compteur de jetons");
  await expect(local).not.toContainText("Coût inconnu");
  await expect(local).not.toContainText("au coût inconnu");
  const cloud = page.getByRole("article", { name: "Usage Anthropic" });
  await expect(cloud).toContainText(/Coût connu\s*Coût inconnu/);
  await expect(cloud).toContainText("+ 2 appels au coût inconnu");
  await expect(page.getByLabel("Total du jour")).toContainText(
    /Coût inconnu\s*\+ 2 appels au coût inconnu/,
  );
  await shot(page, "apres-cout-local");
});

test("un Bot supprimé pendant la saisie d’une règle ne reste pas dans sa portée", async ({
  page,
  request,
}) => {
  await command(request, {
    type: "bot.create",
    name: "Éphémère",
    title: "",
    shape: "sprout",
    color: "#f3ecd7",
  });
  const created = (await view(request)).bots.find(
    (bot) => bot.name === "Éphémère",
  );
  expect(created).toBeTruthy();
  await openGovernance(page, "Règles d’approbation");
  const form = page.getByRole("form", { name: "Nouvelle règle de lecture" });
  await form.getByLabel("Service").fill("gmail");
  await form.getByLabel("Lecture autorisée").fill("GMAIL_FETCH_EMAILS");
  await form
    .getByLabel("Portée")
    .selectOption({ label: "Ce fil : Éphémère · Fil principal" });
  await expect(
    form.getByRole("button", { name: "Créer la règle" }),
  ).toBeDisabled();
  await command(request, {
    type: "bot.delete",
    botId: created?.id,
    confirmName: "Éphémère",
    expected: created?.deletion,
  });
  await expect(form.getByLabel("Portée")).toHaveValue("always");
  const sent = page.waitForRequest(`${QA}/api/tools/rules`);
  await form.getByRole("button", { name: "Créer la règle" }).click();
  const body = (await sent).postDataJSON();
  const pins = await Promise.all(
    ["nova", "pixel"].map((botId) =>
      pinOf(request, botId, "GMAIL_FETCH_EMAILS"),
    ),
  );
  expect(pins).toContainEqual({
    toolkit: body.toolkit,
    toolSlug: body.toolSlug,
    accountId: body.accountId,
    toolVersion: body.toolVersion,
    schemaSha256: body.schemaSha256,
  });
  expect(body.scope).toBe("always");
  await expect(page.getByRole("status")).toHaveText(
    "Règle enregistrée : GMAIL_FETCH_EMAILS pour Tous les Bots.",
  );
});
