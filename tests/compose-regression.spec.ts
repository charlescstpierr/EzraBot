import { test, expect } from "@playwright/test";

test("un envoi accepté acquitte aussi les espaces du brouillon soumis", async ({
  page,
}) => {
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  await input.fill("  Bonjour avec des espaces  ");
  const response = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/commands") &&
      r.request().postDataJSON().type === "message.say",
  );
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  expect((await response).ok()).toBeTruthy();
  await expect(input).toHaveValue("");
});

test("un nom dans du code ne crée pas une invitation", async ({ page }) => {
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  await input.fill("Explique ce code :\n```ts\n@Nova\n```");
  const request = page.waitForRequest(
    (r) =>
      r.url().endsWith("/api/commands") &&
      r.postDataJSON().type === "message.say",
  );
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  const submitted = (await request).postDataJSON();
  expect(submitted.mentions ?? []).toEqual([]);
});

test("la zone d’écriture grandit avec le texte, plafonne, puis reprend sa taille", async ({
  page,
}) => {
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  const height = () => input.evaluate((el) => el.getBoundingClientRect().height);
  await input.click();
  await page.keyboard.type("Une ligne");
  const one = await height();
  for (const line of ["deux", "trois", "quatre"]) {
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type(line);
  }
  const four = await height();
  expect(four).toBeGreaterThan(one);
  // A long line typed at the end wraps: the box follows it up to its ceiling.
  await page.keyboard.type(" mot".repeat(200));
  await expect.poll(height).toBe(160);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Court");
  await expect.poll(height).toBe(one);
});
