import { mkdirSync } from "node:fs";
import {
  expect,
  test,
  type APIRequestContext,
  type Page,
  type Request,
} from "@playwright/test";
import type { Command, CommandResult } from "../server/src/protocol";
import type { PcView, ToolsReplyOf } from "../server/src/tools-protocol";
import { chooseBotSettings } from "./fixtures/bot-page";

// Real isolated store, worker and HTTP server. The provider and the App Server are fakes started by scripts/test-server.mjs:
// every account, action, address and result on these pages is synthetic.

const TOOLS = "http://127.0.0.1:4398";
const EVIDENCE = ".audit/composio-ux/evidence";
const HEADERS = { origin: TOOLS, "x-mino-csrf": "test-only-token" };

async function pcView(request: APIRequestContext): Promise<PcView> {
  return (await request.get(`${TOOLS}/api/view`)).json();
}

/** Connects a synthetic account and grants one action through the real PC routes, for tests that start after the setup. */
async function grantByRoutes(
  request: APIRequestContext,
  botId: string,
  toolSlug = "GMAIL_SEND_EMAIL",
) {
  const link: ToolsReplyOf<"link"> = await (
    await request.post(`${TOOLS}/api/tools/link`, {
      headers: HEADERS,
      data: { serviceId: "ac_synthetique_gmail", alias: `Compte de ${botId}` },
    })
  ).json();
  await request.post(`${TOOLS}/api/tools/links/${link.linkId}/check`, {
    headers: HEADERS,
    data: {},
  });
  const account = (await pcView(request)).tools.accounts.find(
    (candidate) => candidate.alias === `Compte de ${botId}`,
  );
  expect(account?.status).toBe("ACTIVE");
  const granted = await request.post(`${TOOLS}/api/tools/commands`, {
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

async function openThread(page: Page, name: string) {
  await page.goto(TOOLS);
  await page
    .locator(".threads")
    .getByRole("button", { name: new RegExp(`^${name}`) })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
}

async function sendMessage(page: Page, text: string): Promise<Command> {
  const sent = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/commands") && request.method() === "POST",
  );
  await page.getByRole("textbox", { name: "Message", exact: true }).fill(text);
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  return (await sent).postDataJSON();
}

const card = (page: Page) =>
  page.getByRole("region", { name: /^Action .* GMAIL_SEND_EMAIL$/ });
const allow = (page: Page) =>
  card(page).getByRole("button", { name: "Autoriser une fois" });

const fact = (page: Page, label: string) =>
  card(page)
    .locator(".ez-tools-facts > div")
    .filter({
      has: page.getByRole("term").getByText(label, { exact: true }),
    });

test.beforeAll(() => mkdirSync(EVIDENCE, { recursive: true }));

test("parcours complet : relier un compte, donner un droit, proposer, approuver l’action exacte et lire le compte rendu", async ({
  page,
  request,
}) => {
  await page.goto(TOOLS);
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
  expect((await pcView(request)).tools.grants).toEqual({});

  await page.getByRole("button", { name: /^Préférences/ }).click();
  const preferences = page.getByRole("dialog");
  const connections = preferences.getByRole("region", {
    name: "Services connectés",
  });
  await expect(
    connections.getByRole("button", { name: "Connecter", exact: true }),
  ).toBeEnabled();
  const service = connections.getByLabel("Service à relier");
  await expect(service.locator("option")).toHaveText([
    "Courriel (synthétique)",
    "Messagerie d’équipe (synthétique)",
    "Notes par clé (synthétique) (indisponible)",
  ]);
  await connections
    .getByText("Services indisponibles", { exact: true })
    .click();
  await expect(connections).toContainText("Seul OAuth 2 est pris en charge");
  await service.selectOption({ label: "Courriel (synthétique)" });
  await connections
    .getByText("Nom du compte (facultatif)", { exact: true })
    .click();
  await connections.getByLabel("Nom de ce compte").fill("Courriel de recette");
  await page
    .context()
    .route("https://connexion-synthetique.invalid/**", (route) =>
      route.fulfill({ body: "Fournisseur simulé", contentType: "text/plain" }),
    );
  const opened = page.waitForEvent("popup");
  await connections
    .getByRole("button", { name: "Connecter", exact: true })
    .click();
  const popup = await opened;
  await expect
    .poll(() => popup.url())
    .toMatch(/^https:\/\/connexion-synthetique\.invalid\/lien\//);
  await popup.close();
  await page.bringToFront();
  const stored = await page.evaluate(() =>
    JSON.stringify([{ ...localStorage }, { ...sessionStorage }]),
  );
  expect(stored).not.toContain("connexion-synthetique");
  expect(JSON.stringify(await pcView(request))).not.toContain(
    "connexion-synthetique",
  );
  await expect(connections).toContainText("Compte connecté.");
  await expect(
    connections
      .getByRole("listitem")
      .filter({ hasText: "Courriel de recette" }),
  ).toContainText("Connecté");
  await page.screenshot({
    path: `${EVIDENCE}/apres-composio-preferences.png`,
    fullPage: true,
  });
  await preferences.getByRole("button", { name: "Fermer" }).click();

  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await chooseBotSettings(page, "Nova");
  const rights = page.getByRole("region", { name: "Services connectés" });
  await expect(rights).toContainText("Nova n’a aucun droit pour le moment.");
  await rights
    .getByLabel("Compte à utiliser")
    .selectOption({ label: "Courriel de recette · gmail" });
  await rights
    .getByRole("button", { name: "Voir les outils de ce compte" })
    .click();
  await expect(rights.getByRole("checkbox")).toHaveCount(3);
  await expect(
    rights.getByRole("checkbox", { name: /GMAIL_LIST_LABELS/ }),
  ).toBeDisabled();
  await expect(rights).toContainText(
    "Le fournisseur n’annonce pas de version pour cet outil",
  );
  await expect(rights).not.toContainText("COMPOSIO_MULTI_EXECUTE_TOOL");
  await rights.getByRole("checkbox", { name: /GMAIL_SEND_EMAIL/ }).check();
  await rights
    .getByRole("button", { name: "Enregistrer les droits de Nova" })
    .click();
  await expect(rights.getByRole("listitem")).toContainText([
    "GMAIL_SEND_EMAIL",
  ]);
  await expect(rights.getByRole("listitem").first()).toContainText(
    "gmail · Courriel de recette",
  );
  await page.screenshot({
    path: `${EVIDENCE}/apres-composio-droits.png`,
    fullPage: true,
  });

  await page
    .getByRole("button", { name: "Fermer la page du Bot", exact: true })
    .click();
  await expect(
    page.getByRole("checkbox", { name: /Utiliser les services connectés/ }),
  ).toBeChecked();
  const command = await sendMessage(page, "Envoie le bilan du mois à l’équipe");
  expect(command.type).toBe("message.send");
  expect(command).not.toHaveProperty("document");

  await expect(
    card(page).getByText("Je peux envoyer ce courriel depuis Gmail ?"),
  ).toBeVisible();
  await expect(fact(page, "Compte")).toHaveText(
    "CompteCourriel de recette · Gmail",
  );
  await expect(fact(page, "À")).toHaveText("Àpersonne@exemple.invalid");
  await expect(fact(page, "Objet")).toHaveText(
    "ObjetEnvoie le bilan du mois à l’équipe",
  );
  await expect(fact(page, "Message")).toBeVisible();
  const technical = card(page).getByText("Détails techniques", { exact: true });
  const exact = card(page).locator("pre");
  await expect(exact).toBeHidden();
  await technical.click();
  await expect(
    card(page).getByText("GMAIL_SEND_EMAIL · version 20260101_00"),
  ).toBeVisible();
  await expect(exact).toBeVisible();
  expect(JSON.parse(await exact.innerText())).toEqual(
    (await pcView(request)).tools.proposals.at(-1)?.arguments,
  );
  await technical.click();
  await expect(card(page)).not.toContainText(/confirmation est requise/i);
  await expect(
    page.locator(".ez-chat-message").filter({ has: card(page) }),
  ).toHaveCount(0);
  const refuse = card(page).getByRole("button", { name: "Refuser" });
  const [allowBox, refuseBox] = await Promise.all([
    allow(page).boundingBox(),
    refuse.boundingBox(),
  ]);
  expect(allowBox?.y).toBe(refuseBox?.y);
  expect(refuseBox!.x).toBeGreaterThan(allowBox!.x + allowBox!.width);
  await expect(card(page)).toContainText("En attente de votre décision");
  const before = (await pcView(request)).tools.proposals.at(-1);
  expect(before?.execution).toBeNull();
  await page.screenshot({
    path: `${EVIDENCE}/apres-composio-carte.png`,
    fullPage: true,
  });

  await allow(page).click();
  await expect(card(page)).toContainText("Le service confirme l’exécution.");
  // Once settled, the question folds into one line that keeps the exact detail.
  await expect(
    card(page).getByText("Je peux envoyer ce courriel depuis Gmail ?"),
  ).toHaveCount(0);
  await expect(card(page)).toHaveAccessibleName(
    "Action terminée GMAIL_SEND_EMAIL",
  );
  const sent = card(page).getByText("Courriel envoyé", { exact: true });
  await expect(sent).toBeVisible();
  const journal = card(page).getByText(
    "Journal du service : log_synthetique_1",
  );
  await expect(journal).toBeHidden();
  await sent.click();
  await expect(journal).toBeVisible();
  await expect(
    card(page).getByText("Envoie le bilan du mois à l’équipe", { exact: true }),
  ).toBeVisible();
  await expect(allow(page)).toHaveCount(0);
  await expect(
    page
      .getByRole("main")
      .getByText("Compte rendu : l’action est dans l’état completed."),
  ).toBeVisible();
  const after = await pcView(request);
  const done = after.tools.proposals.find(
    (proposal) => proposal.id === before?.id,
  );
  expect(done?.execution?.state).toBe("completed");
  expect(done?.execution?.report).toBe("done");
  expect(
    after.messages.filter(
      (message) =>
        message.workId === done?.workId && message.role === "assistant",
    ),
  ).toHaveLength(2);
  expect(JSON.stringify(after)).not.toContain("jeton-synthetique");
  await page.screenshot({
    path: `${EVIDENCE}/apres-composio-recu.png`,
    fullPage: true,
  });
});

test("un résultat inconnu reste visible et n’offre aucun nouvel envoi ; un compte rendu en échec se relance sans renvoyer l’action", async ({
  page,
  request,
}) => {
  await grantByRoutes(request, "pixel");
  await openThread(page, "Pixel");

  await sendMessage(page, "Envoi au résultat inconnu");
  await allow(page).click();
  await expect(
    card(page).getByText("Résultat inconnu", { exact: true }),
  ).toBeVisible();
  await expect(
    card(page).getByText(
      "Le service n’a pas confirmé. L’action a peut-être eu lieu. EzraBot ne la renvoie pas.",
    ),
  ).toBeVisible();
  await expect(
    page
      .getByRole("main")
      .getByText("Compte rendu : l’action est dans l’état unknown."),
  ).toBeVisible();
  await expect(card(page).getByRole("button")).toHaveCount(0);
  await page.screenshot({
    path: `${EVIDENCE}/apres-composio-inconnu.png`,
    fullPage: true,
  });

  await sendMessage(page, "Envoi avec rapport fragile");
  const second = card(page).last();
  await second.getByRole("button", { name: "Autoriser une fois" }).click();
  await expect(
    second.getByText(
      "Le compte rendu du Bot a échoué. Le relancer ne renvoie pas l’action.",
    ),
  ).toBeVisible();
  const executions = async () =>
    (await pcView(request)).tools.proposals
      .filter((proposal) => proposal.botId === "pixel")
      .map((proposal) => proposal.execution?.state);
  expect(await executions()).toEqual(["unknown", "completed"]);
  await second
    .getByRole("button", { name: "Relancer le compte rendu" })
    .click();
  await expect(
    page
      .getByRole("main")
      .getByText("Compte rendu : l’action est dans l’état completed."),
  ).toBeVisible();
  await expect(
    second.getByRole("button", { name: "Relancer le compte rendu" }),
  ).toHaveCount(0);
  expect(await executions()).toEqual(["unknown", "completed"]);
});

test("la demande se pose en question tant qu’elle est ouverte, puis se replie en une ligne qui garde le détail exact", async ({
  page,
  request,
}) => {
  await grantByRoutes(request, "mino");
  await openThread(page, "Mino");
  const question = "Je peux envoyer ce courriel depuis Gmail ?";

  await sendMessage(page, "Envoie la note à refuser");
  const refused = card(page).first();
  await expect(refused.getByText(question)).toBeVisible();
  const subject = refused.getByText("Envoie la note à refuser", {
    exact: true,
  });
  await expect(subject).toBeVisible();
  await refused.getByRole("button", { name: "Refuser" }).click();
  await expect(refused).toContainText("Refusée. Rien n’a été envoyé.");
  await expect(refused).toHaveAccessibleName("Action refusée GMAIL_SEND_EMAIL");
  await expect(refused.getByText(question)).toHaveCount(0);
  await expect(refused.getByRole("button")).toHaveCount(0);
  await expect(subject).toBeHidden();
  await refused.getByText("Action refusée", { exact: true }).click();
  await expect(subject).toBeVisible();
  await expect(refused.getByText("Courriel de recette · Gmail")).toBeHidden();
});

test("une lecture approuvée par règle dont le tour échoue reste visible sous la demande, sans compte rendu", async ({
  page,
  request,
}) => {
  await grantByRoutes(request, "pixel", "GMAIL_FETCH_EMAILS");
  const pinned = (await pcView(request)).tools.grants.pixel?.find(
    (candidate) => candidate.toolSlug === "GMAIL_FETCH_EMAILS",
  );
  const created = await request.post(`${TOOLS}/api/tools/rules`, {
    headers: HEADERS,
    data: {
      scope: "thread",
      botId: "pixel",
      threadId: "pixel",
      toolkit: "gmail",
      toolSlug: "GMAIL_FETCH_EMAILS",
      accountId: pinned?.accountId,
      toolVersion: pinned?.version,
      schemaSha256: pinned?.schemaSha256,
    },
  });
  expect(created.status()).toBe(200);
  const ruleId: string = (await created.json()).rule.id;
  try {
    await openThread(page, "Pixel");
    await sendMessage(page, "Cherche les relevés puis échoue");
    const read = page.getByRole("region", {
      name: "Action terminée GMAIL_FETCH_EMAILS",
    });
    const line = read.getByText("Courriels consultés", { exact: true });
    await expect(line).toBeVisible();
    await expect(read.getByText(/Résultat reçu du service/)).toBeHidden();
    await line.click();
    await expect(read.getByText(/Résultat reçu du service/)).toBeVisible();
    await expect(
      read.getByText("Cherche les relevés puis échoue", { exact: true }),
    ).toBeVisible();
    await expect(read).not.toContainText(/confirmation est requise/i);
    const proposal = (await pcView(request)).tools.proposals.find(
      (candidate) =>
        candidate.botId === "pixel" &&
        candidate.toolSlug === "GMAIL_FETCH_EMAILS",
    );
    expect([proposal?.execution?.state, proposal?.execution?.report]).toEqual([
      "completed",
      "none",
    ]);
    await page.screenshot({
      path: `${EVIDENCE}/apres-lecture-tour-echoue.png`,
      fullPage: true,
    });
  } finally {
    await request.post(`${TOOLS}/api/tools/rules/revoke`, {
      headers: HEADERS,
      data: { ruleId },
    });
    const grant = (await pcView(request)).tools.grants.pixel?.find(
      (candidate) => candidate.toolSlug === "GMAIL_FETCH_EMAILS",
    );
    await request.post(`${TOOLS}/api/tools/commands`, {
      headers: HEADERS,
      data: {
        type: "tools.revoke",
        requestId: crypto.randomUUID(),
        botId: "pixel",
        grantId: grant?.id,
      },
    });
  }
});

test("une lecture Gmail ouverte se lit comme une question avec le compte et la recherche exacte, et ses choix tiennent sur mobile", async ({
  page,
  request,
}) => {
  await grantByRoutes(request, "nova", "GMAIL_FETCH_EMAILS");
  try {
    await openThread(page, "Nova");
    await page.setViewportSize({ width: 360, height: 760 });
    await sendMessage(page, "Courriels de ce matin");
    const read = page.getByRole("region", {
      name: /^Action .* GMAIL_FETCH_EMAILS$/,
    });
    await expect(read).toHaveAccessibleName(
      "Action proposée GMAIL_FETCH_EMAILS",
    );
    await expect(
      read.getByText("Je peux consulter vos courriels dans Gmail ?"),
    ).toBeVisible();
    await expect(read.getByText("Compte de nova · Gmail")).toBeVisible();
    await expect(read.getByRole("term")).toContainText(["Compte", "Recherche"]);
    await expect(
      read.getByText("Courriels de ce matin", { exact: true }),
    ).toBeVisible();
    await expect(read.locator("pre")).toBeHidden();
    const allowRead = read.getByRole("button", { name: "Autoriser une fois" });
    const refuseRead = read.getByRole("button", { name: "Refuser" });
    await expect(allowRead).toBeVisible();
    await expect(refuseRead).toBeVisible();
    for (const width of [320, 360, 390]) {
      await page.setViewportSize({ width, height: 760 });
      const [yes, no] = await Promise.all([
        allowRead.boundingBox(),
        refuseRead.boundingBox(),
      ]);
      expect(yes!.y).toBe(no!.y);
      expect(no!.x).toBeGreaterThan(yes!.x + yes!.width);
      expect(no!.x + no!.width).toBeLessThanOrEqual(width);
      expect(
        await page
          .locator(".ez-chat-scroll")
          .evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBe(0);
    }
    await read.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: `${EVIDENCE}/apres-lecture-question-mobile.png`,
    });
    await refuseRead.click();
    await expect(read.getByText("Accès refusé", { exact: true })).toBeVisible();
    await expect(read).toHaveAccessibleName(
      "Action refusée GMAIL_FETCH_EMAILS",
    );
  } finally {
    const grant = (await pcView(request)).tools.grants.nova?.find(
      (candidate) => candidate.toolSlug === "GMAIL_FETCH_EMAILS",
    );
    await request.post(`${TOOLS}/api/tools/commands`, {
      headers: HEADERS,
      data: {
        type: "tools.revoke",
        requestId: crypto.randomUUID(),
        botId: "nova",
        grantId: grant?.id,
      },
    });
  }
});

test("un envoi vers les services garde sa commande exacte après un rechargement, et le choix décoché garde la voie des documents", async ({
  page,
  request,
}) => {
  await grantByRoutes(request, "atlas");
  await openThread(page, "Atlas");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  const services = page.getByRole("checkbox", {
    name: /Utiliser les services connectés/,
  });
  await expect(services).toBeChecked();

  const commands: Request[] = [];
  let pass = false;
  await page.route("**/api/commands", async (route) => {
    commands.push(route.request());
    if (pass) await route.continue();
    else await route.abort();
  });
  const accepted = async (sent: Request | undefined) => {
    const response = await sent?.response();
    expect(response?.status()).toBe(200);
    const reply = await response?.json();
    expect(reply).toMatchObject({
      ok: true,
      replayed: false,
      result: { kind: "message" },
      view: { works: expect.any(Array), tasks: expect.any(Array) },
    });
    const view: PcView = reply.view;
    const result: Extract<CommandResult, { kind: "message" }> = reply.result;
    expect(view.works.find((work) => work.id === result.workId)).toMatchObject({
      requestMessageId: result.messageId,
      taskId: result.taskId ?? null,
      threadBotId: "atlas",
      botId: "atlas",
      threadId: "atlas",
    });
    return { result, view };
  };

  await input.fill("  Envoie le rappel de demain  ");
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(services).toBeDisabled();
  await input.fill("Brouillon plus récent");
  await page.reload();
  await expect(input).toHaveValue("Brouillon plus récent");
  await expect(page.getByText("Un envoi attend sa confirmation")).toBeVisible();
  await expect(services).toBeDisabled();
  pass = true;
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect.poll(() => commands.length).toBe(2);
  const first = commands[0]?.postDataJSON();
  expect(first).toMatchObject({
    type: "message.send",
    botId: "atlas",
    text: "Envoie le rappel de demain",
  });
  expect(first).not.toHaveProperty("document");
  expect(commands[1]?.postDataJSON()).toEqual(first);
  const resumed = await accepted(commands[1]);
  expect(resumed.result.taskId).toBeUndefined();
  await expect(fact(page, "Objet")).toHaveText(
    "ObjetEnvoie le rappel de demain",
  );
  await expect(input).toHaveValue("Brouillon plus récent");

  await services.uncheck();
  const goal = "Rédige un document de bilan";
  await input.fill(goal);
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect.poll(() => commands.length).toBe(3);
  expect(commands[2]?.postDataJSON()).toMatchObject({
    type: "message.say",
    botId: "atlas",
    text: goal,
  });
  const { result, view: receipt } = await accepted(commands[2]);
  await expect(input).toHaveValue("");
  const task = {
    id: result.taskId,
    requestMessageId: result.messageId,
    authorWorkId: result.workId,
    authorBotId: "atlas",
    threadBotId: "atlas",
    threadId: "atlas",
    goal,
  };

  // Read the store on a connection independent of the idle setup request.
  const response = await page.request.get(`${TOOLS}/api/view`);
  expect(response.status()).toBe(200);
  const view: PcView = await response.json();
  for (const current of [receipt, view]) {
    expect(current.tasks.at(-1)).toMatchObject(task);
    expect(
      current.tools.proposals.filter((proposal) => proposal.botId === "atlas"),
    ).toMatchObject([
      {
        workId: resumed.result.workId,
        threadId: "atlas",
        toolSlug: "GMAIL_SEND_EMAIL",
      },
    ]);
  }
  expect(commands).toHaveLength(3);
});

test("un outil sans phrase connue garde son nom exact et montre chaque paramètre tel quel", async ({
  page,
  request,
}) => {
  // On 4396, not 4398: no route disconnects an account, so this Slack account must not reach the shared tools server.
  const SLACK = "http://127.0.0.1:4396";
  const headers = { origin: SLACK, "x-mino-csrf": "test-only-token" };
  const created = await request.post(`${SLACK}/api/commands`, {
    headers,
    data: {
      type: "bot.create",
      requestId: crypto.randomUUID(),
      name: "Sauge",
      title: "Bot de recette",
      shape: "radish",
      color: "#8de343",
    },
  });
  expect(created.status(), await created.text()).toBe(200);
  const botId: string = (await created.json()).result.botId;
  const alias = "Équipe de Sauge";
  const link: ToolsReplyOf<"link"> = await (
    await request.post(`${SLACK}/api/tools/link`, {
      headers,
      data: { serviceId: "ac_synthetique_slack", alias },
    })
  ).json();
  await request.post(`${SLACK}/api/tools/links/${link.linkId}/check`, {
    headers,
    data: {},
  });
  const view: PcView = await (await request.get(`${SLACK}/api/view`)).json();
  const account = view.tools.accounts.find(
    (candidate) => candidate.alias === alias,
  );
  const granted = await request.post(`${SLACK}/api/tools/commands`, {
    headers,
    data: {
      type: "tools.grant",
      requestId: crypto.randomUUID(),
      botId,
      accountId: account?.id,
      toolSlugs: ["SLACK_SEND_MESSAGE"],
    },
  });
  expect(granted.status(), await granted.text()).toBe(200);
  await page.goto(SLACK);
  await page
    .locator(".threads")
    .getByRole("button", { name: /^Sauge/ })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
  await sendMessage(page, "Annonce la réunion de lundi");

  const other = page.getByRole("region", {
    name: /^Action .* SLACK_SEND_MESSAGE$/,
  });
  await expect(
    other.getByText("Je peux utiliser l’outil SLACK_SEND_MESSAGE de slack ?"),
  ).toBeVisible();
  await expect(other.getByText("Équipe de Sauge · slack")).toBeVisible();
  await expect(other.getByRole("term")).toHaveText([
    "Compte",
    "channel",
    "text",
  ]);
  const channel = other.getByText("#synthetique", { exact: true });
  await expect(channel).toBeVisible();
  await expect(
    other.getByText("Annonce la réunion de lundi", { exact: true }),
  ).toBeVisible();
  await expect(other.locator("pre")).toBeHidden();

  await other.getByRole("button", { name: "Refuser" }).click();
  const line = other.getByText("Action refusée", { exact: true });
  await expect(line).toBeVisible();
  await expect(channel).toBeHidden();
  await line.click();
  await expect(channel).toBeVisible();
});

test("sans clé Composio, les préférences et la page du Bot l’indiquent, et le composeur garde son envoi habituel", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole("checkbox", { name: /Utiliser les services connectés/ }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: /^Préférences/ }).click();
  const connections = page
    .getByRole("dialog")
    .getByRole("region", { name: "Services connectés" });
  await expect(connections).toContainText(
    "Aucune clé Composio n’est configurée sur ce serveur.",
  );
  await expect(connections.getByRole("button")).toHaveCount(0);
  await page.screenshot({
    path: `${EVIDENCE}/apres-composio-sans-cle.png`,
    fullPage: true,
  });
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Fermer" })
    .click();
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await chooseBotSettings(page, "Mino");
  await expect(
    page.getByRole("region", { name: "Services connectés" }),
  ).toContainText("Aucune clé Composio n’est configurée sur ce serveur.");
});
