import { expect, test } from "@playwright/test";

// The real app on the QA server: `src/main.tsx` mounts the panel, `http.ts` mounts `/api/browser-sessions*`, and the
// registry runs a synthetic session « poste-qa » over a driver with no container. No request is answered by the test.
test("« Poste isolé » opens the panel in the app and drives the mounted session routes", async ({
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
  await page.getByRole("button", { name: "Poste isolé", exact: true }).click();

  const panel = page.getByRole("region", { name: "Poste isolé" });
  await expect(panel).toBeVisible();
  await expect(page.locator("header strong")).toHaveText("Poste isolé");
  await expect(
    page.getByRole("button", { name: "Poste isolé", exact: true }),
  ).toHaveClass(/selected/);
  const session = panel
    .getByRole("list", { name: "Sessions actives" })
    .getByRole("button", { name: /poste-qa/ });
  await expect(session).toContainText("https://example.com/");

  await session.click();
  const screen = panel.getByRole("img", {
    name: /Écran de la session poste-qa, trame \d+/,
  });
  await expect(screen).toBeVisible();
  expect(
    await screen.evaluate((img: HTMLImageElement) => img.naturalWidth),
  ).toBe(640);
  await expect(panel.getByRole("note")).toContainText(
    "Mode observation uniquement",
  );
  const shot = process.env.BSS_SCREENSHOT;
  if (shot) await page.screenshot({ path: shot });

  const firstAlt = await screen.getAttribute("alt");
  await panel.getByRole("button", { name: "Prendre la main" }).click();
  await expect(panel.getByRole("note")).toContainText("Contrôle humain");
  await screen.click();
  await expect(screen).not.toHaveAttribute("alt", firstAlt ?? "");
  // The panel forgets the lease before `release` leaves, so the note changes first: wait for the reply itself.
  const released = page.waitForResponse((response) =>
    response.url().endsWith("/api/browser-sessions/poste-qa/release"),
  );
  await panel.getByRole("button", { name: "Rendre la main" }).click();
  expect((await released).status()).toBe(200);
  await expect(panel.getByRole("note")).toContainText(
    "Mode observation uniquement",
  );

  expect(calls).toEqual(
    expect.arrayContaining([
      "GET /api/browser-sessions 200",
      "GET /api/browser-sessions/poste-qa/stream 200",
      "POST /api/browser-sessions/poste-qa/takeover 200",
      "POST /api/browser-sessions/poste-qa/input 200",
      "POST /api/browser-sessions/poste-qa/release 200",
    ]),
  );
  expect(calls.filter((call) => !/ 200$/.test(call))).toEqual([]);
  expect(errors).toEqual([]);
});
