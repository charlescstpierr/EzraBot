import { expect, test, type APIRequestContext } from "@playwright/test";
import type { PcView, ToolsReplyOf } from "../server/src/tools-protocol";

// Runs on the second services server: the Slack account it links would change what tests/connexion-fil-parcours.spec.ts sees.
// Every account, action and result is synthetic.

const BOTH = "http://127.0.0.1:4396";
const HEADERS = { origin: BOTH, "x-mino-csrf": "test-only-token" };

const pcView = async (request: APIRequestContext): Promise<PcView> =>
  (await request.get(`${BOTH}/api/view`)).json();

async function command(
  request: APIRequestContext,
  route: "commands" | "tools/commands",
  data: Record<string, unknown>,
) {
  const response = await request.post(`${BOTH}/api/${route}`, {
    headers: HEADERS,
    data: { requestId: crypto.randomUUID(), ...data },
  });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

/** A new Bot whose only right is the synthetic Slack action, which has no plain-words entry in the chat. */
async function botWithSlackRight(request: APIRequestContext, name: string) {
  const created = await command(request, "commands", {
    type: "bot.create",
    name,
    title: "Bot de recette",
    shape: "radish",
    color: "#8de343",
  });
  const botId: string = created.result.botId;
  const alias = `Équipe de ${name}`;
  const link: ToolsReplyOf<"link"> = await (
    await request.post(`${BOTH}/api/tools/link`, {
      headers: HEADERS,
      data: { serviceId: "ac_synthetique_slack", alias },
    })
  ).json();
  await request.post(`${BOTH}/api/tools/links/${link.linkId}/check`, {
    headers: HEADERS,
    data: {},
  });
  const account = (await pcView(request)).tools.accounts.find(
    (candidate) => candidate.alias === alias,
  );
  await command(request, "tools/commands", {
    type: "tools.grant",
    botId,
    accountId: account?.id,
    toolSlugs: ["SLACK_SEND_MESSAGE"],
  });
}

test("un outil sans phrase connue garde son nom exact et montre chaque paramètre tel quel", async ({
  page,
  request,
}) => {
  await botWithSlackRight(request, "Sauge");
  await page.goto(BOTH);
  await page
    .locator(".threads")
    .getByRole("button", { name: /^Sauge/ })
    .click();
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  await input.fill("Annonce la réunion de lundi");
  await page.getByRole("button", { name: "Envoyer le message" }).click();

  const other = page.getByRole("region", {
    name: /^Action .* SLACK_SEND_MESSAGE$/,
  });
  await expect(
    other.getByText("Je peux utiliser l’outil SLACK_SEND_MESSAGE de slack ?"),
  ).toBeVisible();
  await expect(other.getByText("Équipe de Sauge · slack")).toBeVisible();
  await expect(other.getByRole("term")).toHaveText([
    "Compte",
    "channel",
    "text",
    "Outil",
  ]);
  const channel = other.getByText("#synthetique", { exact: true });
  await expect(channel).toBeVisible();
  await expect(
    other.getByText("Annonce la réunion de lundi", { exact: true }),
  ).toBeVisible();
  await expect(other).not.toContainText("{");

  await other.getByRole("button", { name: "Refuser" }).click();
  const line = other.getByText("Accès refusé", { exact: true });
  await expect(line).toBeVisible();
  await expect(channel).toBeHidden();
  await line.click();
  await expect(channel).toBeVisible();
});
