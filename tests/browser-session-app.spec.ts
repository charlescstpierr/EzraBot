import { expect, test } from "@playwright/test";

// The real app on the QA server: `src/main.tsx` mounts the panel, `http.ts` mounts `/api/browser-sessions*`, and the
// registry runs over a driver with no container: « poste-qa » is there at start, the test opens a second one from the form.
// No request is answered by the test.
test("the Bots’ browser opens a session from its form, styles the panel, and drives the mounted session routes", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const calls: string[] = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith("/api/browser-sessions"))
      calls.push(
        `${response.request().method()} ${url.pathname} ${response.status()}`,
      );
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  // In the conversation, a card shows the open session and leads to the full view.
  const card = page.locator(".ez-bss-card");
  await expect(card).toContainText("https://example.com/");
  await card.getByRole("button", { name: "Regarder" }).click();

  const panel = page.locator("section.ez-bss");
  await expect(panel).toBeVisible();
  await expect(page.locator("header strong")).toHaveText("Navigateur des Bots");
  await expect(card).toHaveCount(0);
  // « Regarder » opens that very session.
  await expect(
    panel.getByRole("button", { name: /poste-qa/ }),
  ).toHaveAttribute("aria-pressed", "true");
  // The same page opens from the preferences.
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await page.getByRole("button", { name: "Navigateur des Bots" }).click();
  await expect(panel).toBeVisible();
  await expect(
    panel
      .getByRole("list", { name: "Sessions actives" })
      .getByRole("button", { name: /poste-qa/ }),
  ).toContainText("https://example.com/");

  // The page itself gets the app's page padding, and the takeover button is a real filled button.
  const padding = await panel.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.paddingTop, style.paddingLeft].map(parseFloat);
  });
  expect(padding.every((value) => value > 0)).toBe(true);

  const form = panel.getByRole("form", { name: "Ouvrir une session" });
  await form
    .getByRole("textbox", { name: "Adresse publique à ouvrir" })
    .fill("https://example.org/ouvert");
  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/browser-sessions" &&
      response.request().method() === "POST",
  );
  await form.getByRole("button", { name: "Ouvrir une session" }).click();
  const reply = await (await created).json();
  expect(reply.session.id).toMatch(/^pc-[0-9a-f]{8}$/);
  const id: string = reply.session.id;
  const session = panel
    .getByRole("list", { name: "Sessions actives" })
    .getByRole("button", { name: new RegExp(id) });
  await expect(session).toHaveAttribute("aria-pressed", "true");
  await expect(session).toContainText("https://example.org/ouvert");

  const screen = panel.getByRole("img", {
    name: new RegExp(`Écran de la session ${id}, trame \\d+`),
  });
  await expect(screen).toBeVisible();
  expect(
    await screen.evaluate((img: HTMLImageElement) => img.naturalWidth),
  ).toBe(640);
  await expect(panel.getByRole("note")).toContainText(
    "Mode observation uniquement",
  );
  const take = panel.getByRole("button", { name: "Prendre la main" });
  const look = await take.evaluate((element) => {
    const style = getComputedStyle(element);
    const icon = element.querySelector("svg")!.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return {
      background: style.backgroundColor,
      display: style.display,
      padding: parseFloat(style.paddingLeft),
      iconCentered:
        Math.abs(icon.top + icon.height / 2 - (box.top + box.height / 2)) <= 1,
    };
  });
  expect(look.background).not.toBe("rgba(0, 0, 0, 0)");
  // A flex item is blockified: `inline-flex` from `.black` computes to `flex` inside the action bar.
  expect(look.display).toBe("flex");
  expect(look.padding).toBeGreaterThan(0);
  expect(look.iconCentered).toBe(true);
  const shot = process.env.BSS_SCREENSHOT;
  if (shot) {
    await take.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shot });
  }

  const firstAlt = await screen.getAttribute("alt");
  await take.click();
  await expect(panel.getByRole("note")).toContainText("Contrôle humain");
  await screen.click();
  await expect(screen).not.toHaveAttribute("alt", firstAlt ?? "");
  // The panel forgets the lease before `release` leaves, so the note changes first: wait for the reply itself.
  const released = page.waitForResponse((response) =>
    response.url().endsWith(`/api/browser-sessions/${id}/release`),
  );
  const giveBack = panel.getByRole("button", { name: "Rendre la main" });
  expect(
    await giveBack.evaluate(
      (element) => getComputedStyle(element).borderTopWidth,
    ),
  ).not.toBe("0px");
  await giveBack.click();
  expect((await released).status()).toBe(200);
  await expect(panel.getByRole("note")).toContainText(
    "Mode observation uniquement",
  );

  expect(calls).toEqual(
    expect.arrayContaining([
      "GET /api/browser-sessions 200",
      "POST /api/browser-sessions 201",
      `GET /api/browser-sessions/${id}/stream 200`,
      `POST /api/browser-sessions/${id}/takeover 200`,
      `POST /api/browser-sessions/${id}/input 200`,
      `POST /api/browser-sessions/${id}/release 200`,
    ]),
  );
  expect(calls.filter((call) => !/ 20[01]$/.test(call))).toEqual([]);
  expect(errors).toEqual([]);
});

test("on a phone, the session a task of this conversation opened shows its real frame inside the transcript, zooms in place, and only observes", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const sent: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/browser-sessions"))
      sent.push(`${request.method()} ${url.pathname}${url.search}`);
  });
  const title = "Vérification de l’étiquette d’impact";
  const at = new Date().toISOString();
  await page.route("**/api/view*", async (route) => {
    const view = await (await route.fetch()).json();
    view.messages.push({
      id: "m_apercu", botId: "mino", threadBotId: "mino", role: "user", text: "Vérifie si l’étiquette « Impact · 10/10 » existe sur GitHub.",
      workId: "w_apercu", mentions: [], attachments: [], createdAt: at, stamp: null, taskStep: null, trigger: null, handoff: null,
      visualsAllowed: false,
    });
    view.works.push({
      id: "w_apercu", botId: "mino", threadBotId: "mino", threadId: "mino", requestMessageId: "m_apercu", taskId: null, state: "done", title,
      next: { kind: "none", reason: "Terminé." }, lastFact: { kind: "none" }, createdAt: at, updatedAt: at, attempt: null, attempts: 0,
      versions: [], proposals: [],
    });
    await route.fulfill({ json: view });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("http://127.0.0.1:4398/");

  const card = page.locator(".ez-chat-scroll article.ez-bss-preview");
  await expect(card).toHaveAccessibleName(`Navigateur de Mino : ${title}`);
  await expect(page.locator(".ez-chat-compose-area .ez-bss-preview, .ez-chat-compose-area .ez-bss-card")).toHaveCount(0);
  const screen = card.getByRole("img", { name: /^Écran de la session fil-qa, trame \d+$/ });
  await expect(screen).toBeVisible();
  expect(await screen.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(640);
  await expect(card.locator("small")).toHaveText("Navigateur de Mino · En direct");
  await expect(page.locator(".ez-bss-preview-activity")).toHaveText("Sur example.org");
  // In the transcript, after the request it answers: it scrolls with the messages.
  const after = await page.locator('[data-message-id="m_apercu"]').evaluate(
    (message) => !!(message.compareDocumentPosition(document.querySelector("article.ez-bss-preview")!) & Node.DOCUMENT_POSITION_FOLLOWING),
  );
  expect(after).toBe(true);
  expect(await page.locator(".ez-bss-card-url").allTextContents()).not.toContain("https://example.org/");
  await expect(card).toBeInViewport();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  await screen.click();
  await expect(card.getByRole("button", { name: "Réduire l’aperçu" })).toHaveAttribute("aria-pressed", "true");
  await expect(card).toBeInViewport();
  await screen.click();
  await expect(card.getByRole("button", { name: "Agrandir l’aperçu" })).toHaveAttribute("aria-pressed", "false");

  await card.getByRole("button", { name: "Regarder" }).click();
  await expect(page.locator("section.ez-bss")).toBeVisible();
  expect(sent.filter((line) => line.includes("/stream"))[0]).toBe("GET /api/browser-sessions/fil-qa/stream?preview=1");
  expect(sent.filter((line) => !line.startsWith("GET "))).toEqual([]);
  expect(errors).toEqual([]);
  // A list read still in flight when the test ends is dropped, not failed.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("in the conversation, a session closed or opened from the PC changes the card at once, without waiting for the next read", async ({
  page,
}) => {
  const read = () =>
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/browser-sessions" &&
        response.request().method() === "GET",
    );
  const first = read();
  await page.goto("/");
  await first;
  const HEADERS = { origin: new URL(page.url()).origin, "x-mino-csrf": "test-only-token" };
  const listed = await (await page.request.get("/api/browser-sessions", { headers: HEADERS })).json();
  const card = page.locator(".ez-bss-card");
  await expect(card).toContainText("https://example.com/");
  try {
    for (const item of listed.sessions as { id: string }[]) {
      const closed = await page.request.delete(`/api/browser-sessions/${item.id}`, { headers: HEADERS });
      expect(closed.status()).toBe(200);
    }
    await expect(card).toHaveCount(0, { timeout: 1000 });
  } finally {
    const opened = await page.request.post("/api/browser-sessions", {
      headers: HEADERS,
      data: { url: "https://example.com/", sessionId: "poste-qa" },
    });
    expect(opened.status()).toBe(201);
  }
  await expect(card).toContainText("https://example.com/", { timeout: 1000 });
});

test("reconnecting the PC live stream refreshes the conversation card without waiting for the 5 s fallback", async ({
  page,
}) => {
  let dropped = false;
  await page.route("**/api/stream", async (route) => {
    if (!dropped) {
      dropped = true;
      await route.abort();
      return;
    }
    await route.continue();
  });
  const first = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/browser-sessions" &&
      response.request().method() === "GET",
  );
  await page.goto("/");
  await first;
  const HEADERS = { origin: new URL(page.url()).origin, "x-mino-csrf": "test-only-token" };
  const card = page.locator(".ez-bss-card");
  try {
    await page.request.delete("/api/browser-sessions/poste-qa", { headers: HEADERS });
    const created = await page.request.post("/api/browser-sessions", {
      headers: HEADERS,
      data: { url: "https://example.org/reprise", sessionId: "reprise-qa" },
    });
    expect(created.status()).toBe(201);
    await expect(card).toContainText("https://example.org/reprise", { timeout: 3500 });
  } finally {
    await page.request.delete("/api/browser-sessions/reprise-qa", { headers: HEADERS });
    await page.request.post("/api/browser-sessions", {
      headers: HEADERS,
      data: { url: "https://example.com/", sessionId: "poste-qa" },
    });
    await page.unroute("**/api/stream");
  }
});

test("in the real app, a stale 503 during load never drops a live signal that turns the browser on", async ({
  page,
}) => {
  let holdFirst = true;
  let release503 = () => {};
  const stale503Held = new Promise<void>((resolve) => {
    release503 = resolve;
  });
  let sawFirst = () => {};
  const firstStarted = new Promise<void>((resolve) => {
    sawFirst = resolve;
  });
  await page.route("**/api/browser-sessions", async (route) => {
    if (route.request().method() === "GET" && holdFirst) {
      holdFirst = false;
      sawFirst();
      await stale503Held;
      await route.fulfill({
        status: 503,
        json: { ok: false, code: "failed", error: "Le navigateur des Bots n’est pas configuré." },
      });
      return;
    }
    await route.continue();
  });
  const HEADERS = { origin: "http://127.0.0.1:4399", "x-mino-csrf": "test-only-token" };
  try {
    await page.goto("/");
    await firstStarted;
    const created = await page.request.post("/api/browser-sessions", {
      headers: { ...HEADERS, origin: new URL(page.url()).origin },
      data: { url: "https://example.org/hot-enable", sessionId: "hot-qa" },
    });
    expect(created.status()).toBe(201);
    await page.waitForTimeout(100);
    release503();
    await expect(page.locator(".ez-bss-card")).toContainText("https://example.com/", { timeout: 2000 });
  } finally {
    await page.request.delete("/api/browser-sessions/hot-qa", {
      headers: { ...HEADERS, origin: new URL(page.url()).origin },
    });
    await page.unroute("**/api/browser-sessions");
  }
});
