// QA server for tests/provider-config.spec.ts: the real compiled store, routers, admission, provider desk and HTTP server.
// Codex is a synthetic engine that never answers. The « keyring » is an in-memory stand-in for the desktop's encrypted
// OS vault: it says it persists, holds keys in this process's memory only, and writes nothing to disk.
// The local server is a fake Ollama on 127.0.0.1 that only lists its models, and xAI's sign-in is a fake on 127.0.0.1.
// No call leaves this machine.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_POLICY } from "../../server/dist/src/admission.js";
import { createApiEngine } from "../../server/dist/src/api-engine.js";
import { loadMascots } from "../../server/dist/src/domain.js";
import { createEngineRouter } from "../../server/dist/src/engine-pool.js";
import { createAgentRoutes } from "../../server/dist/src/agent-http.js";
import { createHttpServer } from "../../server/dist/src/http.js";
import { qaLoginFile, qaSessions } from "./qa-login.mjs";
import { createLiveHub } from "../../server/dist/src/live.js";
import {
  createProviderDesk,
  providerSwitch,
} from "../../server/dist/src/provider-config.js";
import { openMissions } from "../../server/dist/src/missions.js";
import { createXaiOAuthDesk } from "../../server/dist/src/provider-oauth.js";
import { missionOrigins } from "../../server/dist/src/routines.js";
import { openStore } from "../../server/dist/src/store.js";
import { createWorker } from "../../server/dist/src/worker.js";

const root = resolve("server");
const port = Number(process.env.MINO_QA_PORT ?? 4388);
const ollamaPort = Number(process.env.MINO_QA_OLLAMA_PORT ?? 4387);
const xaiPort = Number(process.env.MINO_QA_XAI_PORT ?? 4386);
const data = mkdtempSync(join(tmpdir(), "ezrabot-providers-qa-"));
process.on("exit", () => {
  rmSync(data, { recursive: true, force: true });
  rmSync(qaLoginFile(port), { force: true });
});

let ollamaUp = true;
// A Decisions request is the decision model's « Vérifier »: it always picks `b`, as Gemini Decision 2 does.
let decisionRequests = 0;
const decisionAnswer = (req, res) => {
  req.resume();
  req.on("end", () => {
    decisionRequests += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        model: "google/gemini-decision-2-20261215",
        answers: {
          cible: {
            type: "choice",
            choice: "b",
            probabilities: {
              a: 0.00091,
              b: 0.99725,
              c: 0.00077,
              aucun: 0.00107,
            },
            confidence: 0.99725,
          },
        },
      }),
    );
  });
};
const ollama = createServer((req, res) => {
  if (!ollamaUp) {
    res.writeHead(503).end();
    return;
  }
  if (req.method === "POST" && req.url === "/v1/decisions")
    return decisionAnswer(req, res);
  res.writeHead(req.url === "/v1/models" ? 200 : 404, {
    "content-type": "application/json",
  });
  res.end(
    JSON.stringify({
      object: "list",
      data: [
        { id: "qwen2.5:14b", object: "model" },
        { id: "llama3.2:latest", object: "model" },
      ],
    }),
  );
});
await new Promise((ready) => ollama.listen(ollamaPort, "127.0.0.1", ready));

// A fake xAI sign-in server: the code waits until `/qa/xai?approve=1`, then the token request succeeds once.
let xaiApproved = false;
const xaiAuth = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/oauth2/device/code") {
      res.end(
        JSON.stringify({
          device_code: "qa-device-code",
          user_code: "ABCD-EFGH",
          verification_uri: `http://127.0.0.1:${xaiPort}/device`,
          interval: 1,
          expires_in: 600,
        }),
      );
      return;
    }
    if (req.url === "/oauth2/token" && xaiApproved) {
      xaiApproved = false;
      res.end(
        JSON.stringify({
          access_token: "qa-xai-access-token",
          refresh_token: "qa-xai-refresh-token",
          expires_in: 3600,
        }),
      );
      return;
    }
    res.writeHead(400).end(JSON.stringify({ error: "authorization_pending" }));
  });
});
await new Promise((ready) => xaiAuth.listen(xaiPort, "127.0.0.1", ready));

const models = [
  {
    id: "codex-synthetique",
    displayName: "Codex synthétique",
    isDefault: true,
    efforts: ["medium"],
    defaultEffort: "medium",
    speeds: [],
  },
];
const codex = {
  status: () => ({ state: "ready", account: "chatgpt", models }),
  catalog: async () => codex.status(),
  onUsage: () => () => {},
  run: async () => ({
    kind: "failed",
    code: "turn_failed",
    message: "Codex synthétique : aucune réponse.",
  }),
  close: async () => {},
};
const chat = createEngineRouter({
  defaultKind: "codex",
  capacity: 2,
  engines: { codex },
});
const doc = createEngineRouter({
  defaultKind: "codex",
  capacity: 1,
  engines: { codex },
});
const store = openStore({
  path: join(data, "mino.sqlite"),
  chatCapacity: 2,
  missions: () => missionOrigins(missions),
  mascots: loadMascots(join(root, "assets/mascots.json")),
  policy: DEFAULT_POLICY,
  engines: {
    default: "codex",
    configured: () => chat.kinds,
    tools: () => chat.kinds.filter((kind) => kind !== "claude"),
  },
});
const keyring = new Map();
const keyStore = {
  persistent: true,
  load: async (slot = "composio") => keyring.get(slot) ?? null,
  save: async (key, slot = "composio") => {
    keyring.set(slot, key.trim());
    return "vault";
  },
  remove: async (slot = "composio") => {
    keyring.delete(slot);
  },
};
const live = createLiveHub({ rev: store.rev });
store.onChange(() => live.publishRev(store.rev));
const providers = createProviderDesk({
  dataDir: data,
  keyStore,
  fromEnv: {},
  ...providerSwitch({
    routers: [chat, doc],
    admission: store.admission,
    // Cloud engines point at a closed port: the spec never sends them a message.
    createEngine: (kind, config) =>
      createApiEngine({
        provider: kind,
        ...config,
        ...(kind === "local" ? {} : { baseUrl: "http://127.0.0.1:9/v1" }),
      }),
  }),
  onChange: () => store.touch(),
});
await providers.restore();
// One second of xAI's polling interval lasts 50 ms here.
const xaiOAuth = createXaiOAuthDesk({
  config: { oauthBase: `http://127.0.0.1:${xaiPort}`, clientId: "qa-client" },
  host: providers.xai,
  pollUnitMs: 50,
});
const worker = createWorker({ store, engines: { chat, doc }, live });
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
const pc = createHttpServer({
  store,
  worker,
  engine: chat,
  root,
  port,
  csrfToken: "test-only-token",
  sessions: login.sessions,
  live,
  agents,
  providerConfig: providers,
  xaiOAuth,
});
// `/qa/key-in-files` names the files of the data folder that contain `key`; `/qa/ollama?up=0|1` stops or starts the fake Ollama;
// `/qa/decision` counts the decision requests the fake Ollama received.
const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  if (url.pathname === "/qa/decision") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ requests: decisionRequests }));
    return;
  }
  if (url.pathname === "/qa/xai") {
    xaiApproved = url.searchParams.get("approve") === "1";
    res.writeHead(204).end();
    return;
  }
  if (url.pathname === "/qa/ollama") {
    ollamaUp = url.searchParams.get("up") === "1";
    res.writeHead(204).end();
    return;
  }
  if (url.pathname !== "/qa/key-in-files") return pc.emit("request", req, res);
  const key = Buffer.from(url.searchParams.get("key") ?? "");
  const files = readdirSync(data, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  const found = key.length
    ? files.filter((name) => readFileSync(join(data, name)).includes(key))
    : [];
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ files, found }));
});
server.on("error", (error) => {
  console.error(error);
  process.exit(1);
});
server.listen(port, "127.0.0.1", () => {
  login.publish();
  console.log(`QA fournisseurs http://127.0.0.1:${port}`);
});

async function stop() {
  try {
    live.close();
    server.closeAllConnections();
    server.close();
    ollama.closeAllConnections();
    ollama.close();
    xaiOAuth.close();
    xaiAuth.closeAllConnections();
    xaiAuth.close();
    await worker.close();
    await Promise.all([chat.close(), doc.close()]);
    store.close();
    missions.close();
  } finally {
    process.exit(0);
  }
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
