import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type Page,
} from "@playwright/test";
import { expectFirstVersion } from "./fixtures/first-version";

const TOOLS = "http://127.0.0.1:4396";
const HEADERS = { origin: TOOLS, "x-mino-csrf": "test-only-token" };
const STORAGE_KEY = "ezrabot.largeText";
const GUIDE = `# Deux jours dans Charlevoix

Un week-end entre fleuve et montagnes.

## Samedi
- 10 h : arrêt au Cap-Tourmente.

~~~text
Québec → Charlevoix
~~~`;

async function command(request: APIRequestContext, data: object) {
  const response = await request.post(`${TOOLS}/api/commands`, {
    headers: HEADERS,
    data: { requestId: crypto.randomUUID(), ...data },
  });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

type Work = {
  id: string;
  botId: string;
  createdAt: string;
  versions: { id: string; createdAt: string }[];
  proposals: {
    id: string;
    action: string;
    destination: string;
    versionId: string;
    payloadSha256: string;
  }[];
};

async function seed(request: APIRequestContext, name: string) {
  const view = async (timeout?: number) =>
    (await request.get(`${TOOLS}/api/view`, { timeout })).json() as Promise<{
      bots: { shape: string; color: string }[];
      works: Work[];
    }>;
  const { shape, color } = (await view()).bots[0];
  const created = await command(request, {
    type: "bot.create",
    name,
    title: "voyages",
    shape,
    color,
  });
  const botId: string = created.result.botId;
  const sent = await command(request, {
    type: "message.send",
    botId,
    text: "Rédige la note synthétique de Charlevoix",
    attachments: [],
  });
  const work = async (timeout?: number) =>
    (await view(timeout)).works.find(
      (w) => w.botId === botId && w.id === sent.result.workId,
    );
  let w = await expectFirstVersion(work);
  await command(request, {
    type: "version.edit",
    workId: w.id,
    baseVersionId: w.versions.at(-1)!.id,
    title: "Deux jours dans Charlevoix",
    body: GUIDE,
  });
  w = (await work())!;
  await command(request, {
    type: "publication.propose",
    workId: w.id,
    versionId: w.versions.at(-1)!.id,
    destination: "carnet",
  });
  const p = (await work())!.proposals.at(-1)!;
  await command(request, {
    type: "publication.approve",
    proposalId: p.id,
    action: p.action,
    destination: p.destination,
    versionId: p.versionId,
    payloadSha256: p.payloadSha256,
  });
}

const fontSize = (page: Page, selector: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((el) => getComputedStyle(el).fontSize);

async function openThread(page: Page, name: RegExp) {
  await page.locator(".threads").getByRole("button", { name }).click();
  await expect(page.locator(".ez-chat-assistant > .markdown")).toBeVisible();
}

async function openPreferences(page: Page) {
  await page.locator(".sidebar").getByRole("button", { name: /^Préférences/ }).click();
  const dialog = page.getByRole("dialog", { name: "Préférences et connexion" });
  await expect(
    dialog.getByRole("heading", { name: "Apparence" }),
  ).toBeVisible();
  return dialog;
}

const closePreferences = (page: Page) =>
  page
    .getByRole("dialog", { name: "Préférences et connexion" })
    .getByRole("button", { name: "Fermer", exact: true })
    .click();

const controls = (page: Page) =>
  page.evaluate(() => {
    const size = (selector: string) => {
      const el = document.querySelector(selector);
      return el ? getComputedStyle(el).fontSize : null;
    };
    return {
      root: size("html"),
      author: size(".ez-chat-author"),
      composer: size('textarea[aria-label="Message"]'),
      nav: size(".nav-item"),
      zoom: window.devicePixelRatio,
    };
  });

test("« Agrandir le texte » agrandit les deux côtés du fil, le document et le Carnet, puis revient", async ({
  page,
  request,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await seed(request, "Lecture281");
  await page.goto(TOOLS);
  await openThread(page, /^Lecture281/);
  expect(await fontSize(page, ".ez-chat-bubble > .markdown")).toBe("15px");
  expect(await fontSize(page, ".ez-chat-assistant > .markdown")).toBe("15px");
  const around = await controls(page);

  const dialog = await openPreferences(page);
  const toggle = dialog.getByRole("switch", { name: "Agrandir le texte" });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(toggle).toHaveAccessibleDescription(
    "Messages, documents et Carnet s’affichent ainsi.",
  );
  expect(await fontSize(page, ".ez-text-preview")).toBe("15px");
  await toggle.focus();
  await page.keyboard.press("Space");
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(await fontSize(page, ".ez-text-preview")).toBe("18px");
  await expect(page.locator("html")).toHaveAttribute("data-text-size", "large");
  await closePreferences(page);

  expect(await fontSize(page, ".ez-chat-bubble > .markdown")).toBe("18px");
  expect(await fontSize(page, ".ez-chat-assistant > .markdown")).toBe("18px");
  expect(await controls(page)).toEqual(around);

  await page
    .getByRole("button", { name: "Ouvrir le document" })
    .first()
    .click();
  const reader = ".ez-doc-reader > .markdown";
  await expect(page.locator(reader)).toBeVisible();
  expect(await fontSize(page, reader)).toBe("18px");
  expect(await fontSize(page, ".ez-doc-tabs > button")).toBe("12px");
  await page.emulateMedia({ media: "print" });
  expect(await fontSize(page, reader)).toBe("13px");
  await page.emulateMedia({ media: "screen" });

  await page.locator(".nav-item", { hasText: "Carnet" }).first().click();
  const carnet = ".publication-body > .markdown";
  await expect(page.locator(carnet).first()).toBeVisible();
  expect(await fontSize(page, carnet)).toBe("18px");
  expect(await fontSize(page, ".publication-meta")).toBe("13px");

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-text-size", "large");
  expect(
    await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY),
  ).toBe("1");
  await page.locator(".nav-item", { hasText: "Carnet" }).first().click();
  await expect(page.locator(carnet).first()).toBeVisible();
  expect(await fontSize(page, carnet)).toBe("18px");

  const again = await openPreferences(page);
  await again.getByRole("switch", { name: "Agrandir le texte" }).click();
  await expect(page.locator("html")).not.toHaveAttribute("data-text-size");
  expect(await fontSize(page, carnet)).toBe("15px");
  expect(
    await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY),
  ).toBeNull();
  expect(errors).toEqual([]);
});

test("un choix enregistré agrandit le texte avant la fin du chargement de /react-app.js", async ({
  page,
}) => {
  await page.goto(TOOLS);
  await page.evaluate((key) => localStorage.setItem(key, "1"), STORAGE_KEY);
  let releaseApp!: () => void;
  const holdApp = new Promise<void>((resolve) => {
    releaseApp = resolve;
  });
  await page.route("**/react-app.js", async (route) => {
    await holdApp;
    await route.continue();
  });
  const nav = page.goto(TOOLS, { waitUntil: "commit" });
  await page.waitForFunction(
    () => document.documentElement.dataset.textSize === "large",
  );
  releaseApp();
  await nav;
});

async function phone(browser: Browser, blockStorage: boolean) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  if (blockStorage)
    await page.addInitScript(() => {
      Object.defineProperty(window, "localStorage", {
        get() {
          throw new DOMException("Storage is blocked", "SecurityError");
        },
      });
    });
  return { context, page };
}

test("au toucher, le brouillon reste et le choix tient même sans stockage", async ({
  browser,
  request,
}) => {
  await seed(request, "Toucher281");
  const { context, page } = await phone(browser, true);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(TOOLS);
  await page.getByRole("button", { name: "Ouvrir le menu" }).tap();
  await openThread(page, /^Toucher281/);
  const box = page.getByRole("textbox", { name: "Message" });
  await box.fill("Ajoute un arrêt à La Malbaie");

  for (const on of [true, false, true]) {
    await page.getByRole("button", { name: "Ouvrir le menu" }).tap();
    const toggle = (await openPreferences(page)).getByRole("switch", {
      name: "Agrandir le texte",
    });
    // The screen slides back from the open menu before its targets reach full size.
    await expect
      .poll(() => page.locator("main").evaluate((el) => getComputedStyle(el).transform))
      .toBe("none");
    const area = await toggle.boundingBox();
    expect(area!.height).toBeGreaterThanOrEqual(44);
    await toggle.tap();
    await expect(toggle).toHaveAttribute("aria-checked", String(on));
    await closePreferences(page);
    expect(await fontSize(page, ".ez-chat-bubble > .markdown")).toBe(
      on ? "18px" : "15px",
    );
  }
  await expect(box).toHaveValue("Ajoute un arrêt à La Malbaie");
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth,
    ),
  ).toBe(true);
  expect(errors).toEqual([]);
  await context.close();
});

test("le titre du Carnet ne rétrécit pas et seul le texte du bloc de code grandit", async ({
  page,
  request,
}) => {
  await seed(request, "Bloc281");
  await page.goto(TOOLS);
  await page.locator(".nav-item", { hasText: "Carnet" }).first().click();
  const publication = page
    .locator(".publication-body")
    .filter({ hasText: "Québec → Charlevoix" })
    .first();
  const sizes = () =>
    publication.evaluate((el) => {
      const font = (sel: string) =>
        parseFloat(getComputedStyle(el.querySelector(sel)!).fontSize);
      return {
        title: font("h1"),
        code: font("pre code"),
        copy: font(".code-copy"),
      };
    });
  await page.setViewportSize({ width: 390, height: 844 });
  const before = await sizes();
  await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await (
    await openPreferences(page)
  )
    .getByRole("switch", { name: "Agrandir le texte" })
    .click();
  await closePreferences(page);
  const after = await sizes();
  expect.soft(after.title).toBeGreaterThanOrEqual(before.title);
  expect.soft(after.copy).toBe(before.copy);
  expect(after.code).toBeGreaterThan(before.code);
});

test("un stockage plein garde le choix en mémoire quand le stockage de session est vidé", async ({
  page,
}) => {
  await page.addInitScript((key) => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === key) throw new DOMException("Quota", "QuotaExceededError");
      write.call(this, name, value);
    };
  }, STORAGE_KEY);
  await page.goto(TOOLS);
  const toggle = (await openPreferences(page)).getByRole("switch", {
    name: "Agrandir le texte",
  });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await page.evaluate(() => {
    window.dispatchEvent(
      new StorageEvent("storage", { storageArea: sessionStorage, key: null }),
    );
  });
  await expect(toggle).toHaveAttribute("aria-checked", "true");
});
