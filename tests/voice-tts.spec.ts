import { mkdirSync } from "node:fs";
import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import type { PcView } from "../server/src/tools-protocol";
import { stripMarkdownForSpeech } from "../src/chat/voice";

// Reply playback is driven by a synthetic synthesis injected as window.__minoSpeechSynthesis: no audio, no voice.
// The chat behind it is the real QA server. On 4398 the replies come from the fake App Server: a request that says
// « réponse lente » streams for about 3 seconds and repeats the request, any other one answers at once.
const TOOLS = "http://127.0.0.1:4398";
const HEADERS = { origin: TOOLS, "x-mino-csrf": "test-only-token" };
const EVIDENCE = "test-results/voice-tts";
const FAST_REPLY = "Bonjour depuis le faux moteur.";

type Spoken = { text: string; lang: string; ended: boolean };
type Synthetic = {
  spoken: Spoken[];
  cancels: number;
  /** Sends `end` for utterance `index`, even after it was cancelled, as a late browser event would. */
  end(index: number): void;
};

/** Installs the synthetic synthesis before the page scripts. Each utterance keeps the handlers it was spoken with. */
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
/** Lets a late event reach React and render, before checking that it changed nothing. */
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise((done) => requestAnimationFrame(() => setTimeout(done, 100))),
  );

const view = async (request: APIRequestContext): Promise<PcView> =>
  (await request.get(`${TOOLS}/api/view`)).json();
/** The space holds at most 20 Bots and its server is shared by every spec: each test deletes the Bots it made. */
const created: string[] = [];
async function character(request: APIRequestContext, name: string) {
  created.push(name);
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
async function say(page: Page, text: string) {
  await message(page).fill(text);
  await page.getByRole("button", { name: "Envoyer le message" }).click();
  await expect(message(page)).toHaveValue("");
}
/** The finished replies of the open thread, oldest first. */
const replies = (page: Page) =>
  page.locator(".ez-chat-assistant:not(.ez-chat-live)");
const listen = (page: Page, nth: number) =>
  replies(page).nth(nth).getByRole("button", { name: "Écouter la réponse" });
const stopReading = (page: Page) =>
  page.getByRole("button", { name: "Arrêter la lecture" });

/** A Bot on the fake engine, opened, with `count` quick replies in its thread. */
async function botWithReplies(
  page: Page,
  request: APIRequestContext,
  prefix: string,
  count: number,
) {
  const name = `${prefix} ${Date.now().toString(36)}`;
  await character(request, name);
  await page.goto(TOOLS);
  await openThread(page, name);
  for (let i = 0; i < count; i++) {
    await say(page, `Bonjour ${i + 1}`);
    await expect(replies(page)).toHaveCount(i + 1);
  }
  return name;
}

test.beforeAll(() => mkdirSync(EVIDENCE, { recursive: true }));
test.afterEach(async ({ request }) => {
  for (const name of created.splice(0))
    for (const bot of (await view(request)).bots.filter(
      (b) => b.name === name,
    )) {
      const response = await request.post(`${TOOLS}/api/commands`, {
        headers: HEADERS,
        data: {
          type: "bot.delete",
          requestId: crypto.randomUUID(),
          botId: bot.id,
          confirmName: bot.name,
          expected: bot.deletion,
        },
      });
      expect(response.status(), await response.text()).toBe(200);
    }
});

test("le texte lu à voix haute n’a ni code, ni adresse de lien, ni marque Markdown", () => {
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
});

test("Écouter lit la réponse en français sans Markdown, puis le bouton revient à la fin", async ({
  page,
  request,
}) => {
  await fakeSynthesis(page);
  const name = `Lecture ${Date.now().toString(36)}`;
  await character(request, name);
  await page.goto(TOOLS);
  await openThread(page, name);
  // The slow reply repeats the request, so the Markdown below reaches the reply as written.
  await say(
    page,
    "réponse lente **importante** avec `code` et [la note](https://exemple.org/note)",
  );
  const live = page.locator(".ez-chat-live");
  await expect(live).toBeVisible();
  await expect(
    live.getByRole("button", { name: /lecture|Écouter/ }),
  ).toHaveCount(0);
  await expect(page.locator(".ez-chat-user [data-tts-message]")).toHaveCount(0);
  await expect(replies(page)).toHaveCount(1, { timeout: 15_000 });
  await page.screenshot({ path: `${EVIDENCE}/1-bouton-ecouter.png` });

  await listen(page, 0).click();
  const button = replies(page).nth(0).locator("[data-tts-message]");
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await expect(button).toHaveAccessibleName("Arrêter la lecture");
  await expect(page.locator(".ez-chat-dictation")).toContainText(
    "Lecture de la réponse à voix haute",
  );
  const { spoken } = await tts(page);
  expect(spoken).toHaveLength(1);
  expect(spoken[0]?.lang).toBe("fr-FR");
  expect(spoken[0]?.text).toContain(
    "réponse lente importante avec code et la note",
  );
  expect(spoken[0]?.text).not.toMatch(/[*`[\]]|https?:/);
  expect(spoken[0]?.text).toContain("Phrase 8 écrite pas à pas.");
  await page.screenshot({ path: `${EVIDENCE}/2-lecture-en-cours.png` });

  await endSpeech(page, 0);
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await expect(button).toHaveAccessibleName("Écouter la réponse");
  await expect(page.locator(".ez-chat-dictation")).toContainText(
    "Lecture terminée.",
  );
  expect((await tts(page)).cancels).toBe(0);
});

test("Arrêter la lecture coupe la voix tout de suite, et cacher la page aussi", async ({
  page,
  request,
}) => {
  await fakeSynthesis(page);
  await botWithReplies(page, request, "Arrêt", 1);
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
  // The `interrupted` error of the cancelled utterance is not a failure.
  await settle(page);
  await expect(page.getByRole("alert")).toHaveCount(0);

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
  expect(await tts(page)).toMatchObject({ cancels: 2 });
});

test("ouvrir le micro coupe la lecture, pour que la dictée n’entende pas la réponse", async ({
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

  // A late `end` from the cancelled first utterance, after its `interrupted` error.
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

test("changer de Bot coupe la lecture en cours", async ({ page, request }) => {
  await fakeSynthesis(page);
  await botWithReplies(page, request, "Changement", 1);
  await listen(page, 0).click();
  await expect(stopReading(page)).toBeVisible();

  // Mino comes with every space: no second Bot to make.
  await openThread(page, "Mino");
  await expect(stopReading(page)).toHaveCount(0);
  expect(await tts(page)).toMatchObject({ cancels: 1 });
  await settle(page);
  await expect(page.getByRole("alert")).toHaveCount(0);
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
  await botWithReplies(page, request, "Sans voix", 1);
  await listen(page, 0).click();
  await expect(page.getByRole("alert")).toContainText(
    "La lecture vocale n’est pas disponible dans ce navigateur",
  );
  await expect(listen(page, 0)).toHaveAttribute("aria-pressed", "false");
  await page.screenshot({ path: `${EVIDENCE}/3-non-pris-en-charge.png` });
  await say(page, "Encore une question");
  await expect(replies(page)).toHaveCount(2);
});
