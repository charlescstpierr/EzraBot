import { expect, test, type Page } from "@playwright/test";
import type { PcView } from "../server/src/tools-protocol";

// Fictitious proposals added to the real view of the QA server. Every command POST is blocked and counted.
const at = (minute: number) =>
  `2026-12-15T14:${String(minute).padStart(2, "0")}:00.000Z`;
const hash = (digit: string) => digit.repeat(64);

function withProposals(view: PcView, replaced: boolean): PcView {
  const bot = view.bots[0].id;
  const version = (n: number) => ({
    id: `ver-${n}`,
    n,
    title: "Guide fictif",
    body: `Contenu fictif ${n}.`,
    source: "result" as const,
    restoredFromN: null,
    createdAt: at(n),
  });
  const versions = [1, 2, 3, ...(replaced ? [4] : [])].map(version);
  const proposal = (n: number, state: "open" | "stale") => ({
    ...version(n),
    id: `pub-${n}`,
    versionId: `ver-${n}`,
    versionN: n,
    action: "publish" as const,
    destination: "carnet" as const,
    payloadSha256: hash(String(n)),
    state,
    staleReason: state === "stale" ? ("replaced" as const) : null,
    createdAt: at(10 + n),
  });
  const work = {
    next: { kind: "none" as const, reason: "" },
    lastFact: { kind: "none" as const },
    threadBotId: bot,
    id: "guide-fictif",
    taskId: null,
    botId: bot,
    requestMessageId: "demande-fictive",
    state: "review" as const,
    title: "Guide fictif",
    createdAt: at(1),
    updatedAt: at(20),
    attempt: null,
    attempts: 1,
    versions,
    proposals: replaced
      ? [proposal(3, "stale"), proposal(4, "open")]
      : [proposal(3, "open")],
  };
  const action = (id: string, actionClass: "send" | "unknown") => ({
    id,
    botId: bot,
    threadBotId: bot,
    threadId: bot,
    workId: work.id,
    messageId: "reponse-fictive",
    toolkit: "gmail",
    accountId: "compte-fictif",
    accountAlias: "Compte fictif",
    toolSlug: actionClass === "send" ? "GMAIL_SEND_EMAIL" : "GMAIL_MYSTERY",
    version: "1",
    schemaSha256: hash("a"),
    arguments: {
      to: "alice@exemple.org",
      subject: "Objet fictif",
      body: "Texte libre du Bot",
    },
    fingerprint: hash("f"),
    actionClass,
    state: "open" as const,
    staleReason: null,
    createdAt: at(actionClass === "send" ? 30 : 25),
    execution: null,
    source: null,
  });
  return {
    ...view,
    works: [...view.works, work],
    carnet: [
      ...view.carnet,
      {
        threadBotId: bot,
        id: "publication-fictive",
        workId: work.id,
        botId: bot,
        versionId: "ver-2",
        versionN: 2,
        title: "Guide fictif",
        body: "Contenu fictif 2.",
        payloadSha256: hash("2"),
        createdAt: at(9),
      },
    ],
    tools: {
      ...view.tools,
      proposals: [
        ...view.tools.proposals,
        action("envoi", "send"),
        action("mystere", "unknown"),
      ],
    },
  };
}

async function fictitious(page: Page) {
  const state = { replaced: false, posted: [] as string[] };
  await page.route("**/api/stream*", (route) => route.abort());
  await page.route("**/api/view*", async (route) => {
    const response = await route.fetch({
      headers: { ...route.request().headers(), "if-none-match": "" },
    });
    const view = (await response.json()) as PcView;
    await route.fulfill({ json: withProposals(view, state.replaced) });
  });
  await page.route(/\/api\/(tools\/|agents\/|memory\/)?commands$/, (route) => {
    if (route.request().method() !== "POST") return route.continue();
    state.posted.push(route.request().url());
    return route.abort();
  });
  return state;
}

async function openInbox(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: /^À votre tour/ }).click();
  await expect(
    page.getByRole("article", { name: "Guide fictif" }),
  ).toBeVisible();
}

test("une décision montre son effet, attend « Plus tard » après rechargement sans rien envoyer, puis reprend", async ({
  page,
}) => {
  const state = await fictitious(page);
  await openInbox(page);
  const now = page.getByRole("list", { name: "À traiter" });
  const send = now.getByRole("article", { name: "GMAIL_SEND_EMAIL · gmail" });
  await expect(send).toContainText("MaintenantRien n’est envoyé");
  await expect(send).toContainText("Après confirmationEnvoi · Compte fictif");
  await expect(send).toContainText("Destinatairesalice@exemple.org");
  await expect(send).not.toContainText("Texte libre du Bot");
  // The proposing Bot opens the decision, as in the 15 December prototype.
  await expect(send.locator(".ez-decision-who b")).toHaveText(
    (await page.request.get("/api/view").then((r) => r.json())).bots[0].name,
  );
  const mystery = now.getByRole("article", { name: "GMAIL_MYSTERY · gmail" });
  await expect(mystery).toContainText("MaintenantEn attente de votre accord");
  await expect(mystery.locator("[data-unknown]")).toHaveText(
    "Après confirmationEffet inconnu · Compte fictif",
  );
  const guide = now.getByRole("article", { name: "Guide fictif" });
  await expect(guide).toContainText("MaintenantCarnet : version 2");
  await expect(guide).toContainText("Après confirmationCarnet : version 3");

  await send.getByRole("button", { name: "Plus tard", exact: true }).click();
  await page.reload();
  await page.getByRole("button", { name: /^À votre tour/ }).click();
  const later = page.getByRole("list", { name: "Plus tard" });
  await expect(
    later.getByRole("article", { name: "GMAIL_SEND_EMAIL · gmail" }),
  ).toBeVisible();
  await expect(now.getByRole("article")).toHaveCount(2);

  await later.getByRole("button", { name: "Reprendre", exact: true }).click();
  await expect(later).toHaveCount(0);
  await expect(now.getByRole("article")).toHaveCount(3);
  expect(state.posted).toEqual([]);
});

test("une publication remplacée pendant la lecture reste à l’écran sans pouvoir être approuvée", async ({
  page,
}) => {
  const state = await fictitious(page);
  // The proposal waits « Plus tard » since an earlier visit.
  const { spaceId } = (await (
    await page.request.get("/api/view")
  ).json()) as PcView;
  await page.addInitScript(
    (key) =>
      localStorage.setItem(key, JSON.stringify(["publication-approval:pub-3"])),
    `ezrabot.needs-you.later.${spaceId}`,
  );
  await page.goto("/");
  await page.getByRole("button", { name: /^À votre tour/ }).click();
  await page.getByRole("button", { name: /Examiner la publication/ }).click();
  const read = page.locator('[data-proposal-id="pub-3"]');
  await expect(read).toContainText("Version 3");
  await expect(
    read.getByRole("button", { name: "Approuver la publication" }),
  ).toBeEnabled();

  state.replaced = true;
  await expect(read.getByRole("status")).toHaveText(
    "Proposition remplacée par une plus récente",
  );
  await expect(
    page.getByRole("button", { name: "Approuver la publication" }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Lire la nouvelle proposition · version 4" })
    .click();
  await expect(
    page
      .locator('[data-proposal-id="pub-4"]')
      .getByRole("button", { name: "Approuver la publication" }),
  ).toBeEnabled();

  // The withdrawn proposal leaves « Plus tard » with its card; the new one waits « À traiter ».
  await page.getByRole("button", { name: /^À votre tour/ }).click();
  await expect(page.getByRole("list", { name: "Plus tard" })).toHaveCount(0);
  await expect(
    page
      .getByRole("list", { name: "À traiter" })
      .getByText("Carnet : version 4"),
  ).toBeVisible();
  expect(state.posted).toEqual([]);
});
