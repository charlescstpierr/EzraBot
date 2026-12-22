import { expect, test, type Page } from "@playwright/test";

// The real app on the QA server. The QA server has no desktop pilot, so `/api/desktop/gestures*` answer from this test with
// the shapes of `server/src/desktop-gestures-protocol.ts`; server/test/desktop-gesture-unlock.test.ts proves the real routes.
const SENT_AT = "2026-12-21T15:04:05.000Z";
const LOCK = {
  id: "rcp_bureau_1",
  workId: "w_bureau",
  action: "click",
  state: "unknown",
  sentAt: SENT_AT,
  endedAt: "2026-12-21T15:04:06.000Z",
  locked: true,
};
const TITLE = "Enregistrer le brouillon du rapport";

/** A request of the shown conversation whose desktop gesture had no reliable answer. Fictional data only. */
async function withLockedGesture(page: Page, options: { gate?: Promise<void>; earlier?: number; stale?: boolean } = {}) {
  const asked: string[] = [];
  const unlocks: { body: unknown; csrf: string | undefined }[] = [];
  await page.route("**/api/view*", async (route) => {
    const view = await (await route.fetch()).json();
    const botId: string = view.activeBotId;
    const at = new Date().toISOString();
    for (let n = 0; n < (options.earlier ?? 0); n++)
      view.messages.push({
        id: `m_avant_${n}`, botId, threadBotId: botId, role: "user", text: `Message plus ancien ${n}`, workId: null, mentions: [], attachments: [],
        createdAt: at, stamp: null, taskStep: null, trigger: null, handoff: null, visualsAllowed: false,
      });
    view.messages.push({
      id: "m_bureau", botId, threadBotId: botId, role: "user", text: "Clique sur Enregistrer dans l’éditeur.", workId: LOCK.workId,
      mentions: [], attachments: [], createdAt: at, stamp: null, taskStep: null, trigger: null, handoff: null, visualsAllowed: false,
    });
    view.works.push({
      id: LOCK.workId, botId, threadBotId: botId, threadId: botId, requestMessageId: "m_bureau", taskId: null, state: "cancelled", title: TITLE,
      next: { kind: "none", reason: "Arrêté." }, lastFact: { kind: "none" }, createdAt: at, updatedAt: at, attempt: null, attempts: 1,
      versions: [], proposals: [],
    });
    await route.fulfill({ json: view });
  });
  let locked = true;
  await page.route("**/api/desktop/gestures**", async (route) => {
    const request = route.request();
    asked.push(`${request.method()} ${new URL(request.url()).pathname}`);
    if (request.method() === "GET") {
      await options.gate;
      return route.fulfill({ json: { ok: true, receipts: locked || options.stale ? [LOCK] : [] } });
    }
    unlocks.push({ body: request.postDataJSON(), csrf: request.headers()["x-mino-csrf"] });
    locked = false;
    await route.fulfill({ json: { ok: true, receipt: { ...LOCK, locked: false }, receipts: options.stale ? [LOCK] : [] } });
  });
  return { asked, unlocks };
}

/** The window of the desktop app: its preload gives `window.ezrabotDesktop`. */
const desktopWindow = (page: Page) =>
  page.addInitScript(() => {
    Object.defineProperty(window, "ezrabotDesktop", { value: Object.freeze({ version: "qa", platform: "linux" }) });
  });

const card = (page: Page) => page.getByRole("status", { name: "Geste du Bot sur le bureau" });
const unlockButton = (page: Page) => page.getByRole("button", { name: "J’ai vérifié l’écran : débloquer" });

test("dans l’application de bureau, le chat montre le geste du bureau sans réponse fiable, le débloque et garde son reçu", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const { asked, unlocks } = await withLockedGesture(page);
  await desktopWindow(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  await expect(card(page)).toContainText("Clic du Bot sur le bureau");
  await expect(card(page)).toContainText("sans réponse fiable, il a peut-être agi.");
  await expect(card(page)).toContainText(`Demande : ${TITLE}`);
  await expect(card(page)).toContainText("restent bloqués jusqu’à votre accord");
  await expect(card(page)).toBeInViewport();

  await unlockButton(page).click();
  await expect(card(page)).toContainText("Débloqué. Le reçu reste. Le geste n’a pas été refait.");
  await expect(card(page)).toContainText("Clic du Bot sur le bureau");
  await expect(unlockButton(page)).toHaveCount(0);
  expect(unlocks).toEqual([{ body: { receiptId: LOCK.id }, csrf: expect.any(String) as unknown as string }]);
  expect(asked.filter((line) => line.startsWith("POST"))).toEqual(["POST /api/desktop/gestures/unlock"]);
  expect(errors).toEqual([]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("sans l’application de bureau, comme sur le téléphone, le chat ne montre ni le geste du bureau ni le bouton", async ({ page }) => {
  const { asked } = await withLockedGesture(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.locator('[data-message-id="m_bureau"]')).toBeVisible();

  await expect(card(page)).toHaveCount(0);
  await expect(unlockButton(page)).toHaveCount(0);
  expect(asked, "the page does not even read the desktop gestures").toEqual([]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("un déblocage refusé par le serveur le dit et garde le bouton", async ({ page }) => {
  await withLockedGesture(page);
  await page.route("**/api/desktop/gestures/unlock", (route) =>
    route.fulfill({ status: 404, json: { ok: false, message: "Ce reçu ne bloque aucun geste du bureau." } }),
  );
  await desktopWindow(page);
  await page.goto("/");
  await unlockButton(page).click();
  await expect(page.getByRole("alert").filter({ hasText: "Ce reçu ne bloque aucun geste du bureau." })).toBeVisible();
  await expect(unlockButton(page)).toBeEnabled();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("dans l’application de bureau, une personne qui lit plus haut n’est pas ramenée en bas quand le geste bloqué arrive", async ({ page }) => {
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const { asked } = await withLockedGesture(page, { gate, earlier: 30 });
  await desktopWindow(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(page.locator('[data-message-id="m_bureau"]')).toBeInViewport();
  await expect.poll(() => asked.length).toBeGreaterThan(0);
  const thread = page.locator(".ez-chat-scroll");
  // The chat may skip one scroll event after its own move to the bottom, so scroll up until it knows the person reads higher up.
  await expect(async () => {
    await thread.evaluate((node) => (node.scrollTop -= 300));
    await expect(page.getByRole("button", { name: /Derniers messages/ })).toBeVisible({ timeout: 500 });
  }).toPass();
  const reading = await thread.evaluate((node) => node.scrollTop);
  open();
  await expect(card(page)).toHaveCount(1);
  await page.waitForTimeout(300);
  expect(await thread.evaluate((node) => node.scrollTop)).toBe(reading);
  await expect(card(page)).not.toBeInViewport();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("une liste qui date d’avant le déblocage ne remet pas le bouton", async ({ page }) => {
  await withLockedGesture(page, { stale: true });
  await desktopWindow(page);
  await page.goto("/");
  await unlockButton(page).click();
  await expect(card(page)).toContainText("Débloqué.");
  await expect(card(page)).toHaveCount(1);
  await expect(unlockButton(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("dans l’application de bureau, un défilement en retard quand la carte arrive ne cache pas le geste bloqué", async ({ page }) => {
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const { asked } = await withLockedGesture(page, { gate, earlier: 30 });
  await desktopWindow(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(page.locator('[data-message-id="m_bureau"]')).toBeInViewport();
  await expect.poll(() => asked.length).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  // The late scroll event of the first pin, right when the card is in the page and before the chat can pin again.
  await page.locator(".ez-chat-scroll").evaluate((node) => {
    new MutationObserver((_, observer) => {
      if (!node.querySelector(".ez-desktop-receipts")) return;
      observer.disconnect();
      node.dispatchEvent(new Event("scroll"));
    }).observe(node, { childList: true, subtree: true });
  });
  open();
  await expect(card(page)).toBeInViewport();
  await expect(page.getByRole("button", { name: /Derniers messages/ })).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
