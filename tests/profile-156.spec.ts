import { expect, test as base, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EngineOutcome } from "../server/src/domain";
import { loadMascots } from "../server/src/domain";
import type { Engine } from "../server/src/engine";
import type { MessageView } from "../server/src/protocol";
import { createAgentRoutes } from "../server/src/agent-http";
import { createBrowserSessionRegistry } from "../server/src/browser-session";
import { createHttpServer } from "../server/src/http";
import { createLiveHub } from "../server/src/live";
import { openMissions } from "../server/src/missions";
import { openStore } from "../server/src/store";
import { createWorker } from "../server/src/worker";
import {
  fakeSessionDriver,
  PUBLIC_LOOKUP,
} from "../server/test/fixtures/fake-session-driver";
import { createPcSessions } from "../server/src/pc-session";
import { openSession } from "./fixtures/pc-login";

const root = fileURLToPath(new URL("..", import.meta.url));
const CSRF = "profile-156-token";

/** Every chat turn waits for ever: these tests read requests, never replies. */
const heldEngine = (): Engine => ({
  status: () => ({ state: "unavailable", message: "Moteur du test." }),
  catalog: async () => ({ state: "unavailable", message: "Moteur du test." }),
  onUsage: () => () => {},
  run: (input) =>
    new Promise<EngineOutcome>((resolve) => {
      if (!input.depart().ok) return;
      input.signal.addEventListener(
        "abort",
        () => resolve({ kind: "cancelled" }),
        { once: true },
      );
    }),
  close: async () => {},
});

async function openLab(page: Page) {
  const cleanups: (() => unknown)[] = [];
  const close = async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  };
  try {
    const dir = mkdtempSync(join(tmpdir(), "ezrabot-profile-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = openStore({
      path: join(dir, "mino.sqlite"),
      mascots: loadMascots(join(root, "server/assets/mascots.json")),
    });
    cleanups.push(() => store.close());
    const missions = openMissions({
      path: join(dir, "missions.sqlite"),
      minoRoot: join(root, "server"),
      dataDir: dir,
      admission: store.admission,
    });
    cleanups.push(() => missions.close());
    const agents = createAgentRoutes({
      missions,
      worker: {
        sync() {},
        kick() {},
        idle: async () => {},
        close: async () => {},
      },
      engine: {
        status: () => ({ state: "unavailable" }),
        catalog: async () => ({ ok: false, message: "Désactivé" }),
        run: () => Promise.reject(new Error("Aucune mission.")),
        exec: () => Promise.reject(new Error("Aucune mission.")),
        close: async () => {},
      },
    });
    const browserSessions = createBrowserSessionRegistry({
      driver: fakeSessionDriver().driver,
      lookup: PUBLIC_LOOKUP,
    });
    cleanups.push(() => browserSessions.closeAll());
    const live = createLiveHub({ rev: store.rev, throttleMs: 0 });
    cleanups.push(() => live.close());
    cleanups.push(store.onChange(() => live.publishRev(store.rev)));
    const engine = heldEngine();
    const worker = createWorker({
      store,
      engines: { chat: engine, doc: engine },
      live,
    });
    cleanups.push(() => worker.close());
    const outer: Server = createServer();
    await new Promise<void>((resolve) => outer.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise((resolve) => {
          outer.closeAllConnections();
          outer.close(resolve);
        }),
    );
    const port = (outer.address() as AddressInfo).port;
    const sessions = createPcSessions({ port });
    const app = createHttpServer({
      sessions,
      store,
      worker,
      engine,
      port,
      root: join(root, "server"),
      csrfToken: CSRF,
      longPollMs: 2000,
      live,
      agents,
      browserSessions,
    });
    await openSession(page.context(), sessions);
    outer.on("request", (req, res) => app.emit("request", req, res));
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    const origin = `http://127.0.0.1:${port}`;
    return {
      store,
      origin,
      errors,
      close,
      /** A request the person typed, recorded by the server as the composer would. */
      send(text: string) {
        const outcome = store.dispatch(
          {
            type: "message.send",
            requestId: randomUUID(),
            botId: store.view().activeBotId,
            text,
            attachments: [],
          },
          { activeWorkIds: worker.activeWorkIds },
        );
        if (!outcome.ok) throw new Error(`${outcome.code}: ${outcome.message}`);
        worker.sync();
      },
      async open() {
        await page.goto(`${origin}/`);
        await expect(
          page.getByRole("textbox", { name: "Message", exact: true }),
        ).toBeVisible();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

type Lab = Awaited<ReturnType<typeof openLab>>;

const test = base.extend<{ lab: Lab }>({
  lab: async ({ page }, use) => {
    const lab = await openLab(page);
    try {
      await use(lab);
      expect(lab.errors).toEqual([]);
    } finally {
      await lab.close();
    }
  },
});

const bubble = (page: Page, text: string) =>
  page.locator(".ez-chat-row-user", {
    has: page.locator(".markdown", { hasText: text }),
  });

/** A 320 × 260 picture drawn by the browser: left half red, right half blue. */
async function picture(page: Page, type: string) {
  const base64 = await page.evaluate(async (type) => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 260;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#d22";
    context.fillRect(0, 0, 160, 260);
    context.fillStyle = "#22d";
    context.fillRect(160, 0, 160, 260);
    return canvas.toDataURL(type, 0.9).split(",")[1]!;
  }, type);
  return Buffer.from(base64, "base64");
}

const profile = (page: Page) =>
  page.getByRole("region", { name: "Votre profil" });

async function openPreferences(page: Page) {
  await page.getByRole("button", { name: /^Préférences/ }).click();
  return page.getByRole("dialog", { name: "Préférences et connexion" });
}

async function choosePhoto(
  page: Page,
  button: string,
  file: { name: string; mimeType: string; buffer: Buffer },
) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: button }).click();
  const uploaded = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/profile/photo",
  );
  await (await chooser).setFiles(file);
  return uploaded;
}

/** The size of the stored photo, decoded by the browser from the bytes the server sends back. */
const storedSize = (page: Page) =>
  page.evaluate(async () => {
    const response = await fetch("/api/profile/photo", { cache: "no-store" });
    const image = await createImageBitmap(await response.blob());
    return { width: image.width, height: image.height };
  });

test("sans profil « Vous » et aucune photo ; le nom enregistré dans les Préférences remplace « Vous », historique compris, puis s’efface", async ({
  page,
  lab,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  lab.send("Une demande de l’historique.");
  await lab.open();
  // Without a profile, requests show « Vous » and no photo.
  const author = bubble(page, "Une demande de l’historique.").locator(
    ".ez-chat-author strong",
  );
  await expect(author).toHaveText("Vous");
  await expect(author).toBeVisible();
  await expect(page.locator(".ez-chat-photo")).toHaveCount(0);
  await expect(page.locator(".sidebar .profile-photo")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Préférences", exact: true }),
  ).toBeVisible();
  const dialog = await openPreferences(page);
  await expect(
    dialog.getByRole("heading", { name: "Votre profil" }),
  ).toBeVisible();
  await expect(dialog).toContainText(
    "Votre nom peut être transmis au moteur IA configuré pour personnaliser les réponses. Votre photo reste sur cet ordinateur (chargée en mémoire sur vos téléphones associés) et n’est jamais envoyée aux moteurs IA.",
  );
  const field = dialog.getByRole("textbox", { name: "Nom affiché" });
  await expect(field).toHaveAttribute("maxlength", "60");
  await field.fill("  Ana Tremblay  ");
  await dialog.getByRole("button", { name: "Enregistrer le nom" }).click();
  await expect(profile(page).getByRole("status")).toHaveText(
    "Nom enregistré : Ana Tremblay.",
  );
  expect(lab.store.view().profile.name).toBe("Ana Tremblay");
  await dialog.getByRole("button", { name: "Fermer" }).click();

  await expect(
    bubble(page, "Une demande de l’historique.").locator(
      ".ez-chat-author strong",
    ),
  ).toHaveText("Ana Tremblay");
  const shortcut = page.getByRole("button", {
    name: "Préférences, profil de Ana Tremblay",
  });
  await expect(shortcut).toBeVisible();
  // The menu's round Préférences button (Muse) names the profile in its tooltip as well.
  await expect(shortcut).toHaveAttribute("title", "Préférences, profil de Ana Tremblay");

  await openPreferences(page);
  await page.getByRole("textbox", { name: "Nom affiché" }).fill("");
  await page.getByRole("button", { name: "Enregistrer le nom" }).click();
  await expect(profile(page).getByRole("status")).toHaveText(
    "Nom effacé. Vos messages affichent « Vous ».",
  );
  await page.getByRole("button", { name: "Fermer" }).click();
  await expect(
    bubble(page, "Une demande de l’historique.").locator(
      ".ez-chat-author strong",
    ),
  ).toHaveText("Vous");
  expect(lab.store.view().profile.name).toBeNull();
});

test("une photo choisie est recadrée en carré de 256 px, montrée en cercle, remplacée puis retirée en un clic", async ({
  page,
  lab,
}) => {
  test.slow();
  await page.setViewportSize({ width: 1440, height: 900 });
  lab.send("Une demande avec photo.");
  await lab.open();
  const dialog = await openPreferences(page);

  const bigDir = mkdtempSync(join(tmpdir(), "ezrabot-big-photo-"));
  const bigPath = join(bigDir, "grande.png");
  writeFileSync(bigPath, Buffer.alloc(4 * 1024 * 1024 + 1));
  let posted = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/profile/photo")
    )
      posted++;
  });
  try {
    const chooser = page.waitForEvent("filechooser");
    await dialog.getByRole("button", { name: "Choisir une photo" }).click();
    await (await chooser).setFiles(bigPath);
  } finally {
    rmSync(bigDir, { recursive: true, force: true });
  }
  await expect(profile(page).getByRole("alert")).toHaveText(
    "Choisissez une image de 4 Mio au plus.",
  );
  expect(posted).toBe(0);

  const first = await choosePhoto(page, "Choisir une photo", {
    name: "portrait.png",
    mimeType: "image/png",
    buffer: await picture(page, "image/png"),
  });
  expect(first.headers()["content-type"]).toMatch(/^image\/(webp|png)$/);
  expect(first.headers()["x-mino-csrf"]).toBe(CSRF);
  await expect(profile(page).getByRole("status")).toHaveText(
    "Photo enregistrée sur ce PC.",
  );
  expect(await storedSize(page)).toEqual({ width: 256, height: 256 });
  const sha1 = lab.store.view().profile.photo?.sha256;
  expect(sha1).toMatch(/^[0-9a-f]{64}$/);
  await expect(
    dialog.getByRole("img", { name: "Votre photo de profil" }),
  ).toHaveAttribute("src", `/api/profile/photo?v=${sha1}`);
  await dialog.getByRole("button", { name: "Fermer" }).click();

  const row = bubble(page, "Une demande avec photo.");
  const photo = row.locator("> .ez-chat-photo");
  await expect(photo).toHaveAttribute("src", `/api/profile/photo?v=${sha1}`);
  await expect(photo).toHaveJSProperty("complete", true);
  expect(
    await photo.evaluate((img: HTMLImageElement) => img.naturalWidth),
  ).toBe(256);
  const style = await photo.evaluate((img) => {
    const css = getComputedStyle(img);
    return { radius: css.borderRadius, fit: css.objectFit };
  });
  expect(style).toEqual({ radius: "50%", fit: "cover" });
  const [photoBox, bubbleBox] = [
    await photo.boundingBox(),
    await row.locator(".ez-chat-user").boundingBox(),
  ];
  expect(photoBox).toMatchObject({ width: 32, height: 32 });
  expect(photoBox!.x).toBeGreaterThanOrEqual(bubbleBox!.x + bubbleBox!.width);
  expect(
    Math.abs(photoBox!.y + photoBox!.height - bubbleBox!.y - bubbleBox!.height),
  ).toBeLessThanOrEqual(1);
  await expect(page.locator(".sidebar .profile-photo")).toHaveAttribute(
    "src",
    `/api/profile/photo?v=${sha1}`,
  );

  await openPreferences(page);
  await choosePhoto(page, "Remplacer la photo", {
    name: "portrait.jpg",
    mimeType: "image/jpeg",
    buffer: await picture(page, "image/jpeg"),
  });
  await expect(profile(page).getByRole("status")).toHaveText(
    "Photo enregistrée sur ce PC.",
  );
  const sha2 = lab.store.view().profile.photo?.sha256;
  expect(sha2).not.toBe(sha1);
  await choosePhoto(page, "Remplacer la photo", {
    name: "portrait.webp",
    mimeType: "image/webp",
    buffer: await picture(page, "image/webp"),
  });
  await expect
    .poll(() => lab.store.view().profile.photo?.sha256)
    .not.toBe(sha2);
  expect(await storedSize(page)).toEqual({ width: 256, height: 256 });
  await page.getByRole("button", { name: "Fermer" }).click();
  const sha3 = lab.store.view().profile.photo?.sha256;
  await expect(row.locator("> .ez-chat-photo")).toHaveAttribute(
    "src",
    `/api/profile/photo?v=${sha3}`,
  );
  const sources = await page
    .locator("img")
    .evaluateAll((all) => all.map((img) => img.getAttribute("src") ?? ""));
  expect(sources.filter((src) => src.startsWith("blob:"))).toEqual([]);

  await openPreferences(page);
  await page.getByRole("button", { name: "Retirer la photo" }).click();
  await expect(profile(page).getByRole("status")).toHaveText(
    "Photo retirée de ce PC.",
  );
  await expect(
    page.getByRole("button", { name: "Choisir une photo" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Fermer" }).click();
  await expect(page.locator(".ez-chat-photo")).toHaveCount(0);
  await expect(page.locator(".sidebar .profile-photo")).toHaveCount(0);
  expect(
    (await page.request.get(`${lab.origin}/api/profile/photo`)).status(),
  ).toBe(404);
});

test("une demande dictée porte le nom, la photo et « Voix » ; une routine, un événement ou un bilan n’en portent aucun", async ({
  page,
  lab,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const named = lab.store.dispatch(
    { type: "profile.update", requestId: randomUUID(), name: "Ana" },
    { activeWorkIds: [] },
  );
  expect(named.ok).toBe(true);
  lab.send("Demande tapée.");
  const botId = lab.store.view().activeBotId;
  for (const admitted of [
    lab.store.admit({
      botId,
      text: "Demande dictée.",
      origin: { kind: "voice", callId: "appel_1", utteranceId: "u1" },
    }),
    lab.store.admit({
      botId,
      text: "Demande programmée.",
      origin: { kind: "routine", routineId: "matin", occurrence: "2026-12-10" },
    }),
  ])
    expect(admitted.ok).toBe(true);
  lab.send("Demande d’événement.");
  lab.send("Demande de bilan.");
  // An event or a check-in enters only by a signed receipt or Mino's own decision: the view relabels two typed requests.
  const relabel: Record<string, MessageView["trigger"]> = {
    "Demande d’événement.": {
      kind: "event",
      subscriptionId: "abonnement-test",
    },
    "Demande de bilan.": { kind: "checkin" },
  };
  await page.route(/\/api\/view(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const view = (await response.json()) as { messages: MessageView[] };
    for (const message of view.messages)
      if (message.text in relabel) message.trigger = relabel[message.text]!;
    await route.fulfill({ response, json: view });
  });
  await lab.open();
  const photoUpload = await page.evaluate(async (csrf) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#2a2";
    context.fillRect(0, 0, 64, 64);
    const blob = await new Promise<Blob>((resolve) =>
      canvas.toBlob((b) => resolve(b!), "image/png"),
    );
    const response = await fetch("/api/profile/photo", {
      method: "POST",
      headers: { "content-type": "image/png", "x-mino-csrf": csrf },
      body: blob,
    });
    return response.status;
  }, CSRF);
  expect(photoUpload).toBe(200);
  await expect(page.locator(".ez-chat-photo")).toHaveCount(2);

  for (const text of ["Demande tapée.", "Demande dictée."]) {
    const row = bubble(page, text);
    await expect(row.locator(".ez-chat-author strong")).toHaveText("Ana");
    await expect(row.locator("> .ez-chat-photo")).toHaveCount(1);
  }
  await expect(
    bubble(page, "Demande dictée.").locator(".ez-chat-voice"),
  ).toHaveText("Voix");
  await expect(
    bubble(page, "Demande tapée.").locator(".ez-chat-voice"),
  ).toHaveCount(0);

  for (const [text, label] of [
    ["Demande programmée.", "Routine"],
    ["Demande d’événement.", "Événement"],
    ["Demande de bilan.", "Bilan"],
  ] as const) {
    const row = bubble(page, text);
    await expect(row.locator(".ez-chat-author strong")).toHaveText(label);
    await expect(row).not.toContainText("Ana");
    await expect(row.locator(".ez-chat-photo, .ez-chat-voice")).toHaveCount(0);
  }
});

test("à 390 px en thème clair et sombre, la bulle avec photo ne déborde pas", async ({
  page,
  lab,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  lab.store.dispatch(
    {
      type: "profile.update",
      requestId: randomUUID(),
      name: "Ana avec un nom assez long pour tester",
    },
    { activeWorkIds: [] },
  );
  lab.send(
    "Une demande assez longue pour se replier sur plusieurs lignes à côté de la photo du profil.",
  );
  await lab.open();
  const status = await page.evaluate(async (csrf) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    canvas.getContext("2d")!.fillRect(0, 0, 64, 64);
    const blob = await new Promise<Blob>((resolve) =>
      canvas.toBlob((b) => resolve(b!), "image/png"),
    );
    return (
      await fetch("/api/profile/photo", {
        method: "POST",
        headers: { "content-type": "image/png", "x-mino-csrf": csrf },
        body: blob,
      })
    ).status;
  }, CSRF);
  expect(status).toBe(200);
  const photo = page.locator(".ez-chat-row-user > .ez-chat-photo");
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(photo).toHaveCount(1);
    expect(await photo.boundingBox(), theme).toMatchObject({
      width: 32,
      height: 32,
    });
    const overflow = await page.evaluate(() => {
      const scroll = document.querySelector(".ez-chat-scroll")!;
      return {
        page: document.documentElement.scrollWidth - window.innerWidth,
        thread: scroll.scrollWidth - scroll.clientWidth,
      };
    });
    expect(overflow, theme).toEqual({ page: 0, thread: 0 });
    await page.screenshot({
      path: test.info().outputPath(`profil-390-${theme}.png`),
    });
  }
});
