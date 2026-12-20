import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { qaCookie, qaReady, qaServerTest, qaStorageWith } from "./fixtures/pc-login";

// The real compiled store, routers, admission and provider desk, started by tests/fixtures/providers-server.mjs.
// The keyring is an in-memory stand-in for the desktop's encrypted vault; the local server is a fake Ollama on 127.0.0.1.
// Every key here is synthetic. Screenshots and the video go outside the repository, to /tmp/ezrabot-proof-152/.

const QA = "http://127.0.0.1:4388";
// This spec starts its own QA server: each test signs in on it through its login route.
const test = qaServerTest(startQaServer, stopQaServer);
test.use({ storageState: async ({}, use) => use(await qaStorageWith(4388)) });
const OLLAMA = "http://127.0.0.1:4387/v1";
const KEY = "sk-test-ui-vault-123456";
const LOCAL_KEY = "vllm-test-ui-local-123456";
const PROOF = process.env.EZRABOT_PROOF_DIR ?? "/tmp/ezrabot-proof-152";

let server: ChildProcess;
async function startQaServer(): Promise<void> {
  server = spawn(process.execPath, ["tests/fixtures/providers-server.mjs"], {
    stdio: "inherit",
  });
  await expect
    .poll(
      () =>
        qaReady(4388),
      { timeout: 30_000 },
    )
    .toBe(true);
}
async function stopQaServer(): Promise<void> {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise((done) => server.once("exit", done));
  server.kill("SIGTERM");
  const timer = setTimeout(() => server.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
}

async function shots(page: Page, name: string) {
  mkdirSync(PROOF, { recursive: true });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({
      path: `${PROOF}/${name}-${colorScheme}.png`,
      fullPage: true,
    });
  }
  await page.emulateMedia({ colorScheme: "light" });
}

async function openProviders(page: Page) {
  await page.getByRole("button", { name: "Préférences", exact: true }).click();
  await page
    .getByRole("button", { name: /^Fournisseurs IA Clés et modèles/ })
    .click();
  await expect(
    page.getByRole("tab", { name: "Fournisseurs IA", selected: true }),
  ).toBeVisible();
}

const card = (page: Page, label: string) =>
  page.getByRole("article", { name: `Fournisseur ${label}` });

/** No key in the DOM, in any input's value, nor in any file of the server's data folder. */
async function expectNoKey(page: Page, key: string) {
  expect(await page.content()).not.toContain(key);
  const values = await page
    .locator("input")
    .evaluateAll((inputs) => inputs.map((i) => (i as HTMLInputElement).value));
  expect(values).not.toContain(key);
  const files = (await (
    await fetch(`${QA}/qa/key-in-files?key=${encodeURIComponent(key)}`)
  ).json()) as { files: string[]; found: string[] };
  expect(files.found).toEqual([]);
}

test("Préférences → Fournisseurs IA : OpenAI puis Ollama activés à chaud, visibles dans les réglages du Bot, retirés sans trace", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  rmSync(join(PROOF, "video"), { recursive: true, force: true });
  const context = await browser.newContext({
    storageState: await qaStorageWith(4388),
    viewport: { width: 1280, height: 1500 },
    recordVideo: {
      dir: join(PROOF, "video"),
      size: { width: 1280, height: 1500 },
    },
  });
  const page = await context.newPage();
  const keyBodies: string[] = [];
  page.on("response", async (response) => {
    if (
      response.url().includes("/api/") &&
      !response.url().includes("/api/stream")
    ) {
      const text = await response.text().catch(() => "");
      keyBodies.push(text);
    }
  });

  await page.goto(QA);
  await openProviders(page);
  await expect(
    page.getByRole("note", { name: "Stockage des clés" }),
  ).toContainText("Trousseau chiffré du système.");
  for (const label of [
    "OpenAI",
    "Anthropic",
    "Gemini",
    "Local (Ollama / vLLM)",
  ])
    await expect(card(page, label)).toContainText("Non configuré");
  await shots(page, "01-avant");

  const openai = card(page, "OpenAI");
  await openai.getByLabel("Clé API OpenAI").fill("court");
  await openai.getByRole("button", { name: "Activer" }).click();
  await expect(openai.getByRole("alert")).toContainText(
    "La clé OpenAI est invalide",
  );
  await expect(openai.getByLabel("Clé API OpenAI")).toHaveValue("");
  const local = card(page, "Local (Ollama / vLLM)");
  await local
    .getByLabel("Adresse du serveur (IP de bouclage)")
    .fill("http://localhost:11434/v1");
  await local.getByRole("button", { name: "Activer" }).click();
  await expect(local.getByRole("alert")).toContainText(
    "Le nom localhost est refusé",
  );
  await shots(page, "02-erreurs");

  await openai.getByLabel("Clé API OpenAI").fill(KEY);
  await openai.getByRole("button", { name: "Activer" }).click();
  await expect(openai.getByRole("status")).toHaveText("OpenAI activé.");
  await expect(openai).toContainText("Prêt");
  await expect(openai).toContainText("Trousseau chiffré");
  await expect(openai.getByLabel("Nouvelle clé API OpenAI")).toHaveValue("");
  await expectNoKey(page, KEY);
  await shots(page, "03-openai-actif");

  await page
    .locator(".sidebar .bot-row")
    .getByRole("button", { name: "Nova", exact: true })
    .click();
  await page
    .getByRole("button", { name: /^Ouvrir la page de / })
    .click();
  await page
    .getByRole("button", {
      name: /^Modifier la forme, la couleur et les réglages de /,
    })
    .click();
  const engine = page
    .getByRole("region", { name: "Moteur de réponse" })
    .getByRole("combobox", { name: "Moteur", exact: true });
  await expect(engine.locator('option[value="openai"]')).toBeEnabled();
  await expect(engine.locator('option[value="openai"]')).toHaveText("OpenAI");
  await expect(engine.locator('option[value="anthropic"]')).toBeDisabled();
  await engine.selectOption("openai");
  await expect(
    page.getByRole("region", { name: "Moteur de réponse" }),
  ).toContainText("gpt-5.1");
  await page
    .getByRole("region", { name: "Moteur de réponse" })
    .scrollIntoViewIfNeeded();
  await shots(page, "04-reglages-bot-openai");

  await openProviders(page);
  const localCard = card(page, "Local (Ollama / vLLM)");
  await localCard
    .getByLabel("Adresse du serveur (IP de bouclage)")
    .fill(OLLAMA);
  await localCard
    .getByLabel("Modèle par défaut (facultatif)")
    .fill("qwen2.5:14b");
  await localCard.getByLabel("Clé du serveur (facultatif)").fill(LOCAL_KEY);
  await localCard.getByRole("button", { name: "Activer" }).click();
  await expect(localCard.getByRole("status")).toHaveText(
    "Local (Ollama / vLLM) activé.",
  );
  await expect(localCard).toContainText("Prêt");
  await expect(localCard).toContainText("qwen2.5:14b, llama3.2:latest");
  await expect(localCard.getByLabel("Clé du serveur (facultatif)")).toHaveValue(
    "",
  );
  await expectNoKey(page, LOCAL_KEY);
  await shots(page, "05-local-actif");

  await fetch(`${QA}/qa/ollama?up=0`);
  await localCard.getByRole("button", { name: "Vérifier" }).click();
  await expect(localCard.getByRole("status")).toHaveText(
    "Local (Ollama / vLLM) vérifié.",
  );
  await expect(localCard).toContainText("Indisponible");
  await shots(page, "05b-local-hors-ligne");
  await fetch(`${QA}/qa/ollama?up=1`);
  await localCard.getByRole("button", { name: "Vérifier" }).click();
  await expect(localCard).toContainText("Prêt");
  await expect(localCard).toContainText("qwen2.5:14b, llama3.2:latest");
  await shots(page, "05c-local-pret");

  const openaiAgain = card(page, "OpenAI");
  await openaiAgain.getByRole("button", { name: "Retirer" }).click();
  await expect(
    openaiAgain.getByRole("group", { name: "Retrait de OpenAI" }),
  ).toContainText("Aucun autre fournisseur ne prendra le relais.");
  await openaiAgain
    .getByRole("button", { name: "Confirmer le retrait" })
    .click();
  await expect(openaiAgain.getByRole("status")).toHaveText("OpenAI retiré.");
  await expect(openaiAgain).toContainText("Non configuré");
  await expect(openaiAgain.getByLabel("Clé API OpenAI")).toHaveValue("");
  await shots(page, "06-apres-retrait");

  const diagnostics = (await (await fetch(`${QA}/api/diagnostics`, { headers: { cookie: await qaCookie(4388) } })).json()) as {
    providers: { engine: string; configured: boolean }[];
  };
  expect(
    diagnostics.providers.find((p) => p.engine === "openai")?.configured,
  ).toBe(false);
  expect(
    diagnostics.providers.find((p) => p.engine === "local")?.configured,
  ).toBe(true);
  await expectNoKey(page, KEY);
  for (const body of keyBodies) {
    expect(body).not.toContain(KEY);
    expect(body).not.toContain(LOCAL_KEY);
  }

  await context.close();
  const recorded = readdirSync(join(PROOF, "video")).filter((name) =>
    name.endsWith(".webm"),
  );
  expect(recorded.length).toBe(1);
  renameSync(
    join(PROOF, "video", recorded[0]!),
    join(PROOF, "provider-config-flow.webm"),
  );
  rmSync(join(PROOF, "video"), { recursive: true, force: true });
});

test("Fournisseurs IA : xAI (Grok) par connexion à code, puis la Passerelle API par préréglage OpenBot, sans laisser de secret", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const GATEWAY_KEY = "aws-bedrock-qa-ui-key-123456";
  const context = await browser.newContext({
    storageState: await qaStorageWith(4388),
    viewport: { width: 1280, height: 1600 },
  });
  const page = await context.newPage();
  const bodies: string[] = [];
  page.on("response", async (response) => {
    if (response.url().includes("/api/") && !response.url().includes("/api/stream"))
      bodies.push(await response.text().catch(() => ""));
  });
  await page.goto(QA);
  await openProviders(page);

  const xai = card(page, "xAI (Grok)");
  await expect(xai).toContainText("Non configuré");
  await expect(xai.getByLabel("Clé API xAI (Grok)")).toBeVisible();
  await xai.getByRole("button", { name: "Se connecter avec xAI (Grok)" }).click();
  await expect(xai.getByLabel("Code xAI")).toHaveText("ABCD-EFGH");
  const link = xai.getByRole("link", { name: /Ouvrir la page xAI/ });
  await expect(link).toHaveAttribute("href", "http://127.0.0.1:4386/device");
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  await shots(page, "07-xai-code");
  await xai.getByRole("button", { name: "Annuler" }).click();
  await expect(xai.getByRole("status")).toHaveText("Connexion xAI annulée.");

  await xai.getByRole("button", { name: "Se connecter avec xAI (Grok)" }).click();
  await expect(xai.getByLabel("Code xAI")).toHaveText("ABCD-EFGH");
  await fetch(`${QA}/qa/xai?approve=1`);
  await expect(xai.getByRole("status")).toHaveText("xAI connecté.");
  await expect(xai).toContainText("OAuth");
  await expect(xai).toContainText("Prêt");
  await expect(xai).toContainText("grok-4.7");
  await shots(page, "08-xai-connecte");
  await expectNoKey(page, "qa-xai-access-token");
  await expectNoKey(page, "qa-xai-refresh-token");
  await xai.getByRole("button", { name: "Déconnecter" }).click();
  await expect(xai).toContainText("Non configuré");

  const gateway = card(page, "Passerelle API");
  await expect(gateway).toContainText("Non configuré");
  const address = gateway.getByLabel("Adresse de la passerelle");
  await expect(address).toHaveValue("https://openrouter.ai/api/v1");
  await expect(address).toHaveAttribute("readonly", "");
  await gateway.getByLabel("Préréglage").selectOption("litellm");
  await expect(address).toHaveValue("http://127.0.0.1:4000/v1");
  await expect(address).not.toHaveAttribute("readonly", "");
  // Typing a key then editing baseUrl or changing destination clears the typed key so it can never be sent to another gateway.
  await gateway
    .getByLabel("Clé API de la passerelle (facultatif)")
    .fill("temp-litellm-key-12345");
  await address.fill("http://127.0.0.1:4001/v1");
  await expect(
    gateway.getByLabel("Clé API de la passerelle (facultatif)"),
  ).toHaveValue("");
  await gateway
    .getByLabel("Clé API de la passerelle (facultatif)")
    .fill("temp-litellm-key-67890");
  await gateway.getByLabel("Préréglage").selectOption("bedrock");
  await expect(
    gateway.getByLabel("Clé API de la passerelle (facultatif)"),
  ).toHaveValue("");
  await gateway.getByLabel("Région AWS").selectOption("eu-west-3");
  await expect(address).toHaveValue(
    "https://bedrock-runtime.eu-west-3.amazonaws.com/openai/v1",
  );
  await expect(gateway.getByLabel("Modèle par défaut")).toHaveValue(
    "global.anthropic.claude-sonnet-5-5",
  );
  await gateway
    .getByLabel("Clé API de la passerelle (facultatif)")
    .fill(GATEWAY_KEY);
  await gateway.getByRole("button", { name: "Activer" }).click();
  await expect(gateway.getByRole("status")).toHaveText(
    "Passerelle API activé.",
  );
  await expect(gateway).toContainText("Prêt");
  await expect(gateway).toContainText("Amazon Bedrock");
  await expect(gateway).toContainText(
    "https://bedrock-runtime.eu-west-3.amazonaws.com/openai/v1",
  );
  await expect(
    gateway.getByLabel("Clé API de la passerelle (facultatif)"),
  ).toHaveValue("");
  await shots(page, "09-passerelle-bedrock");
  await expectNoKey(page, GATEWAY_KEY);

  // If another tab switches the gateway destination, an unsaved key typed in this tab is cleared immediately.
  const UNSAVED_KEY = "unsaved-bedrock-key-012345";
  await gateway
    .getByLabel("Clé API de la passerelle (facultatif)")
    .fill(UNSAVED_KEY);
  const other = await context.newPage();
  await other.goto(QA);
  await openProviders(other);
  const otherGateway = card(other, "Passerelle API");
  await otherGateway.getByLabel("Préréglage").selectOption("openrouter");
  await otherGateway.getByRole("button", { name: "Mettre à jour" }).click();
  await expect(otherGateway.getByRole("status")).toHaveText(
    "Passerelle API mis à jour.",
  );
  await other.close();
  await expect(gateway.getByLabel("Adresse de la passerelle")).toHaveValue(
    "https://openrouter.ai/api/v1",
  );
  await expect(
    gateway.getByLabel("Clé API de la passerelle (facultatif)"),
  ).toHaveValue("");
  await expectNoKey(page, UNSAVED_KEY);

  for (const body of bodies) {
    expect(body).not.toContain(GATEWAY_KEY);
    expect(body).not.toContain("qa-xai-access-token");
  }
  await context.close();
});

test("Fournisseurs IA : le modèle de décision se règle à part, se vérifie avec une page fictive et se retire sans trace", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const OPENROUTER_KEY = "sk-or-qa-decision-123456";
  const LOCAL_DECISION_KEY = "qa-local-decision-key-123456";
  const decisionRequests = async () =>
    ((await (await fetch(`${QA}/qa/decision`)).json()) as { requests: number })
      .requests;
  const context = await browser.newContext({
    storageState: await qaStorageWith(4388),
    viewport: { width: 1280, height: 1600 },
  });
  const page = await context.newPage();
  await page.goto(QA);
  await openProviders(page);

  const decision = page.getByRole("article", { name: "Modèle de décision" });
  await expect(decision).toContainText("Éteint");
  await expect(decision.getByLabel("Données envoyées")).toContainText(
    "la question du Bot et la liste des cibles possibles",
  );
  await expect(decision.getByLabel("Données envoyées")).toContainText(
    "Avant un clic ou une saisie : l’intention du Bot",
  );
  const address = decision.getByLabel("Adresse du service");
  await expect(address).toHaveValue("https://openrouter.ai/api/v1");
  await expect(address).toHaveAttribute("readonly", "");
  const model = decision.getByLabel("Modèle (identifiant du service)");
  await expect(model).toHaveValue("google/gemini-decision-2");
  await expect(
    decision.getByLabel("Préréglage").locator("option"),
  ).toHaveText(["OpenRouter", "Personnalisé"]);
  const capture = decision.getByLabel("Envoyer aussi la capture de la page");
  await expect(capture).not.toBeChecked();
  await expect(decision.getByRole("button", { name: "Vérifier" })).toHaveCount(0);
  await decision.scrollIntoViewIfNeeded();
  await shots(page, "10-decision-eteint");

  // The decision model is not a chat engine: the other cards stay as they are. The model field stays untouched.
  const gateway = await card(page, "Passerelle API").innerText();
  await decision.getByLabel("Clé API du service").fill(OPENROUTER_KEY);
  await decision.getByRole("button", { name: "Activer" }).click();
  await expect(decision.getByRole("status")).toHaveText(
    "Modèle de décision activé.",
  );
  await expect(decision).toContainText("OpenRouter");
  await expect(decision.locator(".ez-gov-figure")).toContainText(
    "modèle google/gemini-decision-2 · capture non envoyée",
  );
  expect(await card(page, "Passerelle API").innerText()).toBe(gateway);
  expect(await decisionRequests()).toBe(0);
  await expectNoKey(page, OPENROUTER_KEY);

  // A new address takes the key typed for it. The server tests prove the saved key never goes to another address.
  await decision.getByLabel("Préréglage").selectOption("custom");
  await address.fill(OLLAMA);
  await decision
    .getByLabel("Nouvelle clé API (facultatif)")
    .fill(LOCAL_DECISION_KEY);
  await capture.check();
  await decision.getByRole("button", { name: "Mettre à jour" }).click();
  await expect(decision.getByRole("status")).toHaveText(
    "Modèle de décision mis à jour.",
  );
  await expect(decision).toContainText("capture envoyée");
  await decision.getByRole("button", { name: "Vérifier" }).click();
  await expect(decision.getByLabel("Résultat de la vérification")).toContainText(
    /Bonne cible choisie en \d+ ms · confiance 99 % · modèle google\/gemini-decision-2-20261215\./,
  );
  expect(await decisionRequests()).toBe(1);
  await shots(page, "11-decision-verifie");
  await expectNoKey(page, LOCAL_DECISION_KEY);

  await decision.getByRole("button", { name: "Retirer" }).click();
  await decision.getByRole("button", { name: "Confirmer le retrait" }).click();
  await expect(decision.getByRole("status")).toHaveText(
    "Modèle de décision retiré.",
  );
  await expect(decision).toContainText("Éteint");
  await expect(decision.getByRole("button", { name: "Vérifier" })).toHaveCount(0);
  expect(await decisionRequests()).toBe(1);
  await expectNoKey(page, OPENROUTER_KEY);
  await expectNoKey(page, LOCAL_DECISION_KEY);
  await shots(page, "12-decision-retire");
  await context.close();
});
