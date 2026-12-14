import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import type { PcView } from "../server/src/tools-protocol";

const BASE = "http://127.0.0.1:4399";
// Its fake App Server streams a request that says « réponse lente » in 16 pieces, one every 200 ms.
const SLOW = "http://127.0.0.1:4398";
const headers = (base: string) => ({
  origin: base,
  "x-mino-csrf": "test-only-token",
});

/** Counts the page's readings of `/api/view`. */
function viewReadings(page: Page) {
  const seen = { count: 0 };
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/view") seen.count++;
  });
  return seen;
}

async function command(
  request: APIRequestContext,
  base: string,
  data: Record<string, unknown>,
) {
  const response = await request.post(`${base}/api/commands`, {
    headers: headers(base),
    data: { requestId: crypto.randomUUID(), ...data },
  });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()).result as { botId: string; workId: string };
}

const view = async (request: APIRequestContext, base: string) =>
  (await (await request.get(`${base}/api/view`)).json()) as PcView;

/** The QA servers are shared and cap a space at 20 Bots: each test deletes the Bots it made. */
const created: { base: string; botId: string }[] = [];
test.afterEach(async ({ request }) => {
  for (const { base, botId } of created.splice(0)) {
    const bot = (await view(request, base)).bots.find((b) => b.id === botId);
    if (!bot) continue;
    await command(request, base, {
      type: "bot.delete",
      botId,
      confirmName: bot.name,
      expected: bot.deletion,
    });
  }
});

async function createBot(
  request: APIRequestContext,
  name: string,
  base = BASE,
) {
  const model = (await view(request, base)).bots[0];
  const { botId } = await command(request, base, {
    type: "bot.create",
    name,
    title: "relevé",
    shape: model?.shape,
    color: model?.color,
  });
  created.push({ base, botId });
  return botId;
}

const ready = (page: Page) =>
  expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
const botButton = (page: Page, name: string) =>
  page
    .locator(".threads")
    .getByRole("button", { name: new RegExp(`^${name}`) });

test("avec le flux direct, la page lit la vue une fois au démarrage, puis seulement quand le serveur annonce un changement", async ({
  page,
  request,
}) => {
  const readings = viewReadings(page);
  await page.goto("/");
  await ready(page);
  await page.waitForTimeout(1000);
  expect(readings.count, "one reading at start, none more for hello").toBe(1);
  // The 1.2 s poll read the view 5 times in 6 s. Only a change on the shared server may add one.
  await page.waitForTimeout(6000);
  expect(
    readings.count,
    "an idle page reads almost nothing",
  ).toBeLessThanOrEqual(2);

  const name = `Relevé ${Date.now().toString(36)}`;
  await createBot(request, name);
  await expect(botButton(page, name)).toBeVisible({ timeout: 3000 });
  expect(readings.count).toBeGreaterThan(1);
});

test("changer de Bot ne relit pas la vue : la réponse de la commande la montre, et son annonce est ignorée une fois", async ({
  page,
  request,
}) => {
  const stamp = Date.now().toString(36);
  const names = [`Écho A ${stamp}`, `Écho B ${stamp}`];
  const ids = [
    await createBot(request, names[0]!),
    await createBot(request, names[1]!),
  ];
  const readings = viewReadings(page);
  await page.goto("/");
  await ready(page);
  await page.waitForTimeout(1000);
  // Each press must change the active Bot, so that the server answers with a new revision.
  const start = ids.indexOf((await view(request, BASE)).activeBotId) === 0 ? 1 : 0;
  for (const i of [start, 1 - start, start]) {
    const before = readings.count;
    const answered = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === "/api/commands" &&
        r.request().postDataJSON().type === "bot.select",
    );
    await botButton(page, names[i]!).click();
    expect((await answered).ok()).toBe(true);
    await page.waitForTimeout(800);
    expect(readings.count - before, `vers ${names[i]}`).toBe(0);
  }
  // A change made elsewhere is still read.
  const other = `Écho C ${stamp}`;
  await createBot(request, other);
  await expect(botButton(page, other)).toBeVisible({ timeout: 3000 });
});

test("quand le flux direct se coupe, la page relit la vue toute seule et montre les changements", async ({
  page,
  request,
}) => {
  await page.route("**/api/stream", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
      body: `retry: 600000\n\nevent: hello\ndata: ${JSON.stringify({ rev: 0, partials: [] })}\n\n`,
    }),
  );
  const readings = viewReadings(page);
  await page.goto("/");
  await ready(page);
  const before = readings.count;
  await page.waitForTimeout(3000);
  expect(readings.count - before).toBeGreaterThanOrEqual(2);

  const name = `Repli ${Date.now().toString(36)}`;
  await createBot(request, name);
  await expect(botButton(page, name)).toBeVisible({ timeout: 3000 });
});

test("sans changement, la page relit la vue en 304 sans corps et la garde ; un changement ailleurs revient en 200", async ({
  page,
  request,
}) => {
  await page.route("**/api/stream", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
      body: `retry: 600000\n\nevent: hello\ndata: ${JSON.stringify({ rev: 0, partials: [] })}\n\n`,
    }),
  );
  const statuses: number[] = [];
  page.on("response", (response) => {
    if (new URL(response.url()).pathname === "/api/view")
      statuses.push(response.status());
  });
  await page.goto("/");
  await ready(page);
  const bots = await page.locator(".threads").getByRole("button").count();
  await expect.poll(() => statuses.filter((s) => s === 304).length).toBeGreaterThanOrEqual(2);
  expect(statuses[0]).toBe(200);
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await ready(page);
  expect(await page.locator(".threads").getByRole("button").count()).toBe(bots);

  const before = statuses.length;
  const name = `Étiquette ${Date.now().toString(36)}`;
  await createBot(request, name);
  await expect(botButton(page, name)).toBeVisible({ timeout: 3000 });
  expect(statuses.slice(before)).toContain(200);
});

/** `<time>` texts that differ from the browser's own format of their `dateTime`. */
const wrongTimes = (page: Page) =>
  page.evaluate(
    () =>
      [...document.querySelectorAll(".ez-chat-message time")].filter(
        (time) =>
          time.textContent !==
          new Date((time as HTMLTimeElement).dateTime).toLocaleTimeString(
            "fr-CA",
            { hour: "2-digit", minute: "2-digit" },
          ),
      ).length,
  );

test("pendant une réponse en direct, les messages enregistrés gardent leur heure et l’arrêt du Bot suit la vue", async ({
  page,
  request,
}) => {
  const name = `Direct ${Date.now().toString(36)}`;
  const botId = await createBot(request, name, SLOW);
  await command(request, SLOW, {
    type: "message.send",
    botId,
    text: "Bonjour",
    attachments: [],
  });
  await page.goto(SLOW);
  await botButton(page, name).click();
  await ready(page);
  const saved = page.locator(".ez-chat-assistant:not(.ez-chat-live)");
  await expect(saved).toHaveCount(1);

  const { workId } = await command(request, SLOW, {
    type: "message.send",
    botId,
    text: `réponse lente pour ${name}`,
    attachments: [],
  });
  const card = page.locator(`[data-work-id="${workId}"]`);
  const live = page.locator(".ez-chat-live");
  await expect(
    live.getByRole("button", { name: "Arrêter", exact: true }),
  ).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect
    .poll(
      async () =>
        ((await live.locator(".markdown").textContent()) ?? "").length,
    )
    .toBeGreaterThan(40);
  expect(await wrongTimes(page), "times while the reply is written").toBe(0);

  await expect(
    saved.filter({ hasText: "Phrase 8 écrite pas à pas." }),
  ).toHaveCount(1, { timeout: 15_000 });
  await expect(live).toHaveCount(0);
  await expect(card).toHaveCount(0);
  await expect(saved).toHaveCount(2);
  await expect(page.locator(".ez-chat-user")).toHaveCount(2);
  expect(await wrongTimes(page), "times after the reply is saved").toBe(0);
});

test("l'onglet Missions suit les missions créées ailleurs sans recharger /api/view", async ({
  page,
}) => {
  const title = `Mission externe ${Date.now().toString(36)}`;
  let externalCreated = false;
  let agentsPolls = 0;
  await page.route("**/api/agents/view", async (route) => {
    agentsPolls++;
    // The mock changes the view the server sends, so the page's tag must not get a 304 from the real server.
    const { "if-none-match": _known, ...headers } = route.request().headers();
    const response = await route.fetch({ headers });
    const body = (await response.json()) as {
      rev: number;
      missions: unknown[];
      projects: unknown[];
      queue: string[];
      engine: { state: string };
    };
    if (externalCreated) {
      body.rev += 1;
      body.missions = [
        {
          id: "msn-ext-176",
          projectId: "prj-ext-176",
          title,
          originMessageId: null,
          status: "running",
          goalRev: 1,
          attemptsUsed: 1,
          maxAttempts: 3,
          threadId: null,
          acceptedAttemptId: null,
          createdAt: "2026-12-01T10:00:00Z",
          updatedAt: "2026-12-01T10:00:01Z",
          mode: "solo",
          parentId: null,
          lead: null,
          waiting: null,
          tree: { used: 1, max: 8 },
        },
        ...body.missions,
      ];
      body.projects = [
        {
          id: "prj-ext-176",
          name: "Projet externe",
          path: "/tmp/prj-ext-176",
          git: false,
          checkCommand: null,
          archived: false,
          createdAt: "2026-12-01T10:00:00Z",
          leadBotId: null,
        },
        ...body.projects,
      ];
    }
    await route.fulfill({ response, json: body });
  });

  await page.goto("/");
  await ready(page);
  await page.waitForTimeout(1000);
  const readings = viewReadings(page);
  const pollsBeforeMissions = agentsPolls;
  await page.getByRole("button", { name: /^Missions/ }).click();
  externalCreated = true;

  await expect(page.getByText(title)).toBeVisible({ timeout: 4000 });
  expect(agentsPolls).toBeGreaterThan(pollsBeforeMissions);
  expect(readings.count, "opening Missions does not poll /api/view").toBe(0);
});

test("un message ordinaire garde sa bulle pendant la rédaction, l’arrêt et la relance", async ({
  page,
  request,
}) => {
  const name = `Bulle ${Date.now().toString(36)}`;
  await createBot(request, name, SLOW);
  await page.goto(SLOW);
  await botButton(page, name).click();
  await ready(page);
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  const live = page.locator(".ez-chat-live");
  const asked = page.locator(".ez-chat-user");
  const stop = live.getByRole("button", { name: "Arrêter", exact: true });
  const saved = page
    .locator(".ez-chat-assistant:not(.ez-chat-live)")
    .filter({ hasText: "Phrase 8 écrite pas à pas." });

  await box.fill(`Bonjour, réponse lente pour ${name}`);
  await box.press("Enter");
  await expect(live).toHaveCount(1);
  const cardsWhileWaiting = await asked.locator(".ez-doc-card").count();
  await expect(live.locator(".markdown")).toContainText("Phrase 1");
  const cardsWhileWriting = await asked.locator(".ez-doc-card").count();
  const canStop = await stop.isVisible();
  await expect(saved).toHaveCount(1, { timeout: 15_000 });
  expect(cardsWhileWaiting).toBe(0);
  expect(cardsWhileWriting).toBe(0);
  expect(canStop).toBe(true);
  await expect(live).toHaveCount(0);
  await expect(asked.locator(".ez-doc-card")).toHaveCount(0);

  await box.fill(`Encore, réponse lente pour ${name}`);
  await box.press("Enter");
  await stop.click();
  await expect(live).toHaveCount(0);
  const stopped = asked.last().locator(".ez-doc-card");
  await expect(stopped.locator(".ez-doc-status")).toHaveText("Annulé");
  await stopped.getByRole("button", { name: "Relancer" }).click();
  await expect(stop).toBeVisible();
  expect(await asked.locator(".ez-doc-card").count()).toBe(0);
  await expect(saved).toHaveCount(2, { timeout: 15_000 });
  await expect(live).toHaveCount(0);
  await expect(asked.locator(".ez-doc-card")).toHaveCount(0);
});
