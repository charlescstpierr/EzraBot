import { expect, test, type Page } from "@playwright/test";
import { build } from "esbuild";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadMascots, type EngineOutcome } from "../server/src/domain";
import type { Engine, RunInput } from "../server/src/engine";
import { createHttpServer } from "../server/src/http";
import { openStore } from "../server/src/store";
import { createWorker } from "../server/src/worker";

const root = fileURLToPath(new URL("..", import.meta.url));
const CSRF = "chat-cleanup-test-token";

type Call = { input: RunInput; finish(outcome: EngineOutcome): void };

function heldEngine() {
  const calls: Call[] = [];
  const waiters: ((call: Call) => void)[] = [];
  const engine: Engine = {
    status: () => ({ state: "unavailable", message: "Moteur du test." }),
    catalog: async () => engine.status(),
    onUsage: () => () => {},
    run: (input) =>
      new Promise<EngineOutcome>((resolve) => {
        const departure = input.depart();
        if (!departure.ok) {
          resolve({
            kind: "failed",
            code: "admission_refused",
            message: departure.reason,
          });
          return;
        }
        input.signal.addEventListener(
          "abort",
          () => resolve({ kind: "cancelled" }),
          { once: true },
        );
        const call = { input, finish: resolve };
        const waiter = waiters.shift();
        if (waiter) waiter(call);
        else calls.push(call);
      }),
    close: async () => {},
  };
  const next = () =>
    new Promise<Call>((resolve) => {
      const call = calls.shift();
      if (call) resolve(call);
      else waiters.push(resolve);
    });
  return { engine, next };
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

async function openThread(page: Page) {
  const dir = mkdtempSync(join(tmpdir(), "ezrabot-chat-cleanup-"));
  const store = openStore({
    path: join(dir, "mino.sqlite"),
    mascots: loadMascots(join(root, "server/assets/mascots.json")),
  });
  const chat = heldEngine();
  const worker = createWorker({
    store,
    engines: { chat: chat.engine, doc: heldEngine().engine },
  });
  const port = await freePort();
  const server = createHttpServer({
    store,
    worker,
    engine: chat.engine,
    port,
    root: join(root, "server"),
    csrfToken: CSRF,
    longPollMs: 2000,
  });
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
  const origin = `http://127.0.0.1:${port}`;
  const bundle = await build({
    entryPoints: [join(root, "tests/fixtures/documents-harness.tsx")],
    bundle: true,
    format: "esm",
    target: "es2022",
    jsx: "automatic",
    write: false,
    outdir: "out",
    logLevel: "silent",
  });
  const file = (extension: string) =>
    bundle.outputFiles.find((each) => each.path.endsWith(extension))?.text ??
    "";
  await page.route(`${origin}/__documents**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith(".js"))
      return route.fulfill({
        contentType: "text/javascript",
        body: file(".js"),
      });
    if (path.endsWith(".css"))
      return route.fulfill({ contentType: "text/css", body: file(".css") });
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html lang="fr"><head><meta charset="UTF-8"><meta name="mino-csrf" content="${CSRF}"><link rel="stylesheet" href="/__documents/harness.css"></head><body><div id="root"></div><script type="module" src="/__documents/harness.js"></script></body></html>`,
    });
  });
  return {
    chat,
    send(text: string) {
      const outcome = store.dispatch(
        {
          type: "message.send",
          botId: "mino",
          text,
          attachments: [],
          requestId: randomUUID(),
        },
        { activeWorkIds: worker.activeWorkIds },
      );
      if (!outcome.ok || outcome.result.kind !== "message")
        throw new Error("message not recorded");
      worker.sync();
      return page.locator(`[data-work-id="${outcome.result.workId}"]`);
    },
    open: () => page.goto(`${origin}/__documents`),
    async close() {
      await worker.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("une réponse de chat sans document ne parle pas de version, un vrai document garde la sienne", async ({
  page,
}) => {
  const thread = await openThread(page);
  try {
    const first = thread.send("Bonjour");
    const call = await thread.chat.next();
    const second = thread.send("Rédige une note courte");
    await thread.open();

    await expect(first).toHaveAttribute("data-state", "running");
    await expect(second).toHaveAttribute("data-state", "pending");
    await expect(first).not.toContainText("version enregistrée");
    await expect(second).not.toContainText("version enregistrée");

    call.finish({
      kind: "failed",
      code: "turn_failed",
      message: "Échec synthétique.",
    });
    await expect(first).toHaveAttribute("data-state", "failed");
    await expect(first).not.toContainText("version enregistrée");

    (await thread.chat.next()).finish({
      kind: "succeeded",
      reply: {
        reply: "Voici la note.",
        deliverable: { title: "Note courte", body: "Texte de la note." },
      },
      used: { model: "gpt-test", effort: "low", speed: "standard" },
      threadId: "thread-1",
      turnId: "turn-1",
    });
    await expect(second).toHaveAttribute("data-state", "review");
    await expect(second.locator(".ez-doc-label")).toHaveText("Document");
    await expect(second).toContainText("Version 1 enregistrée.");
  } finally {
    await thread.close();
  }
});

test("le bouton « + » devient « × » quand le menu d’ajout est ouvert", async ({
  page,
}) => {
  await page.goto("/");
  const plus = page.getByRole("button", { name: "Ajouter", exact: true });
  const icon = (name: "plus" | "x") => plus.locator(`svg.lucide-${name}`);
  await expect(icon("plus")).toBeVisible();
  await expect(icon("x")).toHaveCount(0);

  await plus.click();
  await expect(plus).toHaveAttribute("aria-expanded", "true");
  await expect(icon("x")).toBeVisible();
  await expect(icon("plus")).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(plus).toHaveAttribute("aria-expanded", "false");
  await expect(plus).toBeFocused();
  await expect(icon("plus")).toBeVisible();

  await plus.click();
  await expect(icon("x")).toBeVisible();
  await plus.click();
  await expect(plus).toHaveAttribute("aria-expanded", "false");
  await expect(icon("plus")).toBeVisible();
  await expect(icon("x")).toHaveCount(0);
});
