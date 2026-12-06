import { spawn, type ChildProcess } from "node:child_process";
import { expect, test } from "@playwright/test";

// The real compiled store, HTTP server and channel runtime, started by tests/fixtures/channels-server.mjs.
// Telegram runs against a local fake Bot API; Slack has tokens but an empty allowlist. Every value is synthetic.

const QA = "http://127.0.0.1:4394";
const TOKENS = [
  "QA-synthetic-token",
  "xapp-1-QA-synthetic",
  "xoxb-1-QA-synthetic",
  "123456789",
  "-1001234567890",
];
// Set to save the full-window desktop capture outside the repository, e.g. in the agent's notes folder.
const SHOT = process.env.EZRABOT_CHANNELS_SHOT;

test.use({ viewport: { width: 1440, height: 1000 } });

let server: ChildProcess;
test.beforeAll(async () => {
  server = spawn(process.execPath, ["tests/fixtures/channels-server.mjs"], {
    stdio: "inherit",
  });
  await expect
    .poll(
      () =>
        fetch(`${QA}/api/view`).then(
          (r) => r.ok,
          () => false,
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
});
test.afterAll(async () => {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise((done) => server.once("exit", done));
  server.kill("SIGTERM");
  const timer = setTimeout(() => server.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
});

test("la Gouvernance montre Telegram et Slack sans secret, et arrête puis redémarre Telegram", async ({
  page,
}) => {
  await page.goto(QA);
  await page.getByRole("button", { name: "Gouvernance", exact: true }).click();
  await page.getByRole("tab", { name: "Canaux externes" }).click();

  const telegram = page.getByRole("article", { name: "Canal Telegram" });
  const slack = page.getByRole("article", { name: "Canal Slack" });
  await expect(telegram.getByText("En marche")).toBeVisible();
  await expect(telegram.getByText("2 identifiants autorisés")).toBeVisible();
  await expect(telegram.getByText("chat:-1••••90")).toBeVisible();
  await expect(telegram.getByText("user:12••••89")).toBeVisible();
  await expect(slack.getByText("Désactivé")).toBeVisible();
  await expect(slack.getByText(/Liste autorisée vide/)).toBeVisible();
  await expect(slack.getByRole("button")).toHaveCount(0);

  const html = await page.content();
  for (const secret of TOKENS) expect(html).not.toContain(secret);

  if (SHOT) await page.screenshot({ path: SHOT, fullPage: false });

  await telegram.getByRole("button", { name: "Arrêter" }).click();
  await expect(telegram.getByText("Arrêté")).toBeVisible();
  await telegram.getByRole("button", { name: "Démarrer" }).click();
  await expect(telegram.getByText("En marche")).toBeVisible();
});
