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
const approvalView = (rev = 1) => MobileSnapshotSchema.parse({
  ...view(rev),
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
    posts: [] as string[], effects: [] as string[], asked: [] as string[],
    reply: async (_id: string): Promise<Reply> => "accept",
    sessionCheck: async () => {},
    delivery: async (_path: string) => {},
  };
  const main = scope(session);
  const queue = () => {
    const raw = values.get(main);
    const stored: { queue: { command: Command; state: string; message?: string }[] } = raw ? JSON.parse(raw) : { queue: [] };
    return stored.queue.map((p) => `${p.command.requestId.replace("request-", "")}/${p.state}`);
  };
  const tab = (tabLocks = locks) => {
    const disk = { full: false, unreadable: false, onWrite: (_key: string) => {} };
    const cache = {
      locks: tabLocks,
      read: async (key: string) => {
        await turn();
        if (disk.unreadable) throw Error("disk unreadable");
        return values.get(key) ?? null;
      },
      write: async (key: string, value: string) => {
        disk.onWrite(key);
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
      pc.asked.push(path);
      if (!pc.online) throw Error("offline");
      if (!pc.paired || sender.deviceId !== pc.session.deviceId) throw new RemoteError(401, "device_unauthorized", "Association révoquée.");
      if (path === "/m/pair/status") return { state: "active", spaceId: "space", deviceId: pc.session.deviceId, ...code };
      if (body === undefined) {
        const seen = pc.view;
        await pc.delivery(path);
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

function damage(p: ReturnType<typeof phone>, queue: Command[]) {
  const cache = JSON.parse(p.values.get(p.main) ?? "");
  cache.snapshot.purged = "illisible";
  cache.queue = queue.map((command) => ({ command, bytes: JSON.stringify(command), state: "queued" }));
  const raw = JSON.stringify(cache);
  p.values.set(p.main, raw);
  return raw;
}

test("an open tab does not write over a cache it cannot verify, then a full view releases the command stored there", { timeout: 5000 }, async () => {
  const p = phone();
  const a = await p.open();
  const raw = damage(p, [say("from-other")]);
  await a.select("other").catch(() => {});
  await a.setDraft("bot", { text: "Suite", mentions: [] });
  await assert.rejects(a.enqueue(say("early")));
  assert.equal(p.values.get(p.main), raw);
  p.pc.delivery = (path) => path.includes("after=") ? new Promise(() => {}) : Promise.resolve();
  await a.refresh();
  assert.deepEqual(p.sent(), ["from-other"]);
  assert.deepEqual(p.queue(), []);
  assert.equal(a.local.drafts.bot?.text, "Suite");
  await a.enqueue(say("next"));
  await a.refresh();
  assert.deepEqual(p.sent(), ["from-other", "next"]);
});

test("a long poll already waiting gives way to a full view when the cache becomes unverifiable", { timeout: 5000 }, async () => {
  const p = phone();
  const a = await p.open();
  const waiting = gate();
  p.pc.delivery = (path) => {
    if (!path.includes("after=")) return Promise.resolve();
    waiting.open();
    return new Promise(() => {});
  };
  const flight = a.refresh();
  await waiting.opened;
  damage(p, [say("from-other")]);
  await a.setDraft("bot", { text: "Suite", mentions: [] });
  await flight;
  assert.deepEqual(p.sent(), ["from-other"]);
});

test("a tab that remembers a withdrawn command does not send it again through a truncated cache", async () => {
  const p = phone();
  const a = await p.open();
  p.pc.online = false;
  await a.refresh();
  await a.enqueue(say("withdrawn"));
  p.values.set(p.main, "{truncated");
  await a.select("other").catch(() => {});
  assert.equal(p.values.get(p.main), "{truncated");
  p.pc.online = true;
  await a.refresh();
  await p.open();
  assert.deepEqual(p.sent(), []);
  await a.enqueue(say("next"));
  await a.refresh();
  assert.deepEqual(p.sent(), ["next"]);
});

test("a cache that becomes unverifiable, then an older view, cannot bring back what this tab knows as purged", async () => {
  const p = phone();
  await (await p.open()).setDraft("bot", { text: "Privé", mentions: [] });
  const drafts = p.values.get(draftsScope(session)) ?? "";
  p.pc.view = view(2, { botIds: ["bot"], workIds: [] });
  const a = await p.open();
  damage(p, [say("gone")]);
  p.values.set(draftsScope(session), drafts);
  p.pc.view = view(1);
  await a.refresh();
  assert.deepEqual(p.sent(), []);
  assert.deepEqual(a.local.drafts, {});
  p.pc.view = view(2, { botIds: ["bot"], workIds: [] });
  await a.refresh();
  assert.deepEqual(p.sent(), []);
  assert.deepEqual(p.queue(), []);
  assert.doesNotMatch(p.values.get(draftsScope(session)) ?? "", /Privé/);
});

test("a cache that becomes unverifiable cannot undo a decision the disk did not keep", async () => {
  const p = phone();
  const a = await p.open();
  p.pc.reply = async () => { a.disk.full = true; return "refuse"; };
  await a.enqueue(say("refused"));
  await a.refresh();
  a.disk.full = false;
  damage(p, [say("refused")]);
  await a.refresh();
  assert.deepEqual(p.sent(), ["refused"]);
  assert.deepEqual(p.queue(), ["refused/refused"]);
});

const arrivals: Record<string, (p: ReturnType<typeof phone>, tab: Controller) => Promise<unknown>> = {
  "chooses a Bot": (_p, tab) => tab.select("bot"),
  "receives a newer view": (p, tab) => { p.pc.view = approvalView(2); return tab.refresh(); },
};
for (const [name, act] of Object.entries(arrivals))
  test(`an approval that has not left yet still leaves once from its tab after a new tab ${name}`, async () => {
    const p = phone();
    p.pc.view = approvalView();
    const a = await p.open();
    await a.enqueue(approval);
    const b = p.tab();
    await b.boot();
    await act(p, b);
    assert.deepEqual(p.sent(), []);
    assert.deepEqual(p.queue(), ["approval/queued"]);
    await a.refresh();
    await b.refresh();
    assert.deepEqual(p.sent(), ["approval"]);
    assert.deepEqual(p.queue(), []);
  });

test("after a restart an approval that never left waits for the person in every new tab, then leaves once", async () => {
  const p = phone();
  p.pc.view = approvalView();
  await (await p.open()).enqueue(approval);
  const b = await p.open();
  await b.select("bot");
  const c = await p.open();
  p.pc.view = approvalView(2);
  await c.refresh();
  await c.select("other");
  await b.refresh();
  assert.deepEqual(p.sent(), []);
  assert.deepEqual([b, c].map((tab) => tab.local.queue[0]?.state), ["unknown", "unknown"]);
  await b.retry(approval.requestId);
  await c.select("another");
  await b.refresh();
  await c.refresh();
  assert.deepEqual(p.sent(), ["approval"]);
  assert.deepEqual(p.queue(), []);
});

test("a tab opened before an approval left cannot make it leave again after a lost reply", async () => {
  const p = phone();
  p.pc.view = approvalView();
  const [a, idle] = [await p.open(), await p.open()];
  await a.enqueue(approval);
  const b = p.tab();
  await b.boot();
  p.pc.reply = async () => "lose";
  await a.refresh();
  await b.select("other");
  assert.deepEqual(p.queue(), ["approval/unknown"]);
  for (const tab of [idle, a, b, await p.open()]) await tab.refresh();
  assert.deepEqual(p.sent(), ["approval"]);
});

test("an approval is refused while another tab keeps a draft, and accepted once that draft is cleared", async () => {
  const p = phone();
  p.pc.view = approvalView();
  const [a, b] = [await p.open(), await p.open()];
  await a.setDraft("bot", { text: "Attends avant de publier", mentions: [] });
  await assert.rejects(b.enqueue(approval), /brouillon/);
  await b.refresh();
  assert.deepEqual(p.sent(), []);
  await a.setDraft("bot", { text: "", mentions: [] });
  await b.enqueue(approval);
  await b.refresh();
  assert.deepEqual(p.sent(), ["approval"]);
});

test("without Web Locks neither a retry nor a withdrawal changes the stored commands", async () => {
  const p = phone();
  const a = await p.open();
  p.pc.reply = async () => "refuse";
  await a.enqueue(say("stored"));
  await a.refresh();
  const old = phone(null);
  for (const [key, value] of p.values) old.values.set(key, value);
  const b = await old.open();
  await assert.rejects(b.retry("request-stored"), /navigateur/);
  await assert.rejects(b.discard("request-stored"), /navigateur/);
  await b.select("other");
  await b.refresh();
  assert.deepEqual(old.queue(), ["stored/refused"]);
  assert.deepEqual(b.local.queue.map((command) => command.state), ["refused"]);
  assert.deepEqual(old.sent(), []);
});

function refusableLocks() {
  const real = browserLocks();
  assert.ok(real);
  const state = { refused: false };
  const locks: Storage["locks"] = {
    request: (name, options, run) =>
      state.refused ? Promise.reject(new DOMException("denied", "SecurityError")) : real.request(name, options, run),
  };
  return { state, locks };
}

test("a browser that refuses its locks shows why, changes and sends nothing, then resumes", async () => {
  const { state, locks } = refusableLocks();
  const p = phone(locks);
  const a = await p.open();
  await a.enqueue(say("waiting"));
  const saved = new Map(p.values);
  state.refused = true;
  await a.refresh();
  assert.equal(a.connection.kind, "offline");
  assert.match(a.connection.kind === "offline" ? a.connection.message : "", /navigateur/);
  await assert.rejects(a.retry("request-waiting"), /navigateur/);
  await assert.rejects(a.discard("request-waiting"), /navigateur/);
  await assert.rejects(a.enqueue(say("late")), /navigateur/);
  const b = p.tab();
  await assert.rejects(b.boot(), /navigateur/);
  await b.refresh();
  assert.equal(b.connection.kind, "offline");
  assert.deepEqual(p.values, saved);
  assert.deepEqual(p.sent(), []);
  state.refused = false;
  await b.refresh();
  await a.refresh();
  assert.deepEqual([a.connection.kind, b.connection.kind], ["online", "online"]);
  assert.deepEqual(p.sent(), ["waiting"]);
  assert.deepEqual(p.queue(), []);
});

test("a revocation answered while the browser refuses its locks erases the data once the locks return", async () => {
  const { state, locks } = refusableLocks();
  const p = phone(locks);
  const a = await p.open();
  p.pc.delivery = async () => {
    state.refused = true;
    p.pc.paired = false;
    throw new RemoteError(401, "device_unauthorized", "Association révoquée.");
  };
  await a.refresh();
  assert.equal(a.connection.kind, "offline");
  state.refused = false;
  await a.refresh();
  assert.equal(a.connection.kind, "revoked");
  assert.equal(p.values.size, 0);
});

const lostSaves = ["full disk", "unreadable disk", "refused lock"] as const;
for (const fault of lostSaves)
  for (const reply of ["accept", "refuse"] as const)
    test(`a tab keeps the PC answer ${reply} and does not send again when saving it fails (${fault})`, async () => {
      const { state, locks } = refusableLocks();
      const p = phone(locks);
      const a = await p.open();
      const fail = (failing: boolean) => {
        if (fault === "full disk") a.disk.full = failing;
        else if (fault === "unreadable disk") a.disk.unreadable = failing;
        else state.refused = failing;
      };
      p.pc.reply = async () => { fail(true); return reply; };
      await a.enqueue(say("decided"));
      await a.refresh();
      assert.equal(a.connection.kind, "offline");
      assert.deepEqual(p.queue(), ["decided/unknown"]);
      fail(false);
      await a.refresh();
      const kept = reply === "refuse" ? ["decided/refused"] : [];
      assert.deepEqual(p.queue(), kept);
      await p.open();
      assert.deepEqual(p.sent(), ["decided"]);
      assert.deepEqual(p.queue(), kept);
    });

test("a retry or a withdrawal the disk could not keep changes nothing, even for a refusal only this tab knows", async () => {
  const p = phone();
  const a = await p.open();
  p.pc.reply = async () => { a.disk.full = true; return "refuse"; };
  await a.enqueue(say("refused"));
  await a.refresh();
  await assert.rejects(a.retry("request-refused"));
  await assert.rejects(a.discard("request-refused"));
  assert.deepEqual(a.local.queue.map((command) => command.state), ["refused"]);
  a.disk.full = false;
  await a.select("other");
  await a.refresh();
  assert.deepEqual(p.sent(), ["refused"]);
  assert.deepEqual(p.queue(), ["refused/refused"]);
});

test("a pairing another tab ends while this tab starts is not loaded, and nothing is asked with it", async () => {
  const p = phone();
  const a = await p.open();
  await a.enqueue(say("private"));
  const b = p.tab();
  let ending: Promise<void> | undefined;
  b.disk.onWrite = (key) => { if (key === "mino-browser-identity-v1") ending ??= a.forget(); };
  await b.boot();
  assert.ok(ending);
  await ending;
  const asked = p.pc.asked.length;
  assert.equal(b.connection.kind, "unpaired");
  assert.deepEqual(b.local.queue, []);
  await b.refresh();
  assert.equal(p.pc.asked.length, asked);
  assert.equal(p.values.size, 0);
});

test("a tab asks the PC nothing with a pairing another tab has ended", async () => {
  const p = phone();
  const [a, b] = [await p.open(), await p.open()];
  await a.forget();
  const asked = p.pc.asked.length;
  await b.refresh();
  assert.equal(b.connection.kind, "revoked");
  assert.equal(p.pc.asked.length, asked);
});

test("a command queued while another tab ends its sends leaves without waiting for a later refresh", { timeout: 5000 }, async () => {
  const locks = browserLocks();
  assert.ok(locks);
  const p = phone(locks);
  const emptied = gate();
  const release = gate();
  const a = p.tab({
    request: (name, options, run) => locks.request(name, options, async (lock) => {
      const result = await run(lock);
      if (name === "mino:send" && p.pc.posts.length === 1) { emptied.open(); await release.opened; }
      return result;
    }),
  });
  await a.boot();
  await a.refresh();
  const b = await p.open();
  await a.enqueue(say("first"));
  const flight = a.refresh();
  await emptied.opened;
  await b.enqueue(say("second"));
  await b.refresh();
  release.open();
  await flight;
  assert.deepEqual(p.sent(), ["first", "second"]);
  assert.deepEqual(p.queue(), []);
});
