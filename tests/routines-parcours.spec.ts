import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { PcView } from "../server/src/tools-protocol";

// The QA server on this port answers with the fake App Server and reads its routine clock from this file.
const QA = "http://127.0.0.1:4397";
const CLOCK = join(tmpdir(), "mino-qa-clock-4397");
const EVIDENCE = "test-results/routines-parcours";
const shiftClock = (ms: number) => writeFileSync(CLOCK, String(ms));

async function view(page: Page): Promise<PcView> {
  return (await page.request.get(`${QA}/api/view`)).json();
}
const shot = (page: Page, name: string) =>
  page.screenshot({ path: `${EVIDENCE}/${name}.png`, fullPage: true });

test.afterEach(() => shiftClock(0));

test("une routine se crée inactive, montre ses créneaux, s’active, envoie une seule demande à l’heure, puis se met en pause et reprend", async ({
  page,
}) => {
  mkdirSync(EVIDENCE, { recursive: true });
  shiftClock(0);
  const slot = new Date(Date.now() + 3 * 60_000);
  const time = slot.toISOString().slice(11, 16);
  const endsOn = new Date(Date.now() + 10 * 86_400_000)
    .toISOString()
    .slice(0, 10);

  await page.goto(QA);
  await page.getByRole("button", { name: "Routines" }).click();
  await expect(
    page.getByRole("heading", { name: "Routines", level: 1 }),
  ).toBeVisible();
  await page.getByText("Ce qu’une routine fait et ne fait pas").click();
  await expect(
    page.getByText("Pas de recherche ni d’export Honcho pour cette demande.", {
      exact: false,
    }),
  ).toBeVisible();
  await expect(
    page.getByText("le coût est indisponible, jamais compté comme zéro", {
      exact: false,
    }),
  ).toBeVisible();
  await shot(page, "01-page-vide");

  await page.getByRole("button", { name: "Nouvelle routine" }).click();
  const form = page.getByRole("form", { name: "Nouvelle routine" });
  await form.getByLabel("Bot").selectOption("atlas");
  await form
    .getByLabel("Texte envoyé dans le fil")
    .fill("Résume mes trois priorités du jour.");
  await form.getByRole("button", { name: "Continuer" }).click();
  await form.getByLabel("Heure locale").fill(time);
  await form.getByLabel("Fuseau horaire").fill("UTC");
  for (const day of ["lun.", "mar.", "mer.", "jeu.", "ven.", "sam.", "dim."]) {
    const box = form.getByRole("checkbox", { name: day });
    if (!(await box.isChecked())) await box.check();
  }
  await form.getByLabel("Dernier jour").fill(endsOn);
  await form.getByLabel("Demandes au plus, sur toute sa vie").fill("5");
  await form.getByRole("button", { name: "Vérifier" }).click();
  await expect(form).toContainText("Elle sera enregistrée inactive.");
  await form.getByRole("button", { name: "Enregistrer sans activer" }).click();

  const card = page.getByRole("article", { name: "Routine de Atlas" });
  await expect(card.getByText("Inactive")).toBeVisible();
  await expect(card.getByRole("listitem")).toHaveCount(5);
  await expect(card.getByText(`${time} (UTC+00:00)`).first()).toBeVisible();
  expect((await view(page)).routines[0]?.state).toBe("inactive");
  await shot(page, "02-apercu-inactive");

  await card
    .getByRole("button", {
      name: "Activer : autoriser ces demandes automatiques",
    })
    .click();
  await expect(card.getByText("Active", { exact: true })).toBeVisible();
  await shot(page, "03-active");

  const first = await view(page);
  expect(
    first.messages.filter((m) => m.trigger?.kind === "routine"),
  ).toHaveLength(0);
  shiftClock(slot.getTime() + 30_000 - Date.now());
  await expect
    .poll(
      async () =>
        (await view(page)).works.find((w) => w.botId === "atlas")?.state,
      { timeout: 15_000 },
    )
    .toBe("done");
  await expect(
    card.getByText("demande envoyée dans le fil", { exact: false }),
  ).toBeVisible();
  await shot(page, "04-decision");
  await page.waitForTimeout(2500);
  const after = await view(page);
  expect(
    after.messages.filter((m) => m.trigger?.kind === "routine"),
    "une seule demande pour ce créneau",
  ).toHaveLength(1);

  await card
    .getByRole("button", { name: "Voir la demande et son résultat" })
    .click();
  const request = page
    .locator("article.ez-chat-user")
    .filter({ hasText: "Résume mes trois priorités du jour." });
  await expect(request.getByText("Routine", { exact: true })).toBeVisible();
  // The card names the routine and its slot, not the request a second time.
  await expect(request.locator(".ez-chat-card strong")).toHaveText(
    new RegExp(`^Routine · ${time}, `),
  );
  await expect(
    request.getByRole("button", { name: /que personne n’a tapée/ }),
  ).toBeVisible();
  await expect(page.locator("article.ez-chat-assistant").last()).toBeVisible();
  await shot(page, "05-fil-routine");

  await request.getByRole("button", { name: /Voir la routine/ }).click();
  await card.getByRole("button", { name: "Mettre en pause" }).click();
  await expect(card.getByText("En pause")).toBeVisible();
  await shot(page, "06-pause");
  await card.getByRole("button", { name: "Reprendre" }).click();
  await expect(card.getByText("Active", { exact: true })).toBeVisible();
  await shot(page, "07-reprise");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(card).toBeVisible();
  await shot(page, "08-telephone-largeur");
});

test("une modification périmée ne remplace pas celle d’un autre onglet", async ({
  page,
  context,
}) => {
  const initial = "Routine de conflit " + Date.now();
  const fresh = initial + " enregistrée par B";
  const stale = initial + " brouillon A";
  await page.goto(QA);
  await page.getByRole("button", { name: "Routines", exact: true }).click();
  await page
    .getByRole("button", { name: "Nouvelle routine", exact: true })
    .click();
  const create = page.getByRole("form", { name: "Nouvelle routine" });
  await create.getByLabel("Bot").selectOption("nova");
  await create.getByLabel("Texte envoyé dans le fil").fill(initial);
  await create.getByRole("button", { name: "Continuer" }).click();
  await create
    .getByLabel("Dernier jour")
    .fill(new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10));
  await create.getByRole("button", { name: "Vérifier" }).click();
  await create
    .getByRole("button", { name: "Enregistrer sans activer", exact: true })
    .click();
  const id = (await view(page)).routines.find((r) => r.text === initial)?.id;
  expect(id).toBeTruthy();
  await page
    .getByRole("article")
    .filter({ hasText: initial })
    .getByRole("button", { name: "Modifier", exact: true })
    .click();
  const first = page.getByRole("form", { name: "Modifier la routine" });
  await first.getByLabel("Texte envoyé dans le fil").fill(stale);
  const secondPage = await context.newPage();
  try {
    await secondPage.goto(QA);
    await secondPage
      .getByRole("button", { name: "Routines", exact: true })
      .click();
    await secondPage
      .getByRole("article")
      .filter({ hasText: initial })
      .getByRole("button", { name: "Modifier", exact: true })
      .click();
    const second = secondPage.getByRole("form", {
      name: "Modifier la routine",
    });
    await second.getByLabel("Texte envoyé dans le fil").fill(fresh);
    await second.getByRole("button", { name: "Continuer" }).click();
    await second.getByRole("button", { name: "Vérifier" }).click();
    await second
      .getByRole("button", { name: "Enregistrer la modification", exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await view(page)).routines.find((r) => r.id === id)?.revision,
      )
      .toBe(2);
    await expect(
      page.getByRole("article").filter({ hasText: fresh }),
    ).toContainText("révision 2");
    await expect(first.getByLabel("Texte envoyé dans le fil")).toHaveValue(
      stale,
    );
    await first.getByRole("button", { name: "Continuer" }).click();
    await first.getByRole("button", { name: "Vérifier" }).click();
    await expect(first.locator("dl")).toContainText(stale);
    await expect(first.getByRole("status")).toContainText(
      "Une autre modification a été enregistrée entre-temps (révision 2). Celle-ci porte sur la révision 1",
    );
    const response = page.waitForResponse(
      (r) =>
        r.request().method() === "POST" && r.url().endsWith("/api/commands"),
    );
    await first
      .getByRole("button", { name: "Enregistrer la modification", exact: true })
      .click();
    const sent = await response;
    await page.screenshot({
      path: "test-results/routines-conflit.png",
      fullPage: true,
    });
    expect(sent.status()).toBe(409);
    expect((await sent.json()).code).toBe("stale_base");
    expect((await view(page)).routines.find((r) => r.id === id)?.text).toBe(
      fresh,
    );
    expect((await view(page)).routines.find((r) => r.id === id)?.revision).toBe(
      2,
    );
    await expect(first.getByRole("alert")).toBeVisible();
    await first.getByRole("button", { name: "Retour" }).click();
    await first.getByRole("button", { name: "Retour" }).click();
    await expect(first.getByLabel("Texte envoyé dans le fil")).toHaveValue(
      stale,
    );
  } finally {
    await secondPage.close();
  }
});

test("le formulaire passe par la demande, le calendrier et la vérification sans rien perdre ni rien enregistrer en route", async ({
  page,
}) => {
  mkdirSync(EVIDENCE, { recursive: true });
  const text = "Routine en étapes " + Date.now();
  const endsOn = new Date(Date.now() + 12 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  await page.goto(QA);
  await page.getByRole("button", { name: "Routines", exact: true }).click();
  const count = (await view(page)).routines.length;
  await page
    .getByRole("button", { name: "Nouvelle routine", exact: true })
    .click();
  const form = page.getByRole("form", { name: "Nouvelle routine" });
  const stage = (n: number) =>
    form.getByRole("heading", { name: new RegExp(`^Étape ${n} sur 3`) });

  // An empty request keeps the first stage, with the browser's own message.
  await form.getByRole("button", { name: "Continuer" }).click();
  await expect(stage(1)).toBeVisible();
  expect(
    await form
      .getByLabel("Texte envoyé dans le fil")
      .evaluate((el: HTMLTextAreaElement) => el.validity.valueMissing),
  ).toBe(true);
  await form.getByLabel("Texte envoyé dans le fil").fill("   ");
  await form.getByRole("button", { name: "Continuer" }).click();
  await expect(stage(1)).toBeVisible();
  await form.getByLabel("Bot").selectOption("pixel");
  await form.getByLabel("Texte envoyé dans le fil").fill(text);
  await form.getByRole("button", { name: "Continuer" }).focus();
  await page.keyboard.press("Enter");
  await expect(stage(2)).toBeFocused();
  await expect(form.locator('[aria-current="step"]')).toHaveText("Calendrier");

  // Enter in a field neither moves on nor saves. An unknown zone or no day keeps the stage.
  await form.getByLabel("Heure locale").fill("06:15");
  await form.getByLabel("Fuseau horaire").fill("Lune/Tranquillité");
  await form.getByLabel("Fuseau horaire").press("Enter");
  await expect(stage(2)).toBeVisible();
  await form.getByRole("button", { name: "Vérifier" }).click();
  await expect(stage(2)).toBeVisible();
  expect(
    await form
      .getByLabel("Fuseau horaire")
      .evaluate((el: HTMLInputElement) => el.validationMessage),
  ).toBe("Fuseau horaire inconnu. Exemple : America/Toronto.");
  await form.getByLabel("Fuseau horaire").fill("Etc/GMT+5");
  await form.getByRole("button", { name: "Vérifier" }).click();
  await expect(stage(2)).toBeVisible();
  await form.getByLabel("Fuseau horaire").fill("America/Toronto");
  for (const day of ["lun.", "mar.", "mer.", "jeu.", "ven.", "sam.", "dim."])
    await form.getByRole("checkbox", { name: day }).uncheck();
  await form.getByRole("button", { name: "Vérifier" }).click();
  await expect(stage(2)).toBeVisible();
  await form.getByRole("checkbox", { name: "sam." }).check();
  await form.getByRole("checkbox", { name: "dim." }).check();
  await form.getByLabel("Dernier jour").fill(endsOn);
  await form.getByLabel("Demandes au plus, sur toute sa vie").fill("3");
  await shot(page, "09-calendrier");

  // Back keeps every field of both stages.
  await form.getByRole("button", { name: "Retour" }).click();
  await expect(stage(1)).toBeFocused();
  await expect(form.getByLabel("Bot")).toHaveValue("pixel");
  await expect(form.getByLabel("Texte envoyé dans le fil")).toHaveValue(text);
  await form.getByRole("button", { name: "Continuer" }).click();
  await expect(form.getByLabel("Heure locale")).toHaveValue("06:15");
  await expect(form.getByLabel("Fuseau horaire")).toHaveValue(
    "America/Toronto",
  );
  await expect(form.getByRole("checkbox", { name: "lun." })).not.toBeChecked();
  await expect(form.getByRole("checkbox", { name: "dim." })).toBeChecked();
  await expect(form.getByLabel("Dernier jour")).toHaveValue(endsOn);
  await expect(
    form.getByLabel("Demandes au plus, sur toute sa vie"),
  ).toHaveValue("3");

  await form.getByRole("button", { name: "Vérifier" }).click();
  await expect(stage(3)).toBeFocused();
  const row = (term: string) =>
    form.locator("dl > div").filter({ hasText: term }).locator("dd");
  await expect(row("Bot")).toHaveText("Pixel");
  await expect(row("Texte envoyé dans le fil")).toHaveText(text);
  await expect(row("Quand")).toHaveText("06:15, sam. dim.");
  await expect(row("Fuseau horaire")).toHaveText("America/Toronto");
  await expect(row("Demandes au plus")).toHaveText("3");
  await expect(form).toContainText(
    "Elle sera enregistrée inactive. Rien ne part avant « Activer »",
  );
  expect((await view(page)).routines).toHaveLength(count);
  await shot(page, "10-verification");
  await form.getByRole("button", { name: "Enregistrer sans activer" }).click();

  const card = page.getByRole("article").filter({ hasText: text });
  await expect(card.getByText("Inactive")).toBeVisible();
  expect(
    (await view(page)).routines.find((r) => r.text === text),
  ).toMatchObject({
    state: "inactive",
    revision: 1,
    botId: "pixel",
    time: "06:15",
    weekdays: [6, 7],
    zone: "America/Toronto",
    endsOn,
    cap: 3,
  });

  // An edit walks the same stages from its revision and never activates.
  await page.setViewportSize({ width: 390, height: 844 });
  await card.getByRole("button", { name: "Modifier", exact: true }).click();
  const edit = card.getByRole("form", { name: "Modifier la routine" });
  await expect(edit.getByLabel("Bot")).toBeDisabled();
  await edit.getByLabel("Texte envoyé dans le fil").fill(text + " corrigée");
  await edit.getByRole("button", { name: "Continuer" }).click();
  await edit.getByRole("checkbox", { name: "lun." }).check();
  await edit.getByRole("button", { name: "Vérifier" }).click();
  await expect(edit.locator("dl")).toContainText("06:15, lun. sam. dim.");
  await expect(edit).toContainText("Son état reste « Inactive ».");
  expect(
    await edit.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth &&
        el.getBoundingClientRect().right <= window.innerWidth,
    ),
    "le formulaire tient dans la largeur du téléphone",
  ).toBe(true);
  await shot(page, "11-modification-telephone");
  await edit
    .getByRole("button", { name: "Enregistrer la modification" })
    .click();
  await expect(card).toContainText("révision 2");
  expect(
    (await view(page)).routines.find((r) => r.text === text + " corrigée"),
  ).toMatchObject({ state: "inactive", revision: 2, weekdays: [1, 6, 7] });
});

for (const repeat of [
  {
    kind: "cron",
    expression:
      "15 10,11,12,13,14,15,16,17,18,19,20,21,22,23,0,1,2,3,4,5,6,7,8,9 * * *",
  },
  { kind: "interval", everyMinutes: 90 },
] as const) {
  test(`modifier le texte conserve la répétition ${repeat.kind} et les heures de chaque créneau`, async ({
    page,
  }) => {
    const text = "Horaire " + repeat.kind + " " + Date.now();
    const response = await page.request.post(QA + "/api/commands", {
      headers: { origin: QA, "x-mino-csrf": "test-only-token" },
      data: {
        type: "routine.create",
        requestId: crypto.randomUUID(),
        botId: "mino",
        text,
        time: "08:30",
        zone: "America/Toronto",
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        cap: 10,
        endsOn: new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10),
        repeat,
      },
    });
    expect(response.ok()).toBeTruthy();
    await page.goto(QA);
    await page.getByRole("button", { name: "Routines", exact: true }).click();
    const card = page.getByRole("article").filter({ hasText: text });
    const format = new Intl.DateTimeFormat("fr-FR", {
      timeZone: "America/Toronto",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const verifySlots = async () => {
      const routine = (await view(page)).routines.find((r) =>
        r.text.startsWith(text),
      );
      expect(routine?.repeat).toEqual(repeat);
      const slots = routine?.upcoming ?? [];
      expect(slots.length).toBeGreaterThan(1);
      for (const [i, slot] of slots.entries()) {
        if (slot.kind === "due")
          await expect(card.locator("ol li").nth(i)).toContainText(
            format.format(new Date(slot.at)),
            { timeout: 2500 },
          );
      }
    };
    await page.setViewportSize({ width: 390, height: 844 });
    await verifySlots();
    await card.getByRole("button", { name: "Modifier", exact: true }).click();
    const form = card.getByRole("form", { name: "Modifier la routine" });
    await form.getByLabel("Texte envoyé dans le fil").fill(text + " modifié");
    await form.getByRole("button", { name: "Continuer" }).click();
    expect(await form.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    if (repeat.kind === "cron")
      await expect(form.locator('input[type="time"]:enabled')).toHaveCount(0);
    await form.getByRole("button", { name: "Vérifier" }).click();
    await expect(form.locator("dl")).toContainText(
      repeat.kind === "cron" ? repeat.expression : "90 minutes",
    );
    if (repeat.kind === "interval")
      await expect(form).toContainText("peut décaler");
    await form
      .getByRole("button", { name: "Enregistrer la modification" })
      .click();
    await expect(card.locator(".ez-routine-text").first()).toHaveText(
      text + " modifié",
    );
    await verifySlots();
  });
}
