import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { createBrowserAccess } from "../src/browser";
import { Controller, RemoteError, draftsScope, scope, type Storage } from "../src/controller";
import { MobileSnapshotSchema, type Command, type MobileSnapshot } from "../src/generated/mobile-protocol";

const session = {
  kind: "cookie" as const,
  url: "https://pc.example:4319",
  spaceId: "space",
  deviceId: "9d6ec9ba-f35f-4b3b-b9f1-a0ae9e517004",
};
const view = (rev = 1, purged: MobileSnapshot["purged"] = { botIds: [], workIds: [] }) => MobileSnapshotSchema.parse({
  schemaVersion: 1, rev, spaceId: "space", erasure: "complete", purged, bots: [], messages: [],
  works: [], tasks: [], carnet: [], engine: { state: "starting" },
});
const say = (name: string, botId = "bot"): Command =>
  ({ type: "message.say", requestId: `request-${name}`, botId, text: name, attachments: [] });
const approval: Command = {
  type: "publication.approve", requestId: "request-approval", proposalId: "proposal", action: "publish",
  destination: "carnet", versionId: "v", payloadSha256: "a".repeat(64),
};
const approvalView = () => MobileSnapshotSchema.parse({
  ...view(),
  works: [{
    id: "w", next: { kind: "none", reason: "Terminé" }, lastFact: { kind: "none" }, threadBotId: "bot", botId: "bot",
    taskId: null, requestMessageId: "m", state: "done", title: "A", createdAt: "", updatedAt: "", attempt: null, versions: [],
    proposals: [{
      id: "proposal", versionId: "v", versionN: 1, action: "publish", destination: "carnet",
      payloadSha256: "a".repeat(64), state: "open", title: "A", body: "B",
    }],
  }],
});
function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}
type Reply = "accept" | "refuse" | "lose";
let phones = 0;
function browserLocks(): Storage["locks"] {
  const id = ++phones;
  return { request: (name, options, run) => navigator.locks.request(`${id}:${name}`, options, run) };
}
function phone(locks: Storage["locks"] = browserLocks()) {
  const values = new Map<string, string>();
  const pc = {
    online: true, paired: true, session, view: view(),
    posts: [] as string[], effects: [] as string[],
    reply: async (_id: string): Promise<Reply> => "accept",
    sessionCheck: async () => {},
    delivery: async () => {},
  };
  const main = scope(session);
  const queue = () => {
    const raw = values.get(main);
    const stored: { queue: { command: Command; state: string; message?: string }[] } = raw ? JSON.parse(raw) : { queue: [] };
    return stored.queue.map((p) => `${p.command.requestId.replace("request-", "")}/${p.state}`);
  };
  const tab = () => {
    const disk = { full: false };
    const cache = {
      locks,
      read: async (key: string) => { await turn(); return values.get(key) ?? null; },
      write: async (key: string, value: string) => {
        await turn();
        if (disk.full) throw Error("disk full");
        values.set(key, value);
      },
      remove: async (key: string) => { await turn(); values.delete(key); },
    };
    const code = { confirmCode: "271828" };
    const access = createBrowserAccess(cache, session.url, async () => {
      await pc.sessionCheck();
      if (!pc.online) throw Error("offline");
      return new Response(JSON.stringify(pc.paired
        ? { state: "active", session: pc.session, expiresAt: "2027-01-01T00:00:00Z", ...code }
        : { state: "unpaired" }));
    });
    const controller = new Controller({ ...cache, readSecret: access.readSecret, writeSecret: access.writeSecret }, async (sender, path, body) => {
      await turn();
      if (!pc.online) throw Error("offline");
      if (!pc.paired || sender.deviceId !== pc.session.deviceId) throw new RemoteError(401, "device_unauthorized", "Association révoquée.");
      if (path === "/m/pair/status") return { state: "active", spaceId: "space", deviceId: pc.session.deviceId, ...code };
      if (body === undefined) {
        const seen = pc.view;
        await pc.delivery();
        return seen;
      }
      const { requestId }: Command = JSON.parse(body);
      pc.posts.push(body);
      if (pc.posts.length > 12) throw Error("Envois en boucle.");
      const reply = await pc.reply(requestId);
      if (reply === "refuse") return { ok: false, code: "stale_base", message: "La version a changé.", view: pc.view };
      if (!pc.effects.includes(requestId)) pc.effects.push(requestId);
      if (reply === "lose") throw Error("lost");
      return { ok: true, replayed: false, result: { kind: "message", messageId: "m", workId: "w" }, view: pc.view };
    });
    return Object.assign(controller, { disk });
  };
  const open = async () => { const c = tab(); await c.boot(); await c.refresh(); return c; };
  const sent = () => pc.posts.map((body) => (JSON.parse(body) as Command).requestId.replace("request-", ""));
  return { values, pc, main, queue, tab, open, sent };
}

for (const together of [false, true])
  test(`commands typed offline in two tabs ${together ? "at the same time" : "one after the other"} both reach the PC once after a restart`, async () => {
    const p = phone();
    const [a, b] = [await p.open(), await p.open()];
    p.pc.online = false;
    await Promise.all([a.refresh(), b.refresh()]);
    if (together) await Promise.all([a.enqueue(say("first")), b.enqueue(say("second"))]);
    else { await a.enqueue(say("first")); await b.enqueue(say("second")); }
    assert.deepEqual(p.queue(), ["first/queued", "second/queued"]);
    p.pc.online = true;
    await p.open();
    assert.deepEqual(p.sent(), ["first", "second"]);
    assert.deepEqual(p.pc.effects, ["request-first", "request-second"]);
    assert.deepEqual(p.queue(), []);
  });

const staleActions: Record<string, (tab: Controller) => Promise<unknown>> = {
  "chooses a Bot": (tab) => tab.select("bot"),
  "types a draft": (tab) => tab.setDraft("bot", { text: "Une idée", mentions: [] }),
  "receives a newer view": (tab) => tab.refresh(),
};
for (const [name, act] of Object.entries(staleActions))
  test(`a tab that ${name} keeps the command another tab stored`, async () => {
    const p = phone();
    const [a, b] = [await p.open(), await p.open()];
    p.pc.online = false;
    await a.refresh();
    await a.enqueue(say("kept"));
    p.pc.online = true;
    p.pc.view = view(2);
    p.pc.reply = async () => "lose";
    await act(b);
    assert.match(p.queue().join(), /^kept\/(queued|unknown)$/);
    p.pc.reply = async () => "accept";
    await p.open();
    assert.deepEqual(p.pc.effects, ["request-kept"]);
    assert.equal(new Set(p.pc.posts).size, 1);
    assert.deepEqual(p.queue(), []);
  });

const endings: Record<string, { finish: (p: ReturnType<typeof phone>, a: Controller) => Promise<unknown>; queue: string[]; posts: number }> = {
  discarded: { finish: async (_p, a) => a.discard("request-done"), queue: [], posts: 0 },
  accepted: { finish: async (_p, a) => a.refresh(), queue: [], posts: 1 },
  refused: { finish: async (p, a) => { p.pc.reply = async () => "refuse"; await a.refresh(); }, queue: ["done/refused"], posts: 1 },
  purged: { finish: async (p, a) => { p.pc.view = view(2, { botIds: ["bot"], workIds: [] }); await a.refresh(); }, queue: [], posts: 0 },
};
for (const [name, ending] of Object.entries(endings))
  test(`a command ${name} in one tab never comes back from a tab that still remembers it`, async () => {
    const p = phone();
    const a = await p.open();
    await a.enqueue(say("done"));
    const b = p.tab();
    await b.boot();
    await b.setDraft("bot", { text: "Privé", mentions: [] });
    assert.equal(b.local.queue.length, 1);
    await ending.finish(p, a);
    assert.equal(p.sent().length, ending.posts);
    await b.select("other");
    assert.deepEqual(p.queue(), ending.queue);
    if (name === "purged") for (const raw of p.values.values()) assert.doesNotMatch(raw, /Privé/);
    await b.refresh();
    await p.open();
    assert.equal(p.sent().length, ending.posts);
    assert.deepEqual(p.queue(), ending.queue);
  });

test("two tabs that reconnect together send a command once", async () => {
  const p = phone();
  const a = await p.open();
  await a.enqueue(say("once"));
  const b = p.tab();
  await b.boot();
  await Promise.all([a.refresh(), b.refresh()]);
  assert.deepEqual(p.sent(), ["once"]);
  assert.deepEqual(p.queue(), []);
});

test("after a lost reply another tab repeats the same bytes and the PC acts once", async () => {
  const p = phone();
  const [a, b] = [await p.open(), await p.open()];
  p.pc.reply = async () => "lose";
  await a.enqueue(say("lost"));
  await a.refresh();
  p.pc.reply = async () => "accept";
  await b.refresh();
  assert.equal(p.pc.posts.length, 2);
  assert.equal(p.pc.posts[0], p.pc.posts[1]);
  assert.deepEqual(p.pc.effects, ["request-lost"]);
  await a.refresh();
  assert.equal(p.pc.posts.length, 2);
  assert.deepEqual(p.queue(), []);
});

test("an approval without a reply waits for the person in every tab, then leaves once with the same bytes", async () => {
  const p = phone();
  p.pc.view = approvalView();
  const [a, b] = [await p.open(), await p.open()];
  p.pc.reply = async () => "lose";
  await a.enqueue(approval);
  await a.refresh();
  p.pc.reply = async () => "accept";
  await b.refresh();
  await a.refresh();
  await p.open();
  assert.deepEqual(p.sent(), ["approval"]);
  assert.deepEqual(p.queue(), ["approval/unknown"]);
  await b.retry(approval.requestId);
  await Promise.all([a.refresh(), b.refresh()]);
  assert.equal(p.pc.posts.length, 2);
  assert.equal(p.pc.posts[0], p.pc.posts[1]);
  assert.deepEqual(p.queue(), []);
});

test("an approval is refused while another tab holds a command", async () => {
  const p = phone();
  p.pc.view = approvalView();
  const [a, b] = [await p.open(), await p.open()];
  await a.enqueue(say("waiting"));
  await assert.rejects(b.enqueue(approval));
  assert.deepEqual(p.queue(), ["waiting/queued"]);
});

test("a slow send blocks neither typing nor a new command of another tab, and each command leaves once in order", { timeout: 5000 }, async () => {
  const p = phone();
  const [a, b] = [await p.open(), await p.open()];
  const started = gate();
  const release = gate();
  p.pc.reply = async (id) => {
    if (id === "request-slow") { started.open(); await release.opened; }
    return "accept";
  };
  await a.enqueue(say("slow"));
  const flight = a.refresh();
  await started.opened;
  await b.setDraft("bot", { text: "Pendant l’envoi", mentions: [] });
  await b.enqueue(say("next"));
  await b.refresh();
  assert.equal(b.connection.kind, "online");
  assert.deepEqual(p.queue(), ["slow/unknown", "next/queued"]);
  assert.deepEqual(p.sent(), ["slow"]);
  release.open();
  await flight;
  await b.refresh();
  assert.deepEqual(p.sent(), ["slow", "next"]);
  assert.deepEqual(p.queue(), []);
  assert.match(p.values.get(draftsScope(session)) ?? "", /Pendant l’envoi/);
});

for (const reply of ["accept", "refuse"] as const)
  test(`a command discarded in another tab during its send stays discarded when the PC answers ${reply}`, { timeout: 5000 }, async () => {
    const p = phone();
    const [a, b] = [await p.open(), await p.open()];
    const started = gate();
    const release = gate();
    p.pc.reply = async () => { started.open(); await release.opened; return reply; };
    await a.enqueue(say("dropped"));
    const flight = a.refresh();
    await started.opened;
    await b.discard("request-dropped");
    release.open();
    await flight;
    assert.deepEqual(p.queue(), []);
    await p.open();
    assert.deepEqual(p.sent(), ["dropped"]);
  });

test("a refusal that the disk could not keep is not undone in that tab by the write of another tab", async () => {
  const p = phone();
  const [a, b] = [await p.open(), await p.open()];
  p.pc.reply = async () => { a.disk.full = true; return "refuse"; };
  await a.enqueue(say("refused"));
  await a.refresh();
  a.disk.full = false;
  await b.setDraft("bot", { text: "Suite", mentions: [] });
  await b.enqueue(say("after"));
  await a.refresh();
  await b.refresh();
  assert.deepEqual(p.sent(), ["refused"]);
  assert.deepEqual(p.queue(), ["refused/refused", "after/queued"]);
});

test("a tab that could not verify its cache at start drops the commands another tab has settled since", async () => {
  const p = phone();
  const a = await p.open();
  await a.enqueue(say("settled"));
  const damaged = JSON.parse(p.values.get(p.main) ?? "");
  damaged.snapshot.purged = "illisible";
  p.values.set(p.main, JSON.stringify(damaged));
  p.pc.online = false;
  const b = p.tab();
  await b.boot();
  p.pc.online = true;
  await p.open();
  assert.deepEqual(p.sent(), ["settled"]);
  await b.refresh();
  await b.enqueue(say("next"));
  await b.refresh();
  assert.deepEqual(p.sent(), ["settled", "next"]);
  assert.deepEqual(p.queue(), []);
});

test("a late view cannot bring back data another tab has purged, even in a tab that could not verify its cache", { timeout: 5000 }, async () => {
  const p = phone();
  await p.open();
  const damaged = JSON.parse(p.values.get(p.main) ?? "");
  damaged.snapshot.purged = "illisible";
  p.values.set(p.main, JSON.stringify(damaged));
  const b = p.tab();
  await b.boot();
  const asked = gate();
  const release = gate();
  p.pc.delivery = async () => { asked.open(); await release.opened; };
  const late = b.refresh();
  await asked.opened;
  p.pc.delivery = async () => {};
  p.pc.view = view(2, { botIds: ["bot"], workIds: [] });
  await p.open();
  release.open();
  await late;
  assert.deepEqual(JSON.parse(p.values.get(p.main) ?? "").snapshot.purged.botIds, ["bot"]);
  await assert.rejects(b.enqueue(say("late")));
});

for (const cause of ["signed out", "revoked"] as const)
  test(`once a pairing is ${cause} in one tab, another tab writes, queues and sends nothing`, async () => {
    const p = phone();
    const a = await p.open();
    await a.enqueue(say("private"));
    const b = p.tab();
    await b.boot();
    if (cause === "signed out") await a.forget();
    else { p.pc.paired = false; await a.refresh(); }
    assert.equal(p.values.size, 0);
    p.pc.paired = true;
    await b.setDraft("bot", { text: "Privé", mentions: [] });
    await b.select("other");
    await assert.rejects(b.enqueue(say("late")));
    await b.refresh();
    assert.equal(b.connection.kind, "revoked");
    assert.equal(b.local.queue.length, 0);
    assert.deepEqual(b.local.drafts, {});
    assert.equal(p.values.size, 0);
    assert.deepEqual(p.sent(), []);
  });

test("a tab of an ended pairing leaves the pairing and the commands that replaced it intact", async () => {
  const p = phone();
  const [a, b] = [await p.open(), await p.open()];
  await a.forget();
  p.pc.session = { ...session, deviceId: "b52c7d8e-9641-4fc0-9b49-c90301c7c653" };
  await a.requestBrowserAccess(async () => p.pc.session);
  await a.refresh();
  p.pc.online = false;
  await a.refresh();
  await a.enqueue(say("current"));
  const saved = new Map(p.values);
  await b.select("other");
  await assert.rejects(b.enqueue(say("late")));
  await b.refresh();
  assert.deepEqual(p.values, saved);
  p.pc.online = true;
  await p.open();
  assert.deepEqual(p.sent(), ["current"]);
});

test("an erase another tab could not finish is finished instead of being written over", async () => {
  const p = phone();
  const [a, b] = [await p.open(), await p.open()];
  await a.enqueue(say("private"));
  p.values.set("mino-browser-identity-v1", JSON.stringify({ erase: { spaceId: session.spaceId, deviceId: session.deviceId } }));
  await b.select("other");
  assert.equal(p.values.size, 0);
  assert.equal(b.connection.kind, "revoked");
});

test("a tab that waits for the PC while it starts does not block a command of another tab", { timeout: 5000 }, async () => {
  const p = phone();
  const a = await p.open();
  const asked = gate();
  const release = gate();
  p.pc.sessionCheck = async () => { asked.open(); await release.opened; };
  const b = p.tab();
  const starting = b.boot();
  await asked.opened;
  await a.enqueue(say("prompt"));
  assert.deepEqual(p.queue(), ["prompt/queued"]);
  release.open();
  await starting;
  assert.equal(b.local.queue.length, 1);
});

test("a browser without Web Locks shows the PC but queues and sends nothing, and keeps the stored commands", async () => {
  const p = phone();
  const a = await p.open();
  p.pc.online = false;
  await a.refresh();
  await a.enqueue(say("stored"));
  const old = phone(null);
  for (const [key, value] of p.values) old.values.set(key, value);
  const b = await old.open();
  assert.equal(b.connection.kind, "online");
  const draft = { text: "Bonjour", mentions: [] };
  await b.setDraft("bot", draft);
  await assert.rejects(b.enqueue(say("refused"), draft), /navigateur/);
  await b.refresh();
  assert.deepEqual(old.sent(), []);
  assert.match(old.queue().join(), /^stored\/(queued|unknown)$/);
  assert.deepEqual(b.local.drafts.bot, draft);
});
