import { test } from "node:test";
import assert from "node:assert/strict";
import { Controller, scope, type Pending, type Storage } from "../src/controller";
import { CommandSchema, MobileSnapshotSchema, type Command, type MobileSnapshot } from "../src/generated/mobile-protocol";

const session = {
  url: "https://example.com",
  spaceId: "space",
  deviceId: "b52c7d8e-9641-4fc0-9b49-c90301c7c653",
  token: "a".repeat(64),
};
const requestId = "commande-0001";
const say = { type: "message.say", requestId, botId: "mino", text: "Bonjour", attachments: [] } as const;
const send = { type: "message.send", requestId, botId: "mino", text: "Bonjour", attachments: [] } as const;
const schedule = { text: "Point du matin", time: "08:30", weekdays: [1], zone: "America/Toronto", endsOn: "2027-01-15", cap: 5 };
const subscription = { text: "Trier", fields: ["title"], perDay: 5 };
const deletion = { messages: 0, files: 0, deliverables: 0, publications: 0, memories: 0, waiting: 0, keptReplies: 0, keptDeliverables: 0, keptMentions: 0, tasks: 0, routines: 0, subscriptions: 0 };

const PHONE = [
  say,
  { ...say, reviewerBotId: "nova" },
  { ...say, mentions: [{ botId: "nova", start: 0, end: 3 }] },
  send,
  { ...send, document: { reviewerBotId: "nova" } },
  { ...send, document: { reviewerBotId: null }, threadId: "fil" },
  { type: "task.intent", requestId, taskId: "tache", intent: { kind: "cancel" } },
  { type: "task.continue", requestId, taskId: "tache" },
  { type: "task.edit", requestId, taskId: "tache", baseVersionId: null, title: "Titre", body: "Corps" },
  { type: "doc.adopt", requestId, proposalId: "proposition", seenVersionId: null, seenRevision: 1 },
  { type: "doc.dismiss", requestId, proposalId: "proposition" },
  { type: "work.cancel", requestId, workId: "travail" },
  { type: "work.retry", requestId, workId: "travail" },
  { type: "work.accept", requestId, workId: "travail" },
  { type: "version.edit", requestId, workId: "travail", baseVersionId: "v1", title: "Titre", body: "Corps" },
  { type: "version.restore", requestId, workId: "travail", versionId: "v1" },
  { type: "publication.propose", requestId, workId: "travail", versionId: "v1", destination: "carnet" },
  { type: "publication.reject", requestId, proposalId: "proposition" },
  { type: "bot.create", requestId, name: "Iris", title: "", shape: "rond", color: "#112233" },
  { type: "bot.update", requestId, botId: "nova", name: "Nova" },
  { type: "bot.delete", requestId, botId: "nova", confirmName: "Nova", expected: deletion },
  { type: "bot.configure", requestId, botId: "nova", model: null, effort: null, speed: "standard" },
  { type: "thread.create", requestId, botId: "mino", title: "Classement" },
  { type: "thread.rename", requestId, threadId: "fil", title: "Autre" },
  { type: "thread.archive", requestId, threadId: "fil", archived: true },
  { type: "memory.create", requestId, botId: "mino", text: "Un mot" },
  { type: "memory.update", requestId, botId: "mino", memoryId: "souvenir", text: "Un mot" },
  { type: "memory.delete", requestId, botId: "mino", memoryId: "souvenir" },
  { type: "routine.pause", requestId, routineId: "routine" },
  { type: "routine.resume", requestId, routineId: "routine" },
  { type: "checkin.pause", requestId },
  { type: "subscription.pause", requestId, subscriptionId: "abonnement" },
] as const;
const APPROVE = {
  type: "publication.approve", requestId, proposalId: "proposition", action: "publish", destination: "carnet", versionId: "v1", payloadSha256: "a".repeat(64),
} as const;
const PC_ONLY = [
  { ...say, desktopMode: true },
  { ...say, dictated: true },
  { ...send, source: { workId: "travail", versionId: "v1" } },
  { type: "bot.select", requestId, botId: "mino" },
  { type: "storage.purge", requestId },
  { type: "routine.create", requestId, botId: "mino", ...schedule },
  { type: "routine.update", requestId, routineId: "routine", expectedRevision: 1, ...schedule },
  { type: "routine.activate", requestId, routineId: "routine", expectedRevision: 1 },
  { type: "routine.resume", requestId, routineId: "routine", confirmBlocker: "call:res_1" },
  { type: "routine.delete", requestId, routineId: "routine" },
  { type: "checkin.activate", requestId, expectedRevision: 1 },
  { type: "checkin.resume", requestId, expectedRevision: 1 },
  { type: "subscription.create", requestId, botId: "mino", accountId: "ca_1", triggerId: "ti_1", triggerSlug: "GITHUB_ISSUE_ADDED_EVENT", ...subscription },
  { type: "subscription.update", requestId, subscriptionId: "abonnement", expectedRevision: 1, ...subscription },
  { type: "subscription.activate", requestId, subscriptionId: "abonnement", expectedRevision: 1 },
  { type: "subscription.resume", requestId, subscriptionId: "abonnement", expectedRevision: 1 },
  { type: "subscription.revoke", requestId, subscriptionId: "abonnement" },
  { type: "profile.update", requestId, name: "Marin" },
  { type: "preferences.update", requestId, autoVisuals: false },
] as const;
const OTHER_CONTRACTS = [
  { type: "memory.declare", requestId, botId: "mino", text: "Déclaration" },
  { type: "memory.forget", requestId, botId: "mino", confirmLabel: "Projet" },
  { type: "memory.resume", requestId, botId: "mino" },
  { type: "subscription.reads", requestId, subscriptionId: "abonnement", expectedRevision: 1, reads: [] },
  { type: "tools.approve", requestId, proposalId: "tp_1", fingerprint: "a".repeat(64) },
];
const next = { type: "thread.create", requestId: "commande-0002", botId: "mino", title: "Suivante" } as const;
const nextBytes = JSON.stringify(next, null, 1);

const label = (command: unknown) => JSON.stringify(command);
const entry = (command: unknown, state: Pending["state"] = "queued", bytes = JSON.stringify(command)) => ({
  command,
  bytes,
  state,
  ...(state === "refused" ? { message: "Refus du PC" } : {}),
});
const following = entry(next, "queued", nextBytes);

const thread = (id: string, botId: string) => ({ id, botId, title: id, isDefault: id === botId, createdAt: "", updatedAt: "", archivedAt: null });
const bot = (id: string, threads: string[]) => ({
  id, name: id, title: "", shape: "rond", color: "#112233", instructions: "", replyStyle: "concise", contextSize: "short",
  choice: { model: null, effort: null, speed: "standard" }, memories: [], memoryChars: 0, deletion, threads: threads.map((t) => thread(t, id)),
});
const proposal = {
  id: "proposition", versionId: "v1", versionN: 1, action: "publish", destination: "carnet", payloadSha256: "a".repeat(64), state: "open", title: "A", body: "B",
};
const full = MobileSnapshotSchema.parse({
  schemaVersion: 1,
  rev: 3,
  spaceId: "space",
  erasure: "complete",
  purged: { botIds: [], workIds: [] },
  bots: [bot("mino", ["mino", "fil"]), bot("nova", ["nova", "fil-nova"])],
  messages: [],
  works: [{
    id: "travail", next: { kind: "none", reason: "Terminé" }, lastFact: { kind: "none" }, threadBotId: "mino", botId: "mino", taskId: null, requestMessageId: "m",
    state: "review", title: "A", createdAt: "", updatedAt: "", attempt: null, versions: [], proposals: [proposal],
  }],
  tasks: [{
    id: "tache", threadBotId: "mino", authorBotId: "mino", reviewerBotId: null, authorWorkId: "travail", requestMessageId: "m", revision: 1, goal: "A", status: "finished",
    canContinue: false, maxCalls: 1, calls: [], events: [], handoffs: [], proposals: [], progress: null, createdAt: "", updatedAt: "",
  }],
  carnet: [],
  routines: [{
    id: "routine", botId: "mino", revision: 1, ...schedule, admitted: 0, state: "active", endedBecause: null, heldOn: null, upcoming: [], last: null,
  }],
  events: {
    reception: { state: "off" },
    subscriptions: [{
      id: "abonnement", botId: "mino", triggerSlug: "GITHUB_ISSUE_ADDED_EVENT", state: "active", revision: 1, perDay: 5, account: null,
      today: { admitted: 0, refused: 0 }, last: null,
    }],
  },
  engine: { state: "starting" },
});

function phone(queue: unknown[], cached: unknown = full, served: MobileSnapshot = full) {
  let secret: string | null = JSON.stringify({ session, claim: null });
  const key = scope(session);
  const data = new Map([[key, JSON.stringify({
    drafts: { mino: { text: "Brouillon", mentions: [] } }, selected: "mino", queue, snapshot: cached, lastSeen: 1,
  })]]);
  const storage: Storage = {
    readSecret: async () => secret,
    writeSecret: async (value) => { secret = value; },
    read: async (k) => data.get(k) ?? null,
    write: async (k, value) => { data.set(k, value); },
    remove: async (k) => { data.delete(k); },
  };
  const posts: string[] = [];
  const start = async () => {
    const controller = new Controller(storage, async (_session, _path, body) => {
      if (!body) return served;
      posts.push(body);
      return { ok: true, replayed: false, result: { kind: "message", messageId: "m", workId: "w" }, view: served };
    });
    await controller.boot();
    return controller;
  };
  return { start, posts, data, paired: () => secret !== null };
}
async function assertOnlyNextLeaves(queue: unknown[], name: string, cached: unknown = full, served: MobileSnapshot = full) {
  const p = phone(queue, cached, served);
  await (await p.start()).refresh();
  const restarted = await p.start();
  await restarted.refresh();
  assert.deepEqual(p.posts, [nextBytes], name);
  assert.ok(p.paired(), name);
  assert.equal(restarted.local.drafts.mino?.text, "Brouillon", name);
  assert.deepEqual(restarted.local.queue, [], name);
}
async function assertPairingErased(queue: unknown[], name: string) {
  const p = phone(queue);
  const controller = await p.start();
  await controller.refresh();
  assert.deepEqual(p.posts, [], name);
  assert.equal(p.paired(), false, name);
  assert.equal(p.data.size, 0, name);
}

test("the samples cover every command type of the contract", () => {
  const seen = [...PHONE, ...PC_ONLY, APPROVE].map((command) => CommandSchema.parse(command).type);
  assert.deepEqual([...new Set(seen)].sort(), CommandSchema.options.map((option) => option.shape.type.value).sort());
});

test("a command a phone may send leaves with its exact bytes, whether typed now or restored", async () => {
  for (const command of PHONE) {
    const typed = phone([]);
    const controller = await typed.start();
    await controller.refresh();
    await controller.enqueue(CommandSchema.parse(command));
    await controller.refresh();
    assert.deepEqual(typed.posts, [JSON.stringify(CommandSchema.parse(command))], label(command));

    const bytes = JSON.stringify(command, null, 2);
    const restored = phone([entry(command, "queued", bytes), following]);
    await (await restored.start()).refresh();
    assert.deepEqual(restored.posts, [bytes, nextBytes], label(command));
  }
});

test("a command reserved to the PC is refused when typed, and dropped alone when restored in any state", async () => {
  for (const command of PC_ONLY) {
    const typed = phone([]);
    const controller = await typed.start();
    await controller.refresh();
    await assert.rejects(controller.enqueue(CommandSchema.parse(command)), label(command));
    await controller.refresh();
    assert.deepEqual(typed.posts, [], label(command));
    assert.deepEqual(controller.local.queue, [], label(command));
    for (const state of ["queued", "unknown", "refused"] as const)
      await assertOnlyNextLeaves([entry(command, state), following], `${state} ${label(command)}`);
  }
});

test("an intact command of another PC contract, such as Honcho memory, is dropped alone", async () => {
  for (const command of OTHER_CONTRACTS) await assertOnlyNextLeaves([entry(command), following], label(command));
});

const withoutNova = (snapshot: MobileSnapshot): MobileSnapshot => ({
  ...snapshot,
  purged: { botIds: ["nova"], workIds: ["travail"] },
  bots: snapshot.bots.filter((b) => b.id !== "nova"),
  works: [],
  tasks: [],
  routines: [],
  events: { reception: { state: "off" }, subscriptions: [] },
});
const ERASED_TARGETS = [
  { ...say, botId: "nova" },
  { ...say, reviewerBotId: "nova" },
  { ...say, mentions: [{ botId: "nova", start: 0, end: 3 }] },
  { ...send, document: { reviewerBotId: "nova" } },
  { ...send, mentions: [{ botId: "nova", start: 0, end: 3 }] },
  { type: "work.retry", requestId, workId: "travail" },
  { type: "task.continue", requestId, taskId: "tache" },
  { type: "publication.reject", requestId, proposalId: "proposition" },
  { type: "thread.rename", requestId, threadId: "nova", title: "Autre" },
  { type: "thread.archive", requestId, threadId: "fil-nova", archived: true },
  { type: "routine.pause", requestId, routineId: "routine" },
  { type: "subscription.pause", requestId, subscriptionId: "abonnement" },
] as const;

test("a command that names erased data anywhere never leaves: restored under the same view, before a newer view, or typed", async () => {
  const purged = withoutNova(full);
  for (const command of ERASED_TARGETS) {
    await assertOnlyNextLeaves([entry(command), following], `same view ${label(command)}`, purged, purged);
    await assertOnlyNextLeaves([entry(command), following], `newer view ${label(command)}`, full, { ...purged, rev: 4 });
    await assertOnlyNextLeaves([entry(command), following], `unreadable purges ${label(command)}`, { ...full, purged: "inconnu" }, purged);

    const typed = phone([], purged, purged);
    const controller = await typed.start();
    await controller.refresh();
    await assert.rejects(controller.enqueue(CommandSchema.parse(command), { text: "Brouillon", mentions: [] }), label(command));
    await controller.refresh();
    assert.deepEqual(typed.posts, [], label(command));
    assert.equal(controller.local.drafts.mino?.text, "Brouillon", label(command));
  }
});

test("a view of an older PC without conversations, routines or events drops no command that names them", async () => {
  const { routines: _routines, events: _events, ...rest } = full;
  const older = MobileSnapshotSchema.parse({ ...rest, bots: full.bots.map(({ threads: _threads, ...b }) => b) });
  for (const command of [
    { type: "thread.rename", requestId, threadId: "fil", title: "Autre" },
    { type: "routine.pause", requestId, routineId: "routine" },
    { type: "subscription.pause", requestId, subscriptionId: "abonnement" },
  ]) {
    const p = phone([entry(command), following], older, older);
    await (await p.start()).refresh();
    assert.deepEqual(p.posts, [JSON.stringify(command), nextBytes], label(command));
  }
});

for (const command of [
  { type: "publication.reject", requestId, proposalId: "proposition" },
  { type: "thread.rename", requestId, threadId: "fil", title: "Autre" },
] as const) {
  test(`an older cache cannot discard ${command.type} before the PC supplies its target`, async () => {
    const cached = { ...full, rev: 2, works: [], tasks: [], bots: [bot("mino", ["mino"])] };
    const bytes = JSON.stringify(command, null, 2);
    const p = phone([entry(command, "unknown", bytes), following], cached, full);
    await (await p.start()).refresh();
    await (await p.start()).refresh();
    assert.deepEqual(p.posts, [bytes, nextBytes]);
  });
}

test("a retained subscription of a purged Bot cannot hold up the next command", async () => {
  const subscription = { ...full.events!.subscriptions[0], botId: "nova", state: "revoked" };
  const served = MobileSnapshotSchema.parse({
    ...withoutNova(full), rev: 4, events: { ...full.events, subscriptions: [subscription] },
  });
  const command = { type: "subscription.pause", requestId, subscriptionId: "abonnement" } as const;
  await assertOnlyNextLeaves([entry(command), following], "revoked subscription", full, served);
  const p = phone([], served, served);
  const controller = await p.start();
  await controller.refresh();
  await assert.rejects(controller.enqueue(command));
  assert.deepEqual(p.posts, []);
});

test("lists supplied for the first time at the same revision filter the restored queue before sending", async () => {
  const { routines: _routines, events: _events, ...rest } = full;
  const cached = { ...rest, bots: full.bots.map(({ threads: _threads, ...b }) => b) };
  const served = MobileSnapshotSchema.parse({
    ...full, bots: [bot("mino", ["mino"])], routines: [], events: { ...full.events, subscriptions: [] },
  });
  for (const command of [
    { type: "thread.rename", requestId, threadId: "fil", title: "Autre" },
    { type: "routine.pause", requestId, routineId: "routine" },
    { type: "subscription.pause", requestId, subscriptionId: "abonnement" },
  ]) await assertOnlyNextLeaves([entry(command), following], label(command), cached, served);
});

test("identical copies of a command leave once, in the place of the first copy", async () => {
  const p = phone([entry(say, "unknown"), following, entry(say)]);
  await (await p.start()).refresh();
  await (await p.start()).refresh();
  assert.deepEqual(p.posts, [JSON.stringify(say), nextBytes]);
});

test("a copy the PC refused wins over its other copies and keeps its message", async () => {
  for (const [first, second] of [["refused", "queued"], ["queued", "refused"], ["unknown", "refused"]] as const) {
    const p = phone([entry(say, first), entry(say, second)]);
    const controller = await p.start();
    await controller.refresh();
    assert.deepEqual(p.posts, []);
    assert.deepEqual(controller.local.queue.map((q) => [q.command.requestId, q.state, q.message]), [[requestId, "refused", "Refus du PC"]]);
    assert.ok(p.paired());
  }
});

test("a missing refusal reason cannot erase the reason supplied by the PC", async () => {
  const refused = entry(say, "refused");
  const noMessage = { ...refused, message: undefined };
  for (const queue of [[noMessage, refused], [refused, noMessage]]) {
    const p = phone([...queue, following]);
    const controller = await p.start();
    await controller.refresh();
    assert.deepEqual(p.posts, []);
    assert.equal(controller.local.queue[0].message, "Refus du PC");
    assert.equal(controller.local.queue[1].bytes, nextBytes);
  }
});

test("conflicting reasons keep a single refusal without choosing a reason by queue order", async () => {
  const a = entry(say, "refused");
  const b = { ...a, message: "Autre motif" };
  for (const queue of [[a, b], [b, a]]) {
    const p = phone([...queue, following]);
    const controller = await p.start();
    await controller.refresh();
    assert.deepEqual(p.posts, []);
    assert.equal(controller.local.queue[0].state, "refused");
    assert.match(controller.local.queue[0].message ?? "", /motifs .*diffèrent/);
    assert.equal(controller.local.queue[1].bytes, nextBytes);
    assert.equal(controller.local.drafts.mino?.text, "Brouillon");
  }
});

test("a PC memory command in another key order does not erase the pairing or following command", async () => {
  const command = { type: "memory.enable", requestId, label: "Projet", botId: "mino", acknowledged: true };
  const bytes = JSON.stringify({ botId: "mino", ...Object.fromEntries(Object.entries(command).reverse()) });
  await assertOnlyNextLeaves([entry(command, "queued", bytes), following], "key order");
});

for (const command of [
  { type: "message.send_corrupt", requestId: "" },
  { type: "memory.enable", requestId },
  { type: "memory.enable", requestId: "bad" },
]) {
  test(`a malformed stored command cannot be skipped as a PC command: ${label(command)}`, async () => {
    await assertPairingErased([entry(command), following], label(command));
  });
}

test("copies of an approval stay one uncertain approval that waits for the person", async () => {
  const p = phone([entry(APPROVE), entry(APPROVE, "unknown")]);
  const controller = await p.start();
  await controller.refresh();
  assert.deepEqual(p.posts, []);
  assert.deepEqual(controller.local.queue.map((q) => q.state), ["unknown"]);
});

test("one identifier with two contents, or an altered command, sends nothing and ends the pairing", async () => {
  const other = { ...say, text: "Autre contenu" };
  const cases: Record<string, unknown[]> = {
    "two contents": [entry(say), following, entry(other)],
    "a refusal and another content": [entry(say, "refused"), entry(other)],
    "two spacings": [entry(say), entry(say, "unknown", JSON.stringify(say, null, 2))],
    "bytes of another command": [entry(say, "unknown", nextBytes), following],
    "bytes that are not JSON": [entry(say, "queued", "{"), following],
    "bytes of a reserved command": [entry(say, "queued", JSON.stringify({ type: "profile.update", requestId, name: "Marin" })), following],
    "reserved command with other bytes": [entry(OTHER_CONTRACTS[0], "queued", JSON.stringify(OTHER_CONTRACTS[1])), following],
    "contract command without its text": [entry({ type: "message.say", requestId, botId: "mino", attachments: [] }), following],
    "no identifier": [entry({ type: "memory.resume", botId: "mino" }), following],
  };
  for (const [name, queue] of Object.entries(cases)) await assertPairingErased(queue, name);
});
