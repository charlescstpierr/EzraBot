import { expect, test, type Page } from "@playwright/test";
import type { DesktopTraceReply, DesktopTurnTrace } from "../server/src/desktop-trace-protocol";

// The real app on the QA server. That server has no desktop pilot, so `/api/desktop/trace` answers from this test with the
// shapes of `server/src/desktop-trace-protocol.ts`; server/test/desktop-trace.test.ts proves the real route.
const step = (action: string, outcome: DesktopTurnTrace["steps"][number]["outcome"], ms: number | null, more: { effect?: string; waitedMs?: number } = {}) => ({
  action, outcome, ms, effect: more.effect ?? null, waitedMs: more.waitedMs ?? null,
});
const TURN: DesktopTurnTrace = {
  attemptId: "att_bureau",
  messageId: "m_reponse",
  measures: {
    totalMs: 74_200, waitedMs: 3_400, gestures: 6, done: 1, images: 4, questions: 1, missing: 0, stop: "person", stopCause: "human", p50Ms: 640, p95Ms: 640, tokens: null, costUsdMicros: null,
  },
  steps: [
    step("look", "shown", 210), step("click", "done", 640), step("type", "refused", 40), step("click", "not_confirmed", 120, { effect: "send", waitedMs: 3_400 }),
    step("type", "forbidden", 20, { effect: "password" }), step("scroll", "changed", 330), step("keys", "unknown", null),
  ],
};
const SUMMARY = "6 gestes sur le bureau, 1 fait · 1 min 14 s, dont 3,4 s à vous attendre · 1 question · arrêté par vous";

/** A conversation with one plain turn, then one turn on the desktop. Fictional data only. */
async function withTurns(page: Page, turns: DesktopTurnTrace[], earlier = 0) {
  const asked: URL[] = [];
  let botId = "";
  await page.route("**/api/view*", async (route) => {
    const view = await (await route.fetch()).json();
    botId = view.activeBotId;
    const say = (id: string, role: "user" | "assistant", text: string) =>
      view.messages.push({
        id, botId, threadBotId: botId, role, text, workId: null, mentions: [], attachments: [], createdAt: "2026-12-22T15:04:05.000Z",
        stamp: null, taskStep: null, trigger: null, handoff: null, visualsAllowed: false,
      });
    for (let n = 0; n < earlier; n++) say(`m_avant_${n}`, "user", `Message plus ancien ${n}`);
    say("m_simple", "assistant", "Bonjour ! Que puis-je faire ?");
    say("m_demande", "user", "Range le dossier Vacances et envoie le résumé.");
    say("m_reponse", "assistant", "Le dossier est rangé. L’envoi attend votre accord.");
    await route.fulfill({ json: view });
  });
  await page.route("**/api/desktop/gestures", (route) => route.fulfill({ json: { ok: true, receipts: [] } }));
  await page.route("**/api/desktop/trace*", async (route) => {
    asked.push(new URL(route.request().url()));
    expect(route.request().headers()["x-mino-csrf"]).toBeTruthy();
    const body: DesktopTraceReply = { ok: true, turns };
    await route.fulfill({ json: body });
  });
  return { asked, botId: () => botId };
}

/** The window of the desktop app: its preload gives `window.ezrabotDesktop`. */
const desktopWindow = (page: Page) =>
  page.addInitScript(() => {
    Object.defineProperty(window, "ezrabotDesktop", { value: Object.freeze({ version: "qa", platform: "linux" }) });
  });
const reply = (page: Page) => page.locator('[data-message-id="m_reponse"]');
const list = (page: Page) => page.getByRole("list", { name: "Gestes du Bot sur le bureau" });

test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("sous la réponse, une ligne résume les gestes du bureau, et le clavier ouvre la liste ordonnée", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const { asked, botId } = await withTurns(page, [TURN], 30);
  await desktopWindow(page);
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/");

  const line = reply(page).locator("summary", { hasText: "sur le bureau" });
  await expect(line).toHaveText(SUMMARY);
  await expect(line).toBeInViewport();
  await expect(list(page)).toHaveCount(0);
  expect(Object.fromEntries(asked[0]!.searchParams)).toEqual({ botId: botId(), threadId: botId() });

  await line.focus();
  await page.keyboard.press("Enter");
  await expect(list(page).getByRole("listitem")).toHaveText([
    "Lecture de l’écran · image préparée · 0,2 s",
    "Clic · fait · 0,6 s",
    "Saisie de texte · refusé · moins de 0,1 s",
    "Clic · pour envoyer · accord refusé ou sans réponse · 0,1 s · votre réponse : 3,4 s",
    "Saisie de texte · pour toucher à un mot de passe · interdit au Bot · moins de 0,1 s",
    "Défilement · écran changé, rien fait · 0,3 s",
    "Touches · résultat inconnu · durée incomplète",
  ]);
  await expect(reply(page)).toContainText("la moitié en 0,6 s au plus (p50), 95 % en 0,6 s au plus (p95) · Images préparées pour le modèle : 4 · Jetons : non fourni · Coût : non fourni");
  await expect(line).toBeFocused();
  await page.keyboard.press("Space");
  await expect(list(page)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("un lecteur d’écran lit la ligne, puis la liste numérotée une fois ouverte", async ({ page }) => {
  await withTurns(page, [{ ...TURN, steps: TURN.steps.slice(0, 2) }]);
  await desktopWindow(page);
  await page.goto("/");
  await reply(page).locator("summary", { hasText: "sur le bureau" }).click();
  await expect(reply(page).locator(".ez-desktop-trace")).toMatchAriaSnapshot(`
    - group:
      - text: ${SUMMARY}
      - list "Gestes du Bot sur le bureau":
        - listitem: Lecture de l’écran · image préparée · 0,2 s
        - listitem: Clic · fait · 0,6 s
      - text: /p50/
  `);
});

test("une durée que le serveur n’a pas vue finir est dite incomplète, et le coût connu s’affiche", async ({ page }) => {
  const measures = { ...TURN.measures, totalMs: null, waitedMs: 0, gestures: 1, done: 0, questions: 0, stop: null, stopCause: null, p50Ms: null, p95Ms: null, tokens: 12_345, costUsdMicros: 43_200 };
  await withTurns(page, [{ ...TURN, measures, steps: [step("click", "unknown", null)] }]);
  await desktopWindow(page);
  await page.goto("/");
  const line = reply(page).locator("summary", { hasText: "sur le bureau" });
  await expect(line).toHaveText("1 geste sur le bureau, 0 fait · durée incomplète");
  await line.click();
  await expect(reply(page)).toContainText(/Images préparées pour le modèle\s: 4 · Jetons\s: 12\s345 · Coût\s: 0,0432\s\$/);
  await expect(reply(page)).not.toContainText("p50");
});

test("une étape perdue rend la liste incomplète, et un arrêt sans auteur connu n’est pas dit de la personne", async ({ page }) => {
  const measures = { ...TURN.measures, waitedMs: 0, gestures: 1, done: 1, questions: 0, missing: 2, stop: "closed" as const, stopCause: "quit" };
  const none = { ...measures, gestures: 0, done: 0, missing: 1, stop: null, stopCause: null, p50Ms: null, p95Ms: null };
  await withTurns(page, [{ ...TURN, measures, steps: [step("click", "done", 640)] }, { ...TURN, attemptId: "att_vide", measures: none, steps: [] }]);
  await desktopWindow(page);
  await page.goto("/");
  await expect(reply(page).locator(".ez-desktop-trace summary")).toHaveText([
    "1 geste sur le bureau, 1 fait · 1 min 14 s · contrôle du bureau arrêté pendant le tour · liste incomplète",
    "Gestes du bureau non gardés · 1 min 14 s · liste incomplète",
  ]);
});

test("à la révision suivante, la page donne la version qu’elle a, et un 304 garde la ligne", async ({ page }) => {
  await withTurns(page, [TURN]);
  const known: (string | undefined)[] = [];
  await page.route("**/api/desktop/trace*", async (route) => {
    const version = route.request().headers()["if-none-match"];
    known.push(version);
    if (version) return route.fulfill({ status: 304, headers: { etag: version } });
    return route.fulfill({ json: { ok: true, turns: [TURN] }, headers: { etag: '"v1"' } });
  });
  await desktopWindow(page);
  await page.goto("/");
  const line = reply(page).locator("summary", { hasText: "sur le bureau" });
  await expect(line).toHaveText(SUMMARY);
  const before = known.length;
  const composer = page.getByRole("textbox").last();
  await composer.fill("Merci");
  await composer.press("Enter");
  await expect.poll(() => known.length).toBeGreaterThan(before);
  expect(known.at(-1)).toBe('"v1"');
  await expect(line).toHaveText(SUMMARY);
});

test("un tour sans bureau ne montre rien de nouveau", async ({ page }) => {
  const { asked } = await withTurns(page, []);
  await desktopWindow(page);
  await page.goto("/");
  await expect(reply(page)).toBeVisible();
  await expect.poll(() => asked.length).toBeGreaterThan(0);
  await expect(page.locator(".ez-desktop-trace")).toHaveCount(0);
});

test("hors de l’application de bureau, la page ne lit pas la trace", async ({ page }) => {
  const { asked } = await withTurns(page, [TURN]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(reply(page)).toBeVisible();
  await page.waitForTimeout(300);
  await expect(page.locator(".ez-desktop-trace")).toHaveCount(0);
  expect(asked).toEqual([]);
});
