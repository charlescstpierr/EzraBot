import { expect, test } from "@playwright/test";
import type { BrowserSessionView } from "../server/src/browser-session-protocol";
import type { BotView } from "../server/src/protocol";
import type { PcView } from "../server/src/tools-protocol";
import {
  approvalRows,
  botSessions,
  memoryRows,
} from "../src/characters/bot-page-model";

// Fictitious data only: every name, text and date below is synthetic.

const session = (
  id: string,
  extra: Partial<BrowserSessionView>,
): BrowserSessionView =>
  ({
    id,
    mode: "bot",
    url: "https://exemple.invalid/",
    origin: null,
    thread: null,
    ...extra,
  }) as BrowserSessionView;
const works = [
  { id: "w_mino", botId: "mino" },
  { id: "w_pixel", botId: "pixel" },
];

test("botSessions garde les sessions ouvertes d’une tâche ou d’un fil de ce Bot", () => {
  const sessions = [
    session("s_task", { origin: { workId: "w_mino" } as never }),
    session("s_other_task", { origin: { workId: "w_pixel" } as never }),
    session("s_thread", { thread: { botId: "mino" } as never }),
    session("s_other_thread", { thread: { botId: "pixel" } as never }),
    session("s_closed", {
      origin: { workId: "w_mino" } as never,
      mode: "closed",
    }),
    // A task decides the owner, even when the thread is given to another Bot.
    session("s_task_wins", {
      origin: { workId: "w_pixel" } as never,
      thread: { botId: "mino" } as never,
    }),
  ];
  expect(botSessions(sessions, works, "mino").map((s) => s.id)).toEqual([
    "s_task",
    "s_thread",
  ]);
});

test("approvalRows réunit les actions et les publications de ce Bot, les plus récentes d’abord", () => {
  const view = {
    tools: {
      proposals: [
        {
          id: "tp_old",
          botId: "mino",
          threadBotId: "mino",
          messageId: "m_1",
          toolkit: "gmail",
          toolSlug: "GMAIL_SEND_EMAIL",
          accountAlias: "Compte fictif",
          state: "refused",
          execution: null,
          createdAt: "2026-12-01T10:00:00.000Z",
        },
        {
          id: "tp_pixel",
          botId: "pixel",
          threadBotId: "pixel",
          messageId: "m_2",
          toolkit: "gmail",
          toolSlug: "GMAIL_SEND_EMAIL",
          accountAlias: "Autre compte",
          state: "open",
          execution: null,
          createdAt: "2026-12-03T10:00:00.000Z",
        },
      ],
    },
    works: [
      {
        id: "w_mino",
        botId: "mino",
        title: "Budget fictif",
        proposals: [
          {
            id: "pp_new",
            title: "",
            versionId: "v_2",
            versionN: 2,
            state: "open",
            createdAt: "2026-12-02T10:00:00.000Z",
          },
        ],
      },
    ],
  } as unknown as Pick<PcView, "tools" | "works">;
  const rows = approvalRows(view, "mino");
  expect(rows.map((row) => [row.id, row.badge?.label])).toEqual([
    ["pp_new", "En attente"],
    ["tp_old", "Refusé"],
  ]);
  expect(rows[0]).toMatchObject({
    title: "Budget fictif",
    links: [
      {
        label: "Décider dans le document",
        to: { page: "document", workId: "w_mino", versionId: "v_2" },
      },
    ],
  });
  expect(rows[1]).toMatchObject({
    title: "GMAIL_SEND_EMAIL · gmail",
    links: [
      {
        label: "Voir dans le fil",
        to: { page: "chat", botId: "mino", messageId: "m_1" },
      },
    ],
  });
});

test("memoryRows lit les souvenirs locaux, ou les déclarations Honcho quand le Bot y est passé", () => {
  const bot = {
    id: "mino",
    memoryScope: null,
    memories: [
      {
        id: "mem_a",
        text: "Souvenir ancien",
        updatedAt: "2026-12-01T10:00:00.000Z",
      },
      {
        id: "mem_b",
        text: "Souvenir récent",
        updatedAt: "2026-12-02T10:00:00.000Z",
      },
    ],
  } as unknown as Pick<BotView, "id" | "memories" | "memoryScope">;
  const view = {
    memory: {
      scopes: [
        {
          botId: "mino",
          declarations: [
            {
              declarationId: "d_1",
              text: "Déclaration fictive",
              sync: "verified",
              createdAt: "2026-12-03T10:00:00.000Z",
            },
          ],
        },
      ],
    },
  } as unknown as Pick<PcView, "memory">;
  expect(memoryRows(view, bot).map((row) => row.title)).toEqual([
    "Souvenir récent",
    "Souvenir ancien",
  ]);
  const honcho = memoryRows(view, { ...bot, memoryScope: "scope" } as never);
  expect(honcho).toMatchObject([
    { id: "d_1", title: "Déclaration fictive", detail: "Gardé par Honcho" },
  ]);
});
