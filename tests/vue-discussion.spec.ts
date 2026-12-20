import { test, expect, type Page } from "@playwright/test";
import { png } from "../server/test/fixtures/documents";

const input = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true });
const plus = (page: Page) => page.getByRole("button", { name: "Ajouter" });
const options = (page: Page) =>
  page.getByRole("button", { name: "Options de la conversation" });

/** WCAG relative luminance contrast between two `rgb(...)` colors. */
function contrast(a: string, b: string) {
  const lum = (c: string) => {
    const [r, g, bl] = (c.match(/[\d.]+/g) ?? []).slice(0, 3).map((v) => {
      const s = Number(v) / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test("« + » ouvre la page Pièces jointes ; Échap ou « Retour » rendent le fil, le brouillon et le focus", async ({
  page,
}) => {
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await input(page).fill("Brouillon gardé");
  const attach = page.getByRole("dialog", { name: "Pièces jointes" });
  await expect(attach).toHaveCount(0);
  await plus(page).click();
  await expect(page.locator("main > header strong").first()).toHaveText(
    "Pièces jointes",
  );
  await expect(
    attach.getByRole("heading", { name: "Joindre au message", level: 1 }),
  ).toBeVisible();
  await expect(input(page)).toBeHidden();
  for (const name of [
    "Joindre des fichiers texte",
    "Joindre une image, un PDF ou un DOCX",
    "Joindre un dossier",
  ])
    await expect(attach.getByText(name, { exact: true })).toBeVisible();
  await expect(
    attach.getByRole("button", { name: "Inviter un Bot" }),
  ).toBeVisible();
  await expect(attach.getByLabel("Joindre des fichiers texte")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(attach).toHaveCount(0);
  await expect(plus(page)).toBeFocused();
  await expect(input(page)).toHaveValue("Brouillon gardé");
  await plus(page).click();
  await attach.getByRole("button", { name: "Retour" }).click();
  await expect(attach).toHaveCount(0);
  await expect(plus(page)).toBeFocused();
  await plus(page).click();
  await attach.getByLabel("Joindre une image, un PDF ou un DOCX").setInputFiles({
    name: "photo.png",
    mimeType: "image/png",
    buffer: png({ color: 0x42 }),
  });
  await expect(attach).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Retirer photo.png" }),
  ).toBeVisible();
  await expect(input(page)).toHaveValue("Brouillon gardé");
});

test("au clavier, « Inviter un Bot » porte le focus dans la liste et Échap le rend au message", async ({
  page,
}) => {
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await plus(page).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Inviter un Bot" }).focus();
  await page.keyboard.press("Enter");
  const fan = page.locator(".bot-fan");
  await expect(fan).toBeVisible();
  await expect(fan.getByRole("button").first()).toBeFocused();
  // Going back to « + » and choosing it again moves the focus into the list again.
  await plus(page).focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Joindre au message" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Inviter un Bot" }).focus();
  await page.keyboard.press("Enter");
  await expect(fan).toBeVisible();
  await expect(fan.getByRole("button").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(fan).toHaveCount(0);
  await expect(input(page)).toBeFocused();
});

test("le menu « ··· » ne reste pas bloqué sur un renommage abandonné", async ({
  page,
}) => {
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await options(page).click();
  await page.getByRole("button", { name: "Renommer", exact: true }).click();
  const name = page.getByRole("textbox", { name: "Nom du fil" });
  await expect(name).toBeVisible();
  // The first Escape cancels the rename only.
  await name.press("Escape");
  await expect(options(page)).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByRole("button", { name: "Renommer", exact: true }),
  ).toBeFocused();
  // A rename left open by a click outside is dropped.
  await page.getByRole("button", { name: "Renommer", exact: true }).click();
  await page.locator(".ez-chat-scroll").click();
  await expect(options(page)).toHaveAttribute("aria-expanded", "false");
  await options(page).click();
  await expect(
    page.getByRole("button", { name: "Renommer", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(options(page)).toBeFocused();
});

test("vos bulles restent lisibles avec un fichier joint, en thème clair et sombre", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await page
    .getByLabel("Joindre une image, un PDF ou un DOCX", { exact: true })
    .setInputFiles({
      name: "photo.png",
      mimeType: "image/png",
      buffer: png({ color: 0x42 }),
    });
  await expect(
    page.getByRole("button", { name: "Retirer photo.png" }),
  ).toBeVisible();
  const mark = `photo ${Date.now()}`;
  await input(page).fill(`Voici [un lien](https://example.com) et la ${mark}.`);
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  const bubble = page.locator("article.ez-chat-user").filter({ hasText: mark });
  await expect(bubble).toBeVisible();
  const backgrounds = new Set<string>();
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
    const pairs = await bubble.evaluate((node) => {
      const background = (el: Element | null): string => {
        for (; el; el = el.parentElement) {
          const c = getComputedStyle(el).backgroundColor;
          if (c !== "rgba(0, 0, 0, 0)" && c !== "transparent") return c;
        }
        return "rgb(255, 255, 255)";
      };
      return [
        node.querySelector("p"),
        node.querySelector(".ez-chat-rich li a, .ez-chat-rich li"),
        node.querySelector("a[href^='https://example.com']"),
      ].map((el) => ({
        found: !!el,
        color: el ? getComputedStyle(el).color : "",
        background: background(el),
      }));
    });
    for (const pair of pairs) {
      expect(pair.found, scheme).toBe(true);
      expect(
        contrast(pair.color, pair.background),
        scheme,
      ).toBeGreaterThanOrEqual(4.5);
    }
    backgrounds.add(pairs[0].background);
  }
  // Both themes really applied: the bubble background changed.
  expect(backgrounds.size).toBe(2);
});

test("avec beaucoup de fils, le menu « ··· » défile à l’intérieur de l’écran", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await page.evaluate(async () => {
    const csrf =
      document.querySelector<HTMLMetaElement>('meta[name="mino-csrf"]')
        ?.content ?? "";
    for (let i = 0; i < 23; i++)
      await fetch("/api/commands", {
        method: "POST",
        headers: { "content-type": "application/json", "x-mino-csrf": csrf },
        body: JSON.stringify({
          type: "thread.create",
          requestId: crypto.randomUUID(),
          botId: "mino",
        }),
      });
  });
  await expect
    .poll(() =>
      page
        .getByRole("navigation", {
          name: "Fils de conversation",
          includeHidden: true,
        })
        .getByRole("button", { includeHidden: true })
        .count(),
    )
    .toBeGreaterThan(20);
  await options(page).click();
  const panel = page.locator(".ez-threads-menu > .ez-threads");
  const box = await panel.boundingBox();
  expect(box!.y + box!.height).toBeLessThanOrEqual(844);
  await page
    .getByRole("button", { name: "Renommer", exact: true })
    .scrollIntoViewIfNeeded();
  await expect(
    page.getByRole("button", { name: "Renommer", exact: true }),
  ).toBeInViewport();
  await expect(options(page)).toBeInViewport();
  expect(await page.evaluate(() => scrollY)).toBe(0);
});

test("un nom long se coupe sans couvrir le menu ni « ··· », du téléphone au bureau", async ({
  page,
}) => {
  const box = (selector: string) =>
    page.locator(selector).evaluate((node) => {
      const r = node.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
  type Box = Awaited<ReturnType<typeof box>>;
  const apart = (a: Box, b: Box) =>
    a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
  // The name is the first text of the floating header, before the model.
  const name = (text: string) =>
    page
      .locator(".ez-chat-head-name")
      .evaluate((node, value) => (node.firstChild!.textContent = value), text);
  const cut = () =>
    page.locator(".ez-chat-head-name").evaluate((node) => node.scrollWidth > node.clientWidth);
  await page.setViewportSize({ width: 701, height: 700 });
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  for (const [width, text] of [
    [701, "\uFDFD".repeat(6)],
    [1024, "\uFDFD".repeat(6)],
    [320, "W".repeat(24)],
  ] as const) {
    await page.setViewportSize({ width, height: 700 });
    await name(text);
    const title = await box(".ez-chat-head-name");
    expect(title.left).toBeGreaterThanOrEqual(0);
    expect(title.right).toBeLessThanOrEqual(width);
    // The width of « \uFDFD » depends on the fonts of the machine; 24 « W » always pass the 220 px of the name.
    if (text.startsWith("W")) expect(await cut()).toBe(true);
    expect(apart(title, await box(".ez-threads-menu > button"))).toBe(true);
    await expect(options(page)).toBeInViewport({ ratio: 1 });
  }
  // On a phone the long name leaves the menu button free.
  expect(apart(await box(".ez-chat-head-name"), await box(".menu"))).toBe(true);
  await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await expect(page.locator(".sidebar")).toBeInViewport();
});

test("un seul menu à la fois : quitter « ··· » au clavier le ferme, et « + » ou « ··· » cachent la liste « @ »", async ({
  page,
}) => {
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await options(page).click();
  await expect(options(page)).toHaveAttribute("aria-expanded", "true");
  await input(page).focus();
  await expect(options(page)).toHaveAttribute("aria-expanded", "false");
  await input(page).fill("salut @");
  await expect(page.locator(".bot-fan")).toBeVisible();
  await plus(page).click();
  await expect(
    page.getByRole("dialog", { name: "Pièces jointes" }),
  ).toBeVisible();
  await expect(page.locator(".bot-fan")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(plus(page)).toBeFocused();
  await input(page).fill("bonjour @");
  await expect(page.locator(".bot-fan")).toBeVisible();
  await options(page).click();
  await expect(options(page)).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".bot-fan")).toHaveCount(0);
});
