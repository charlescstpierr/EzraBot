import { test, expect, type Page } from "@playwright/test";
import type { BrowserSessionView } from "../server/src/browser-session-protocol";

const LIST = "**/api/browser-sessions";

function qaSession(detail: string | null): BrowserSessionView {
  return {
    id: "poste-qa",
    mode: "observing",
    generation: 1,
    url: "https://example.com/",
    viewerCount: 0,
    lastActivityAt: Date.now(),
    hasFrame: true,
    frameSeq: 1,
    approval: detail
      ? { id: "ap_1", action: "type", detail, requestedAt: Date.now() }
      : null,
  };
}

/** Serves `session` as the whole list and records the CSRF header of each read. */
async function serveList(page: Page, session: BrowserSessionView) {
  const tokens: string[] = [];
  await page.route(LIST, (route) => {
    tokens.push(route.request().headers()["x-mino-csrf"] ?? "");
    return route.fulfill({ json: { ok: true, sessions: [session] } });
  });
  return tokens;
}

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

test("dans la conversation, la carte montre la demande d’un Bot et envoie « Approuver » avec le jeton", async ({
  page,
}) => {
  const session = qaSession("Cliquer sur « Réserver »");
  const tokens = await serveList(page, session);
  const answers: { body: unknown; token: string }[] = [];
  await page.route(`${LIST}/poste-qa/approval`, async (route) => {
    answers.push({
      body: route.request().postDataJSON(),
      token: route.request().headers()["x-mino-csrf"] ?? "",
    });
    session.approval = null;
    await route.fulfill({ json: { ok: true, session } });
  });
  await page.goto("/");
  const card = page.locator(".ez-bss-card");
  await expect(card).toContainText("Un Bot attend votre accord");
  await expect(card).toContainText("Cliquer sur « Réserver »");
  await expect(card).toContainText("https://example.com/");
  await card.getByRole("button", { name: "Approuver" }).click();
  await expect(card).toContainText("Le navigateur des Bots est ouvert");
  await expect(card.getByRole("button", { name: "Approuver" })).toHaveCount(0);
  // The answered buttons are gone: the focus lands on « Regarder », not on the page.
  await expect(card.getByRole("button", { name: "Regarder" })).toBeFocused();
  expect(answers.map((a) => a.body)).toEqual([{ approvalId: "ap_1", approve: true }]);
  expect(tokens[0]).not.toBe("");
  expect(answers[0].token).toBe(tokens[0]);
});

test("une nouvelle demande est annoncée sans prendre le focus, et « Refuser » envoie le refus", async ({
  page,
}) => {
  await page.clock.install();
  const session = qaSession(null);
  await serveList(page, session);
  const answers: unknown[] = [];
  await page.route(`${LIST}/poste-qa/approval`, async (route) => {
    answers.push(route.request().postDataJSON());
    session.approval = null;
    await route.fulfill({ json: { ok: true, session } });
  });
  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(page.locator(".ez-bss-card")).toContainText("Le navigateur des Bots est ouvert");
  const status = page.locator(".ez-bss-sr");
  await expect(status).toHaveAttribute("role", "status");
  await expect(status).toHaveText("");
  await message.focus();
  session.approval = qaSession("Taper « bonjour »").approval;
  await page.clock.runFor(5_000);
  await expect(status).toHaveText("Un Bot attend votre accord : Taper « bonjour »");
  await expect(message).toBeFocused();
  await page.locator(".ez-bss-card").getByRole("button", { name: "Refuser" }).click();
  await expect(status).toHaveText("");
  expect(answers).toEqual([{ approvalId: "ap_1", approve: false }]);
});

test("sur téléphone, une demande longue se lit en entier et l’adresse reste visible", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const detail = `Taper « ${"x".repeat(180)} » dans le champ « Adresse de livraison »`;
  await serveList(page, qaSession(detail));
  await page.goto("/");
  const shown = page.locator(".ez-bss-card-detail");
  await expect(shown).toHaveText(detail);
  const cut = await shown.evaluate((el) => el.scrollWidth > el.clientWidth);
  expect(cut).toBe(false);
  await expect(page.locator(".ez-bss-card-url")).toHaveText("https://example.com/");
});

test("sur un petit écran, une demande très longue défile dans la carte et laisse lire la conversation", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 480 });
  await serveList(page, qaSession(`Taper « ${"mot ".repeat(200)}»`));
  await page.goto("/");
  const shown = page.locator(".ez-bss-card-detail");
  await expect(shown).toBeVisible();
  const box = await shown.evaluate((el) => ({
    scrolls: el.scrollHeight > el.clientHeight,
    focusable: el.tabIndex === 0,
  }));
  expect(box).toEqual({ scrolls: true, focusable: true });
  await shown.focus();
  await page.keyboard.press("PageDown");
  await expect.poll(() => shown.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  const history = await page.locator(".ez-chat-scroll").evaluate((el) => el.clientHeight);
  expect(history).toBeGreaterThanOrEqual(100);
  await expect(page.locator(".ez-bss-card").getByRole("button", { name: "Approuver" })).toBeInViewport();
});

test("une nouvelle demande s’affiche depuis son début, même si la précédente était défilée", async ({
  page,
}) => {
  await page.clock.install();
  await page.setViewportSize({ width: 320, height: 480 });
  const session = qaSession(`Taper « ${"mot ".repeat(200)}»`);
  await serveList(page, session);
  await page.goto("/");
  const shown = page.locator(".ez-bss-card-detail");
  await shown.evaluate((el) => (el.scrollTop = el.scrollHeight));
  expect(await shown.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  session.approval = { ...session.approval!, id: "ap_2", detail: `Cliquer sur « ${"Payer ".repeat(150)}»` };
  await page.clock.runFor(5_000);
  await expect(shown).toContainText("Cliquer sur « Payer");
  await expect.poll(() => shown.evaluate((el) => el.scrollTop)).toBe(0);
});

test("une nouvelle demande arrivée pendant un défilement au clavier s’affiche depuis son début", async ({
  page,
}) => {
  await page.clock.install();
  await page.setViewportSize({ width: 320, height: 480 });
  const session = qaSession(`Taper « ${"mot ".repeat(198)}»`);
  await serveList(page, session);
  await page.goto("/");
  const shown = page.locator(".ez-bss-card-detail");
  await shown.focus();
  session.approval = { ...session.approval!, id: "ap_2", detail: `Cliquer sur « ${"Payer ".repeat(130)}»` };
  // B arrives while the PageDown scroll on A still runs.
  await page.keyboard.press("PageDown");
  await page.clock.runFor(5_000);
  await expect(shown).toContainText("Cliquer sur « Payer");
  await page.waitForTimeout(800);
  expect(await shown.evaluate((el) => el.scrollTop)).toBe(0);
  await expect(shown).toBeFocused();
});

test("une réponse qui ne part pas affiche l’erreur, puis l’efface quand la demande est réglée ailleurs", async ({
  page,
}) => {
  await page.clock.install();
  const session = qaSession("Cliquer sur « Payer »");
  await serveList(page, session);
  await page.route(`${LIST}/poste-qa/approval`, (route) => route.abort());
  await page.goto("/");
  const card = page.locator(".ez-bss-card");
  await card.getByRole("button", { name: "Approuver" }).click();
  await expect(card.getByRole("alert")).toHaveText("La réponse n’est pas partie. Réessayez.");
  // The request still waits: the focus stays on the pressed button, ready to try again.
  await expect(card.getByRole("button", { name: "Approuver" })).toBeFocused();
  session.approval = null;
  await page.clock.runFor(5_000);
  await expect(card).toContainText("Le navigateur des Bots est ouvert");
  await expect(card.getByRole("alert")).toHaveCount(0);
});

test("deux demandes de suite avec le même texte sont annoncées toutes les deux", async ({
  page,
}) => {
  await page.clock.install();
  const session = qaSession("Cliquer sur « + »");
  await serveList(page, session);
  await page.goto("/");
  const status = page.locator(".ez-bss-sr");
  await expect(status).toHaveText("Un Bot attend votre accord : Cliquer sur « + »");
  const first = await status.locator("span").elementHandle();
  session.approval = { ...session.approval!, id: "ap_2" };
  await page.clock.runFor(5_000);
  // A screen reader reads a live region again only when its nodes change.
  await expect.poll(() => first!.evaluate((node) => node.isConnected)).toBe(false);
  await expect(status).toHaveText("Un Bot attend votre accord : Cliquer sur « + »");
});

test("une ancienne réponse qui arrive en retard ne ramène pas une demande réglée", async ({
  page,
}) => {
  await page.clock.install();
  let hold = false;
  let held = false;
  let fresh = 0;
  let release = () => {};
  const late = new Promise<void>((resolve) => (release = resolve));
  let delivered = () => {};
  const lateDelivered = new Promise<void>((resolve) => (delivered = resolve));
  await page.route(LIST, async (route) => {
    if (hold && !held) {
      // This read still shows a request, but its reply comes after the next read.
      held = true;
      await late;
      await route.fulfill({ json: { ok: true, sessions: [qaSession("Cliquer sur « Payer »")] } });
      delivered();
      return;
    }
    await route.fulfill({ json: { ok: true, sessions: [] } });
    if (held) fresh += 1;
  });
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeEnabled();
  hold = true;
  await page.clock.runFor(5_000);
  await expect.poll(() => held).toBe(true);
  await page.clock.runFor(5_000);
  await expect.poll(() => fresh).toBeGreaterThan(0);
  release();
  await lateDelivered;
  // The page reads the late body in real time. Check once, before the next read could hide a wrong card.
  await page.waitForTimeout(1_000);
  expect(await page.locator(".ez-bss-card").count()).toBe(0);
  expect(await page.locator(".ez-bss-sr").textContent()).toBe("");
});

test("un appui commencé sur une demande n’approuve pas la suivante", async ({ page }) => {
  await page.clock.install();
  const session = qaSession("Cliquer sur « Envoyer »");
  await serveList(page, session);
  const answers: unknown[] = [];
  await page.route(`${LIST}/poste-qa/approval`, async (route) => {
    answers.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, session } });
  });
  await page.goto("/");
  const card = page.locator(".ez-bss-card");
  await card.getByRole("button", { name: "Approuver" }).hover();
  await page.mouse.down();
  session.approval = { ...session.approval!, id: "ap_2", detail: "Cliquer sur « Payer »" };
  await page.clock.runFor(5_000);
  await expect(card).toContainText("Cliquer sur « Payer »");
  await page.mouse.up();
  await page.waitForTimeout(300);
  expect(answers).toEqual([]);
});

test("une réponse acceptée ne prend pas le focus d’un message en cours d’écriture", async ({
  page,
}) => {
  const session = qaSession("Cliquer sur « Réserver »");
  await serveList(page, session);
  let release = () => {};
  const slow = new Promise<void>((resolve) => (release = resolve));
  await page.route(`${LIST}/poste-qa/approval`, async (route) => {
    await slow;
    session.approval = null;
    await route.fulfill({ json: { ok: true, session } });
  });
  await page.goto("/");
  const card = page.locator(".ez-bss-card");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await card.getByRole("button", { name: "Approuver" }).focus();
  await page.keyboard.press("Enter");
  await message.click();
  await page.keyboard.type("bon");
  release();
  await expect(card.getByRole("button", { name: "Approuver" })).toHaveCount(0);
  await page.keyboard.type("jour");
  await expect(message).toBeFocused();
  await expect(message).toHaveValue("bonjour");
});

test("sans session ouverte, la conversation n’affiche pas de carte", async ({
  page,
}) => {
  await page.route(LIST, (route) => route.fulfill({ json: { ok: true, sessions: [] } }));
  const read = page.waitForResponse((res) => res.url().endsWith("/api/browser-sessions"));
  await page.goto("/");
  await read;
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeEnabled();
  await expect(page.locator(".ez-bss-card")).toHaveCount(0);
});

test("sans navigateur configuré (503), la carte arrête de relire la liste", async ({
  page,
}) => {
  await page.clock.install();
  let reads = 0;
  await page.route(LIST, (route) => {
    reads += 1;
    return route.fulfill({
      status: 503,
      json: { ok: false, code: "failed", error: "Le navigateur des Bots n’est pas configuré." },
    });
  });
  await page.goto("/");
  await expect.poll(() => reads).toBe(1);
  await page.clock.runFor(20_000);
  expect(reads).toBe(1);
  await expect(page.locator(".ez-bss-card")).toHaveCount(0);
});

test("un serveur sans navigateur n’est plus interrogé à chaque changement de Bot", async ({
  page,
}) => {
  let reads = 0;
  await page.route(LIST, (route) => {
    reads++;
    return route.fulfill({
      status: 503,
      json: { ok: false, error: "Le navigateur des Bots n’est pas disponible." },
    });
  });
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  await expect.poll(() => reads).toBe(1);
  for (const name of ["Nova", "Mino"]) {
    await page
      .locator(".threads")
      .getByRole("button", { name: new RegExp(`^${name}`) })
      .click();
    await expect(input).toHaveAttribute("placeholder", `Demander à ${name}…`);
  }
  await page.waitForTimeout(500);
  expect(reads).toBe(1);
  await expect(page.locator(".ez-bss-card")).toHaveCount(0);
});
