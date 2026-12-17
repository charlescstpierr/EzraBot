// QA server for tests/governance-ui.spec.ts: the real compiled store, worker and HTTP server, with synthetic providers only.
// Codex is the fake App Server; OpenAI is the real API engine pointed at a local fake that streams a fixed reply.
// A message containing "sans compteur" gets no usage frame, so its cost stays unknown. No call leaves this machine.
// Claude is a secondary engine that stays cold until something asks for its catalog, as a CLI engine does at boot.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_POLICY,
  withApiCapabilities,
} from "../../server/dist/src/admission.js";
import { createApiEngine } from "../../server/dist/src/api-engine.js";
import { loadMascots } from "../../server/dist/src/domain.js";
import {
  codexSlots,
  createEnginePool,
  createEngineRouter,
} from "../../server/dist/src/engine-pool.js";
import { createAgentRoutes } from "../../server/dist/src/agent-http.js";
import { createHttpServer } from "../../server/dist/src/http.js";
import { qaLoginFile, qaSessions } from "./qa-login.mjs";
import { createLiveHub } from "../../server/dist/src/live.js";
import { openMissions } from "../../server/dist/src/missions.js";
import { missionOrigins } from "../../server/dist/src/routines.js";
import { openStore } from "../../server/dist/src/store.js";
import { createActionDesk } from "../../server/dist/src/tool-desk.js";
import { createWorker } from "../../server/dist/src/worker.js";
import { createFakeProvider } from "../../server/dist/test/fixtures/fake-composio.js";

const root = resolve("server");
const port = Number(process.env.MINO_QA_PORT ?? 4395);
const data = mkdtempSync(join(tmpdir(), "mimobot-governance-qa-"));
// Runs on every exit, a failed start or a crash included.
process.on("exit", () => {
  rmSync(data, { recursive: true, force: true });
  rmSync(qaLoginFile(port), { force: true });
});

const sse = (value) =>
  `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
const fakeOpenai = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const counted = !body.includes("sans compteur");
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      sse({
        model: "gpt-5.1",
        choices: [
          {
            index: 0,
            delta: {
              content: JSON.stringify({
                reply: "Réponse OpenAI synthétique.",
                deliverable: null,
              }),
            },
          },
        ],
      }),
    );
    res.write(
      sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    );
    if (counted)
      res.write(
        sse({
          choices: [],
          usage: { prompt_tokens: 1000, completion_tokens: 200 },
        }),
      );
    res.end(sse("[DONE]"));
  });
});
await new Promise((ready) => fakeOpenai.listen(0, "127.0.0.1", ready));

const store = openStore({
  path: join(data, "mino.sqlite"),
  chatCapacity: 2,
  missions: () => missionOrigins(missions),
  mascots: loadMascots(join(root, "assets/mascots.json")),
  serviceTools: true,
  policy: withApiCapabilities(DEFAULT_POLICY, ["openai"]),
  engines: {
    default: "codex",
    configured: ["codex", "openai", "claude"],
    tools: ["codex"],
  },
});
let claudeStatus = { state: "starting" };
const coldClaude = {
  status: () => claudeStatus,
  catalog: async () =>
    (claudeStatus = {
      state: "ready",
      account: "api",
      models: [
        {
          id: "claude-synthetique",
          displayName: "Claude synthétique",
          isDefault: true,
          efforts: ["medium"],
          defaultEffort: "medium",
          speeds: [],
        },
      ],
    }),
  run: async () => ({
    kind: "failed",
    code: "unavailable",
    message: "Désactivé.",
  }),
  onUsage: () => () => {},
  close: async () => {},
};
const chat = createEngineRouter({
  defaultKind: "codex",
  capacity: 2,
  engines: {
    codex: createEnginePool(
      codexSlots(
        {
          command: process.execPath,
          args: [
            resolve(root, "dist/test/fixtures/fake-app-server.js"),
            "tool-call",
          ],
          workDir: data,
          clientVersion: "qa",
          dynamicTools: true,
        },
        2,
      ),
    ),
    openai: createApiEngine({
      provider: "openai",
      apiKey: "sk-synthetique-non-secret",
      baseUrl: `http://127.0.0.1:${fakeOpenai.address().port}`,
    }),
    claude: coldClaude,
  },
});
const doc = {
  status: () => ({
    state: "unavailable",
    message: "Moteur de documents désactivé pour ces tests.",
  }),
  catalog: async () => doc.status(),
  onUsage: () => () => {},
  run: async () => ({
    kind: "failed",
    code: "unavailable",
    message: "Désactivé.",
  }),
  close: async () => {},
};
const live = createLiveHub({ rev: store.rev });
store.onChange(() => live.publishRev(store.rev));
const desk = createActionDesk({
  store,
  provider: createFakeProvider(),
  port,
  wake: () => worker.kick(),
});
const worker = createWorker({
  store,
  engines: { chat, doc },
  tools: desk,
  live,
});
const missions = openMissions({
  path: join(data, "missions.sqlite"),
  minoRoot: root,
  dataDir: data,
  admission: store.admission,
});
const agents = createAgentRoutes({
  missions,
  worker: { sync() {} },
  engine: {
    status: () => ({ state: "unavailable" }),
    catalog: async () => ({ ok: false, message: "Désactivé" }),
  },
});
const login = qaSessions(port);
const server = createHttpServer({
  store,
  worker,
  engine: chat,
  root,
  port,
  csrfToken: "test-only-token",
  sessions: login.sessions,
  agents,
  actions: desk,
  live,
  reads: { mcp: false, webSearch: false, browser: false, composio: true },
});
server.on("error", (error) => {
  console.error(error);
  process.exit(1);
});
server.listen(port, "127.0.0.1", () => {
  login.publish();
  void chat.catalog();
  console.log(`QA gouvernance http://127.0.0.1:${port}`);
});

async function stop() {
  try {
    live.close();
    server.closeAllConnections();
    server.close();
    fakeOpenai.closeAllConnections();
    fakeOpenai.close();
    await Promise.all([worker.close(), desk.close()]);
    await chat.close();
    store.close();
    missions.close();
  } finally {
    process.exit(0);
  }
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
