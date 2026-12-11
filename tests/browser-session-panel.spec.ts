import { expect, test, type Page } from "@playwright/test";
import { build } from "esbuild";
import { join } from "node:path";

// The panel alone, over a fake fetch the test answers by hand: no server, no container. Each test holds one reply
// while the person switches, unmounts or gives the session back, then checks what the panel sent.
// A loopback origin keeps the page a secure context, which `crypto.randomUUID` needs. Every request stays in `page.route`.
const ORIGIN = "http://127.0.0.1:4399/__bss";
const root = join(import.meta.dirname, "..");
const ENTRY = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { BrowserSessionPanel } from "./src/browser-session/panel.tsx";

const calls = [];
const held = [];
const auto = {};
const view = (id) => ({ id, mode: "observing", generation: 1, url: "https://example.com/", viewerCount: 0, lastActivityAt: 0, hasFrame: false, frameSeq: 0 });
const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
window.fetch = async (url, init = {}) => {
  const path = new URL(url, location.href).pathname;
  const kind = path.split("/").at(-1);
  calls.push({ method: init.method ?? "GET", path, body: init.body ? JSON.parse(init.body) : null });
  if (kind === "stream") {
    const body = new ReadableStream({ start(controller) { init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError"))); } });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }
  if (auto[kind]) return json(auto[kind]);
  return new Promise((resolve) => held.push({ kind, answer: (body) => resolve(json(body)) }));
};
const app = createRoot(document.getElementById("root"));
app.render(createElement(BrowserSessionPanel, { csrfToken: "t", sessions: [view("s1"), view("s2")] }));
window.__bss = {
  calls,
  auto,
  held: () => held.map(({ kind }) => kind),
  answer(kind, body) { const at = held.findIndex((call) => call.kind === kind); held.splice(at, 1)[0].answer(body); },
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

async function open(page: Page) {
  const js = await harness();
  await page.route(`${ORIGIN}/**`, (route) =>
    route.request().url().endsWith(".js")
      ? route.fulfill({ contentType: "text/javascript", body: js })
      : route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html lang="fr"><body><div id="root"></div><script type="module" src="/__bss/panel.js"></script></body></html>`,
        }),
  );
  await page.goto(`${ORIGIN}/`);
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
