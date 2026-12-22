import { test, expect, type Page } from "@playwright/test";
import type { BrowserSessionView } from "../server/src/browser-session-protocol";

const LIST = "**/api/browser-sessions";
const withoutStream = (page: Page) => page.route("**/api/stream", (route) => route.abort());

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
      ? {
          id: "ap_1",
          action: "type",
          detail,
          requestedAt: Date.now(),
          target: { role: "button", name: "Réserver", context: "Chambre 12 · 2 nuits", box: { x: 40, y: 60, width: 120, height: 32 } },
        }
      : null,
    origin: null,
    thread: null,
    instance: "poste-qa-1",
    receipt: null,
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
  await expect(card.locator(".ez-bss-target-context")).toHaveText("« Chambre 12 · 2 nuits »");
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
  await withoutStream(page);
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

test("sur un petit écran, une demande très longue défile dans la carte, laisse lire la conversation, et la suivante s’affiche depuis son début", async ({
  page,
}) => {
  await withoutStream(page);
  await page.clock.install();
  await page.setViewportSize({ width: 320, height: 480 });
  const session = qaSession(`Taper « ${"mot ".repeat(200)}»`);
  await serveList(page, session);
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
  // A new request starts from its top, even when the previous one was scrolled.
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
  await withoutStream(page);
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
  await withoutStream(page);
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
  await withoutStream(page);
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

test("sans session, aucune carte ; une ancienne réponse qui arrive en retard ne ramène pas une demande réglée", async ({
  page,
}) => {
  await withoutStream(page);
  await page.clock.install();
  let sessions: BrowserSessionView[] = [];
  let hold = false;
  let held = false;
  let fresh = 0;
  let release = () => {};
  const late = new Promise<void>((resolve) => (release = resolve));
  let delivered = () => {};
  const lateDelivered = new Promise<void>((resolve) => (delivered = resolve));
  await page.route(LIST, async (route) => {
    if (hold && !held) {
      held = true;
      await late;
      await route.fulfill({ json: { ok: true, sessions: [qaSession("Cliquer sur « Payer »")] } });
      delivered();
      return;
    }
    await route.fulfill({ json: { ok: true, sessions } });
    if (held) fresh += 1;
  });
  await page.route(`${LIST}/poste-qa/approval`, async (route) => {
    sessions = [];
    await route.fulfill({ json: { ok: true, session: qaSession(null) } });
  });
  const read = page.waitForResponse((res) => res.url().endsWith("/api/browser-sessions"));
  await page.goto("/");
  await read;
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeEnabled();
  await expect(page.locator(".ez-bss-card")).toHaveCount(0);

  sessions = [qaSession("Cliquer sur « Payer »")];
  await page.clock.runFor(5_000);
  const card = page.locator(".ez-bss-card");
  await expect(card.getByRole("button", { name: "Approuver" })).toBeVisible();

  hold = true;
  await page.clock.runFor(5_000);
  await expect.poll(() => held).toBe(true);
  await card.getByRole("button", { name: "Approuver" }).click();
  await expect.poll(() => fresh).toBeGreaterThan(0);
  await expect(card).toHaveCount(0);
  release();
  await lateDelivered;
  await page.waitForTimeout(1_000);
  expect(await page.locator(".ez-bss-card").count()).toBe(0);
  expect(await page.locator(".ez-bss-sr").textContent()).toBe("");
});

test("un appui commencé sur une demande n’approuve pas la suivante", async ({ page }) => {
  await withoutStream(page);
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

for (const initial of [200, 503]) {
  test(`le premier hello rattrape une ouverture après une liste à ${initial}`, async ({ page }) => {
    await page.clock.setFixedTime(new Date("2026-01-01T10:00:00Z"));
    let release!: () => void;
    const stream = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/stream", async (route) => {
      await stream;
      await route.continue();
    });
    let available = false;
    await page.route(LIST, (route) => {
      if (!available && initial === 503)
        return route.fulfill({
          status: 503,
          json: { ok: false, code: "failed", error: "Le navigateur des Bots n’est pas configuré." },
        });
      return route.fulfill({ json: { ok: true, sessions: available ? [qaSession(null)] : [] } });
    });
    const first = page.waitForResponse((r) => r.url().endsWith("/api/browser-sessions"));
    try {
      await page.goto("/", { waitUntil: "domcontentloaded" });
      expect((await first).status()).toBe(initial);
      await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      available = true;
    } finally {
      release();
    }
    await expect(page.locator(".ez-bss-card")).toContainText("https://example.com/", { timeout: 2000 });
  });
}

test("sans navigateur configuré (503), la carte arrête de relire la liste, même quand le Bot change", async ({
  page,
}) => {
  await withoutStream(page);
  await page.clock.install();
  let reads = 0;
  await page.route(LIST, (route) => {
    reads += 1;
    return route.fulfill({
      status: 503,
      json: { ok: false, code: "failed", error: "Le navigateur des Bots n’est pas configuré." },
    });
  });
  type ListProbe = typeof window & { sessionReads: number; unavailableListRead: boolean };
  await page.addInitScript(() => {
    const probe = Object.assign(window, { sessionReads: 0, unavailableListRead: false });
    const request = window.fetch.bind(window);
    window.fetch = (...args) => {
      const [input] = args;
      const url = input instanceof Request ? input.url : String(input);
      if (!url.endsWith("/api/browser-sessions")) return request(...args);
      probe.sessionReads += 1;
      return request(...args).then((response) => {
        const read = response.json.bind(response);
        response.json = async () => {
          const value = await read();
          if (response.status === 503) probe.unavailableListRead = true;
          return value;
        };
        return response;
      });
    };
  });
  await page.goto("/");
  await page.waitForFunction(() => (window as ListProbe).unavailableListRead);
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  await expect.poll(() => reads).toBe(1);
  for (const name of ["Nova", "Mino"]) {
    await page
      .locator(".threads")
      .getByRole("button", { name: new RegExp(`^${name}`) })
      .click();
    // The thread names its Bot in its header; the field only says « Message » (#355).
    await expect(page.locator(".ez-chat-head-name")).toHaveText(name);
    await expect(input).toHaveAttribute("placeholder", "Message");
  }
  await page.clock.runFor(20_000);
  expect(await page.evaluate(() => (window as ListProbe).sessionReads)).toBe(1);
  expect(reads).toBe(1);
  await expect(page.locator(".ez-bss-card")).toHaveCount(0);
});

test("après activation du navigateur, le retour au chat propose de confier la session sans recharger", async ({
  page,
}) => {
  await withoutStream(page);
  await page.clock.install();
  const disable = () => page.route(LIST, (route) => route.fulfill({
    status: 503,
    json: { ok: false, code: "failed", error: "Le navigateur des Bots n’est pas configuré." },
  }));

  const unavailable = page.waitForResponse(
    (response) => response.url().endsWith("/api/browser-sessions") && response.status() === 503,
  );
  await disable();
  await page.goto("/");
  await unavailable;
  await serveList(page, qaSession(null));
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await page.getByRole("button", { name: "Navigateur des Bots" }).click();
  await expect(page.locator("section.ez-bss")).toContainText("poste-qa");
  await page.getByRole("button", { name: "Fil", exact: true }).click();
  const attach = page.getByRole("button", { name: "Confier à ce fil" });
  await expect(attach).toBeVisible();
  await disable();
  await page.clock.runFor(5_000);
  await expect(attach).toHaveCount(0);
});
