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

test("le menu « + » s’ouvre, se ferme avec Échap ou un clic à côté, et rend le focus", async ({
  page,
}) => {
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "Inviter un Bot" }),
  ).toHaveCount(0);
  await plus(page).click();
  await expect(plus(page)).toHaveAttribute("aria-expanded", "true");
  for (const name of [
    "Joindre des fichiers texte",
    "Joindre une image, un PDF ou un DOCX",
    "Joindre un dossier",
  ])
    await expect(page.getByText(name, { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(plus(page)).toHaveAttribute("aria-expanded", "false");
  await expect(plus(page)).toBeFocused();
  await plus(page).click();
  await page.locator(".ez-chat-scroll").click();
  await expect(plus(page)).toHaveAttribute("aria-expanded", "false");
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
  await expect(plus(page)).toHaveAttribute("aria-expanded", "true");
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

test("la fenêtre Ordinateur et téléphone s’ouvre depuis les Préférences", async ({
  page,
}) => {
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await page
    .getByRole("button", { name: "Ordinateur et connexion téléphone" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Votre ordinateur, votre espace." }),
  ).toBeVisible();
});

for (const scheme of ["light", "dark"] as const)
  test(`vos bulles restent lisibles avec un fichier joint (${scheme})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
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
    const mark = `photo ${scheme} ${Date.now()}`;
    await input(page).fill(`Voici [un lien](https://example.com) et la ${mark}.`);
    await page.getByRole("button", { name: "Envoyer le message" }).click();
    const bubble = page
      .locator("article.ez-chat-user")
      .filter({ hasText: mark });
    await expect(bubble).toBeVisible();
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
      expect(pair.found).toBe(true);
      expect(contrast(pair.color, pair.background)).toBeGreaterThanOrEqual(4.5);
    }
  });

test("sur téléphone, un nom long ne couvre ni le menu ni « ··· »", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await page
    .locator(".bot-title strong")
    .evaluate((node) => (node.textContent = "W".repeat(24)));
  const boxes = await page.evaluate(() =>
    [".bot-title", ".menu", ".ez-threads-menu > button"].map((selector) => {
      const r = document.querySelector(selector)!.getBoundingClientRect();
      return { left: r.left, right: r.right };
    }),
  );
  const [title, menu, more] = boxes;
  expect(title.left).toBeGreaterThanOrEqual(menu.right);
  expect(title.right).toBeLessThanOrEqual(more.left);
  await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await expect(page.locator(".sidebar")).toBeInViewport();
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

for (const width of [701, 1024]) {
  test(`à ${width} px, un nom large se coupe et « ··· » reste à l’écran`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 700 });
    await page.goto("/");
    await expect(input(page)).toBeEnabled();
    await page
      .locator(".bot-title strong")
      .evaluate((node) => (node.textContent = "\uFDFD".repeat(6)));
    const [title, more] = await page.evaluate(() =>
      [".bot-title", ".ez-threads-menu > button"].map((selector) => {
        const r = document.querySelector(selector)!.getBoundingClientRect();
        return { left: r.left, right: r.right };
      }),
    );
    expect(title.right).toBeLessThanOrEqual(more.left);
    expect(more.right).toBeLessThanOrEqual(width);
    await expect(options(page)).toBeInViewport({ ratio: 1 });
  });
}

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
  await expect(plus(page)).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".bot-fan")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(plus(page)).toBeFocused();
  await input(page).fill("bonjour @");
  await expect(page.locator(".bot-fan")).toBeVisible();
  await options(page).click();
  await expect(options(page)).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".bot-fan")).toHaveCount(0);
});
