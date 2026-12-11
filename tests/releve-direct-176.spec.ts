import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import type { PcView } from "../server/src/tools-protocol";

const BASE = "http://127.0.0.1:4399";
const HEADERS = { origin: BASE, "x-mino-csrf": "test-only-token" };

/** Counts the page's readings of `/api/view`. */
function viewReadings(page: Page) {
  const seen = { count: 0 };
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/view") seen.count++;
  });
  return seen;
}

async function createBot(request: APIRequestContext, name: string) {
  const model = (
    (await (await request.get(`${BASE}/api/view`)).json()) as PcView
  ).bots[0];
  const response = await request.post(`${BASE}/api/commands`, {
    headers: HEADERS,
    data: {
      type: "bot.create",
      requestId: crypto.randomUUID(),
      name,
      title: "relevé",
      shape: model?.shape,
      color: model?.color,
    },
  });
  expect(response.status(), await response.text()).toBe(200);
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
  await page.waitForTimeout(4000);
  expect(readings.count, "an idle page reads nothing").toBe(1);

  const name = `Relevé ${Date.now().toString(36)}`;
  await createBot(request, name);
  await expect(botButton(page, name)).toBeVisible({ timeout: 3000 });
  expect(readings.count).toBeGreaterThan(1);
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
