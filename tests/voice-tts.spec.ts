import { mkdirSync } from "node:fs";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import type { PcView } from "../server/src/tools-protocol";
import { stripMarkdownForSpeech } from "../src/chat/voice";
import { heldReplyTest as test } from "./fixtures/held-reply";
import { QA_STORAGE } from "./fixtures/pc-login";

const TOOLS = "http://127.0.0.1:4398";
const HEADERS = { origin: TOOLS, "x-mino-csrf": "test-only-token" };
const EVIDENCE = "test-results/voice-tts";
const FAST_REPLY = "Bonjour depuis le faux moteur.";

type Spoken = { text: string; lang: string; ended: boolean };
type Synthetic = {
  spoken: Spoken[];
  cancels: number;
  end(index: number): void;
};

async function fakeSynthesis(page: Page) {
  await page.addInitScript(() => {
    type Utterance = {
      text: string;
      lang: string;
      onend: (() => void) | null;
      onerror: ((event: { error: string }) => void) | null;
    };
    const spoken: Spoken[] = [];
    const handlers: Pick<Utterance, "onend" | "onerror">[] = [];
    let current: number | null = null;
    const synthetic: Synthetic = {
      spoken,
      cancels: 0,
      end(index) {
        const own = spoken[index];
        if (own) own.ended = true;
        if (current === index) current = null;
        handlers[index]?.onend?.();
      },
    };
    Object.assign(window, {
      __minoSpeechSynthesis: {
        speak(utterance: Utterance) {
          spoken.push({
            text: utterance.text,
            lang: utterance.lang,
            ended: false,
          });
          handlers.push({
            onend: utterance.onend,
            onerror: utterance.onerror,
          });
          current = spoken.length - 1;
        },
        cancel() {
          synthetic.cancels++;
          const index = current;
          current = null;
          // Like Chrome: the cancelled utterance reports `interrupted` a moment later.
          if (index !== null)
            setTimeout(
              () => handlers[index]?.onerror?.({ error: "interrupted" }),
              0,
            );
        },
      },
      __synthetic: synthetic,
    });
  });
}
const tts = (page: Page) =>
  page.evaluate(() => {
    const s = (window as unknown as { __synthetic: Synthetic }).__synthetic;
    return { spoken: s.spoken, cancels: s.cancels };
  });
const endSpeech = (page: Page, index: number) =>
  page.evaluate(
    (i) => (window as unknown as { __synthetic: Synthetic }).__synthetic.end(i),
    index,
  );
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise((done) => requestAnimationFrame(() => setTimeout(done, 100))),
  );

async function view(request: APIRequestContext): Promise<PcView> {
  const response = await request.get(`${TOOLS}/api/view`);
  expect(response.status()).toBe(200);
  return response.json();
}
type CreatedBot = { id: string; name: string; releaseReply?: () => void };
const created: CreatedBot[] = [];
async function character(request: APIRequestContext, name: string) {
  const model = (await view(request)).bots[0];
  const response = await request.post(`${TOOLS}/api/commands`, {
    headers: HEADERS,
    data: {
      type: "bot.create",
      requestId: crypto.randomUUID(),
      name,
      title: "lecture vocale",
      shape: model?.shape,
      color: model?.color,
    },
  });
  expect(response.status(), await response.text()).toBe(200);
  const { result } = await response.json();
  expect(result.kind).toBe("bot");
  expect(result.botId).toBeTruthy();
  const bot: CreatedBot = { id: result.botId, name };
  created.push(bot);
  return bot;
}
async function deleteBot(request: APIRequestContext, { id, name }: CreatedBot) {
  // The server refuses to delete a Bot while it replies, and a test that failed early leaves a reply running.
  const running = async () =>
    (await view(request)).works.filter(
      (w) =>
        (w.botId === id || w.threadBotId === id) &&
        ["pending", "running"].includes(w.state),
    ).length;
  await expect.poll(running, { timeout: 15_000 }).toBe(0);
  const bot = (await view(request)).bots.find((b) => b.id === id);
  expect(bot?.name).toBe(name);
  const response = await request.post(`${TOOLS}/api/commands`, {
    headers: HEADERS,
    data: {
      type: "bot.delete",
      requestId: crypto.randomUUID(),
      botId: id,
      confirmName: name,
      expected: bot?.deletion,
    },
  });
  expect(response.status(), await response.text()).toBe(200);
  expect((await response.json()).result).toMatchObject({
    kind: "botDeleted",
    botId: id,
  });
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
async function say(page: Page, botId: string, text: string) {
  await message(page).fill(text);
  const [sent] = await Promise.all([
    page.waitForRequest(
      (r) =>
        r.url() === `${TOOLS}/api/commands` &&
        r.method() === "POST" &&
        r.postDataJSON()?.type === "message.say",
    ),
    page.getByRole("button", { name: "Envoyer le message" }).click(),
  ]);
  expect(sent.postDataJSON()).toMatchObject({ botId, text });
  const response = await sent.response();
  expect(response?.status()).toBe(200);
  const { result, view: snapshot } = await response?.json();
  expect(result.kind).toBe("message");
  expect(result.messageId).toBeTruthy();
  expect(result.workId).toBeTruthy();
  const work = (snapshot as PcView).works.find((w) => w.id === result.workId);
  expect(work).toMatchObject({
    botId,
    threadBotId: botId,
    requestMessageId: result.messageId,
  });
  await expect(message(page)).toHaveValue("");
}
const replies = (page: Page) =>
  page.locator(".ez-chat-assistant:not(.ez-chat-live)");
const READ = "Lecture de la réponse";
const listen = (page: Page, nth: number) =>
  replies(page).nth(nth).getByRole("button", { name: READ, pressed: false });
const stopReading = (page: Page) =>
  page.getByRole("button", { name: READ, pressed: true });

async function botWithReplies(
  page: Page,
  request: APIRequestContext,
  prefix: string,
  count: number,
) {
  const name = `${prefix} ${Date.now().toString(36)}`;
  const bot = await character(request, name);
  await page.goto(TOOLS);
  await openThread(page, name);
  for (let i = 0; i < count; i++) {
    await say(page, bot.id, `Bonjour ${i + 1}`);
    await expect(replies(page)).toHaveCount(i + 1);
  }
  return bot;
}

test.beforeAll(() => mkdirSync(EVIDENCE, { recursive: true }));
test.afterEach(async ({ playwright }) => {
  const bots = created.splice(0);
  if (bots.length === 0) return;
  for (const bot of bots) bot.releaseReply?.();
  const request = await playwright.request.newContext({
    storageState: QA_STORAGE,
  });
  try {
    for (const bot of bots) await deleteBot(request, bot);
  } finally {
    await request.dispose();
  }
});

test("le texte lu à voix haute n’a ni code, ni adresse de lien, ni marque Markdown, et suit l’analyse Markdown", () => {
  expect(
    stripMarkdownForSpeech(
      [
        "# Bilan",
        "",
        "Voici **le point clé** et *une nuance*, avec `npm test` et [la note](https://exemple.org/note).",
        "",
        "```ts",
        "const secret = 1;",
        "```",
        "",
        "- Pommes",
        "- Poires",
        "",
        "> Une citation",
        "",
        "mon_fichier_test reste entier, <b>sans balise</b>, voir https://exemple.org/page",
      ].join("\n"),
    ),
  ).toBe(
    "Bilan. Voici le point clé et une nuance, avec npm test et la note. Bloc de code. Pommes. Poires. Une citation. mon_fichier_test reste entier, sans balise, voir lien.",
  );
  expect(stripMarkdownForSpeech("| a | b |\n|---|---|\n| 1 | 2 |")).toBe(
    "a b. 1 2.",
  );
  expect(stripMarkdownForSpeech("```\ncode sans fin")).toBe("Bloc de code.");
  expect(stripMarkdownForSpeech("  \n\n ")).toBe("");

  // The speech follows the Markdown parse: nested code blocks, links with parentheses and open HTML.
  expect(
    stripMarkdownForSpeech(
      ["Avant", "", "````md", "```", "secret", "```", "````", "", "Après"].join(
        "\n",
      ),
    ),
  ).toBe("Avant. Bloc de code. Après.");
  expect(
    stripMarkdownForSpeech(
      ["> Citation", ">", "> ```sh", "> rm -rf secret", "> ```"].join("\n"),
    ),
  ).toBe("Citation. Bloc de code.");
  const link = stripMarkdownForSpeech(
    "Voir [Paris](https://fr.wikipedia.org/wiki/Paris_(France)) et <https://exemple.org/a_(b)>.",
  );
  expect(link).toBe("Voir Paris et lien.");
  expect(
    stripMarkdownForSpeech("![Le logo](logo.png) a < b et <div sans fin"),
  ).toBe("Le logo a < b et <div sans fin.");
  expect(
    stripMarkdownForSpeech(
      "![**Documentation** sur https://exemple.org](logo.png)",
    ),
  ).toBe("Documentation sur lien.");
  expect(
    stripMarkdownForSpeech('<span title="**interne**">Bonjour</span>'),
  ).toBe("Bonjour.");
  expect(stripMarkdownForSpeech("Remplace &lt;nom&gt; par ton nom.")).toBe(
    "Remplace <nom> par ton nom.",
  );
  expect(
    stripMarkdownForSpeech("<div>Bonjour</div>\nLa réponse continue."),
  ).toBe("Bonjour. La réponse continue.");
  const started = Date.now();
  expect(stripMarkdownForSpeech("<a".repeat(50_000))).toContain("<a");
  expect(Date.now() - started).toBeLessThan(1_000);
});

test("Écouter lit la réponse en français sans Markdown, puis le bouton revient à la fin", async ({
  page,
  request,
  held,
}) => {
  await fakeSynthesis(page);
  const name = `Lecture ${Date.now().toString(36)}`;
  const bot = await character(request, name);
  bot.releaseReply = held.release;
  await page.goto(TOOLS);
  await openThread(page, name);
  try {
    await say(
      page,
      bot.id,
      `réponse lente **importante** avec \`code\` et [la note](https://exemple.org/note) ${held.mark}`,
    );
    const live = page.locator(".ez-chat-live");
    await expect(live).toBeVisible();
    await expect(live).toContainText("Phrase 1 écrite pas à pas.");
    await expect(live.getByRole("button", { name: READ })).toHaveCount(0);
    await expect(page.locator(".ez-chat-user")).toContainText(held.mark);
    await expect(page.locator(".ez-chat-user [data-tts-message]")).toHaveCount(
      0,
    );
    await expect(replies(page)).toHaveCount(0);
  } finally {
    held.release();
  }
  await expect(replies(page)).toHaveCount(1, { timeout: 15_000 });
  await page.screenshot({ path: `${EVIDENCE}/1-bouton-ecouter.png` });

  await listen(page, 0).click();
  const button = replies(page).nth(0).locator("[data-tts-message]");
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await expect(button).toHaveAccessibleName(READ);
  await expect(button).toHaveAttribute("title", "Arrêter la lecture");
  await expect(page.locator(".ez-chat-dictation")).toContainText(
    "Lecture de la réponse à voix haute",
  );
  const { spoken } = await tts(page);
  expect(spoken).toHaveLength(1);
  expect(spoken[0]?.lang).toBe("fr-FR");
  expect(spoken[0]?.text).toContain(
    `réponse lente importante avec code et la note ${held.mark}`,
  );
  expect(spoken[0]?.text).not.toMatch(/[*`[\]]|https?:/);
  expect(spoken[0]?.text).toContain("Phrase 8 écrite pas à pas.");
  await page.screenshot({ path: `${EVIDENCE}/2-lecture-en-cours.png` });

  await endSpeech(page, 0);
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await expect(button).toHaveAccessibleName(READ);
  await expect(page.locator(".ez-chat-dictation")).toContainText(
    "Lecture terminée.",
  );
  expect((await tts(page)).cancels).toBe(0);
});

test("Arrêter la lecture coupe la voix tout de suite, et changer de Bot ou cacher la page aussi", async ({
  page,
  request,
}) => {
  await fakeSynthesis(page);
  const { name } = await botWithReplies(page, request, "Arrêt", 1);
  await listen(page, 0).click();
  await expect(stopReading(page)).toBeVisible();
  await stopReading(page).click();
  await expect(listen(page, 0)).toBeVisible();
  await expect(
    replies(page).nth(0).locator("[data-tts-message]"),
  ).toHaveAttribute("aria-pressed", "false");
  expect(await tts(page)).toMatchObject({ cancels: 1 });
  await expect(page.locator(".ez-chat-dictation")).toContainText(
    "Lecture arrêtée.",
  );
  await settle(page);
  await expect(page.getByRole("alert")).toHaveCount(0);

  // Changing Bot stops the reading too.
  await listen(page, 0).click();
  await expect(stopReading(page)).toBeVisible();
  await openThread(page, "Mino");
  await expect(stopReading(page)).toHaveCount(0);
  expect(await tts(page)).toMatchObject({ cancels: 2 });
  await settle(page);
  await expect(page.getByRole("alert")).toHaveCount(0);

  await openThread(page, name);
  await listen(page, 0).click();
  await expect(stopReading(page)).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      value: true,
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(listen(page, 0)).toBeVisible();
  expect(await tts(page)).toMatchObject({ cancels: 3 });
});

test("ouvrir le micro coupe la lecture, et pendant la dictée la lecture reste désactivée, pour que le micro n’entende pas la voix", async ({
  page,
  request,
}) => {
  await fakeSynthesis(page);
  await page.addInitScript(() => {
    class SilentRecognition {
      lang = "";
      continuous = false;
      interimResults = false;
      onstart = null;
      onresult = null;
      onerror = null;
      onend = null;
      start() {}
      stop() {}
      abort() {}
    }
    Object.assign(window, { __minoSpeechRecognition: SilentRecognition });
  });
  await botWithReplies(page, request, "Micro", 1);
  await listen(page, 0).click();
  await expect(stopReading(page)).toBeVisible();
  await page.getByRole("button", { name: "Dicter", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Arrêter la dictée", exact: true }),
  ).toBeVisible();
  await expect(listen(page, 0)).toBeVisible();
  expect(await tts(page)).toMatchObject({ cancels: 1 });

  // While dictating, reading is disabled so the microphone does not hear the voice.
  const button = replies(page).nth(0).locator("[data-tts-message]");
  await expect(button).toBeDisabled();
  await expect(button).toHaveAttribute(
    "title",
    "Arrêtez la dictée pour écouter la réponse",
  );
  await button.click({ force: true });
  await settle(page);
  expect((await tts(page)).spoken).toHaveLength(1);

  await page
    .getByRole("button", { name: "Arrêter la dictée", exact: true })
    .click();
  await expect(button).toBeEnabled();
  await listen(page, 0).click();
  await expect(stopReading(page)).toBeVisible();
  expect((await tts(page)).spoken).toHaveLength(2);
});

test("lire une autre réponse coupe la première, et la fin tardive de la première ne touche pas la seconde", async ({
  page,
  request,
}) => {
  await fakeSynthesis(page);
  await botWithReplies(page, request, "Deux", 2);
  await listen(page, 0).click();
  const first = replies(page).nth(0).locator("[data-tts-message]");
  const second = replies(page).nth(1).locator("[data-tts-message]");
  await expect(first).toHaveAttribute("aria-pressed", "true");

  await listen(page, 1).click();
  await expect(second).toHaveAttribute("aria-pressed", "true");
  await expect(first).toHaveAttribute("aria-pressed", "false");
  const { spoken, cancels } = await tts(page);
  expect(cancels).toBe(1);
  expect(spoken.map((s) => s.text)).toEqual([FAST_REPLY, FAST_REPLY]);

  await settle(page);
  await endSpeech(page, 0);
  await settle(page);
  await expect(second).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".ez-chat-spoken")).toHaveText(
    "Lecture de la réponse à voix haute…",
  );
  await expect(page.getByRole("alert")).toHaveCount(0);

  await endSpeech(page, 1);
  await expect(second).toHaveAttribute("aria-pressed", "false");
});

test("sans synthèse vocale, Écouter le dit en français et le chat reste utilisable", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    for (const name of ["speechSynthesis", "SpeechSynthesisUtterance"])
      Object.defineProperty(window, name, {
        value: undefined,
        configurable: true,
      });
  });
  const bot = await botWithReplies(page, request, "Sans voix", 1);
  await listen(page, 0).click();
  await expect(page.getByRole("alert")).toContainText(
    "La lecture vocale n’est pas disponible dans ce navigateur.",
  );
  await expect(page.getByRole("alert")).not.toContainText("aucune voix");
  await expect(listen(page, 0)).toHaveAttribute("aria-pressed", "false");
  await page.screenshot({ path: `${EVIDENCE}/3-non-pris-en-charge.png` });
  await say(page, bot.id, "Encore une question");
  await expect(replies(page)).toHaveCount(2);
});

test("si lire window.speechSynthesis lève une erreur, Écouter le dit sans casser le chat", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "speechSynthesis", {
      get() {
        throw new Error("speechSynthesis bloqué");
      },
      configurable: true,
    });
  });
  const bot = await botWithReplies(page, request, "Getter", 1);
  await listen(page, 0).click();
  await expect(page.getByRole("alert")).toContainText(
    "La lecture vocale n’est pas disponible dans ce navigateur.",
  );
  await expect(page.getByRole("alert")).not.toContainText("aucune voix");
  await expect(listen(page, 0)).toBeVisible();
  await say(page, bot.id, "Encore une question");
  await expect(replies(page)).toHaveCount(2);
});

test("sans voix installée, l’échec synthesis-failed de Chromium dit que la lecture n’est pas disponible", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    class FakeUtterance {
      lang = "";
      onend: (() => void) | null = null;
      onerror: ((event: { error: string }) => void) | null = null;
      constructor(public text: string) {}
    }
    const spoken: string[] = [];
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      value: FakeUtterance,
      configurable: true,
    });
    Object.defineProperty(window, "speechSynthesis", {
      value: {
        speak(utterance: FakeUtterance) {
          spoken.push(utterance.text);
          setTimeout(
            () => utterance.onerror?.({ error: "synthesis-failed" }),
            0,
          );
        },
        cancel() {},
        getVoices: () => [],
      },
      configurable: true,
    });
    Object.assign(window, { __spoken: spoken });
  });
  await botWithReplies(page, request, "Sans voix Linux", 1);
  await listen(page, 0).click();
  await expect(page.getByRole("alert")).toContainText(
    "aucune voix n’est installée",
  );
  await expect(listen(page, 0)).toBeVisible();
  expect(
    await page.evaluate(
      () => (window as unknown as { __spoken: string[] }).__spoken,
    ),
  ).toEqual([FAST_REPLY]);
});
