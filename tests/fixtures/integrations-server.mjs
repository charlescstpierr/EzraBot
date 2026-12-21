// QA server for tests/integrations-settings.spec.ts: the real compiled store, action desk, channel runtime, integrations
// desk and runtime, and HTTP server, wired as server/src/main.ts wires them. Secrets live in session memory only
// (no encrypted keyring), the engine never answers and Telegram points at a local fake Bot API. Every value is
// synthetic and no call leaves this machine.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_POLICY } from "../../server/dist/src/admission.js";
import { createAgentRoutes } from "../../server/dist/src/agent-http.js";
import { createBrowserSessionRegistry } from "../../server/dist/src/browser-session.js";
import {
  createChannelRuntime,
  takeChannelConfig,
} from "../../server/dist/src/channel-runtime.js";
import { loadMascots } from "../../server/dist/src/domain.js";
import { createHttpServer } from "../../server/dist/src/http.js";
import { qaLoginFile, qaSessions } from "./qa-login.mjs";
import { createIntegrationsDesk } from "../../server/dist/src/integrations-config.js";
import { createIntegrationsRuntime } from "../../server/dist/src/integrations-runtime.js";
import { createLiveHub } from "../../server/dist/src/live.js";
import { openMissions } from "../../server/dist/src/missions.js";
import { createSessionKeyStore } from "../../server/dist/src/provider-key.js";
import { missionOrigins } from "../../server/dist/src/routines.js";
import { runPodman } from "../../server/dist/src/sandbox.js";
import { openStore } from "../../server/dist/src/store.js";
import { createActionDesk } from "../../server/dist/src/tool-desk.js";
import { createWorker } from "../../server/dist/src/worker.js";
import {
  fakeSessionDriver,
  PUBLIC_LOOKUP,
} from "../../server/dist/test/fixtures/fake-session-driver.js";

const root = resolve("server");
const port = Number(process.env.MINO_QA_PORT ?? 4385);
const data = mkdtempSync(join(tmpdir(), "ezrabot-integrations-qa-"));
process.on("exit", () => {
  rmSync(data, { recursive: true, force: true });
  rmSync(qaLoginFile(port), { force: true });
});

// getMe names a synthetic bot; getUpdates sends empty batches, a little late, as a long poll would answer.
const fakeTelegram = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const answer = (result) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result }));
    };
    if (req.url?.endsWith("/getMe")) return answer({ id: 123456789, is_bot: true, first_name: "QA" });
    setTimeout(() => answer([]), 200);
  });
});
await new Promise((done) => fakeTelegram.listen(0, "127.0.0.1", done));

const engine = {
  status: () => ({ state: "unavailable", message: "Désactivé." }),
  catalog: async () => ({ state: "unavailable", message: "Désactivé." }),
  onUsage: () => () => {},
  run: async () => ({
    kind: "failed",
    code: "unavailable",
    message: "Désactivé.",
  }),
  close: async () => {},
};
const store = openStore({
  path: join(data, "mino.sqlite"),
  missions: () => missionOrigins(missions),
  mascots: loadMascots(join(root, "assets/mascots.json")),
  policy: DEFAULT_POLICY,
});
const live = createLiveHub({ rev: store.rev });
store.onChange(() => live.publishRev(store.rev));
const desk = createActionDesk({
  store,
  provider: null,
  port,
  wake: () => worker.kick(),
});
const worker = createWorker({
  store,
  engines: { chat: engine, doc: engine },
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
// No token in the environment: the page saves it. Telegram then polls the fake Bot API above.
const channels = createChannelRuntime({
  config: takeChannelConfig({
    EZRABOT_TELEGRAM_API_BASE: `http://127.0.0.1:${fakeTelegram.address().port}`,
    EZRABOT_CHANNELS_INSECURE_LOOPBACK_FOR_TEST: "1",
  }),
  ledger: store.channels,
  onMessage: () => {},
  pollTimeoutSeconds: 0,
});
const log = () => {};
// The chat shell reads the « Navigateur des Bots » sessions at start: a fake driver answers, with no session open.
const browserSessions = createBrowserSessionRegistry({
  driver: fakeSessionDriver().driver,
  lookup: PUBLIC_LOOKUP,
});
const runtime = createIntegrationsRuntime({
  store,
  actions: desk,
  channels,
  dataDir: data,
  log,
  phone: { worker, engine, agents },
  podman: runPodman,
});
const integrations = createIntegrationsDesk({
  dataDir: data,
  keyStore: createSessionKeyStore(),
  log,
  runtime,
  reservedPorts: [port],
  onChange: () => store.touch(),
  fromEnv: {
    telegram: false,
    slack: null,
    honcho: null,
    webSearch: null,
    budgets: new Set(),
    podman: null,
    podmanBin: "podman",
    mobile: null,
    secrets: [],
  },
});
await integrations.restore();
const login = qaSessions(port);
const server = createHttpServer({
  store,
  worker,
  engine,
  root,
  port,
  log,
  csrfToken: "test-only-token",
  sessions: login.sessions,
  live,
  agents,
  actions: desk,
  channels,
  browserSessions,
  reads: () => ({
    mcp: false,
    webSearch: runtime.searchOffered(),
    browser: runtime.browserOffered(),
    composio: false,
  }),
  integrationsConfig: integrations,
});
server.on("error", (error) => {
  console.error(error);
  process.exit(1);
});
server.listen(port, "127.0.0.1", () => {
  login.publish();
  console.log(`QA intégrations http://127.0.0.1:${port}`);
});

async function stop() {
  try {
    live.close();
    await channels.stop();
    await integrations.close();
    await runtime.close();
    server.closeAllConnections();
    server.close();
    fakeTelegram.closeAllConnections();
    fakeTelegram.close();
    await worker.close();
    store.close();
    missions.close();
  } finally {
    process.exit(0);
  }
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
