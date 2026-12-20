import { expect, test, type Page } from "@playwright/test";
import { contrastRatio, hexToRgb } from "../src/theme/contrast";
import { THEME_PALETTES, type ThemeMode } from "../src/theme/scheme";

/** The canvas and ink of a mode, as Chromium writes computed colors. */
const expectedColors = (mode: ThemeMode) => {
  const rgb = (hex: string) => `rgb(${hexToRgb(hex).join(", ")})`;
  const { background, foreground } = THEME_PALETTES[mode];
  return { canvas: rgb(background), ink: rgb(foreground) };
};
const LIGHT = expectedColors("light");
const DARK = expectedColors("dark");

const hex = (rgb: string) =>
  "#" +
  rgb
    .match(/\d+/g)!
    .slice(0, 3)
    .map((n) => Number(n).toString(16).padStart(2, "0"))
    .join("");

/** The canvas and text colors Chromium actually paints on the home page. */
const painted = (page: Page) =>
  page.evaluate(() => {
    const nav = document.querySelector(".nav-item:not(.selected)")!;
    const sidebar = nav.closest(".sidebar")!;
    const subtitle = document.querySelector(".bot-row button:not(.current) span");
    return {
      theme: document.documentElement.dataset.theme,
      canvas: getComputedStyle(document.documentElement).backgroundColor,
      ink: getComputedStyle(document.documentElement).color,
      navText: getComputedStyle(nav).color,
      sidebar: getComputedStyle(sidebar).backgroundColor,
      subtitle: subtitle ? getComputedStyle(subtitle).color : null,
    };
  });

async function expectPainted(page: Page, mode: "light" | "dark") {
  const colors = mode === "dark" ? DARK : LIGHT;
  await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
  await expect(page.locator(".nav-item").first()).toBeVisible();
  const seen = await painted(page);
  expect(seen.canvas).toBe(colors.canvas);
  expect(seen.ink).toBe(colors.ink);
  // Muted and subtle sidebar text, as Chromium paints them, stay readable on the sidebar.
  expect(
    contrastRatio(hex(seen.navText), hex(seen.sidebar)),
  ).toBeGreaterThanOrEqual(4.5);
  if (seen.subtitle) {
    expect(
      contrastRatio(hex(seen.subtitle), hex(seen.sidebar)),
    ).toBeGreaterThanOrEqual(4.5);
  }
}

async function openAppearance(page: Page) {
  await page.getByRole("button", { name: /^Préférences/ }).click();
  return page.getByRole("group", { name: "Apparence" });
}

async function expectAppearanceControlsContrast(page: Page) {
  const sample = await page.evaluate(() => {
    const group = document.querySelector(".theme-switch")!;
    const pressed = group.querySelector('button[aria-pressed="true"]')!;
    const badge = document.querySelector(".modal .badge");
    const select = document.querySelector(
      ".modal select",
    ) as HTMLElement | null;
    let selectOutline: string | null = null;
    if (select) {
      select.focus();
      selectOutline = getComputedStyle(select).outlineColor;
    }
    const modal = document.querySelector(".modal")!;
    return {
      groupBg: getComputedStyle(group).backgroundColor,
      pressedBg: getComputedStyle(pressed).backgroundColor,
      pressedText: getComputedStyle(pressed).color,
      badgeBg: badge ? getComputedStyle(badge).backgroundColor : null,
      badgeText: badge ? getComputedStyle(badge).color : null,
      modalBg: getComputedStyle(modal).backgroundColor,
      selectOutline,
    };
  });
  expect(
    contrastRatio(hex(sample.pressedBg), hex(sample.groupBg)),
  ).toBeGreaterThanOrEqual(3);
  expect(
    contrastRatio(hex(sample.pressedText), hex(sample.pressedBg)),
  ).toBeGreaterThanOrEqual(4.5);
  if (sample.badgeBg && sample.badgeText) {
    expect(
      contrastRatio(hex(sample.badgeText), hex(sample.badgeBg)),
    ).toBeGreaterThanOrEqual(4.5);
  }
  if (sample.selectOutline) {
    expect(
      contrastRatio(hex(sample.selectOutline), hex(sample.modalBg)),
    ).toBeGreaterThanOrEqual(3);
  }
}

test("Préférences switches between Système, Clair and Sombre, keeps the choice, and never flashes light from Sombre to a dark Système", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  await expectPainted(page, "light");

  const appearance = await openAppearance(page);
  const system = appearance.getByRole("button", { name: "Système" });
  const light = appearance.getByRole("button", { name: "Clair" });
  const dark = appearance.getByRole("button", { name: "Sombre" });
  await expect(system).toHaveAttribute("aria-pressed", "true");
  await expectAppearanceControlsContrast(page);

  await dark.click();
  await expect(dark).toHaveAttribute("aria-pressed", "true");
  await expect(system).toHaveAttribute("aria-pressed", "false");
  await expectPainted(page, "dark");
  await expectAppearanceControlsContrast(page);
  const modal = await page
    .getByRole("dialog")
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(modal).not.toBe("rgb(255, 255, 255)");

  await page.reload();
  await expectPainted(page, "dark");
  expect(await page.evaluate(() => localStorage.getItem("ezrabot.theme"))).toBe(
    "dark",
  );

  await (
    await openAppearance(page)
  )
    .getByRole("button", { name: "Clair" })
    .click();
  await expectPainted(page, "light");
  await page.reload();
  await expectPainted(page, "light");

  await (
    await openAppearance(page)
  )
    .getByRole("button", { name: "Système" })
    .click();
  await expectPainted(page, "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expectPainted(page, "dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expectPainted(page, "light");

  // Switching from Sombre to Système never flashes light when the OS is already dark.
  const appearance2 = page.getByRole("group", { name: "Apparence" });
  await appearance2.getByRole("button", { name: "Sombre" }).click();
  await expectPainted(page, "dark");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __themeHistory?: string[] }).__themeHistory = seen;
    new MutationObserver(() => {
      seen.push(document.documentElement.dataset.theme ?? "");
    }).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  });
  await appearance2.getByRole("button", { name: "Système" }).click();
  await expectPainted(page, "dark");
  const history = await page.evaluate(
    () =>
      (window as unknown as { __themeHistory?: string[] }).__themeHistory ?? [],
  );
  expect(history).not.toContain("light");
  expect(errors).toEqual([]);
});

test("a saved dark theme paints dark before /react-app.js finishes loading", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  await page.evaluate(() => localStorage.setItem("ezrabot.theme", "dark"));

  let releaseApp!: () => void;
  const holdApp = new Promise<void>((resolve) => {
    releaseApp = resolve;
  });
  await page.route("**/react-app.js", async (route) => {
    await holdApp;
    await route.continue();
  });

  const nav = page.goto("/", { waitUntil: "commit" });
  await page.waitForFunction(
    (canvas) =>
      document.documentElement.dataset.theme === "dark" &&
      getComputedStyle(document.documentElement).backgroundColor === canvas,
    DARK.canvas,
  );
  releaseApp();
  await nav;
  await expectPainted(page, "dark");
});

test("legacy matchMedia without addEventListener still renders and follows system changes", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(() => {
    const nativeMatch = window.matchMedia.bind(window);
    window.matchMedia = ((query: string) => {
      const mql = nativeMatch(query);
      const proxy = {
        get matches() {
          return mql.matches;
        },
        media: mql.media,
        onchange: null,
        addListener(cb: () => void) {
          mql.addEventListener("change", cb);
        },
        removeListener(cb: () => void) {
          mql.removeEventListener("change", cb);
        },
        dispatchEvent: () => false,
      };
      return proxy as unknown as MediaQueryList;
    }) as typeof window.matchMedia;
  });

  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  await expectPainted(page, "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expectPainted(page, "dark");
  expect(errors).toEqual([]);
});

test("absent window.matchMedia still renders the app and allows switching theme", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(() => {
    Object.defineProperty(window, "matchMedia", {
      value: undefined,
      configurable: true,
    });
  });

  await page.goto("/");
  await expectPainted(page, "light");
  await (
    await openAppearance(page)
  )
    .getByRole("button", { name: "Sombre" })
    .click();
  await expectPainted(page, "dark");
  expect(errors).toEqual([]);
});

test("a theme chosen in one tab reaches the other tabs while sessionStorage.clear is ignored", async ({
  context,
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  const other = await context.newPage();
  await other.emulateMedia({ colorScheme: "light" });
  await other.goto("/");
  await expectPainted(other, "light");
  await (
    await openAppearance(page)
  )
    .getByRole("button", { name: "Sombre" })
    .click();
  await expectPainted(page, "dark");
  await expectPainted(other, "dark");

  const sawSessionClear = await page.evaluate(async () => {
    let seen = false;
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea === window.sessionStorage && event.key === null)
        seen = true;
    };
    window.addEventListener("storage", onStorage);
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    frame.contentWindow!.sessionStorage.setItem("temp", "1");
    frame.contentWindow!.sessionStorage.clear();
    await new Promise((resolve) => setTimeout(resolve, 50));
    frame.remove();
    window.removeEventListener("storage", onStorage);
    return seen;
  });
  expect(sawSessionClear).toBe(true);
  await expectPainted(page, "dark");
  expect(await page.evaluate(() => localStorage.getItem("ezrabot.theme"))).toBe(
    "dark",
  );
});

test("the theme still switches when localStorage throws SecurityError", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("Storage is blocked", "SecurityError");
      },
    });
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  await expectPainted(page, "dark");
  await (
    await openAppearance(page)
  )
    .getByRole("button", { name: "Clair" })
    .click();
  await expectPainted(page, "light");
  await page.getByRole("button", { name: "Fermer", exact: true }).click();
  await (
    await openAppearance(page)
  )
    .getByRole("button", { name: "Sombre" })
    .click();
  await expectPainted(page, "dark");
  expect(errors).toEqual([]);
});
