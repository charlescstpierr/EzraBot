import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import {
  expect,
  type APIRequestContext,
  type Locator,
  type Page,
} from "@playwright/test";
import type { PcView, ToolsReplyOf } from "../server/src/tools-protocol";
import { chooseBotSettings } from "./fixtures/bot-page";
import { qaReady, qaServerTest, qaStorageWith } from "./fixtures/pc-login";

const PORT = 33914;
const BASE = `http://127.0.0.1:${PORT}`;
const HEADERS = { origin: BASE, "x-mino-csrf": "test-only-token" };
const EVIDENCE = "test-results/reprise-reponses-427";
const READ = "GMAIL_FETCH_EMAILS";
const SEND = "GMAIL_SEND_EMAIL";

let server: ChildProcess | null = null;
async function startQaServer(): Promise<void> {
  server = spawn(process.execPath, ["scripts/test-server.mjs"], {
    env: { ...process.env, MINO_QA_PORT: String(PORT), MINO_QA_TOOLS: "1" },
    stdio: "ignore",
  });
  await expect.poll(() => qaReady(PORT), { timeout: 30_000 }).toBe(true);
}
async function stopQaServer(): Promise<void> {
  if (!server || server.exitCode !== null) return;
  const exited = new Promise((done) => server?.once("exit", done));
  server.kill("SIGTERM");
  await exited;
}
const test = qaServerTest(startQaServer, stopQaServer);
test.use({
  storageState: async ({}, use) => use(await qaStorageWith(PORT)),
  viewport: { width: 1280, height: 900 },
});
test.beforeAll(() => mkdirSync(EVIDENCE, { recursive: true }));

const pcView = async (request: APIRequestContext): Promise<PcView> =>
  (await request.get(`${BASE}/api/view`)).json();
async function post(request: APIRequestContext, route: string, data: object) {
  const response = await request.post(`${BASE}/api/${route}`, {
    headers: HEADERS,
    data,
  });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}
const toolCommand = (request: APIRequestContext, data: object) =>
  post(request, "tools/commands", { requestId: crypto.randomUUID(), ...data });

async function connect(request: APIRequestContext, alias: string) {
  const link: ToolsReplyOf<"link"> = await post(request, "tools/link", {
    serviceId: "ac_synthetique_gmail",
    alias,
  });
  await post(request, `tools/links/${link.linkId}/check`, {});
  const account = (await pcView(request)).tools.accounts.find(
    (candidate) => candidate.alias === alias,
  );
  expect(account?.status).toBe("ACTIVE");
  return account?.id ?? "";
}
async function give(
  request: APIRequestContext,
  botId: string,
  toolSlugs: string[],
) {
  const alias = `Compte de ${botId}`;
  const accountId =
    (await pcView(request)).tools.accounts.find((a) => a.alias === alias)?.id ??
    (await connect(request, alias));
  await toolCommand(request, {
    type: "tools.grant",
    botId,
    accountId,
    toolSlugs,
  });
}
const grantsOf = async (request: APIRequestContext, botId: string) =>
  (await pcView(request)).tools.grants[botId] ?? [];

/** One read approved by hand, then its report: the thread holds a reply written with the result. */
async function readAndReport(request: APIRequestContext, botId: string) {
  await post(request, "commands", {
    type: "message.send",
    requestId: crypto.randomUUID(),
    botId,
    text: "Courriels de ce matin",
    attachments: [],
  });
  const proposal = async () =>
    (await pcView(request)).tools.proposals.findLast(
      (candidate) => candidate.botId === botId && candidate.toolSlug === READ,
    );
  await expect.poll(async () => (await proposal())?.state).toBe("open");
  const open = await proposal();
  await toolCommand(request, {
    type: "tools.approve",
    proposalId: open?.id,
    fingerprint: open?.fingerprint,
  });
  await expect
    .poll(async () => (await proposal())?.execution?.report)
    .toBe("done");
}

type Sent = {
  type: string;
  grantIds?: string[];
  reuse?: string;
  priorReplies?: { reuse: string; grantIds: string[] };
};
function record(page: Page): Sent[] {
  const sent: Sent[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/tools/commands"))
      sent.push(request.postDataJSON());
  });
  return sent;
}
async function openRights(page: Page, name: string): Promise<Locator> {
  await page.goto(BASE);
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await chooseBotSettings(page, name);
  return page.getByRole("region", { name: "Services connectés" });
}
const question = (scope: Locator) =>
  scope.getByRole("group", { name: /^Que faire des anciennes réponses/ });
const keep = (scope: Locator) =>
  scope.getByRole("radio", { name: /^Garder ces réponses/ });
const exclude = (scope: Locator) =>
  scope.getByRole("radio", { name: /^Écarter ces réponses/ });
async function nothingChosen(scope: Locator) {
  await expect(keep(scope)).not.toBeChecked();
  await expect(exclude(scope)).not.toBeChecked();
}

test("retrait individuel : la question s’ouvre sans réponse, l’annulation garde le droit, le choix part avec ce seul droit", async ({
  page,
  request,
}) => {
  await give(request, "nova", [READ, SEND]);
  const grant = (await grantsOf(request, "nova")).find(
    (candidate) => candidate.toolSlug === READ,
  );
  const sent = record(page);
  const rights = await openRights(page, "Nova");
  const withdraw = rights.getByRole("button", { name: `Retirer ${READ}` });
  await withdraw.click();
  await expect(question(rights)).toBeVisible();
  await expect(question(rights)).toContainText(/plus aucune lecture/i);
  await expect(question(rights)).toContainText(/même ceux qui ne citent rien/);
  await expect(question(rights)).toContainText(READ);
  await expect(question(rights)).not.toContainText(SEND);
  await nothingChosen(rights);
  const confirm = rights.getByRole("button", { name: "Retirer ce droit" });
  await expect(confirm).toBeDisabled();
  await page.screenshot({
    path: `${EVIDENCE}/question-1280.png`,
    fullPage: true,
  });
  await keep(rights).check();
  await rights.getByRole("button", { name: "Annuler", exact: true }).click();
  await expect(question(rights)).toHaveCount(0);
  expect(sent).toEqual([]);

  await withdraw.click();
  await nothingChosen(rights);
  await exclude(rights).check();
  await confirm.click();
  await expect(withdraw).toHaveCount(0);
  expect(sent).toMatchObject([
    {
      type: "tools.revoke",
      priorReplies: { reuse: "exclude", grantIds: [grant?.id] },
    },
  ]);
  expect((await grantsOf(request, "nova")).map((g) => g.toolSlug)).toEqual([
    SEND,
  ]);
});

test("réglage personnalisé : aucune question sans retrait, et un autre choix d’outils efface la réponse donnée", async ({
  page,
  request,
}) => {
  await give(request, "pixel", [READ]);
  const grant = (await grantsOf(request, "pixel"))[0];
  const sent = record(page);
  const rights = await openRights(page, "Pixel");
  const show = rights.getByRole("button", {
    name: "Voir les outils de ce compte",
  });
  const save = rights.getByRole("button", {
    name: "Enregistrer les droits de Pixel",
  });
  const box = (slug: string) =>
    rights.getByRole("checkbox", { name: new RegExp(slug) });
  await rights
    .getByLabel("Compte à utiliser")
    .selectOption({ label: "Compte de pixel · gmail" });
  await show.click();
  await box(SEND).check();
  await save.click();
  await expect(rights.getByRole("listitem")).toHaveCount(2);
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toHaveProperty("priorReplies");

  await show.click();
  await box(READ).uncheck();
  await save.click();
  await exclude(rights).check();
  await box(READ).check();
  await expect(question(rights)).toHaveCount(0);
  await box(READ).uncheck();
  await save.click();
  await nothingChosen(rights);
  await keep(rights).check();
  await rights.getByRole("button", { name: "Retirer ce droit" }).click();
  await expect(rights.getByRole("listitem")).toHaveCount(1);
  expect(sent[1]).toMatchObject({
    type: "tools.grant",
    toolSlugs: [SEND],
    priorReplies: { reuse: "keep", grantIds: [grant?.id] },
  });
});

test("accès rapide : la question nomme les droits remplacés et se ferme quand le Bot change", async ({
  page,
  request,
}) => {
  await give(request, "atlas", [SEND]);
  const grant = (await grantsOf(request, "atlas"))[0];
  const sent = record(page);
  await page.goto(BASE);
  await page.getByRole("button", { name: /^Préférences/ }).click();
  const quick = page
    .getByRole("dialog")
    .getByRole("region", { name: "Donner accès rapidement" });
  const readOnly = quick.getByRole("button", {
    name: "Autoriser la lecture seule",
  });
  await quick
    .getByLabel("Compte à autoriser")
    .selectOption({ label: "Compte de atlas · gmail" });
  await quick.getByLabel("Bot").selectOption({ label: "Atlas" });
  await readOnly.click();
  await expect(question(quick)).toContainText(SEND);
  await exclude(quick).check();
  await quick.getByLabel("Bot").selectOption({ label: "Mino" });
  await expect(question(quick)).toHaveCount(0);
  await quick.getByLabel("Bot").selectOption({ label: "Atlas" });
  await expect(question(quick)).toHaveCount(0);
  expect(sent).toEqual([]);
  await readOnly.click();
  await nothingChosen(quick);
  await exclude(quick).check();
  await quick.getByRole("button", { name: "Retirer ce droit" }).click();
  await expect(quick).toContainText(
    "1 outil en lecture seule accordé à Atlas.",
  );
  expect(sent).toMatchObject([
    {
      type: "tools.grant",
      grantScope: "read_only",
      priorReplies: { reuse: "exclude", grantIds: [grant?.id] },
    },
  ]);
});

test("retrait par un client sans choix : la décision attend dans la page du Bot et dans les préférences, puis disparaît", async ({
  page,
  request,
}) => {
  await give(request, "mino", [READ]);
  await readAndReport(request, "mino");
  const grant = (await grantsOf(request, "mino"))[0];
  await toolCommand(request, {
    type: "tools.revoke",
    botId: "mino",
    grantId: grant?.id,
  });
  const sent = record(page);
  const rights = await openRights(page, "Mino");
  await expect(question(rights)).toContainText(READ);
  await expect(rights).toContainText("1 réponse est retenue");
  await nothingChosen(rights);
  await expect(
    rights.getByRole("button", { name: "Enregistrer ce choix" }),
  ).toBeDisabled();
  await page.screenshot({
    path: `${EVIDENCE}/decision-en-attente-1280.png`,
    fullPage: true,
  });

  await page.goto(BASE);
  await page.getByRole("button", { name: /^Préférences/ }).click();
  const connections = page
    .getByRole("dialog")
    .getByRole("region", { name: "Services connectés" });
  await page.setViewportSize({ width: 390, height: 844 });
  await question(connections).scrollIntoViewIfNeeded();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: `${EVIDENCE}/decision-en-attente-390.png` });
  await exclude(connections).check();
  await connections
    .getByRole("button", { name: "Enregistrer ce choix" })
    .click();
  await expect(question(connections)).toHaveCount(0);
  expect(sent).toMatchObject([
    { type: "tools.replies.decide", reuse: "exclude", grantIds: [grant?.id] },
  ]);
});
