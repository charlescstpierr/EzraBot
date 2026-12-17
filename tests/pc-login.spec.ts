import { test, expect } from "@playwright/test";
import { loginLink } from "./fixtures/pc-login";

test.use({ storageState: { cookies: [], origins: [] }, video: "off", trace: "off" });

test("Le lien du terminal ouvre le chat sans laisser le secret dans l’adresse", async ({ page }) => {
  const link = loginLink(4399);
  if (!link) throw new Error("Le serveur de test n’a pas fourni de lien.");
  await page.goto(link);
  await page.waitForURL(url => url.pathname === "/" && !url.hash);
  expect(await page.evaluate(() => document.cookie.includes("mino_session_"))).toBe(false);
  expect((await page.request.get("/api/view")).status()).toBe(200);
});

test("La connexion depuis Appareils revient à la page demandée", async ({ page }) => {
  const link = loginLink(4399);
  if (!link) throw new Error("Le serveur de test n’a pas fourni de lien.");
  expect((await page.goto("/devices"))?.status()).toBe(401);
  const input = page.getByLabel("Lien de connexion");
  await input.fill("lien périmé");
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page.getByRole("status")).toContainText("dernier lien");
  await expect(input).toHaveValue("");
  await input.fill(link);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(input).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe("/devices");
  expect((await page.request.get("/api/view")).status()).toBe(200);
});
