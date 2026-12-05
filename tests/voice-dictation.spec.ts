import { mkdirSync } from "node:fs";
import {
  expect,
  test,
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
  hear(words: string, final: boolean): void;
  fail(error: string): void;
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
        setTimeout(() => this.onstart?.(), 0);
      }
      stop() {
        voice.stops++;
        end(this);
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
      hear(words, final) {
        current?.onresult?.({
          resultIndex: 0,
          results: [{ isFinal: final, 0: { transcript: words } }],
        });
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

test("le micro s’ouvre seulement au clic, la dictée est relue avant l’envoi, et l’arrêter n’arrête pas la réponse en cours", async ({
  page,
  request,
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
  await page.screenshot({ path: `${EVIDENCE}/1-avant.png` });

  await dictate(page).click();
  await expect(stopDictation(page)).toBeVisible();
  await expect(page.locator(".ez-chat-dictation")).toContainText("Micro actif");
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

  const reviewed = `réponse lente pour ${name}, relue`;
  await message(page).fill(reviewed);
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(message(page)).toHaveValue("");
  const live = page.locator(".ez-chat-live");
  await expect(live).toBeVisible();

  await dictate(page).click();
  await hear(page, "une suite à relire plus tard", true);
  await stopDictation(page).click();
  await expect(message(page)).toHaveValue("une suite à relire plus tard");
  await expect(live).toHaveAttribute("aria-busy", "true");
  await page.screenshot({ path: `${EVIDENCE}/3-arret-pendant-reponse.png` });

  const reply = page
    .locator(".ez-chat-assistant:not(.ez-chat-live)")
    .filter({ hasText: "Phrase 8 écrite pas à pas." });
  await expect(reply).toBeVisible({ timeout: 15_000 });
  await expect(reply).toContainText(`Réponse lente à « ${reviewed} »`);
  const sent = posted.filter((p) => p.body.type !== "bot.select");
  expect(sent.map((p) => [p.body.type, p.body.text])).toEqual([
    ["message.say", reviewed],
  ]);
  const [receipt] = await receipts(page);
  expect(receipt?.requestId).toBe(sent[0]?.body.requestId);
  const work = (await pcView(request)).works.find(
    (w) => w.id === receipt?.workId,
  );
  expect(work?.state).toBe("done");
  await expect(message(page)).toHaveValue("une suite à relire plus tard");
  expect((await voiceOf(page)).starts).toBe(2);
  await page.screenshot({ path: `${EVIDENCE}/4-apres.png` });
});

test("deux demandes dictées dans deux fils finissent hors ordre et chacune garde son reçu durable, même après rechargement", async ({
  page,
  request,
}) => {
  await fakeRecognizer(page);
  const stamp = Date.now().toString(36);
  const [first, second] = [`Lent ${stamp}`, `Vif ${stamp}`];
  await character(request, first);
  await character(request, second);
  await page.goto(TOOLS);

  const slowText = `réponse lente pour ${first}`;
  const fastText = `Bonjour ${second}, dicté`;
  await openThread(page, first);
  await dictate(page).click();
  await hear(page, slowText, true);
  await stopDictation(page).click();
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(message(page)).toHaveValue("");

  await openThread(page, second);
  await dictate(page).click();
  await hear(page, fastText, true);
  await stopDictation(page).click();
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(
    page.locator(".ez-chat-assistant").filter({ hasText: FAST_REPLY }),
  ).toBeVisible();

  const book = await receipts(page);
  const slow = book.find((r) => r.text === slowText);
  const fast = book.find((r) => r.text === fastText);
  expect(slow && fast).toBeTruthy();
  expect(slow?.requestId).not.toBe(fast?.requestId);
  expect(slow?.workId).not.toBe(fast?.workId);

  await expect
    .poll(
      async () =>
        (await pcView(request)).works.find((w) => w.id === slow?.workId)?.state,
      { timeout: 15_000 },
    )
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
  expect(
    (await receipts(page)).filter((r) =>
      [slow?.requestId, fast?.requestId].includes(r.requestId),
    ),
  ).toEqual(expect.arrayContaining([slow, fast]));
  await openThread(page, first);
  await expect(
    page
      .locator(`[data-message-id="${slowReply?.id}"]`)
      .filter({ hasText: "Phrase 8 écrite pas à pas." }),
  ).toBeVisible();
  await expect(page.getByText("Un envoi attend sa confirmation")).toHaveCount(
    0,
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

test("un micro refusé donne une erreur claire, et quitter la page ou le fil coupe la dictée", async ({
  page,
}) => {
  await fakeRecognizer(page);
  await page.goto("/");
  await expect(message(page)).toBeEnabled();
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
  expect(await voiceOf(page)).toMatchObject({ starts: 2, live: false });

  await dictate(page).click();
  await expect(stopDictation(page)).toBeVisible();
  await page.getByRole("button", { name: "Gouvernance", exact: true }).click();
  await expect(message(page)).toHaveCount(0);
  expect(await voiceOf(page)).toMatchObject({
    starts: 3,
    aborts: 1,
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
    card.getByRole("button", { name: "Approuver cette action exacte" }),
  ).toBeEnabled();
  const proposal = (await pcView(request)).tools.proposals.find(
    (p) => p.botId === botId,
  );
  expect(proposal?.execution).toBeNull();
  await page.screenshot({ path: `${EVIDENCE}/8-carte-sensible.png` });
});
