import { test, expect, type Page } from "@playwright/test";

const REF = "R".repeat(43);
type Probe = {
  enters: [string, string][];
  leaves: number;
  end(reason: string, generation?: number): void;
};

/**
 * The window of the desktop app, as `desktop/src/preload.ts` exposes it: a fake main process that opens a session for
 * the Bot and the thread the page names. The QA server has no desktop app, so it refuses every message in the mode.
 */
async function desktopWindow(page: Page) {
  await page.addInitScript((ref) => {
    let listener: ((ended: unknown) => void) | null = null;
    let generation = 0;
    const probe = {
      enters: [] as [string, string][],
      leaves: 0,
      end: (reason: string, at = generation) =>
        listener?.({ generation: at, reason }),
    };
    (window as unknown as { probe: typeof probe }).probe = probe;
    const mode = Object.freeze({
      async enter(botId: string, threadId: string) {
        probe.enters.push([botId, threadId]);
        const view = (await (await fetch("/api/view")).json()) as {
          spaceId: string;
          bots: { id: string; name: string }[];
        };
        generation += 1;
        const botName = view.bots.find((b) => b.id === botId)?.name ?? "";
        const rights = { observe: "off", guide: "off", act: "off" };
        const session = { ref, generation, spaceId: view.spaceId, botId, threadId, botName, expiresAt: "", rights };
        return { ok: true, session };
      },
      async leave() {
        probe.leaves += 1;
      },
      onEnded(next: (ended: unknown) => void) {
        listener = next;
        return () => {
          if (listener === next) listener = null;
        };
      },
    });
    Object.defineProperty(window, "ezrabotDesktop", {
      value: Object.freeze({ version: "qa", platform: "linux", mode }),
    });
  }, REF);
}
const probe = (page: Page) =>
  page.evaluate(() => {
    const { enters, leaves } = (window as unknown as { probe: Probe }).probe;
    return { enters, leaves };
  });
const toggle = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const input = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true });
const strip = (page: Page) =>
  page.getByRole("status").filter({ hasText: "Mode bureau ·" });
const send = async (page: Page, text: string) => {
  const sent = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/commands") &&
      /^message\./.test(r.request().postDataJSON()?.type ?? ""),
  );
  await input(page).fill(text);
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  return sent;
};

test("dans un navigateur, le chat ne montre pas le mode bureau", async ({
  page,
}) => {
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await expect(toggle(page, "Passer en mode bureau")).toHaveCount(0);
});

test("le mode bureau garde le même Bot et le même fil, cite sa session à chaque message et se quitte au clavier", async ({
  page,
}) => {
  await desktopWindow(page);
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  const view = (await (await page.request.get("/api/view")).json()) as {
    activeBotId: string;
    bots: { id: string; name: string }[];
  };
  const bot = view.bots.find((b) => b.id === view.activeBotId)!;

  await toggle(page, "Passer en mode bureau").click();
  await expect(toggle(page, "Quitter le mode bureau")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(strip(page)).toContainText(
    `Mode bureau · conversation avec ${bot.name}, sans outil ni vue de l’écran`,
  );
  expect((await probe(page)).enters).toEqual([[bot.id, bot.id]]);

  // The QA server has no desktop app: it refuses the message and nothing is created.
  const refused = await send(page, "Bonjour en mode bureau");
  const body = refused.request().postDataJSON();
  expect(body).toMatchObject({ type: "message.say", botId: bot.id, desktopMode: REF });
  expect(body.threadId).toBeUndefined();
  expect(refused.status()).toBe(409);
  await expect(page.getByText("Le mode bureau est fermé. Rien n’a été envoyé")).toBeVisible();

  // An invitation leaves the conversation: the page refuses it before sending.
  let asked = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/commands")) asked += 1;
  });
  await input(page).fill("Regarde");
  await page.getByRole("button", { name: "Ajouter" }).click();
  await page.getByRole("button", { name: "Inviter un Bot" }).click();
  await page
    .locator(".bot-fan")
    .getByRole("button", { name: "Nova", exact: true })
    .click();
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(
    page.getByText("Le mode bureau reste une conversation avec ce Bot"),
  ).toBeVisible();
  expect(asked).toBe(0);

  await strip(page).getByRole("button", { name: "Quitter" }).focus();
  await page.keyboard.press("Enter");
  await expect(toggle(page, "Passer en mode bureau")).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await expect(strip(page)).toHaveCount(0);
  expect((await probe(page)).leaves).toBe(1);
  const plain = await send(page, "Bonjour sans mode");
  expect(plain.request().postDataJSON().desktopMode).toBeUndefined();
  expect(plain.ok()).toBeTruthy();
});

test("l’application ferme le mode : la page le dit une fois, et changer de fil le quitte", async ({
  page,
}) => {
  await desktopWindow(page);
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await toggle(page, "Passer en mode bureau").click();
  await expect(strip(page)).toBeVisible();

  await page.evaluate(() =>
    (window as unknown as { probe: Probe }).probe.end("expired", 99),
  );
  await expect(strip(page)).toBeVisible();
  await page.evaluate(() =>
    (window as unknown as { probe: Probe }).probe.end("expired"),
  );
  await expect(
    page.getByText("Mode bureau fermé après 30 minutes sans message."),
  ).toBeVisible();
  await expect(toggle(page, "Passer en mode bureau")).toHaveAttribute(
    "aria-pressed",
    "false",
  );

  await toggle(page, "Passer en mode bureau").click();
  await expect(strip(page)).toBeVisible();
  const before = (await probe(page)).leaves;
  await page.getByRole("button", { name: "Options de la conversation" }).click();
  await page.getByRole("button", { name: "+ Nouveau fil" }).click();
  await expect(strip(page)).toHaveCount(0);
  await expect(toggle(page, "Passer en mode bureau")).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  expect((await probe(page)).leaves).toBe(before + 1);
});
