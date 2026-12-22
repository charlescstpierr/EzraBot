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

test("deux Bots écrivent en même temps, la bulle grandit avant la fin du tour, et la réponse reste après rechargement", async ({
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

  await expect
    .poll(
      () =>
        page.evaluate((ids) => {
          const { events } = (window as unknown as { recorded: Recorded })
            .recorded;
          return ids.filter((id) =>
            events.some((event) => event.botId === id && event.final),
          );
        }, [firstId, secondId]),
      { message: "fin des deux réponses" },
    )
    .toEqual([firstId, secondId]);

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

const FAST_REPLY = "Bonjour depuis le faux moteur.";

/** Serves `/api/stream` with only a hello, and never reconnects: the page lives on polling from then on. */
const cutStream = (partials: ReplyPartial[]) => ({
  status: 200,
  headers: { "content-type": "text/event-stream; charset=utf-8" },
  body: `retry: 600000\n\nevent: hello\ndata: ${JSON.stringify({ rev: 0, partials })}\n\n`,
});

async function workOf(request: APIRequestContext, workId: string) {
  const view = (await (await request.get(`${BASE}/api/view`)).json()) as PcView;
  return view.works.find((work) => work.id === workId);
}

async function openThread(page: import("@playwright/test").Page, name: string) {
  await page
    .locator(".threads")
    .getByRole("button", { name: new RegExp(`^${name}`) })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeEnabled();
}

test("une réponse terminée n’apparaît qu’une fois, même quand le flux rejoue une bulle périmée de ce travail", async ({
  page,
  request,
}) => {
  mkdirSync(EVIDENCE, { recursive: true });
  const name = `Rapide ${Date.now().toString(36)}`;
  const botId = await character(request, name);
  await page.goto(BASE);
  await openThread(page, name);
  await page.evaluate((text) => {
    const seen = { most: 0 };
    (window as unknown as { seen: typeof seen }).seen = seen;
    const count = () =>
      [...document.querySelectorAll("main .ez-chat-assistant")].filter((node) =>
        node.textContent?.includes(text),
      ).length;
    new MutationObserver(() => {
      seen.most = Math.max(seen.most, count());
    }).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  }, FAST_REPLY);
  const bubbles = page
    .getByRole("main")
    .locator(".ez-chat-assistant")
    .filter({ hasText: FAST_REPLY });
  let workId = "";
  for (const round of [1, 2, 3]) {
    const sent = await send(request, botId, `Bonjour ${round}`);
    expect(sent.status()).toBe(200);
    workId = (await sent.json()).result.workId as string;
    await expect(bubbles).toHaveCount(round);
    await expect(page.locator(".ez-chat-live")).toHaveCount(0);
    await page.waitForTimeout(1500);
    expect(
      await page.evaluate(
        () => (window as unknown as { seen: { most: number } }).seen.most,
      ),
      `round ${round}: the live bubble and the saved reply never show together`,
    ).toBe(round);
  }

  const attempt = (await workOf(request, workId))?.attempt;
  expect(attempt?.state).toBe("succeeded");
  const stale: ReplyPartial = {
    attemptId: "rejoue",
    workId,
    n: attempt?.n ?? 1,
    botId,
    threadBotId: botId,
    seq: 3,
    reply: FAST_REPLY,
    final: false,
  };
  await page.route("**/api/stream", (route) =>
    route.fulfill(cutStream([stale, { ...stale, seq: 4, final: true }])),
  );
  await page.reload();
  await openThread(page, name);
  await expect(bubbles).toHaveCount(3);
  await page.waitForTimeout(1500);
  await expect(page.locator(".ez-chat-live")).toHaveCount(0);
  await expect(bubbles).toHaveCount(3);
  await page.screenshot({ path: `${EVIDENCE}/5-sans-doublon.png` });
});

test("si le flux se coupe avant la fin, la bulle « écrit… » part dès que la réponse enregistrée arrive par le relevé", async ({
  page,
  request,
}) => {
  mkdirSync(EVIDENCE, { recursive: true });
  const name = `Coupure ${Date.now().toString(36)}`;
  const botId = await character(request, name);
  const selected = await request.post(`${BASE}/api/commands`, {
    headers: HEADERS,
    data: { type: "bot.select", requestId: crypto.randomUUID(), botId },
  });
  expect(selected.status()).toBe(200);
  const sent = await send(request, botId, `réponse lente pour ${name}`);
  expect(sent.status()).toBe(200);
  const {
    result: { workId },
    view: writing,
  } = (await sent.json()) as { result: { workId: string }; view: PcView };
  expect(writing.activeBotId).toBe(botId);
  expect(writing.works.find((work) => work.id === workId)?.attempt?.state).toBe(
    "running",
  );
  let bubbleSeen = false;
  await page.route("**/api/view", (route) =>
    bubbleSeen ? route.continue() : route.fulfill({ json: writing }),
  );
  await page.route("**/api/stream", (route) =>
    route.fulfill(
      cutStream([
        {
          attemptId: "coupe",
          workId,
          n: 1,
          botId,
          threadBotId: botId,
          seq: 0,
          reply: "Début écrit avant la coupure.",
          final: false,
        },
      ]),
    ),
  );
  await page.goto(BASE);
  await openThread(page, name);
  const live = page.locator(".ez-chat-live");
  await expect(live).toContainText("écrit…");
  await expect(live).toContainText("Début écrit avant la coupure.");
  await page.screenshot({ path: `${EVIDENCE}/6-coupure-pendant.png` });
  bubbleSeen = true;

  const saved = page
    .locator(".ez-chat-assistant:not(.ez-chat-live)")
    .filter({ hasText: "Phrase 8 écrite pas à pas." });
  await expect(saved).toBeVisible({ timeout: 15_000 });
  expect(await live.count(), "the bubble leaves with the saved reply").toBe(0);
  await expect(page.getByText("écrit…")).toHaveCount(0);
  await expect(saved).toHaveCount(1);
  await expect(saved).toContainText(
    `réponse lente pour ${name} ». ${Array.from({ length: 8 }, (_, i) => `Phrase ${i + 1} écrite pas à pas.`).join(" ")}`,
  );
  await page.screenshot({ path: `${EVIDENCE}/7-coupure-apres.png` });
});
