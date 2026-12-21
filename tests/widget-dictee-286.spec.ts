import { test, expect, type Page } from "@playwright/test";

// The chat page's side of the widget's dictation (docs/desktop.md#dictée-locale-dans-le-widget), with a fake desktop
// bridge in place of the preload: main hands a read draft over, or gives back the draft of a mode that ended.
const REF = "D".repeat(43);

async function desktopWindow(page: Page) {
  await page.addInitScript((ref) => {
    let ended: ((value: unknown) => void) | null = null;
    let dictated: ((value: unknown) => void) | null = null;
    let returned: ((value: unknown) => void) | null = null;
    let generation = 0;
    const probe = {
      results: [] as unknown[],
      dictate: (requestId: string, text: string, at = generation) =>
        dictated?.({ generation: at, requestId, text }),
      returnDraft: (draft: unknown) => returned?.(draft),
    };
    (window as unknown as { probe: typeof probe }).probe = probe;
    const mode = Object.freeze({
      async enter(botId: string, threadId: string) {
        const view = (await (await fetch("/api/view")).json()) as {
          spaceId: string;
          bots: { id: string; name: string }[];
        };
        generation += 1;
        const botName = view.bots.find((b) => b.id === botId)?.name ?? "";
        return {
          ok: true,
          session: {
            ref,
            generation,
            spaceId: view.spaceId,
            botId,
            threadId,
            botName,
            expiresAt: "",
            rights: { observe: "off", guide: "off", act: "off" },
          },
        };
      },
      async leave() {},
      onEnded(next: (value: unknown) => void) {
        ended = next;
        return () => {
          if (ended === next) ended = null;
        };
      },
      onDictated(next: (value: unknown) => void) {
        dictated = next;
        return () => {
          if (dictated === next) dictated = null;
        };
      },
      dictatedResult(result: unknown) {
        probe.results.push(result);
      },
      onDraftReturned(next: (value: unknown) => void) {
        returned = next;
        return () => {
          if (returned === next) returned = null;
        };
      },
    });
    Object.defineProperty(window, "ezrabotDesktop", {
      value: Object.freeze({ version: "qa", platform: "linux", mode }),
    });
  }, REF);
}

const input = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true });
const results = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { probe: { results: unknown[] } }).probe.results,
  );

test("« Envoyer » dans le widget passe par le carnet d’envoi : marque de dictée, requestId de l’application, résultat rendu au widget", async ({
  page,
}) => {
  await desktopWindow(page);
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  const view = (await (await page.request.get("/api/view")).json()) as {
    activeBotId: string;
  };
  await page
    .getByRole("button", { name: "Passer en mode bureau", exact: true })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: "Mode bureau ·" }),
  ).toBeVisible();

  let asked = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/commands")) asked += 1;
  });
  // A send for an older mode never leaves.
  await page.evaluate(() =>
    (
      window as unknown as {
        probe: { dictate(id: string, text: string, at: number): void };
      }
    ).probe.dictate("ancien", "Bonjour", 0),
  );
  const sent = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/commands") &&
      r.request().postDataJSON()?.type === "message.say",
  );
  await page.evaluate(() =>
    (
      window as unknown as {
        probe: { dictate(id: string, text: string): void };
      }
    ).probe.dictate(
      "widget-286-1",
      "Bonjour Pixel, note le rendez-vous avec Zoé.",
    ),
  );
  const response = await sent;
  expect(response.request().postDataJSON()).toEqual({
    type: "message.say",
    requestId: "widget-286-1",
    botId: view.activeBotId,
    text: "Bonjour Pixel, note le rendez-vous avec Zoé.",
    attachments: [],
    desktopMode: true,
    dictated: true,
  });
  expect(response.request().headers()["x-mino-desktop-mode"]).toBe(REF);
  // The QA server opened no mode for this fake reference: it refuses, and the widget hears why, with nothing created.
  expect(response.status()).toBe(409);
  await expect
    .poll(() => results(page))
    .toEqual([
      expect.objectContaining({
        generation: 1,
        requestId: "widget-286-1",
        outcome: "refused",
      }),
    ]);
  expect(asked).toBe(1);
  await expect(input(page)).toHaveValue("");
});

test("un brouillon rendu pendant un envoi du widget attend son résultat : il revient seulement si rien n’est parti", async ({
  page,
}) => {
  await desktopWindow(page);
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  const view = (await (await page.request.get("/api/view")).json()) as {
    activeBotId: string;
  };
  await page
    .getByRole("button", { name: "Passer en mode bureau", exact: true })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: "Mode bureau ·" }),
  ).toBeVisible();
  // The server answers only when the test lets it: the send is on its way when the mode returns the draft.
  let answer: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route("**/api/commands", async (route) => {
    await held;
    await route.continue();
  });
  await page.evaluate(() =>
    (
      window as unknown as {
        probe: { dictate(id: string, text: string): void };
      }
    ).probe.dictate("widget-286-2", "rappeler Zoé demain"),
  );
  const giveBack = (requestId: string, text: string) =>
    page.evaluate(
      ({ botId, requestId, text }) =>
        (
          window as unknown as { probe: { returnDraft(d: unknown): void } }
        ).probe.returnDraft({ botId, threadId: botId, text, requestId }),
      { botId: view.activeBotId, requestId, text },
    );
  await giveBack("widget-286-2", "rappeler Zoé demain");
  // A page that reloaded never took this one: its draft joins the composer at once.
  await giveBack("widget-286-perdu", "Note :");
  await expect(input(page)).toHaveValue("Note :");
  await page.waitForTimeout(300);
  await expect(input(page)).toHaveValue("Note :");
  // The QA server refuses this mode: nothing left, so the draft comes back once.
  answer();
  await expect(input(page)).toHaveValue("Note : rappeler Zoé demain");
  await page.waitForTimeout(300);
  await expect(input(page)).toHaveValue("Note : rappeler Zoé demain");
});

test("le brouillon d’un mode fermé rejoint le champ de message de son fil, après le texte déjà là, sans rien envoyer", async ({
  page,
}) => {
  await desktopWindow(page);
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  const view = (await (await page.request.get("/api/view")).json()) as {
    activeBotId: string;
  };
  let asked = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/commands")) asked += 1;
  });
  await input(page).fill("Note :");
  await page.evaluate(
    (botId) =>
      (
        window as unknown as { probe: { returnDraft(d: unknown): void } }
      ).probe.returnDraft({
        botId,
        threadId: botId,
        text: "rappeler Zoé demain à dix heures",
      }),
    view.activeBotId,
  );
  await expect(input(page)).toHaveValue(
    "Note : rappeler Zoé demain à dix heures",
  );
  expect(asked).toBe(0);
});

test("un envoi du widget que le stockage local bloque garde son requestId et dit pourquoi, comme le clavier", async ({
  page,
}) => {
  await desktopWindow(page);
  // The send book opens on local storage, then cannot write a send: each one is blocked before any request.
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key.startsWith("mino.send-book.v2|")) throw new Error("quota");
      return setItem.call(this, key, value);
    };
  });
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await page
    .getByRole("button", { name: "Passer en mode bureau", exact: true })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: "Mode bureau ·" }),
  ).toBeVisible();
  let asked = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/commands")) asked += 1;
  });
  await page.evaluate(() =>
    (
      window as unknown as {
        probe: { dictate(id: string, text: string): void };
      }
    ).probe.dictate("widget-286-4", "rappeler Zoé demain"),
  );
  await expect
    .poll(() => results(page))
    .toEqual([
      {
        generation: 1,
        requestId: "widget-286-4",
        outcome: "blocked",
        message:
          "Le stockage local est plein ou en erreur : le message n’est pas parti. Libérez de l’espace puis réessayez.",
      },
    ]);
  expect(asked).toBe(0);
});
