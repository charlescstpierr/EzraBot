import { test, expect } from "@playwright/test";
import type { BrowserSessionView } from "../server/src/browser-session-protocol";

test("le menu nomme les Bots, et Gouvernance s’ouvre depuis les Préférences", async ({
  page,
}) => {
  await page.goto("/");
  const sidebar = page.locator(".sidebar");
  await expect(sidebar.getByRole("button", { name: "Bots", exact: true })).toBeVisible();
  for (const gone of ["Personnages", "Gouvernance", "Poste isolé"])
    await expect(sidebar.getByRole("button", { name: gone, exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await page.getByRole("button", { name: /^Gouvernance/ }).click();
  await expect(page.locator("header strong")).toHaveText("Gouvernance");
  await expect(
    page.getByRole("heading", { name: "Ce que vos Bots peuvent faire, et ce que cela coûte." }),
  ).toBeVisible();
});

test("dans la conversation, la carte du navigateur montre la demande d’un Bot et envoie la réponse", async ({
  page,
}) => {
  const session: BrowserSessionView = {
    id: "poste-qa",
    mode: "observing",
    generation: 1,
    url: "https://example.com/",
    viewerCount: 0,
    lastActivityAt: Date.now(),
    hasFrame: true,
    frameSeq: 1,
    approval: {
      id: "ap_1",
      action: "click",
      detail: "Cliquer sur « Réserver »",
      requestedAt: Date.now(),
    },
  };
  const answers: unknown[] = [];
  await page.route("**/api/browser-sessions", (route) =>
    route.fulfill({ json: { ok: true, sessions: [session] } }),
  );
  await page.route("**/api/browser-sessions/poste-qa/approval", async (route) => {
    answers.push(route.request().postDataJSON());
    session.approval = null;
    await route.fulfill({ json: { ok: true, session } });
  });
  await page.goto("/");
  const card = page.locator(".ez-bss-card");
  await expect(card).toContainText("Un Bot attend votre accord");
  await expect(card).toContainText("Cliquer sur « Réserver »");
  await card.getByRole("button", { name: "Approuver" }).click();
  await expect(card).toContainText("Un Bot utilise le navigateur");
  expect(answers).toEqual([{ approvalId: "ap_1", approve: true }]);
});

test("sans session ouverte, la conversation n’affiche pas de carte", async ({
  page,
}) => {
  await page.route("**/api/browser-sessions", (route) =>
    route.fulfill({ json: { ok: true, sessions: [] } }),
  );
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeEnabled();
  await expect(page.locator(".ez-bss-card")).toHaveCount(0);
});
