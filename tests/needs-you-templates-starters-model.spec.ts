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
import { buildStarterSuggestions } from "../src/chat/starters";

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
  ready?: boolean;
}) =>
  ({
    bots: [
      bot({ id: "mino", name: "Mino" }),
      bot({ id: "nova", name: "Nova" }),
    ],
    messages: fields.messages ?? [],
    works: fields.works ?? [],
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

test("chaque modèle de personnage passe la validation des commandes", () => {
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
      }).success,
      template.id,
    ).toBe(true);
    expect(
      CommandSchema.safeParse({
        type: "bot.update",
        requestId: "request-update",
        botId: "bot",
        instructions: template.instructions,
        replyStyle: template.replyStyle,
        contextSize: template.contextSize,
      }).success,
      template.id,
    ).toBe(true);
  }
});

test("les suggestions générales dépendent des capacités réelles et des comptes actifs", () => {
  const mino = bot({ id: "mino", name: "Mino", title: "Votre compagnon" });
  const withoutWebSearch = buildStarterSuggestions(mino, pcView({}), {
    mcp: false,
    webSearch: false,
    browser: false,
    composio: false,
  });
  expect(withoutWebSearch.map((s) => s.title)).toEqual([
    "Mettre mes idées au clair",
    "Résumer un fichier ou des notes",
    "Préparer un document structuré",
    "Avancer sur un projet",
  ]);
  expect(withoutWebSearch[0].prompt).toBe(
    "Peux-tu m’aider à structurer mes idées ?",
  );
  const withWebSearch = buildStarterSuggestions(mino, pcView({}), {
    mcp: false,
    webSearch: true,
    browser: false,
    composio: false,
  });
  expect(withWebSearch[1].title).toBe("Faire une recherche sourcée");

  const grants = {
    mino: [{ accountId: "acc-1", toolSlug: "GITHUB_LIST_ISSUES" }],
  };
  expect(
    buildStarterSuggestions(
      mino,
      pcView({
        ready: true,
        grants,
        accounts: [{ id: "acc-1", status: "ACTIVE" }],
      }),
    ).at(-1)?.title,
  ).toBe("Consulter un service connecté");
  expect(
    buildStarterSuggestions(
      mino,
      pcView({
        ready: true,
        grants,
        accounts: [{ id: "acc-1", status: "EXPIRED" }],
      }),
    ).at(-1)?.title,
  ).toBe("Avancer sur un projet");
  expect(
    buildStarterSuggestions(
      mino,
      pcView({
        ready: false,
        grants,
        accounts: [{ id: "acc-1", status: "ACTIVE" }],
      }),
    ).at(-1)?.title,
  ).toBe("Avancer sur un projet");
});

test("un personnage issu d’un modèle reçoit ses exemples sans faux positif sur un nom seul", () => {
  const [veilleuse, briefing] = CHARACTER_TEMPLATES;
  const blankHomonym = bot({
    id: "homonym",
    name: veilleuse.name,
    title: "Gestion des stocks",
    shape: "sprout",
    instructions: "",
  });
  expect(
    buildStarterSuggestions(blankHomonym, pcView({})).map((s) => s.title),
  ).toEqual([
    "Mettre mes idées au clair",
    "Résumer un fichier ou des notes",
    "Préparer un document structuré",
    "Avancer sur un projet",
  ]);

  const instructionsWin = bot({
    id: "custom",
    name: briefing.name,
    title: briefing.title,
    shape: briefing.shape,
    instructions: `${veilleuse.instructions} Réponds toujours en français.`,
  });
  expect(
    buildStarterSuggestions(instructionsWin, pcView({})).map((s) => s.prompt),
  ).toEqual([
    ...veilleuse.examples,
    "Peux-tu m’aider à structurer mes idées ?",
  ]);

  const concordant = buildStarterSuggestions(
    bot({
      id: "b",
      name: "Réunions",
      title: briefing.title,
      shape: briefing.shape,
    }),
    pcView({}),
  );
  expect(concordant.slice(0, 3).map((s) => s.prompt)).toEqual([
    ...briefing.examples,
  ]);
  expect(new Set(concordant.map((s) => s.id)).size).toBe(concordant.length);
  expect(concordant.length).toBeLessThanOrEqual(4);
});
