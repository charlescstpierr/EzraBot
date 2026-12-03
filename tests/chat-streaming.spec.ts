import { mkdirSync } from "node:fs";
import { expect, test, type APIRequestContext } from "@playwright/test";
import type { PcView } from "../server/src/tools-protocol";
import type { ReplyPartial } from "../server/src/live-protocol";

// The QA server on this port runs two fake App Server slots. A request that says « réponse lente » streams its reply in 16 pieces, one every 200 ms.
const BASE = "http://127.0.0.1:4398";
const EVIDENCE = "test-results/chat-streaming";
const HEADERS = { origin: BASE, "x-mino-csrf": "test-only-token" };

async function character(request: APIRequestContext, name: string) {
  const model = (
    (await (await request.get(`${BASE}/api/view`)).json()) as PcView
  ).bots[0];
  const response = await request.post(`${BASE}/api/commands`, {
    headers: HEADERS,
    data: {
      type: "bot.create",
      requestId: crypto.randomUUID(),
      name,
      title: "réponses en direct",
      shape: model?.shape,
      color: model?.color,
    },
  });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()).result.botId as string;
}

const send = (request: APIRequestContext, botId: string, text: string) =>
  request.post(`${BASE}/api/commands`, {
    headers: HEADERS,
    data: {
      type: "message.send",
      requestId: crypto.randomUUID(),
      botId,
      text,
      attachments: [],
    },
  });

type Recorded = {
  lengths: number[];
  events: (ReplyPartial & { at: number })[];
};

test("deux personnages écrivent en même temps, la bulle grandit avant la fin du tour, et la réponse reste après rechargement", async ({
  page,
  request,
}) => {
  mkdirSync(EVIDENCE, { recursive: true });
  await page.setViewportSize({ width: 1100, height: 900 });
  const stamp = Date.now().toString(36);
  const [first, second] = [`Flux ${stamp} A`, `Flux ${stamp} B`];
  const firstId = await character(request, first);
  const secondId = await character(request, second);

  await page.goto(BASE);
  await page
    .locator(".threads")
    .getByRole("button", { name: new RegExp(`^${first}`) })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
  await page.screenshot({ path: `${EVIDENCE}/1-avant.png` });

  await page.evaluate(() => {
    const recorded: Recorded = { lengths: [], events: [] };
    (window as unknown as { recorded: Recorded }).recorded = recorded;
    new EventSource("/api/stream").addEventListener("reply", (event) =>
      recorded.events.push({
        ...JSON.parse((event as MessageEvent<string>).data),
        at: performance.now(),
      }),
    );
    setInterval(() => {
      const bubble = document.querySelector(".ez-chat-live .markdown");
      const length = bubble?.textContent?.length ?? 0;
      if (bubble && length !== recorded.lengths.at(-1))
        recorded.lengths.push(length);
    }, 25);
  });

  const sent = await Promise.all([
    send(request, firstId, `réponse lente pour ${first}`),
    send(request, secondId, `réponse lente pour ${second}`),
  ]);
  for (const response of sent) expect(response.status()).toBe(200);

  const live = page.locator(".ez-chat-live");
  await expect(live).toBeVisible();
  await expect(live).toHaveAttribute("aria-busy", "true");
  await expect
    .poll(
      async () =>
        ((await live.locator(".markdown").textContent()) ?? "").length,
    )
    .toBeGreaterThan(40);
  await page.screenshot({ path: `${EVIDENCE}/2-pendant.png` });

  const saved = page
    .locator(".ez-chat-assistant:not(.ez-chat-live)")
    .filter({ hasText: "Phrase 8 écrite pas à pas." });
  await expect(saved).toBeVisible({ timeout: 15_000 });
  await expect(live).toHaveCount(0);
  await page.screenshot({ path: `${EVIDENCE}/3-apres.png` });

  const recorded = await page.evaluate(
    () => (window as unknown as { recorded: Recorded }).recorded,
  );
  const growing = recorded.lengths.filter(
    (length, i) => i === 0 || length > (recorded.lengths[i - 1] ?? 0),
  );
  expect(
    growing.length,
    JSON.stringify(recorded.lengths),
  ).toBeGreaterThanOrEqual(3);

  const span = (botId: string) => {
    const own = recorded.events.filter((event) => event.botId === botId);
    const progress = own.filter((event) => !event.final);
    expect(
      progress.length,
      `${botId} progressive events`,
    ).toBeGreaterThanOrEqual(3);
    expect(own.at(-1)?.final).toBe(true);
    return {
      start: progress[0]!.at,
      end: own.at(-1)!.at,
      reply: own.at(-1)!.reply,
    };
  };
  const a = span(firstId);
  const b = span(secondId);
  expect(
    Math.max(a.start, b.start),
    "both replies were written at the same time",
  ).toBeLessThan(Math.min(a.end, b.end));
  await expect(saved).toContainText(a.reply.slice(-30));

  await page.reload();
  await page
    .locator(".threads")
    .getByRole("button", { name: new RegExp(`^${first}`) })
    .click();
  await expect(
    page
      .locator(".ez-chat-assistant")
      .filter({ hasText: a.reply.slice(0, 40) }),
  ).toBeVisible();
  await page
    .locator(".threads")
    .getByRole("button", { name: new RegExp(`^${second}`) })
    .click();
  await expect(
    page
      .locator(".ez-chat-assistant")
      .filter({ hasText: b.reply.slice(0, 40) }),
  ).toBeVisible();
  await expect(page.locator(".ez-chat-live")).toHaveCount(0);
  await page.screenshot({ path: `${EVIDENCE}/4-apres-rechargement.png` });
});
