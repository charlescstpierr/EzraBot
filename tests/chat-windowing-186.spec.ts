import { test, expect, type Page } from "@playwright/test";
import type { AppView, MessageView } from "../server/src/protocol";

const TOTAL = 80;
const NEEDLE = "aiguille dans une botte de foin";

/** A thread of {@link TOTAL} messages in the active bot. Message 20 alone holds {@link NEEDLE}. */
async function longThread(page: Page, view: AppView) {
  const botId = view.activeBotId ?? view.bots[0]!.id;
  view.messages = Array.from({ length: TOTAL }, (_, i): MessageView => ({
    id: `win-${i}`,
    threadBotId: botId,
    botId,
    text: i === 20 ? `Message ${i} : ${NEEDLE}.` : `Message ${i} du long fil.`,
    role: "user",
    mentions: [],
    workId: "",
    attachments: [],
    createdAt: new Date(Date.UTC(2025, 0, 1, 0, i)).toISOString(),
    stamp: null,
    taskStep: null,
    trigger: null,
    handoff: null,
    visualsAllowed: false,
  }));
  await page.route("**/api/view", (route) => route.fulfill({ json: view }));
  await page.goto("/");
}

const rows = (page: Page) => page.locator(".ez-chat-scroll [data-message-id]");
const scrollBox = (page: Page) => page.locator(".ez-chat-scroll");

test("un long fil ne monte que ses 18 derniers messages, s’ouvre en bas, et afficher les précédents garde la place de lecture", async ({
  page,
  request,
}) => {
  await longThread(page, await (await request.get("/api/view")).json());
  await expect(rows(page)).toHaveCount(18);
  await expect(rows(page).first()).toHaveAttribute("data-message-id", "win-62");
  await expect(page.locator('[data-message-id="win-79"]')).toBeInViewport();
  await expect(
    page.getByRole("button", { name: "↓ Derniers messages" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: "Afficher les 50 messages précédents (62 masqués)",
    }),
  ).toBeVisible();
  await scrollBox(page).evaluate((el) => (el.scrollTop = 0));
  const anchor = page.locator('[data-message-id="win-62"]');
  const offset = () =>
    anchor.evaluate(
      (el) =>
        el.getBoundingClientRect().top -
        el.closest(".ez-chat-scroll")!.getBoundingClientRect().top,
    );
  await expect.poll(offset).toBeGreaterThan(0);
  const before = await offset();
  await page
    .getByRole("button", { name: /^Afficher les 50 messages précédents/ })
    .click();
  await expect(rows(page)).toHaveCount(68);
  await expect(rows(page).first()).toHaveAttribute("data-message-id", "win-12");
  expect(Math.abs((await offset()) - before)).toBeLessThan(2);
  await expect(anchor).toBeInViewport();
  await page
    .getByRole("button", {
      name: "Afficher les 12 messages précédents (12 masqués)",
    })
    .click();
  await expect(rows(page)).toHaveCount(TOTAL);
  await expect(rows(page).first()).toHaveAttribute("data-message-id", "win-0");
  await expect(
    page.getByRole("button", { name: /^Afficher les? .*précédents?/ }),
  ).toHaveCount(0);
});

test("la recherche atteint un ancien message masqué et le cible", async ({
  page,
  request,
}) => {
  await longThread(page, await (await request.get("/api/view")).json());
  await expect(rows(page)).toHaveCount(18);
  await expect(page.locator('[data-message-id="win-20"]')).toHaveCount(0);
  await page
    .locator("main > header")
    .getByRole("button", { name: "Rechercher" })
    .click();
  await page
    .getByRole("textbox", { name: "Rechercher", exact: true })
    .fill("aiguille botte");
  await page
    .locator(".ez-search-results")
    .getByRole("button", { name: /aiguille/ })
    .click();
  const target = page.locator('[data-message-id="win-20"]');
  await expect(target).toHaveClass(/ez-chat-focused/);
  await expect(target).toBeInViewport();
  // Five messages before it stay for context; the oldest ones are still hidden.
  await expect(rows(page).first()).toHaveAttribute("data-message-id", "win-15");
  await expect(
    page.getByRole("button", {
      name: "Afficher les 15 messages précédents (15 masqués)",
    }),
  ).toBeAttached();
});

test("changer la taille du texte garde le bas du fil ou le message en cours de lecture", async ({
  page,
  request,
}) => {
  await longThread(page, await (await request.get("/api/view")).json());
  const gap = () =>
    scrollBox(page).evaluate(
      (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
    );
  const toggle = async () => {
    await page
      .locator(".sidebar")
      .getByRole("button", { name: /^Préférences/ })
      .click();
    await page.getByRole("switch", { name: "Agrandir le texte" }).click();
    await page.keyboard.press("Escape");
  };
  await expect(rows(page)).toHaveCount(18);
  await expect.poll(gap).toBeLessThan(2);
  await toggle();
  await expect(rows(page).last().locator(".markdown")).toHaveCSS(
    "font-size",
    "18px",
  );
  await expect.poll(gap).toBeLessThan(2);

  const earlier = rows(page).nth(3);
  await earlier.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(
    page.getByRole("button", { name: "↓ Derniers messages" }),
  ).toBeVisible();
  await toggle();
  await expect(earlier.locator(".markdown")).toHaveCSS("font-size", "15px");
  await expect(earlier).toBeInViewport();
});

test("le bouton « Derniers messages » flotte : il apparaît et disparaît sans changer la hauteur du fil", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await longThread(page, await (await request.get("/api/view")).json());
  const latest = page.getByRole("button", { name: "↓ Derniers messages" });
  await expect(page.locator('[data-message-id="win-79"]')).toBeInViewport();
  await expect(latest).toHaveCount(0);
  const height = () => scrollBox(page).evaluate((el) => el.clientHeight);
  const atBottom = await height();
  const box0 = (await scrollBox(page).boundingBox())!;
  await page.mouse.move(box0.x + box0.width / 2, box0.y + box0.height / 2);
  await expect(async () => {
    await page.mouse.wheel(0, -400);
    await expect(latest).toBeVisible({ timeout: 500 });
  }).toPass();
  expect(await height()).toBe(atBottom);
  const box = (await latest.boundingBox())!;
  // Inside the thread: it never covers the composer nor the desktop mode line above it.
  const stage = (await page.locator(".ez-chat-stage").boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(stage.y + stage.height);
  await latest.click();
  await expect(latest).toHaveCount(0);
  expect(await height()).toBe(atBottom);
});

test("téléphone à l’horizontale : le fil court garde ses lignes sans la mascotte, et l’état du Bot reste annoncé", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 568, height: 320 });
  await longThread(page, await (await request.get("/api/view")).json());
  const bot = page.locator(".ez-chat-head-bot");
  const padding = () =>
    scrollBox(page).evaluate((el) => getComputedStyle(el).paddingTop);
  await expect(bot).toBeHidden();
  await expect.poll(padding).toBe("12px");
  await expect(
    page.locator(".ez-chat-head").getByRole("status"),
  ).toBeAttached();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(bot).toBeVisible();
  await expect.poll(padding).toBe("128px");
});
