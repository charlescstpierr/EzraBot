import { largePng, readDecodes, watchDecodes } from "./fixtures/browser-frame";
import { expect, test, type Page } from "@playwright/test";
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The panel alone, over a fake fetch the test answers by hand: no server, no container. Each test holds one reply
// while the person switches, unmounts or gives the session back, then checks what the panel sent.
// A loopback origin keeps the page a secure context, which `crypto.randomUUID` needs. Every request stays in `page.route`.
const ORIGIN = "http://127.0.0.1:4399/__bss";
const root = join(import.meta.dirname, "..");
const TARGET = {
  role: "button",
  name: "Payer",
  context: "Commande 47",
  box: { x: 320, y: 160, width: 128, height: 40 },
};
const ENTRY = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { BrowserSessionPanel } from "./src/browser-session/panel.tsx";
import { binaryEvent, patchEvent } from "./tests/fixtures/browser-frame";
import { BROWSER_STREAM_BINARY, BROWSER_STREAM_PATCH } from "./server/src/browser-session-transport";

const query = new URLSearchParams(location.search);
const v2 = query.has("v2");
const binary = v2 || query.has("binary");
const calls = [];
const held = [];
const auto = {};
const streams = {};
const view = (id) => ({ id, mode: "observing", generation: 1, url: "https://example.com/", viewerCount: 0, lastActivityAt: 0, hasFrame: false, frameSeq: 0 });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
window.fetch = async (url, init = {}) => {
  const path = new URL(url, location.href).pathname;
  const kind = path.split("/").at(-1);
  calls.push({ method: init.method ?? "GET", path, body: init.body ? JSON.parse(init.body) : null });
  if (kind === "stream") {
    if (window.__bss.refuseStreams) return json({ ok: false, error: "Flux refusé." }, 403);
    const body = new ReadableStream({ start(controller) { streams[path.split("/").at(-2)] = controller; init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError"))); } });
    return new Response(body, { headers: { "content-type": v2 ? BROWSER_STREAM_PATCH : binary ? BROWSER_STREAM_BINARY : "text/event-stream" } });
  }
  if (auto[kind]) return json(auto[kind]);
  return new Promise((resolve) => held.push({ kind, answer: (body) => resolve(json(body)) }));
};
const app = createRoot(document.getElementById("root"));
const asked = query.get("asked");
const receiptState = query.get("receipt");
const receipt = receiptState && { id: "rcp_1", action: "click", state: receiptState, sentAt: "2026-12-20T15:04:05.000Z", endedAt: "2026-12-20T15:04:06.000Z", locked: receiptState === "unknown" };
const listed = query.has("fetch") ? undefined : [view("s1"), view("s2")]
  .map((session) => session.id === asked ? { ...session, approval: { id: "b1", action: "click", detail: "Cliquer sur « Payer »", requestedAt: 0, target: ${JSON.stringify(TARGET)} } } : session)
  .map((session) => ({ ...session, receipt: session.id === "s1" && receipt ? receipt : null }));
app.render(createElement(BrowserSessionPanel, { csrfToken: "t", sessions: listed }));
window.__bss = {
  calls,
  auto,
  refuseStreams: query.has("refuse"),
  held: () => held.map(({ kind }) => kind),
  answer(kind, body) { const at = held.findIndex((call) => call.kind === kind); held.splice(at, 1)[0].answer(body); },
  end(id) { streams[id].close(); },
  push(id, event, data) { streams[id].enqueue(binary ? binaryEvent(event, data) : new TextEncoder().encode("event: " + event + "\\ndata: " + JSON.stringify(data) + "\\n\\n")); },
  patch(id, frameSeq, from, to) { streams[id].enqueue(patchEvent(frameSeq, from, to)); },
  unmount: () => app.unmount(),
};
`;

let bundle: Promise<string> | undefined;
const harness = () =>
  (bundle ??= build({
    stdin: { contents: ENTRY, resolveDir: root, loader: "jsx" },
    bundle: true,
    format: "esm",
    target: "es2022",
    jsx: "automatic",
    write: false,
    outdir: "out",
    logLevel: "silent",
    loader: { ".css": "empty" },
  }).then((result) => result.outputFiles[0]!.text));

const LEASE = {
  leaseId: "lease-1",
  generation: 3,
  acquiredAt: "2026-12-06T00:00:00.000Z",
};
const control = (id: string) => ({ ...LEASE_VIEW, id });
const LEASE_VIEW = {
  mode: "control",
  generation: 3,
  url: "https://example.com/",
  viewerCount: 1,
  lastActivityAt: 0,
  hasFrame: false,
  frameSeq: 0,
};

type Call = {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
};
const calls = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __bss: { calls: Call[] } }).__bss.calls,
  );
const held = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __bss: { held(): string[] } }).__bss.held(),
  );
const answer = (page: Page, kind: string, body: unknown) =>
  page.evaluate(
    ([kind, body]) =>
      (
        window as unknown as {
          __bss: { answer(kind: unknown, body: unknown): void };
        }
      ).__bss.answer(kind, body),
    [kind, body] as const,
  );

async function load(page: Page, search = "") {
  const js = await harness();
  await page.route(`${ORIGIN}/**`, (route) =>
    route.request().url().endsWith(".js")
      ? route.fulfill({ contentType: "text/javascript", body: js })
      : route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html lang="fr"><body><div id="root"></div><script type="module" src="/__bss/panel.js"></script></body></html>`,
        }),
  );
  await page.goto(`${ORIGIN}/${search}`);
}

async function open(page: Page) {
  await load(page);
  await page.getByRole("button", { name: /^s1/ }).click();
  await expect(
    page.getByRole("button", { name: "Prendre la main" }),
  ).toBeEnabled();
}

const releases = async (page: Page) =>
  (await calls(page)).filter((call) => call.path.endsWith("/release"));

for (const leave of ["switch", "unmount"] as const) {
  test(`a takeover reply that lands after a ${leave} gives the lease back at once and keeps nothing`, async ({
    page,
  }) => {
    await open(page);
    await page.getByRole("button", { name: "Prendre la main" }).click();
    await expect.poll(() => held(page)).toEqual(["takeover"]);
    if (leave === "switch")
      await page.getByRole("button", { name: /^s2/ }).click();
    else
      await page.evaluate(() =>
        (window as unknown as { __bss: { unmount(): void } }).__bss.unmount(),
      );
    await answer(page, "takeover", {
      ok: true,
      lease: LEASE,
      session: control("s1"),
    });

    await expect
      .poll(() => releases(page))
      .toEqual([
        {
          method: "POST",
          path: "/api/browser-sessions/s1/release",
          body: { leaseId: "lease-1" },
        },
      ]);
    if (leave === "switch") {
      await expect(
        page.getByRole("button", { name: "Rendre la main", exact: true }),
      ).toHaveCount(0);
      await expect(page.getByRole("note")).toContainText(
        "Mode observation uniquement",
      );
    }
  });
}

test("keys queued behind a slow input are never sent once the person gives the session back", async ({
  page,
}) => {
  await open(page);
  await page.evaluate(
    (reply) => {
      (
        window as unknown as { __bss: { auto: Record<string, unknown> } }
      ).__bss.auto.takeover = reply;
    },
    { ok: true, lease: LEASE, session: control("s1") },
  );
  await page.getByRole("button", { name: "Prendre la main" }).click();
  const screen = page.getByRole("figure", {
    name: "Page isolée sous votre contrôle",
  });
  await screen.focus();
  await page.keyboard.type("abc");
  await expect.poll(() => held(page)).toEqual(["input"]);

  await page
    .getByRole("button", { name: "Rendre la main", exact: true })
    .click();
  await expect.poll(() => held(page)).toEqual(["input", "release"]);
  await answer(page, "release", {
    ok: true,
    session: { ...control("s1"), mode: "observing", generation: 4 },
  });
  await answer(page, "input", { ok: true });
  await page.waitForTimeout(200);

  const sent = await calls(page);
  const inputs = sent.filter((call) => call.path.endsWith("/input"));
  expect(inputs.map((call) => call.body?.text)).toEqual(["a"]);
  const released = sent.findIndex((call) => call.path.endsWith("/release"));
  expect(
    sent.slice(released).filter((call) => call.path.endsWith("/input")),
  ).toEqual([]);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

const FRAME = {
  frameSeq: 1,
  width: 1,
  height: 1,
  capturedAt: 0,
  png: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
};
const asking = (id: string, approvalId: string, detail: string) => ({
  id,
  mode: "observing",
  generation: 1,
  url: "https://example.com/",
  viewerCount: 1,
  lastActivityAt: 0,
  hasFrame: true,
  frameSeq: 1,
  approval: { id: approvalId, action: "click", detail, requestedAt: 0, target: TARGET },
});
const PAY = "Cliquer sur « Payer »";

const push = (page: Page, id: string, event: string, data: unknown) =>
  page.evaluate(
    ([id, event, data]) =>
      (
        window as unknown as {
          __bss: { push(id: unknown, event: unknown, data: unknown): void };
        }
      ).__bss.push(id, event, data),
    [id, event, data] as const,
  );
const patch = (page: Page, id: string, frameSeq: number, from: string, to: string) =>
  page.evaluate(
    (args) => (window as unknown as { __bss: { patch(...args: unknown[]): void } }).__bss.patch(...args),
    [id, frameSeq, from, to],
  );
async function rgbAt(page: Page, box: { x: number; y: number }, x: number, y: number) {
  const shot = await page.screenshot({ clip: { x: box.x + x, y: box.y + y, width: 1, height: 1 } });
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const context = new OffscreenCanvas(1, 1).getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    return [...context.getImageData(0, 0, 1, 1).data.subarray(0, 3)];
  }, shot.toString("base64"));
}
const isRed = ([r, g, b]: number[]) => r! > 200 && g! < 60 && b! < 60;
const answers = async (page: Page) =>
  (await calls(page))
    .filter((call) => call.path.endsWith("/approval"))
    .map((call) => ({ path: call.path, ...call.body }));
const streamOpened = (page: Page, id: string) =>
  expect
    .poll(async () =>
      (await calls(page)).some(
        (call) => call.path === `/api/browser-sessions/${id}/stream`,
      ),
    )
    .toBe(true);

async function showFrame(page: Page, id: string) {
  await streamOpened(page, id);
  await push(page, id, "session", asking(id, "b1", PAY));
  await push(page, id, "frame", FRAME);
  const screen = page.getByRole("img", {
    name: `Écran de la session ${id}, trame 1`,
  });
  await expect
    .poll(() =>
      screen.evaluate(
        (img: HTMLImageElement) => img.complete && img.naturalWidth,
      ),
    )
    .toBe(1);
  return screen;
}

const request = (page: Page) =>
  page.getByRole("group", { name: "Action du Bot à approuver" });
const consent = (page: Page) =>
  page
    .getByRole("group", { name: "Approuver l’action du Bot" })
    .getByRole("button", { name: "Approuver", exact: true });

test("a gesture with no reliable answer shows its receipt, and « débloquer » sends that receipt once the person checked the page", async ({
  page,
}) => {
  await load(page, "?receipt=unknown");
  await expect(page.getByRole("button", { name: /^s1/ })).toContainText("geste à vérifier");
  await expect(page.getByRole("button", { name: /^s2/ })).not.toContainText("geste à vérifier");
  await page.getByRole("button", { name: /^s1/ }).click();
  const receipt = page.getByRole("status", { name: "Reçu du dernier geste du Bot" });
  await expect(receipt).toContainText("Dernier clic du Bot");
  await expect(receipt).toContainText("sans réponse fiable : il a peut-être agi.");
  await receipt.getByRole("button", { name: "J’ai vérifié la page : débloquer" }).click();
  await expect
    .poll(async () => (await calls(page)).filter((call) => call.path.endsWith("/unlock")))
    .toEqual([{ method: "POST", path: "/api/browser-sessions/s1/unlock", body: { receiptId: "rcp_1" } }]);
});

test("on the watched session, the receipt follows the stream: « débloquer » appears with an unknown gesture and leaves with the unlock reply", async ({
  page,
}) => {
  const RECEIPT = { id: "rcp_1", action: "click", sentAt: "2026-12-20T15:04:05.000Z" };
  const sent = { ...RECEIPT, state: "sent", endedAt: null, locked: true };
  const unknown = { ...RECEIPT, state: "unknown", endedAt: "2026-12-20T15:04:06.000Z", locked: true };
  const watched = (receipt: unknown) => ({ ...LEASE_VIEW, id: "s1", mode: "observing", receipt });
  await load(page);
  await page.getByRole("button", { name: /^s1/ }).click();
  await streamOpened(page, "s1");
  const receipt = page.getByRole("status", { name: "Reçu du dernier geste du Bot" });
  const unlock = receipt.getByRole("button", { name: "J’ai vérifié la page : débloquer" });
  await push(page, "s1", "session", watched(sent));
  await expect(receipt).toContainText("envoyé, réponse en attente.");
  await expect(unlock).toHaveCount(0);
  await push(page, "s1", "session", watched(unknown));
  await expect(unlock).toBeVisible();
  await expect(page.getByRole("button", { name: /^s1/ })).toContainText("geste à vérifier");
  await unlock.click();
  await expect.poll(() => held(page)).toContain("unlock");
  await answer(page, "unlock", { ok: true, session: watched({ ...unknown, locked: false }) });
  await expect(unlock).toHaveCount(0);
  await expect(receipt).toContainText("sans réponse fiable : il a peut-être agi.");
  await expect(page.getByRole("button", { name: /^s1/ })).not.toContainText("geste à vérifier");
});

test("a click with no effect seen reads « à vérifier », and a seen change never reads as a success outside the page; neither offers an unlock", async ({
  page,
}) => {
  for (const [state, words] of [
    ["unverified", "transmis, aucun effet constaté sur la page : à vérifier."],
    ["observed", "Ce changement ne prouve pas que l’action a réussi hors de la page."],
  ] as const) {
    await load(page, `?receipt=${state}`);
    await page.getByRole("button", { name: /^s1/ }).click();
    const receipt = page.getByRole("status", { name: "Reçu du dernier geste du Bot" });
    await expect(receipt).toContainText(words);
    await expect(receipt.getByRole("button")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^s1/ })).not.toContainText("geste à vérifier");
  }
});

test("the panel marks the requested target only on its own painted session", async ({ page }) => {
  await load(page, "?asked=s2");
  await expect(request(page)).toContainText(TARGET.context);
  const mark = page.locator(".ez-bss-screen .ez-bss-target-mark");
  await expect(mark).toHaveCount(0);
  await request(page).getByRole("button", { name: "Regarder la page" }).click();
  await showFrame(page, "s2");
  await expect(mark).toHaveCount(1);
  await expect(page.getByRole("group", { name: "Approuver l’action du Bot" })).toContainText(TARGET.context);
  await push(page, "s2", "session", { ...asking("s2", "b1", PAY), approval: null });
  await expect(mark).toHaveCount(0);
  await expect(consent(page)).toHaveCount(0);
});

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true });

  test("a second tap where « Regarder la page » was never approves, even once the frame is shown; a tap on « Approuver » under the frame does", async ({
    page,
  }) => {
    await load(page, "?asked=s2");
    const look = request(page).getByRole("button", {
      name: "Regarder la page",
    });
    const box = (await look.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.touchscreen.tap(x, y);
    const screen = await showFrame(page, "s2");
    await page.touchscreen.tap(x, y);
    await page.touchscreen.tap(x, y);
    expect(await answers(page)).toEqual([]);

    const shown = (await screen.boundingBox())!;
    const approve = consent(page);
    await expect(approve).toBeVisible();
    await expect(
      page.getByRole("group", { name: "Approuver l’action du Bot" }),
    ).toContainText(PAY);
    expect((await approve.boundingBox())!.y).toBeGreaterThanOrEqual(
      shown.y + shown.height,
    );
    await approve.tap();
    expect(await answers(page)).toEqual([
      {
        path: "/api/browser-sessions/s2/approval",
        approvalId: "b1",
        approve: true,
      },
    ]);
  });
});

test("holding Enter on « Regarder la page » never approves, even once the frame is shown; Enter on « Approuver » under the frame does", async ({
  page,
}) => {
  await load(page, "?asked=s2");
  await request(page).getByRole("button", { name: "Regarder la page" }).focus();
  await page.keyboard.down("Enter");
  await showFrame(page, "s2");
  for (let repeat = 0; repeat < 3; repeat += 1)
    await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await page.keyboard.press("Enter");
  expect(await answers(page)).toEqual([]);

  await consent(page).focus();
  await page.keyboard.press("Enter");
  expect(await answers(page)).toEqual([
    {
      path: "/api/browser-sessions/s2/approval",
      approvalId: "b1",
      approve: true,
    },
  ]);
});

test("with the stream refused, no tap or key approves, and « Refuser » still answers without the page", async ({
  page,
}) => {
  await load(page, "?asked=s2&refuse");
  const card = request(page);
  const look = card.getByRole("button", { name: "Regarder la page" });
  await look.focus();
  await page.keyboard.down("Enter");
  await expect(page.getByRole("alert")).toHaveText("Flux refusé.");
  for (let repeat = 0; repeat < 3; repeat += 1)
    await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await look.click();
  await look.click();
  await expect(
    page.getByRole("button", { name: "Approuver", exact: true }),
  ).toHaveCount(0);
  expect(await answers(page)).toEqual([]);

  await card.getByRole("button", { name: "Refuser" }).click();
  expect(await answers(page)).toEqual([
    {
      path: "/api/browser-sessions/s2/approval",
      approvalId: "b1",
      approve: false,
    },
  ]);
});

test("refusing another session’s request, or a reply that lands after a switch, never hides that session’s next request", async ({
  page,
}) => {
  const list = (a: string, b: string) => ({
    ok: true,
    sessions: [
      asking("s1", a, `Demande ${a}`),
      asking("s2", b, `Demande ${b}`),
    ],
  });
  await load(page, "?fetch");
  await expect.poll(() => held(page)).toEqual(["browser-sessions"]);
  await answer(page, "browser-sessions", list("a1", "b1"));
  await page.getByRole("button", { name: /^s1/ }).click();
  await streamOpened(page, "s1");
  const card = (detail: string) =>
    request(page).filter({ hasText: `Demande ${detail}` });

  await card("b1").getByRole("button", { name: "Refuser" }).click();
  await answer(page, "approval", {
    ok: true,
    session: { ...asking("s2", "b1", ""), approval: null },
  });
  await expect.poll(() => held(page)).toEqual(["browser-sessions"]);
  await answer(page, "browser-sessions", list("a1", "b2"));
  await expect(card("b2")).toBeVisible();

  await card("a1").getByRole("button", { name: "Refuser" }).click();
  await page.getByRole("button", { name: /^s2/ }).click();
  await answer(page, "approval", {
    ok: true,
    session: { ...asking("s1", "a1", ""), approval: null },
  });
  await expect.poll(() => held(page)).toEqual(["browser-sessions"]);
  await answer(page, "browser-sessions", list("a2", "b2"));
  await expect(card("a2")).toBeVisible();
  await expect(card("b2")).toBeVisible();
});

test("after the stream ends, « Approuver » waits for a frame from the new stream, even an identical one", async ({
  page,
}) => {
  await load(page, "?asked=s2");
  const look = request(page).getByRole("button", { name: "Regarder la page" });
  await look.click();
  await showFrame(page, "s2");
  await expect(consent(page)).toBeVisible();

  await page.evaluate(() =>
    (window as unknown as { __bss: { end(id: string): void } }).__bss.end("s2"),
  );
  await expect(consent(page)).toHaveCount(0);
  await expect(look).toBeEnabled();
  await page.evaluate(() => {
    (window as unknown as { __bss: { calls: Call[] } }).__bss.calls.length = 0;
  });
  await look.click();
  await streamOpened(page, "s2");
  await push(page, "s2", "session", asking("s2", "b1", PAY));
  await expect(page.getByRole("figure")).toContainText(
    "En attente de la première image…",
  );
  await expect(consent(page)).toHaveCount(0);
  await showFrame(page, "s2");
  await expect(consent(page)).toBeVisible();
  expect(await answers(page)).toEqual([]);
});

test("a late refusal cannot replace the next request on a newly opened stream", async ({
  page,
}) => {
  await load(page, "?asked=s2");
  await page.getByRole("button", { name: /^s1/ }).click();
  await streamOpened(page, "s1");
  await request(page).getByRole("button", { name: "Refuser" }).click();
  await page.getByRole("button", { name: /^s2/ }).click();
  await streamOpened(page, "s2");
  await push(page, "s2", "session", asking("s2", "b2", "Ouvrir la carte"));
  await push(page, "s2", "frame", FRAME);
  await expect(consent(page)).toBeVisible();
  await answer(page, "approval", {
    ok: true,
    session: { ...asking("s2", "b1", ""), approval: null },
  });
  await expect(request(page)).toContainText("Ouvrir la carte");
  await consent(page).click();
  expect(await answers(page)).toEqual([
    {
      path: "/api/browser-sessions/s2/approval",
      approvalId: "b1",
      approve: false,
    },
    {
      path: "/api/browser-sessions/s2/approval",
      approvalId: "b2",
      approve: true,
    },
  ]);
});

test("a person in control cannot wake an already active session", async ({
  page,
}) => {
  await open(page);
  await streamOpened(page, "s1");
  await push(page, "s1", "frame", FRAME);
  await expect(page.getByRole("img")).toBeVisible();
  await page.getByRole("button", { name: "Prendre la main" }).click();
  await answer(page, "takeover", {
    ok: true,
    lease: LEASE,
    session: control("s1"),
  });
  await expect(
    page.getByRole("button", { name: "Rendre la main" }),
  ).toBeEnabled();
  await expect(page.getByRole("button", { name: "Réveiller" })).toBeDisabled();
  await expect(page.getByRole("img")).toBeVisible();
});

test("a large frame is painted on a canvas that keeps the approval, the clicks, the letterbox and the session switch", async ({
  page,
}) => {
  await load(page, "?asked=s1");
  await page.addStyleTag({
    content: `${readFileSync(join(root, "src/browser-session/style.css"), "utf8")}
.ez-bss-screen { width: 800px; height: 800px; aspect-ratio: auto; }`,
  });
  await request(page).getByRole("button", { name: "Regarder la page" }).click();
  await streamOpened(page, "s1");
  const png = await page.evaluate(largePng, "#ff0000");
  await push(page, "s1", "session", asking("s1", "b1", PAY));
  await push(page, "s1", "frame", { frameSeq: 1, width: 1280, height: 800, capturedAt: 0, png });
  const screen = page.getByRole("img", { name: "Écran de la session s1, trame 1" });
  await expect(screen).toHaveJSProperty("tagName", "CANVAS");
  await expect(consent(page)).toBeVisible();
  await expect(page.locator(".ez-bss-screen .ez-bss-target-mark")).toHaveCount(1);

  const box = (await screen.boundingBox())!;
  expect(isRed(await rgbAt(page, box, box.width / 2, box.height / 2))).toBe(true);
  expect(isRed(await rgbAt(page, box, box.width / 2, box.height / 16))).toBe(false);

  await page.getByRole("button", { name: "Prendre la main" }).click();
  await answer(page, "takeover", { ok: true, lease: LEASE, session: control("s1") });
  await expect(page.getByRole("note")).toContainText("Contrôle humain");
  await screen.click({ position: { x: box.width / 2, y: box.height / 16 } });
  await screen.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await expect.poll(() => held(page)).toEqual(["input"]);
  const inputs = (await calls(page)).filter((call) => call.path.endsWith("/input"));
  expect(inputs.map((call) => call.body)).toEqual([
    {
      kind: "mouse",
      type: "click",
      x: expect.any(Number),
      y: expect.any(Number),
      leaseId: LEASE.leaseId,
      generation: LEASE.generation,
    },
  ]);
  expect(Math.abs((inputs[0]!.body!.x as number) - 640)).toBeLessThanOrEqual(2);
  expect(Math.abs((inputs[0]!.body!.y as number) - 400)).toBeLessThanOrEqual(2);

  await page.getByRole("button", { name: /^s2/ }).click();
  await expect(page.getByRole("img")).toHaveCount(0);
  await expect(page.locator("figure")).toContainText("En attente de la première image…");
});

test("switching from a small image to a canvas hides approval until the new pixels are ready", async ({ page }) => {
  await load(page, "?asked=s1");
  await request(page).getByRole("button", { name: "Regarder la page" }).click();
  await showFrame(page, "s1");
  await expect(consent(page)).toBeVisible();
  const gate = await page.evaluateHandle(() => {
    const decode = window.createImageBitmap.bind(window);
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    Object.assign(window, { async createImageBitmap(source: ImageBitmapSource) { await wait; return decode(source); } });
    return { release };
  });
  const png = await page.evaluate(largePng, "#ff0000");
  await push(page, "s1", "frame", { frameSeq: 2, width: 1280, height: 800, capturedAt: 0, png });
  await expect(page.locator(".ez-bss-screen canvas")).toBeVisible();
  expect(await consent(page).isVisible()).toBe(false);
  await gate.evaluate((g) => g.release());
  await expect(consent(page)).toBeVisible();
});

test("over the binary stream a large frame is painted on a canvas that keeps the approval and maps clicks to the page", async ({ page }) => {
  await load(page, "?asked=s1&binary");
  await request(page).getByRole("button", { name: "Regarder la page" }).click();
  await streamOpened(page, "s1");
  const png = await page.evaluate(largePng, "#ff0000");
  await push(page, "s1", "session", asking("s1", "b1", PAY));
  await push(page, "s1", "frame", { frameSeq: 1, width: 1280, height: 800, capturedAt: 0, png });
  const screen = page.getByRole("img", { name: "Écran de la session s1, trame 1" });
  await expect(screen).toHaveJSProperty("tagName", "CANVAS");
  await expect(consent(page)).toBeVisible();
  await expect(page.locator(".ez-bss-screen .ez-bss-target-mark")).toHaveCount(1);

  await page.getByRole("button", { name: "Prendre la main" }).click();
  await answer(page, "takeover", { ok: true, lease: LEASE, session: control("s1") });
  await expect(page.getByRole("note")).toContainText("Contrôle humain");
  const box = (await screen.boundingBox())!;
  await screen.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await expect.poll(() => held(page)).toEqual(["input"]);
  const input = (await calls(page)).find((call) => call.path.endsWith("/input"))!.body!;
  expect(Math.abs((input.x as number) - 640)).toBeLessThanOrEqual(2);
  expect(Math.abs((input.y as number) - 400)).toBeLessThanOrEqual(2);
});

test("over v2 the first frame comes whole, a changed frame as a patch, and an unchanged or earlier one moves the frame number without a decode", async ({ page }) => {
  await page.addInitScript(watchDecodes);
  await load(page, "?v2");
  await page.getByRole("button", { name: /^s1/ }).click();
  await streamOpened(page, "s1");
  const red = await page.evaluate(largePng, "#ff0000");
  const green = await page.evaluate(largePng, "#00ff00");
  await push(page, "s1", "session", { ...LEASE_VIEW, id: "s1", mode: "observing" });
  await push(page, "s1", "frame", { frameSeq: 1, width: 1280, height: 800, capturedAt: 0, png: red });
  const screen = (seq: number) => page.getByRole("img", { name: `Écran de la session s1, trame ${seq}` });
  await expect(screen(1)).toHaveJSProperty("tagName", "CANVAS");
  const box = (await screen(1).boundingBox())!;
  const middle = () => rgbAt(page, box, box.width / 2, box.height / 2);
  await expect.poll(async () => isRed(await middle())).toBe(true);

  await patch(page, "s1", 2, red, green);
  await expect(screen(2)).toBeVisible();
  await expect.poll(middle).toEqual([0, 255, 0]);
  await patch(page, "s1", 3, green, green);
  await expect(screen(3)).toBeVisible();
  expect(await middle()).toEqual([0, 255, 0]);
  await patch(page, "s1", 4, green, red);
  await expect(screen(4)).toBeVisible();
  await expect.poll(async () => isRed(await middle())).toBe(true);
  expect((await calls(page)).filter((call) => call.path.endsWith("/stream"))).toHaveLength(1);
  const { closedEarly, decoders } = await readDecodes(page);
  expect(closedEarly).toBe(0);
  expect(decoders, "frames 3 and 4 have the bytes of frames 2 and 1").toHaveLength(2);
  for (const { bytes, ...decoder } of decoders) {
    expect(decoder).toEqual({ type: "image/png", preferAnimation: false, transfer: 0, closed: true, images: 1, open: 0 });
    expect(bytes).toBeGreaterThanOrEqual(768 * 1024);
  }
});
