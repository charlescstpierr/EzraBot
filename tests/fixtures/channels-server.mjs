// QA server for tests/governance-channels.spec.ts: the real compiled store, worker, HTTP server and channel runtime.
// Telegram points at a local fake Bot API with a synthetic token and allowlist; Slack has a token but no allowlist,
// so it stays closed. No call leaves this machine.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createChannelRuntime,
  takeChannelConfig,
} from "../../server/dist/src/channel-runtime.js";
import { loadMascots } from "../../server/dist/src/domain.js";
import { createAgentRoutes } from "../../server/dist/src/agent-http.js";
import { createHttpServer } from "../../server/dist/src/http.js";
import { qaLoginFile, qaSessions } from "./qa-login.mjs";
import { openMissions } from "../../server/dist/src/missions.js";
import { openStore } from "../../server/dist/src/store.js";
import { createWorker } from "../../server/dist/src/worker.js";

const root = resolve("server");
const port = Number(process.env.MINO_QA_PORT ?? 4394);
const data = mkdtempSync(join(tmpdir(), "ezrabot-channels-qa-"));
process.on("exit", () => {
  rmSync(data, { recursive: true, force: true });
  rmSync(qaLoginFile(port), { force: true });
});

const TOKEN_A = "123456789:QA-synthetic-token";
const TOKEN_B = "987654321:QA-synthetic-token-b";
const ACCOUNTS = ["123456789", "987654321"];
const blockedKey = (account) => JSON.stringify(["telegram", account, "reply:1"]);
let holdIdentity = false;
const heldIdentities = [];
// Test controls, on the fake Bot API only: hold the next identification, let it answer, switch to account B, read
// both blocked sends. Each account starts with one send whose outcome is uncertain.
const controls = {
  "/qa/hold": async () => {
    holdIdentity = true;
    for (const account of ACCOUNTS)
      store.channels.outbox("telegram").set(blockedKey(account), { state: "unknown", reason: "issue synthétique" });
    await channels.stopChannel("slack");
    await channels.setCredentials({ kind: "telegram", token: TOKEN_A });
  },
  "/qa/identify": () => {
    holdIdentity = false;
    for (const answer of heldIdentities.splice(0)) answer();
  },
  "/qa/switch": () => channels.setCredentials({ kind: "telegram", token: TOKEN_B }),
  "/qa/outbox": () => Object.fromEntries(
    ACCOUNTS.map((account) => [account, store.channels.outbox("telegram").get(blockedKey(account))?.state ?? null]),
  ),
};

// Empty batches, a little late, as a long poll would answer.
const fakeTelegram = createServer((req, res) => {
  req.resume();
  req.on("end", async () => {
    const answer = (result) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result }));
    };
    const control = controls[req.url ?? ""];
    if (control) return answer((await control()) ?? null);
    const getMe = /^\/bot([^/]+)\/getMe$/.exec(req.url ?? "");
    if (getMe) {
      const identify = () => answer({ id: Number(decodeURIComponent(getMe[1]).split(":")[0]), is_bot: true, first_name: "QA" });
      return holdIdentity ? heldIdentities.push(identify) : identify();
    }
    setTimeout(() => answer([]), 200);
  });
});
await new Promise((done) =>
  fakeTelegram.listen(Number(process.env.MINO_QA_TELEGRAM_PORT ?? 4374), "127.0.0.1", done),
);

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
  mascots: loadMascots(join(root, "assets/mascots.json")),
});
const worker = createWorker({ store, engines: { chat: engine, doc: engine } });
// The missions routes answer, so the page shows no unrelated outage banner.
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
const channels = createChannelRuntime({
  config: takeChannelConfig({
    EZRABOT_TELEGRAM_TOKEN: TOKEN_A,
    EZRABOT_TELEGRAM_ALLOWLIST: "user:123456789 chat:-1001234567890",
    EZRABOT_TELEGRAM_API_BASE: `http://127.0.0.1:${fakeTelegram.address().port}`,
    EZRABOT_SLACK_APP_TOKEN: "xapp-1-QA-synthetic",
    EZRABOT_SLACK_BOT_TOKEN: "xoxb-1-QA-synthetic",
    EZRABOT_SLACK_ALLOWLIST: "",
    // Nothing listens there: once the page gives Slack an allowlist, it starts and retries without leaving the PC.
    EZRABOT_SLACK_API_BASE: "http://127.0.0.1:9/api",
    EZRABOT_CHANNELS_INSECURE_LOOPBACK_FOR_TEST: "1",
  }),
  ledger: store.channels,
  onMessage: () => {},
  pollTimeoutSeconds: 0,
});
const login = qaSessions(port);
const server = createHttpServer({
  store,
  worker,
  engine,
  root,
  port,
  csrfToken: "test-only-token",
  sessions: login.sessions,
  agents,
  channels,
});
server.on("error", (error) => {
  console.error(error);
  process.exit(1);
});
server.listen(port, "127.0.0.1", () => {
  login.publish();
  void channels.start();
  console.log(`QA canaux http://127.0.0.1:${port}`);
});

async function stop() {
  try {
    await channels.stop();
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
