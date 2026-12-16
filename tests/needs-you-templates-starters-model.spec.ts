import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { PcView } from "../server/src/tools-protocol";
import type { AgentsView, MissionSummary } from "../server/src/agent-protocol";
import {
  CommandSchema,
  type BotView,
  type WorkView,
} from "../server/src/protocol";
import { buildNeedsYou } from "../src/needs-you/model";
import { CHARACTER_TEMPLATES } from "../src/characters/templates";

// The models read only these fields: the rest of each view stays out of the fixtures.
const bot = (fields: Partial<BotView> & { id: string }) =>
  ({ name: fields.id, title: "", instructions: "", ...fields }) as BotView;
const work = (fields: Partial<WorkView> & { id: string }) =>
  ({
    title: `Travail ${fields.id}`,
    botId: "mino",
    threadBotId: "mino",
    requestMessageId: `message-${fields.id}`,
    state: "done",
    updatedAt: "2026-01-01T00:00:00.000Z",
    attempt: null,
    proposals: [],
    ...fields,
  }) as WorkView;
const mission = (fields: Partial<MissionSummary> & { id: string }) =>
  ({
    title: `Mission ${fields.id}`,
    status: "running",
    parentId: null,
    lead: null,
    waiting: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...fields,
  }) as MissionSummary;
const pcView = (fields: {
  works?: WorkView[];
  messages?: object[];
  proposals?: object[];
  grants?: Record<string, object[]>;
  accounts?: object[];
  carnet?: object[];
  ready?: boolean;
}) =>
  ({
    bots: [
      bot({ id: "mino", name: "Mino" }),
      bot({ id: "nova", name: "Nova" }),
    ],
    messages: fields.messages ?? [],
    works: fields.works ?? [],
    carnet: fields.carnet ?? [],
    tools: {
      status: { state: fields.ready ? "ready" : "missing_key" },
      accounts: fields.accounts ?? [],
      proposals: fields.proposals ?? [],
      grants: fields.grants ?? {},
    },
  }) as unknown as PcView;
const agentsView = (missions: MissionSummary[]) =>
  ({ missions }) as unknown as AgentsView;
const at = (minute: number) =>
  `2026-01-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

test("À votre tour classe par urgence puis du plus récent au plus ancien", () => {
  const view = pcView({
    proposals: [
      {
        id: "tool-1",
        state: "open",
        botId: "nova",
        threadBotId: "nova",
        messageId: "bot-message",
        toolkit: "github",
        toolSlug: "GITHUB_LIST_ISSUES",
        accountAlias: "Compte synthétique",
        createdAt: at(1),
      },
      { id: "tool-2", state: "approved", createdAt: at(59) },
    ],
    works: [
      work({
        id: "pub-work",
        state: "review",
        updatedAt: at(1),
        proposals: [
          {
            id: "pub-1",
            versionId: "ver-1",
            versionN: 1,
            state: "open",
            title: "Publication urgente",
            createdAt: at(2),
          },
        ] as WorkView["proposals"],
      }),
      work({ id: "failed", state: "failed", updatedAt: at(50) }),
      work({ id: "review", state: "review", updatedAt: at(40) }),
      work({ id: "running", state: "running", updatedAt: at(5) }),
      work({ id: "pending", state: "pending", updatedAt: at(6) }),
      work({ id: "done", state: "done", updatedAt: at(58) }),
    ],
    messages: [{ id: "origin-1", botId: "mino", threadBotId: "mino" }],
  });
  const summary = buildNeedsYou(
    view,
    agentsView([
      mission({
        id: "waiting",
        status: "waiting",
        updatedAt: at(55),
        originMessageId: "origin-1",
      }),
      mission({ id: "examine", status: "review", updatedAt: at(45) }),
      mission({ id: "interrupted", status: "interrupted", updatedAt: at(52) }),
      mission({ id: "queued", status: "queued", updatedAt: at(7) }),
      mission({ id: "accepted", status: "accepted", updatedAt: at(57) }),
      mission({
        id: "step",
        status: "waiting",
        parentId: "waiting",
        updatedAt: at(56),
      }),
    ]),
  );
  expect(summary.attention.map((item) => item.id)).toEqual([
    "tool-approval:tool-1",
    "mission-waiting:waiting",
    "publication-approval:pub-1",
    "mission-review:examine",
    "work-review:review",
    "work-failed:failed",
    "mission-failed:interrupted",
  ]);
  expect(summary.attention.map((item) => item.priority)).toEqual([
    1, 2, 3, 4, 5, 6, 7,
  ]);
  expect(summary.actionableCount).toBe(7);
  expect(summary.working.map((item) => item.id)).toEqual([
    "working:queued",
    "working:pending",
    "working:running",
  ]);
  const tool = summary.attention[0];
  expect(tool.actorName).toBe("Nova");
  expect(tool.destination).toEqual({
    page: "chat",
    botId: "nova",
    messageId: "bot-message",
  });
  expect(summary.attention[1].botId).toBe("mino");
  expect(summary.attention[5].destination).toEqual({
    page: "chat",
    botId: "mino",
    messageId: "message-failed",
  });
});

test("un document à publier n’a qu’une carte, celle de la publication", () => {
  const proposal = (id: string, state: string) => ({
    id,
    versionId: `version-${id}`,
    versionN: 2,
    state,
    title: `Publication ${id}`,
    createdAt: at(30),
  });
  const summary = buildNeedsYou(
    pcView({
      works: [
        work({
          id: "with-open",
          state: "review",
          proposals: [proposal("open", "open")] as WorkView["proposals"],
        }),
        work({
          id: "with-stale",
          state: "review",
          proposals: [proposal("stale", "stale")] as WorkView["proposals"],
        }),
      ],
    }),
    null,
  );
  expect(summary.attention.map((item) => [item.kind, item.id])).toEqual([
    ["publication-approval", "publication-approval:open"],
    ["work-review", "work-review:with-stale"],
  ]);
  expect(summary.attention[0].destination).toEqual({
    page: "document",
    workId: "with-open",
    versionId: "version-open",
  });
});

test("une carte de décision ne lit que les faits du serveur", () => {
  const tool = (id: string, actionClass: string) => ({
    id,
    state: "open",
    botId: "nova",
    threadBotId: "nova",
    messageId: "bot-message",
    toolkit: "gmail",
    toolSlug: "GMAIL_SEND_EMAIL",
    accountAlias: "Compte fictif",
    arguments: {},
    actionClass,
    createdAt: at(id === "send" ? 2 : 1),
  });
  const summary = buildNeedsYou(
    pcView({
      proposals: [tool("send", "send"), tool("mystery", "unknown")],
      works: [
        work({
          id: "guide",
          state: "review",
          proposals: [
            {
              id: "pub-3",
              versionId: "ver-3",
              versionN: 3,
              state: "open",
              title: "Guide",
              createdAt: at(3),
            },
          ] as WorkView["proposals"],
        }),
        work({ id: "failed", state: "failed" }),
      ],
      carnet: [
        { workId: "guide", versionN: 2 },
        { workId: "guide", versionN: 1 },
        { workId: "other", versionN: 9 },
      ],
    }),
    null,
  );
  expect(
    Object.fromEntries(
      summary.attention.map((item) => [item.id, item.decision]),
    ),
  ).toEqual({
    "tool-approval:send": {
      type: "action",
      proposalId: "send",
      account: "Compte fictif",
      effect: "send",
      target: { label: "Destinataires", values: [] },
    },
    "tool-approval:mystery": {
      type: "action",
      proposalId: "mystery",
      account: "Compte fictif",
      effect: "unknown",
      target: { label: "Destinataires", values: [] },
    },
    "publication-approval:pub-3": {
      type: "publication",
      proposalId: "pub-3",
      versionN: 3,
      carnetN: 2,
    },
    "work-failed:failed": null,
  });
});

test("une action montre sa cible depuis ses champs d’adresse, jamais depuis un texte libre", () => {
  const tool = (id: string, toolSlug: string, args: object) => ({
    id,
    state: "open",
    botId: "nova",
    threadBotId: "nova",
    messageId: "bot-message",
    toolkit: "gmail",
    toolSlug,
    accountAlias: "Compte fictif",
    arguments: args,
    actionClass: "send",
    createdAt: at(1),
  });
  const summary = buildNeedsYou(
    pcView({
      proposals: [
        tool("mail", "GMAIL_SEND_EMAIL", {
          recipient_email: "alice@exemple.org",
          extra_recipients: ["bob@exemple.org"],
          cc: [],
          bcc: "",
          subject: "Objet libre",
          body: "Texte libre du Bot",
          api_key: "secret",
        }),
        tool("fake", "GMAIL_SEND_EMAIL", {
          to: "alice@exemple.org\nCopie à tous",
        }),
        tool("mixed", "GMAIL_SEND_EMAIL", {
          to: "alice@exemple.org",
          cc: ["Équipe entière"],
        }),
        tool("slack", "SLACK_SEND_MESSAGE", {
          channel: "#general",
          text: "Texte libre du Bot",
        }),
        tool("other", "NOTION_CREATE_PAGE", { title: "Page" }),
      ],
    }),
    null,
  );
  const targets = Object.fromEntries(
    summary.attention.map((item) => [
      item.id,
      item.decision?.type === "action" ? item.decision.target : undefined,
    ]),
  );
  expect(targets).toEqual({
    "tool-approval:mail": {
      label: "Destinataires",
      values: ["alice@exemple.org", "bob@exemple.org"],
    },
    "tool-approval:fake": { label: "Destinataires", values: [] },
    "tool-approval:mixed": { label: "Destinataires", values: [] },
    "tool-approval:slack": { label: "Canal", values: ["#general"] },
    "tool-approval:other": null,
  });
});

test("À votre tour départage les égalités par identifiant et tient sans missions", () => {
  const summary = buildNeedsYou(
    pcView({
      works: [
        work({ id: "b", state: "failed", updatedAt: at(9) }),
        work({ id: "a", state: "failed", updatedAt: at(9) }),
      ],
    }),
    null,
  );
  expect(summary.attention.map((item) => item.id)).toEqual([
    "work-failed:a",
    "work-failed:b",
  ]);
  expect(summary.working).toEqual([]);
});

test("chaque modèle de Bot passe la validation des commandes", () => {
  const shapes = new Set<string>(
    JSON.parse(readFileSync("server/assets/mascots.json", "utf8")).shapes.map(
      (shape: { id: string }) => shape.id,
    ),
  );
  expect(CHARACTER_TEMPLATES).toHaveLength(5);
  expect(new Set(CHARACTER_TEMPLATES.map((t) => t.id)).size).toBe(5);
  for (const template of CHARACTER_TEMPLATES) {
    expect(shapes.has(template.shape), template.id).toBe(true);
    expect(
      CommandSchema.safeParse({
        type: "bot.create",
        requestId: "request-create",
        name: template.name,
        title: template.title,
        shape: template.shape,
        color: template.color,
        instructions: template.instructions,
        replyStyle: template.replyStyle,
        contextSize: template.contextSize,
      }).success,
      template.id,
    ).toBe(true);
  }
});
