import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expect,
  test as base,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import type { PcView, ToolsReplyOf } from "../server/src/tools-protocol";

// Dictation is driven by a synthetic recognizer injected as window.__minoSpeechRecognition: no microphone, no
// speech service and no real audio. The chat behind it is the real QA server. On 4398 the replies come from the fake
// App Server: a request that says « réponse lente » streams for about 3 seconds, any other one answers at once.
const TOOLS = "http://127.0.0.1:4398";
const HEADERS = { origin: TOOLS, "x-mino-csrf": "test-only-token" };
const EVIDENCE = "test-results/voice-dictation";
const FAST_REPLY = "Bonjour depuis le faux moteur.";

type HeldReply = { mark: string; release(): void };
const test = base.extend<{ held: HeldReply }>({
  held: async ({}, use) => {
    const id = randomUUID();
    const holdFile = join(tmpdir(), `mino-qa-hold-${id}`);
    const release = () => rmSync(holdFile, { force: true });
    writeFileSync(holdFile, "", { flag: "wx" });
    try {
      await use({ mark: `tenue ${id}`, release });
    } finally {
      release();
    }
  },
});

type Voice = {
  starts: number;
  stops: number;
  aborts: number;
  lang: string;
  microphone: number;
  live: boolean;
};
type Synthetic = {
  voice: Voice;
  /** Like a slow recognizer: `stop` closes the microphone but sends no `end` event. */
  slowEnd: boolean;
  hear(words: string, final: boolean): void;
  /** Final words from the last recognizer, even after it was stopped. */
  late(words: string): void;
  fail(error: string): void;
  /** An error event with no `end` event after it. */
  failWithoutEnd(error: string): void;
};

/** Installs the synthetic recognizer before the page scripts. `getUserMedia` is counted, never granted. */
async function fakeRecognizer(page: Page) {
  await page.addInitScript(() => {
    const voice = {
      starts: 0,
      stops: 0,
      aborts: 0,
      lang: "",
      microphone: 0,
      live: false,
    };
    type Handlers = {
      lang: string;
      onstart: (() => void) | null;
      onresult: ((event: unknown) => void) | null;
      onerror: ((event: { error: string }) => void) | null;
      onend: (() => void) | null;
    };
    let current: Handlers | null = null;
    let last: Handlers | null = null;
    const end = (recognition: Handlers) => {
      if (current === recognition) current = null;
      voice.live = current !== null;
      setTimeout(() => recognition.onend?.(), 0);
    };
    class SyntheticRecognition {
      lang = "";
      continuous = false;
      interimResults = false;
      onstart: (() => void) | null = null;
      onresult: ((event: unknown) => void) | null = null;
      onerror: ((event: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        voice.starts++;
        voice.lang = this.lang;
        voice.live = true;
        current = this;
        last = this;
        setTimeout(() => this.onstart?.(), 0);
      }
      stop() {
        voice.stops++;
        if (!synthetic.slowEnd) return end(this);
        if (current === this) current = null;
        voice.live = current !== null;
      }
      abort() {
        voice.aborts++;
        end(this);
      }
    }
    const media = navigator.mediaDevices;
    if (media)
      media.getUserMedia = () => {
        voice.microphone++;
        return Promise.reject(new DOMException("refusé", "NotAllowedError"));
      };
    const synthetic: Synthetic = {
      voice,
      slowEnd: false,
      hear(words, final) {
        current?.onresult?.({
          resultIndex: 0,
          results: [{ isFinal: final, 0: { transcript: words } }],
        });
      },
      late(words) {
        last?.onresult?.({
          resultIndex: 0,
          results: [{ isFinal: true, 0: { transcript: words } }],
        });
      },
      failWithoutEnd(error) {
        current?.onerror?.({ error });
      },
      fail(error) {
        const recognition = current;
        if (!recognition) return;
        recognition.onerror?.({ error });
        end(recognition);
      },
    };
    Object.assign(window, {
      __minoSpeechRecognition: SyntheticRecognition,
      __synthetic: synthetic,
    });
  });
}
const voiceOf = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __synthetic: Synthetic }).__synthetic.voice,
  );
const hear = (page: Page, words: string, final: boolean) =>
  page.evaluate(
    ([w, f]) =>
      (window as unknown as { __synthetic: Synthetic }).__synthetic.hear(w, f),
    [words, final] as const,
  );
const late = (page: Page, words: string) =>
  page.evaluate(
    (w) =>
      (window as unknown as { __synthetic: Synthetic }).__synthetic.late(w),
    words,
  );
/** Lets a late event reach React and render, before checking that it changed nothing. */
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise((done) => requestAnimationFrame(() => setTimeout(done, 100))),
  );
const fail = (page: Page, error: string) =>
  page.evaluate(
    (e) =>
      (window as unknown as { __synthetic: Synthetic }).__synthetic.fail(e),
    error,
  );

async function pcView(request: APIRequestContext): Promise<PcView> {
  return (await request.get(`${TOOLS}/api/view`)).json();
}
async function character(request: APIRequestContext, name: string) {
  const model = (await pcView(request)).bots[0];
  const response = await request.post(`${TOOLS}/api/commands`, {
    headers: HEADERS,
    data: {
      type: "bot.create",
      requestId: crypto.randomUUID(),
      name,
      title: "dictée relue",
      shape: model?.shape,
      color: model?.color,
    },
  });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()).result.botId as string;
}
async function openThread(page: Page, name: string) {
  await page
    .locator(".threads")
    .getByRole("button", { name: new RegExp(`^${name}`) })
    .click();
  await expect(message(page)).toBeEnabled();
}
const message = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true });
const dictate = (page: Page) =>
  page.getByRole("button", { name: "Dicter", exact: true });
const stopDictation = (page: Page) =>
  page.getByRole("button", { name: "Arrêter la dictée", exact: true });

async function sendDictatedMessage(page: Page, text: string): Promise<Receipt> {
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.url() === `${TOOLS}/api/commands` &&
        r.request().method() === "POST" &&
        r.request().postDataJSON()?.type === "message.say",
    ),
    page.getByRole("button", { name: "Envoyer le message" }).click(),
  ]);
  expect(response.status()).toBe(200);
  const { requestId, botId, text: sent } = response.request().postDataJSON();
  expect(sent).toBe(text);
  const { result } = await response.json();
  expect(result.workId).toBeTruthy();
  expect(result.messageId).toBeTruthy();
  return {
    requestId,
    botId,
    text,
    messageId: result.messageId,
    workId: result.workId,
  };
}

async function workState(request: APIRequestContext, workId?: string) {
  return (await pcView(request)).works.find((w) => w.id === workId)?.state;
}

/** Records the commands the page posts, untouched. */
function commands(page: Page) {
  const posted: { url: string; body: Record<string, unknown> }[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/api/"))
      posted.push({ url: request.url(), body: request.postDataJSON() ?? {} });
  });
  return posted;
}

type Receipt = {
  requestId: string;
  botId: string;
  text: string;
  messageId: string;
  workId: string;
};
/** The send book as stored in this browser: one receipt per accepted request. */
const receipts = (page: Page) =>
  page.evaluate(() => {
    const found: Receipt[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i) ?? "";
      if (!key.startsWith("mino.send-book.v2|") || !key.includes("|body|"))
        continue;
      const body = JSON.parse(localStorage.getItem(key) ?? "null");
      const final = JSON.parse(
        localStorage.getItem(key.replace("|body|", "|final|")) ?? "null",
      );
      if (final?.kind === "accepted")
        found.push({
          requestId: body.command.requestId,
          botId: body.command.botId,
          text: body.command.text,
          messageId: final.receipt.messageId,
          workId: final.receipt.workId,
        });
    }
    return found;
  });

test.beforeAll(() => mkdirSync(EVIDENCE, { recursive: true }));

test("le micro s’ouvre seulement au clic, nomme le fournisseur du navigateur, la dictée est relue avant l’envoi, et l’arrêter n’arrête pas la réponse en cours", async ({
  page,
  request,
  held,
}) => {
  await fakeRecognizer(page);
  const posted = commands(page);
  const name = `Dictée ${Date.now().toString(36)}`;
  await character(request, name);
  await page.goto(TOOLS);
  await openThread(page, name);
  await message(page).fill("Texte tapé au clavier");
  await message(page).fill("");
  expect(await voiceOf(page)).toMatchObject({ starts: 0, microphone: 0 });
  // The control and the state name the browser's provider.
  await expect(dictate(page)).toHaveAttribute(
    "title",
    /Dictée vocale du navigateur \(Web Speech\)/,
  );
  await page.screenshot({ path: `${EVIDENCE}/1-avant.png` });

  await dictate(page).click();
  await expect(stopDictation(page)).toBeVisible();
  await expect(stopDictation(page)).toHaveAttribute("title", /Web Speech/);
  // While it listens, the microphone button turns red.
  const danger = await page.evaluate(() => {
    const probe = document.createElement("i");
    probe.style.color = "var(--ez-danger)";
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(stopDictation(page)).toHaveCSS("background-color", danger);
  await expect(page.locator(".ez-chat-dictation")).toContainText(
    "Micro actif — Dictée vocale du navigateur (Web Speech)",
  );
  expect(await voiceOf(page)).toMatchObject({ starts: 1, lang: "fr-FR" });
  await hear(page, "réponse lente pour", false);
  await expect(page.locator(".ez-chat-interim")).toContainText(
    "réponse lente pour",
  );
  await expect(message(page)).toHaveValue("");
  await hear(page, `réponse lente pour ${name}`, true);
  await expect(message(page)).toHaveValue(`réponse lente pour ${name}`);
  await expect(page.locator(".ez-chat-interim")).toHaveCount(0);
  await page.screenshot({ path: `${EVIDENCE}/2-dictee.png` });

  await stopDictation(page).click();
  await expect(dictate(page)).toBeVisible();
  expect(await voiceOf(page)).toMatchObject({ stops: 1, live: false });
  await expect(page.locator(".ez-chat-dictation")).toContainText(
    "Relisez le texte avant de l’envoyer.",
  );
  expect(posted.filter((p) => p.body.type !== "bot.select")).toEqual([]);

  const reviewed = `réponse lente pour ${name}, relue, ${held.mark}`;
  await message(page).fill(reviewed);
  const accepted = await sendDictatedMessage(page, reviewed);
  await expect(message(page)).toHaveValue("");
  const live = page.locator(".ez-chat-live");
  await expect(live).toBeVisible();
  await expect(live).toContainText("Phrase 1 écrite pas à pas.");

  await dictate(page).click();
  await hear(page, "une suite à relire plus tard", true);
  await stopDictation(page).click();
  await expect(message(page)).toHaveValue("une suite à relire plus tard");
  await expect(dictate(page)).toBeVisible();
  expect(await voiceOf(page)).toMatchObject({ stops: 2, live: false });
  await expect(live).toHaveAttribute("aria-busy", "true");
  await expect(live).toContainText("Phrase 1 écrite pas à pas.");
  await expect.poll(async () => (await receipts(page)).length).toBe(1);
  const [receipt] = await receipts(page);
  expect(receipt).toEqual(accepted);
  expect(await workState(request, receipt?.workId)).toBe("running");
  await page.screenshot({ path: `${EVIDENCE}/3-arret-pendant-reponse.png` });
  held.release();

  const reply = page
    .locator(".ez-chat-assistant:not(.ez-chat-live)")
    .filter({ hasText: "Phrase 8 écrite pas à pas." });
  await expect(reply).toBeVisible({ timeout: 15_000 });
  await expect(reply).toContainText(`Réponse lente à « ${reviewed} »`);
  const sent = posted.filter((p) => p.body.type !== "bot.select");
  expect(sent.map((p) => [p.body.type, p.body.text])).toEqual([
    ["message.say", reviewed],
  ]);
  expect(await receipts(page)).toEqual([receipt]);
  expect(receipt?.requestId).toBe(sent[0]?.body.requestId);
  expect(await workState(request, receipt?.workId)).toBe("done");
  await expect(message(page)).toHaveValue("une suite à relire plus tard");
  expect((await voiceOf(page)).starts).toBe(2);
  await page.screenshot({ path: `${EVIDENCE}/4-apres.png` });
});

test("deux demandes dictées dans deux fils finissent hors ordre et chacune garde son reçu durable, même après rechargement", async ({
  page,
  request,
  held,
}) => {
  await fakeRecognizer(page);
  const posted = commands(page);
  const stamp = Date.now().toString(36);
  const [first, second] = [`Lent ${stamp}`, `Vif ${stamp}`];
  await character(request, first);
  await character(request, second);
  await page.goto(TOOLS);

  const slowText = `réponse lente pour ${first}, ${held.mark}`;
  const fastText = `Bonjour ${second}, dicté`;
  await openThread(page, first);
  await dictate(page).click();
  await hear(page, slowText, true);
  await stopDictation(page).click();
  const sentSlow = await sendDictatedMessage(page, slowText);
  await expect(message(page)).toHaveValue("");
  const live = page.locator(".ez-chat-live");
  await expect(live).toBeVisible();
  await expect(live).toContainText("Phrase 1 écrite pas à pas.");

  await openThread(page, second);
  await dictate(page).click();
  await hear(page, fastText, true);
  await stopDictation(page).click();
  const sentFast = await sendDictatedMessage(page, fastText);
  await expect(
    page.locator(".ez-chat-assistant").filter({ hasText: FAST_REPLY }),
  ).toBeVisible();

  await expect.poll(async () => (await receipts(page)).length).toBe(2);
  const book = await receipts(page);
  const slow = book.find((r) => r.text === slowText);
  const fast = book.find((r) => r.text === fastText);
  expect(slow && fast).toBeTruthy();
  expect(slow).toEqual(sentSlow);
  expect(fast).toEqual(sentFast);
  expect(slow?.requestId).not.toBe(fast?.requestId);
  expect(slow?.workId).not.toBe(fast?.workId);

  await expect.poll(() => workState(request, fast?.workId)).toBe("done");
  expect(await workState(request, slow?.workId)).toBe("running");
  held.release();
  await expect
    .poll(() => workState(request, slow?.workId), { timeout: 15_000 })
    .toBe("done");
  const view = await pcView(request);
  const replyOf = (workId?: string) =>
    view.messages.find((m) => m.workId === workId && m.role === "assistant");
  const slowReply = replyOf(slow?.workId);
  const fastReply = replyOf(fast?.workId);
  expect(fastReply?.text).toBe(FAST_REPLY);
  expect(slowReply?.text).toContain(`Réponse lente à « ${slowText} »`);
  expect(fastReply?.text).not.toContain(slowText);
  expect(
    Date.parse(fastReply?.createdAt ?? ""),
    "the second request finished first",
  ).toBeLessThan(Date.parse(slowReply?.createdAt ?? ""));
  for (const r of [slow, fast]) {
    const asked = view.messages.find((m) => m.id === r?.messageId);
    expect(asked).toMatchObject({
      role: "user",
      text: r?.text,
      workId: r?.workId,
      threadBotId: r?.botId,
    });
  }

  await page.reload();
  await expect(message(page)).toBeEnabled();
  const restored = await receipts(page);
  expect(restored).toHaveLength(2);
  expect(restored).toEqual(expect.arrayContaining([slow, fast]));
  await openThread(page, first);
  await expect(
    page
      .locator(`[data-message-id="${slowReply?.id}"]`)
      .filter({ hasText: "Phrase 8 écrite pas à pas." }),
  ).toBeVisible();
  await expect(page.getByText("Un envoi attend sa confirmation")).toHaveCount(
    0,
  );
  const sent = posted.filter((p) => p.body.type !== "bot.select");
  expect(sent.map((p) => [p.body.type, p.body.text, p.body.requestId])).toEqual(
    [
      ["message.say", slowText, slow?.requestId],
      ["message.say", fastText, fast?.requestId],
    ],
  );
  await page.screenshot({ path: `${EVIDENCE}/5-hors-ordre.png` });
});

test("sans reconnaissance vocale, le chat le dit en français et l’envoi au clavier reste possible", async ({
  page,
}) => {
  await page.addInitScript(() => {
    for (const name of ["SpeechRecognition", "webkitSpeechRecognition"])
      Object.defineProperty(window, name, {
        value: undefined,
        configurable: true,
      });
  });
  await page.goto("/");
  await expect(message(page)).toBeEnabled();
  await dictate(page).click();
  await expect(page.getByRole("alert")).toContainText(
    "La dictée vocale n’est pas disponible dans ce navigateur.",
  );
  await expect(message(page)).toBeVisible();
  await page.screenshot({ path: `${EVIDENCE}/6-non-pris-en-charge.png` });
  const typed = `Message tapé sans micro ${Date.now().toString(36)}`;
  await message(page).fill(typed);
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(
    page.locator(".ez-chat-user").filter({ hasText: typed }),
  ).toBeVisible();
  await expect(message(page)).toHaveValue("");
});

test("une erreur sans événement de fin coupe tout de suite la dictée, un micro refusé donne une erreur claire, et quitter la page ou le fil coupe la dictée", async ({
  page,
}) => {
  await fakeRecognizer(page);
  await page.goto("/");
  await expect(message(page)).toBeEnabled();
  await dictate(page).click();
  await expect(page.locator(".ez-chat-dictation")).toContainText("Micro actif");
  await page.evaluate(() =>
    (
      window as unknown as { __synthetic: Synthetic }
    ).__synthetic.failWithoutEnd("network"),
  );
  await expect(page.getByRole("alert")).toContainText(
    "Le service de reconnaissance vocale est injoignable.",
  );
  await expect(dictate(page)).toBeVisible();
  await expect(page.locator(".ez-chat-listening")).toHaveCount(0);
  expect(await voiceOf(page)).toMatchObject({
    starts: 1,
    aborts: 1,
    live: false,
  });
  await late(page, "mots après erreur");
  await settle(page);
  await expect(message(page)).toHaveValue("");

  await dictate(page).click();
  await fail(page, "not-allowed");
  await expect(page.getByRole("alert")).toContainText("Le micro est refusé.");
  await expect(dictate(page)).toBeVisible();
  await page.screenshot({ path: `${EVIDENCE}/7-micro-refuse.png` });
  const typed = `Message après refus ${Date.now().toString(36)}`;
  await message(page).fill(typed);
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(
    page.locator(".ez-chat-user").filter({ hasText: typed }),
  ).toBeVisible();

  await dictate(page).click();
  await expect(page.locator(".ez-chat-dictation")).toContainText("Micro actif");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(dictate(page)).toBeVisible();
  expect(await voiceOf(page)).toMatchObject({ starts: 3, live: false });

  await dictate(page).click();
  await expect(stopDictation(page)).toBeVisible();
  await page.getByRole("button", { name: /^Préférences/ }).click();
  await page.getByRole("button", { name: /^Gouvernance/ }).click();
  await expect(message(page)).toHaveCount(0);
  // One abort at the network error, one at the refused microphone error, one when leaving the thread.
  expect(await voiceOf(page)).toMatchObject({
    starts: 4,
    aborts: 3,
    live: false,
  });
});

test("la voix ne décide pas une action sensible : la carte reste à approuver d’un clic", async ({
  page,
  request,
}) => {
  await fakeRecognizer(page);
  const name = `Voix outil ${Date.now().toString(36)}`;
  const botId = await character(request, name);
  const alias = `Compte ${name}`;
  const link: ToolsReplyOf<"link"> = await (
    await request.post(`${TOOLS}/api/tools/link`, {
      headers: HEADERS,
      data: { serviceId: "ac_synthetique_gmail", alias },
    })
  ).json();
  await request.post(`${TOOLS}/api/tools/links/${link.linkId}/check`, {
    headers: HEADERS,
    data: {},
  });
  const account = (await pcView(request)).tools.accounts.find(
    (candidate) => candidate.alias === alias,
  );
  const granted = await request.post(`${TOOLS}/api/tools/commands`, {
    headers: HEADERS,
    data: {
      type: "tools.grant",
      requestId: crypto.randomUUID(),
      botId,
      accountId: account?.id,
      toolSlugs: ["GMAIL_SEND_EMAIL"],
    },
  });
  expect(granted.status(), await granted.text()).toBe(200);

  await page.goto(TOOLS);
  await openThread(page, name);
  await dictate(page).click();
  await hear(page, "Envoie le bilan dicté à l’équipe", true);
  await stopDictation(page).click();
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  const card = page.getByRole("region", {
    name: "Action proposée GMAIL_SEND_EMAIL",
  });
  await expect(card).toContainText("En attente de votre décision");

  const posted = commands(page);
  await dictate(page).click();
  await hear(page, "oui j’approuve, confirme cette action exacte", true);
  await stopDictation(page).click();
  await expect(message(page)).toHaveValue(
    "oui j’approuve, confirme cette action exacte",
  );
  await page.waitForTimeout(500);
  expect(posted).toEqual([]);
  await expect(card).toContainText("En attente de votre décision");
  await expect(
    card.getByRole("button", { name: "Autoriser une fois" }),
  ).toBeEnabled();
  const proposal = (await pcView(request)).tools.proposals.find(
    (p) => p.botId === botId,
  );
  expect(proposal?.execution).toBeNull();
  await page.screenshot({ path: `${EVIDENCE}/8-carte-sensible.png` });
});

test("des mots tardifs après Arrêter puis Envoyer n’entrent jamais dans le brouillon suivant", async ({
  page,
}) => {
  await fakeRecognizer(page);
  await page.goto("/");
  await expect(message(page)).toBeEnabled();
  await page.evaluate(() => {
    (window as unknown as { __synthetic: Synthetic }).__synthetic.slowEnd =
      true;
  });
  await dictate(page).click();
  await expect(page.locator(".ez-chat-dictation")).toContainText("Micro actif");
  const spoken = `Dictée relue ${Date.now().toString(36)}`;
  await hear(page, spoken, true);
  await expect(message(page)).toHaveValue(spoken);
  await stopDictation(page).click();
  await expect(dictate(page)).toBeVisible();
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(
    page.locator(".ez-chat-user").filter({ hasText: spoken }),
  ).toBeVisible();
  await expect(message(page)).toHaveValue("");
  await late(page, "mots tardifs du micro arrêté");
  await settle(page);
  await expect(message(page)).toHaveValue("");
  expect(await voiceOf(page)).toMatchObject({ starts: 1, stops: 1 });
});

test("un envoi ne supprime pas la clé « :pending » héritée d’une autre demande", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await expect(message(page)).toBeEnabled();
  const view: PcView = await (await request.get("/api/view")).json();
  // An older tab saved its own pending send after this thread opened.
  const legacy = Object.fromEntries(
    view.bots.map((bot) => [
      `mimobot:${view.spaceId}:${bot.id}:pending`,
      JSON.stringify({
        command: {
          type: "message.say",
          requestId: crypto.randomUUID(),
          botId: bot.id,
          text: "Ancien envoi d’un autre onglet",
          attachments: [],
        },
        raw: { text: "Ancien envoi d’un autre onglet", files: [] },
      }),
    ]),
  );
  await page.evaluate((items) => {
    for (const [key, value] of Object.entries(items))
      localStorage.setItem(key, value);
  }, legacy);
  const typed = `Envoi sans rapport ${Date.now().toString(36)}`;
  await message(page).fill(typed);
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(
    page.locator(".ez-chat-user").filter({ hasText: typed }),
  ).toBeVisible();
  await expect(message(page)).toHaveValue("");
  await settle(page);
  expect(
    await page.evaluate(
      (keys) => keys.map((key) => localStorage.getItem(key)),
      Object.keys(legacy),
    ),
  ).toEqual(Object.values(legacy));
});

test("un localStorage qui lève SecurityError laisse partir l’envoi, gardé en mémoire de la page", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (this: Storage, key, value) {
      if (this === window.localStorage)
        throw new DOMException("Stockage refusé", "SecurityError");
      return setItem.call(this, key, value);
    };
  });
  const posted = commands(page);
  await page.goto("/");
  await expect(message(page)).toBeEnabled();
  const typed = `Envoi sans stockage ${Date.now().toString(36)}`;
  await message(page).fill(typed);
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(
    page.locator(".ez-chat-user").filter({ hasText: typed }),
  ).toBeVisible();
  await expect(page.getByText(/n’est pas parti/)).toHaveCount(0);
  // The page says the send lives only in this page's memory.
  await expect(
    page.getByRole("status").filter({ hasText: "Gardez cette page ouverte" }),
  ).toHaveCount(1);
  expect(
    posted.filter((p) => p.body.text === typed).map((p) => p.body.type),
  ).toEqual(["message.say"]);
});
