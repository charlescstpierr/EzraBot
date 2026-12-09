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
