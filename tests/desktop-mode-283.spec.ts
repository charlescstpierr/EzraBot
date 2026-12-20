import { test, expect, type Page } from "@playwright/test";

const REF_1 = "R".repeat(43);
const REF_2 = "S".repeat(43);
type LeaveTarget = {
  generation?: number;
  ref?: string;
  botId?: string;
  threadId?: string;
};
type Probe = {
  enters: [string, string][];
  leaves: (LeaveTarget | null)[];
  end(reason: string, generation?: number): void;
  holdNextEnter(): void;
  resolveHeldEnter(endBeforeResolve?: string): Promise<void>;
};

async function desktopWindow(page: Page) {
  await page.addInitScript(
    ({ ref1, ref2 }) => {
      let listener: ((ended: unknown) => void) | null = null;
      let generation = 0;
      let holdNext = false;
      let held: {
        botId: string;
        threadId: string;
        resolve: (value: unknown) => void;
      } | null = null;
      const makeSession = async (botId: string, threadId: string) => {
        const view = (await (await fetch("/api/view")).json()) as {
          spaceId: string;
          bots: { id: string; name: string }[];
        };
        generation += 1;
        const botName = view.bots.find((b) => b.id === botId)?.name ?? "";
        const rights = { observe: "off", guide: "off", act: "off" };
        const ref = generation % 2 === 1 ? ref1 : ref2;
        return {
          ref,
          generation,
          spaceId: view.spaceId,
          botId,
          threadId,
          botName,
          expiresAt: "",
          rights,
        };
      };
      const probe = {
        enters: [] as [string, string][],
        leaves: [] as (LeaveTarget | null)[],
        end: (reason: string, at = generation) =>
          listener?.({ generation: at, reason }),
        holdNextEnter() {
          holdNext = true;
        },
        async resolveHeldEnter(endBeforeResolve?: string) {
          const pending = held;
          held = null;
          if (!pending) return;
          const session = await makeSession(pending.botId, pending.threadId);
          if (endBeforeResolve) {
            listener?.({
              generation: session.generation,
              reason: endBeforeResolve,
            });
          }
          pending.resolve({ ok: true, session });
        },
      };
      (window as unknown as { probe: typeof probe }).probe = probe;
      const mode = Object.freeze({
        async enter(botId: string, threadId: string) {
          probe.enters.push([botId, threadId]);
          if (holdNext) {
            holdNext = false;
            return new Promise((resolve) => {
              held = { botId, threadId, resolve };
            });
          }
          const session = await makeSession(botId, threadId);
          return { ok: true, session };
        },
        async leave(target?: LeaveTarget) {
          probe.leaves.push(target ?? null);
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
    },
    { ref1: REF_1, ref2: REF_2 },
  );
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

test("le mode bureau garde le même Bot et le même fil, sépare preuve et identité, masque Inviter un Bot et se quitte au clavier", async ({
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

  // Proof travels in x-mino-desktop-mode header, while body keeps only non-secret desktopMode: true.
  const refused = await send(page, "Bonjour en mode bureau");
  const body = refused.request().postDataJSON();
  expect(body).toMatchObject({
    type: "message.say",
    botId: bot.id,
    desktopMode: true,
  });
  expect(refused.request().headers()["x-mino-desktop-mode"]).toBe(REF_1);
  expect(body.threadId).toBeUndefined();
  expect(refused.status()).toBe(409);
  await expect(
    page.getByText("Le mode bureau est fermé. Rien n’a été envoyé"),
  ).toBeVisible();

  // #309: the "+" attachments page hides "Inviter un Bot" while desktop mode is active.
  await page.getByRole("button", { name: "Ajouter" }).click();
  await expect(
    page.getByRole("heading", { name: "Joindre au message" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Inviter un Bot" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Retour" }).click();
  await expect(strip(page)).toBeVisible();

  // Typing a manual @mention is still refused before sending.
  let asked = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/commands")) asked += 1;
  });
  await input(page).fill("Regarde @Nova");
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
  expect((await probe(page)).leaves).toEqual([{ generation: 1, ref: REF_1 }]);
  const plain = await send(page, "Bonjour sans mode");
  expect(plain.request().postDataJSON().desktopMode).toBeUndefined();
  expect(plain.request().headers()["x-mino-desktop-mode"]).toBeUndefined();
  expect(plain.ok()).toBeTruthy();
});

test("l’application ferme le mode, les panneaux superposés le quittent, et les courses ouverture/fermeture ne fuient aucune session", async ({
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

  // #309 overlaid panel (Préférences) exits desktop mode cleanly instead of hiding it while active.
  await toggle(page, "Passer en mode bureau").click();
  await expect(strip(page)).toBeVisible();
  await page.getByRole("button", { name: "Ouvrir les préférences" }).click();
  await page.getByRole("button", { name: "Fermer", exact: true }).click();
  await expect(strip(page)).toHaveCount(0);
  await expect(toggle(page, "Passer en mode bureau")).toHaveAttribute(
    "aria-pressed",
    "false",
  );

  // Session ended before enter() resolves: UI stays closed and shows notice.
  await page.evaluate(() =>
    (window as unknown as { probe: Probe }).probe.holdNextEnter(),
  );
  await toggle(page, "Passer en mode bureau").click();
  await expect(toggle(page, "Passer en mode bureau")).toBeDisabled();
  await page.evaluate(() =>
    (window as unknown as { probe: Probe }).probe.resolveHeldEnter(
      "conversation",
    ),
  );
  await expect(
    page.getByText(
      "Mode bureau fermé : ce fil a été archivé ou son Bot retiré.",
    ),
  ).toBeVisible();
  await expect(strip(page)).toHaveCount(0);

  // Thread switch while enter() is in flight: stale session is closed with targeted leave, never closing a new thread's mode.
  await page.evaluate(() =>
    (window as unknown as { probe: Probe }).probe.holdNextEnter(),
  );
  await toggle(page, "Passer en mode bureau").click();
  await expect(toggle(page, "Passer en mode bureau")).toBeDisabled();
  const leavesBefore = (await probe(page)).leaves.length;
  await page.getByRole("button", { name: "Options de la conversation" }).click();
  await page.getByRole("button", { name: "+ Nouveau fil" }).click();
  await expect(toggle(page, "Passer en mode bureau")).toBeEnabled();
  // Open mode on the new thread BEFORE the old thread's enter() resolves.
  await toggle(page, "Passer en mode bureau").click();
  await expect(strip(page)).toBeVisible();
  await page.evaluate(() =>
    (window as unknown as { probe: Probe }).probe.resolveHeldEnter(),
  );
  await expect(strip(page)).toBeVisible();
  const afterLeaves = (await probe(page)).leaves.slice(leavesBefore);
  expect(
    afterLeaves.some((l) => l !== null && l.botId !== undefined && l.threadId !== undefined),
  ).toBe(true);
  expect(
    afterLeaves.some((l) => l !== null && l.generation !== undefined && l.ref !== undefined),
  ).toBe(true);
});

test("envoi incertain dans les deux sens : reprise idempotente avec nouveau jeton sans perdre un brouillon modifié et sans persister la référence", async ({
  page,
}) => {
  await desktopWindow(page);
  await page.goto("/");
  await expect(input(page)).toBeEnabled();

  // Direction 1: desktop mode -> unknown -> edit draft -> close mode -> blocked in ordinary chat -> reopen mode -> retry with same requestId and new ref, draft kept.
  await toggle(page, "Passer en mode bureau").click();
  await expect(strip(page)).toBeVisible();

  const seenDesktop: { requestId: string; ref: string | undefined; desktopMode: unknown }[] = [];
  let modeRouteMode: "fail" | "accept" = "fail";
  await page.route("**/api/commands", async (route) => {
    const req = route.request();
    const body = req.postDataJSON() as Record<string, unknown>;
    if (body?.type === "message.say" && body?.desktopMode === true) {
      seenDesktop.push({
        requestId: String(body.requestId),
        ref: req.headers()["x-mino-desktop-mode"],
        desktopMode: body.desktopMode,
      });
      if (modeRouteMode === "fail") {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ message: "Temporairement indisponible" }) });
        return;
      }
      const view = await (await page.request.get("/api/view")).json();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          replayed: true,
          result: { kind: "message", messageId: "m-dm-1", workId: "w-dm-1" },
          view,
        }),
      });
      return;
    }
    await route.continue();
  });

  await input(page).fill("Premier essai bureau");
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(page.getByText("Temporairement indisponible")).toBeVisible();

  // No session ref ever persisted in localStorage.
  const leaked = await page.evaluate(
    ({ ref1, ref2 }) =>
      Object.values(localStorage).some(
        (v) => v.includes(ref1) || v.includes(ref2),
      ),
    { ref1: REF_1, ref2: REF_2 },
  );
  expect(leaked).toBe(false);

  // Edit the draft while the send is pending, then leave desktop mode.
  await input(page).fill("Brouillon modifié à garder");
  await strip(page).getByRole("button", { name: "Quitter" }).click();
  await expect(strip(page)).toHaveCount(0);

  // Attempting to retry in ordinary chat is blocked without hitting the server.
  const submit = page.getByRole("button", { name: "Envoyer le message" });
  await expect(submit).toHaveText("Réessayer");
  await submit.click();
  await expect(
    page.getByText("Cet envoi en attente appartient au mode bureau"),
  ).toBeVisible();
  expect(seenDesktop.length).toBe(1);

  // Reopen desktop mode (gets REF_2), retry: same requestId, new ref, modified draft preserved.
  modeRouteMode = "accept";
  await toggle(page, "Passer en mode bureau").click();
  await expect(strip(page)).toBeVisible();
  await submit.click();
  await expect(submit).toHaveText("↑");
  expect(seenDesktop.length).toBe(2);
  expect(seenDesktop[1].requestId).toBe(seenDesktop[0].requestId);
  expect(seenDesktop[0].ref).toBe(REF_1);
  expect(seenDesktop[1].ref).toBe(REF_2);
  await expect(input(page)).toHaveValue("Brouillon modifié à garder");
  await strip(page).getByRole("button", { name: "Quitter" }).click();

  // Direction 2: ordinary chat -> unknown -> open desktop mode -> blocked -> leave desktop mode -> retry succeeds.
  await page.unroute("**/api/commands");
  let plainFail = true;
  let plainAttempts = 0;
  await page.route("**/api/commands", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    if (body?.type === "message.say" && body?.desktopMode === undefined) {
      plainAttempts += 1;
      if (plainFail) {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ message: "Panne chat normal" }) });
        return;
      }
    }
    await route.continue();
  });

  await input(page).fill("Message chat normal");
  await submit.click();
  await expect(page.getByText("Panne chat normal")).toBeVisible();
  await expect(submit).toHaveText("Réessayer");
  expect(plainAttempts).toBe(1);

  await toggle(page, "Passer en mode bureau").click();
  await expect(strip(page)).toBeVisible();
  await submit.click();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "Un envoi du chat normal attend sa confirmation" }),
  ).toBeVisible();
  expect(plainAttempts).toBe(1);

  plainFail = false;
  await strip(page).getByRole("button", { name: "Quitter" }).click();
  await submit.click();
  // Once the message is sent the field is empty: « Envoyer » leaves the composer (#355).
  await expect(submit).toBeHidden();
  expect(plainAttempts).toBe(2);
});

test("une ouverture annulée par les préférences ne réactive pas le mode au retour", async ({
  page,
}) => {
  await desktopWindow(page);
  await page.goto("/");
  await expect(input(page)).toBeEnabled();
  await page.evaluate(() =>
    (window as unknown as { probe: Probe }).probe.holdNextEnter(),
  );
  const enter = toggle(page, "Passer en mode bureau");
  await enter.click();
  await expect(enter).toBeDisabled();
  await page.getByRole("button", { name: "Ouvrir les préférences" }).click();
  await toggle(page, "Fermer").click();
  await page.evaluate(() =>
    (window as unknown as { probe: Probe }).probe.resolveHeldEnter(),
  );
  await expect.poll(async () => (await probe(page)).leaves).toContainEqual({
    generation: 1,
    ref: REF_1,
  });
  await expect(strip(page)).toHaveCount(0);
  await expect(enter).toBeEnabled();
  await enter.click();
  await expect(strip(page)).toBeVisible();
});
