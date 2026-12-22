import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Controller,
  RemoteError,
  safeBase,
  type Storage,
  type Transport,
} from "../src/controller";
import { MobileSnapshotSchema, type MobileSnapshot } from "../src/generated/mobile-protocol";
import { editDraft, insertMention } from "../src/mentions";
const deviceId = "b52c7d8e-9641-4fc0-9b49-c90301c7c653";
const session = {
  url: "https://example.com",
  spaceId: "space",
  deviceId,
  token: "a".repeat(64),
};
function fixture() {
  const data = new Map<string, string>();
  let secret: string | null = JSON.stringify({ session, claim: null });
  const storage: Storage = {
    readSecret: async () => secret,
    writeSecret: async (v) => {
      secret = v;
    },
    read: async (k) => data.get(k) ?? null,
    write: async (k, v) => {
      data.set(k, v);
    },
    remove: async (k) => {
      data.delete(k);
    },
  };
  const snapshot = MobileSnapshotSchema.parse({
    schemaVersion: 1,
    rev: 1,
    spaceId: "space",
    erasure: "complete",
    purged: { botIds: [], workIds: [] },
    bots: [],
    messages: [],
    works: [],
    tasks: [],
    carnet: [],
    engine: { state: "starting" },
  });
  return { storage, data, snapshot, getSecret: () => secret };
}
async function reload(storage: Storage) {
  const c = new Controller(storage, async () => {
    throw Error("offline");
  });
  await c.boot();
  return c.local;
}
const command = {
  type: "message.say",
  requestId: "request-1234",
  botId: "bot",
  text: "Bonjour",
  attachments: [],
} as const;
test("lost response survives restart and retries identical bytes and request ID", async () => {
  const f = fixture();
  const received: string[] = [];
  let lost = true;
  const transport: Transport = async (_s, path, body) => {
    if (!body) return f.snapshot;
    received.push(body);
    assert.ok(f.data.values().next().value?.includes("request-1234"));
    if (lost) {
      lost = false;
      throw Error("lost");
    }
    return {
      ok: true,
      replayed: true,
      result: { kind: "message", messageId: "m", workId: "w" },
      view: f.snapshot,
    };
  };
  const first = new Controller(f.storage, transport);
  await first.boot();
  await first.enqueue({ ...command, attachments: [] });
  await first.refresh();
  assert.equal(first.local.queue[0]?.state, "unknown");
  const second = new Controller(f.storage, transport);
  await second.boot();
  await second.refresh();
  assert.equal(received.length, 2);
  assert.equal(received[0], received[1]);
  assert.equal(second.local.queue.length, 0);
});
test("draft edited during a pending network response survives acknowledgement", async () => {
  const f = fixture();
  let release: (value: unknown) => void = () => {};
  let started: () => void = () => {};
  const networkStarted = new Promise<void>((r) => {
    started = r;
  });
  const transport: Transport = async (_s, _p, body) => {
    if (!body) return f.snapshot;
    started();
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  const c = new Controller(f.storage, transport);
  await c.boot();
  const draft = { text: "Bonjour", mentions: [] };
  await c.setDraft("bot", draft);
  await c.enqueue({ ...command, attachments: [] }, draft);
  const refresh = c.refresh();
  await networkStarted;
  const saved = c.setDraft("bot", { text: "Une autre idée", mentions: [] });
  release({
    ok: true,
    replayed: false,
    result: { kind: "message", messageId: "m", workId: "w" },
    view: f.snapshot,
  });
  await refresh;
  await saved;
  assert.equal(c.local.drafts.bot?.text, "Une autre idée");
});
test("401 erases credentials, cached snapshots, drafts and queue", async () => {
  const f = fixture();
  const c = new Controller(f.storage, async () => {
    throw new RemoteError(401, "revoked", "revoked");
  });
  await c.boot();
  await c.setDraft("bot", { text: "private", mentions: [] });
  await c.enqueue({ ...command, attachments: [] });
  await c.refresh();
  assert.equal(f.getSecret(), null);
  assert.equal(f.data.size, 0);
  assert.equal(c.local.queue.length, 0);
  assert.deepEqual(c.local.drafts, {});
  assert.equal(c.connection.kind, "revoked");
});
test("space mismatch prevents all replay and clears the old scope", async () => {
  const f = fixture();
  let posts = 0;
  const c = new Controller(f.storage, async (_s, _p, body) => {
    if (body) posts++;
    return { ...f.snapshot, spaceId: "another-space" };
  });
  await c.boot();
  await c.enqueue({ ...command, attachments: [] });
  await c.refresh();
  assert.equal(posts, 0);
  assert.equal(c.connection.kind, "revoked");
  assert.equal(f.data.size, 0);
});
test("purged bot commands and drafts are removed before replay", async () => {
  const f = fixture();
  let posts = 0;
  const c = new Controller(f.storage, async (_s, _p, body) => {
    if (body) posts++;
    return { ...f.snapshot, purged: { botIds: ["bot"], workIds: [] } };
  });
  await c.boot();
  await c.setDraft("bot", { text: "gone", mentions: [] });
  await c.enqueue({ ...command, attachments: [] });
  await c.refresh();
  assert.equal(posts, 0);
  assert.equal(c.local.queue.length, 0);
  assert.equal(c.local.drafts.bot, undefined);
});
function withOpenProposal(base: MobileSnapshot) {
  const proposal = {
    id: "proposal",
    versionId: "v",
    versionN: 1,
    action: "publish",
    destination: "carnet",
    payloadSha256: "a".repeat(64),
    state: "open",
    title: "A",
    body: "B",
  };
  return MobileSnapshotSchema.parse({
    ...base,
    works: [
      {
        id: "w",
        next: { kind: "none", reason: "Terminé" }, lastFact: { kind: "none" },
        threadBotId: "bot",
        botId: "bot",
        taskId: null,
        requestMessageId: "m",
        state: "done",
        title: "A",
        createdAt: "",
        updatedAt: "",
        attempt: null,
        versions: [],
        proposals: [proposal],
      },
    ],
  });
}
test("approval with unknown response is surfaced and never automatically retried", async () => {
  const f = fixture();
  const snapshot = withOpenProposal(f.snapshot);
  let posts = 0;
  const c = new Controller(f.storage, async (_s, _p, body) => {
    if (!body) return snapshot;
    posts++;
    throw Error("lost");
  });
  await c.boot();
  await c.refresh();
  await c.enqueue({
    type: "publication.approve",
    requestId: "approve-1234",
    proposalId: "proposal",
    action: "publish",
    destination: "carnet",
    versionId: "v",
    payloadSha256: "a".repeat(64),
  });
  await c.refresh();
  await c.refresh();
  assert.equal(posts, 1);
  assert.equal(c.local.queue[0]?.state, "unknown");
  await c.retry("approve-1234");
  await c.refresh();
  assert.equal(posts, 2);
});
test("pairing secret is durably stored before exact claim retry after lost response", async () => {
  const f = fixture();
  await f.storage.writeSecret(null);
  const bodies: string[] = [];
  const c = new Controller(f.storage, async (_s, path, body) => {
    if (path === "/m/pair/claim") {
      assert.ok(f.getSecret()?.includes("deviceToken"));
      bodies.push(body ?? "");
      throw Error("lost");
    }
    throw Error("unexpected");
  });
  await c.pair(
    {
      version: 1,
      url: session.url,
      spaceId: "space",
      pairingId: deviceId,
      secret: "b".repeat(64),
      expiresAt: new Date(Date.now() + 100000).toISOString(),
    },
    { deviceId, deviceToken: session.token, deviceName: "Phone" },
  );
  await c.refresh();
  const d = new Controller(f.storage, async (_s, _path, body) => {
    bodies.push(body ?? "");
    throw Error("lost");
  });
  await d.boot();
  await d.refresh();
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
});
test("mention spans move with edits, and editing inside a label removes the invite", () => {
  const draft = insertMention(
    { text: "Hi ", mentions: [] },
    { id: "bot", name: "Radis" },
    3,
  );
  assert.equal(
    draft.text.slice(draft.mentions[0].start, draft.mentions[0].end),
    "@Radis",
  );
  const moved = editDraft(draft, "👋 " + draft.text);
  assert.equal(moved.mentions[0].start, 6);
  const removed = editDraft(draft, draft.text.replace("Radis", "Ravi"));
  assert.equal(removed.mentions.length, 0);
});
test("native URLs reject HTTP, credentials and query secrets", () => {
  assert.throws(() => safeBase("http://localhost:4317"));
  assert.throws(() => safeBase("https://a:b@example.com"));
  assert.throws(() => safeBase("https://example.com?secret=x"));
  assert.equal(
    safeBase("http://127.0.0.1:9999", true),
    "http://127.0.0.1:9999",
  );
  assert.throws(() => safeBase("http://example.com", true));
});
test("concurrent refreshes serialize command delivery without duplicate posts", async () => {
  const f = fixture();
  let active = 0;
  let peak = 0;
  const received: string[] = [];
  const c = new Controller(f.storage, async (_s, _p, body) => {
    if (!body) return f.snapshot;
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    received.push(JSON.parse(body).requestId);
    active--;
    return {
      ok: true,
      replayed: false,
      result: { kind: "message", messageId: "m", workId: "w" },
      view: f.snapshot,
    };
  });
  await c.boot();
  await Promise.all([
    c.enqueue({ ...command, attachments: [] }),
    c.enqueue({ ...command, requestId: "request-5678", attachments: [] }),
  ]);
  await Promise.all([c.refresh(), c.refresh()]);
  assert.equal(peak, 1);
  assert.deepEqual(received, ["request-1234", "request-5678"]);
});
test("refused command remains visible and blocks later replay until resolved", async () => {
  const f = fixture();
  let posts = 0;
  const c = new Controller(f.storage, async (_s, _p, body) => {
    if (!body) return f.snapshot;
    posts++;
    return {
      ok: false,
      code: "stale_base",
      message: "La version a changé.",
      view: f.snapshot,
    };
  });
  await c.boot();
  await c.enqueue({ ...command, attachments: [] });
  await c.enqueue({ ...command, requestId: "request-5678", attachments: [] });
  await c.refresh();
  await c.refresh();
  assert.equal(posts, 1);
  assert.equal(c.local.queue[0]?.message, "La version a changé.");
  assert.equal(c.local.queue.length, 2);
});
test("approval is blocked while a chat draft exists", async () => {
  const f = fixture();
  const c = new Controller(f.storage, async () => f.snapshot);
  await c.boot();
  await c.refresh();
  await c.setDraft("bot", { text: "Un changement", mentions: [] });
  await assert.rejects(
    c.enqueue({
      type: "publication.approve",
      requestId: "approve-1234",
      proposalId: "proposal",
      action: "publish",
      destination: "carnet",
      versionId: "v",
      payloadSha256: "a".repeat(64),
    }),
  );
  assert.equal(c.local.queue.length, 0);
});
test("failed durable enqueue preserves the composer and sends nothing", async () => {
  const f = fixture();
  let fail = false;
  let posts = 0;
  const original = f.storage.write;
  f.storage.write = async (k, v) => {
    if (fail) throw Error("disk full");
    await original(k, v);
  };
  const c = new Controller(f.storage, async (_s, _p, body) => {
    if (body) posts++;
    return f.snapshot;
  });
  await c.boot();
  const draft = { text: "Bonjour", mentions: [] };
  await c.setDraft("bot", draft);
  fail = true;
  await assert.rejects(c.enqueue({ ...command, attachments: [] }, draft));
  assert.equal(c.local.drafts.bot?.text, "Bonjour");
  assert.equal(c.local.queue.length, 0);
  assert.equal(posts, 0);
});
test("mention label extension and code fences remove guest authorization", () => {
  const draft = insertMention(
    { text: "", mentions: [] },
    { id: "bot", name: "Radis" },
    0,
  );
  assert.equal(editDraft(draft, "@Radisx ").mentions.length, 0);
  assert.equal(editDraft(draft, "```\n" + draft.text).mentions.length, 0);
  assert.equal(
    insertMention(
      { text: "```\n", mentions: [] },
      { id: "bot", name: "Radis" },
      4,
    ).mentions.length,
    0,
  );
});
test("backgrounding marks cached observations old until a successful foreground refresh", async () => {
  const f = fixture();
  const c = new Controller(f.storage, async () => f.snapshot);
  await c.boot();
  await c.refresh();
  assert.equal(String(c.connection.kind), "online");
  c.pause();
  assert.equal(String(c.connection.kind), "offline");
  assert.ok(c.local.snapshot);
  await c.refresh();
  assert.equal(String(c.connection.kind), "online");
});

function deferred<T>() {
  let resolve: (value: T) => void = () => {
    throw Error("Deferred promise not initialized");
  };
  let reject: (reason: unknown) => void = () => {
    throw Error("Deferred promise not initialized");
  };
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test("draft is durable while the snapshot long poll is still held", { timeout: 1000 }, async () => {
  const f = fixture();
  const started = deferred<void>();
  const held = deferred<unknown>();
  const c = new Controller(f.storage, async () => {
    started.resolve();
    return held.promise;
  });
  await c.boot();
  const refreshing = c.refresh();
  await started.promise;
  await c.setDraft("bot", { text: "Conservé immédiatement", mentions: [] });
  assert.equal((await reload(f.storage)).drafts.bot?.text, "Conservé immédiatement");
  await c.forget();
  await refreshing;
  held.resolve(f.snapshot);
});

test("durable enqueue preempts a held poll and delivers once without waiting for its response", { timeout: 1000 }, async () => {
  const f = fixture();
  const started = deferred<void>();
  const heldPoll = deferred<unknown>();
  const posted = deferred<void>();
  const reply = deferred<unknown>();
  const paths: string[] = [];
  const bodies: string[] = [];
  let pollSignal: AbortSignal | undefined;
  const c = new Controller(f.storage, async (_s, path, body, signal) => {
    paths.push(path);
    if (path.includes("after=")) {
      pollSignal = signal;
      started.resolve();
      return heldPoll.promise;
    }
    if (path === "/m/view") return { ...f.snapshot, rev: 2 };
    bodies.push(body ?? "");
    posted.resolve();
    return reply.promise;
  });
  await c.boot();
  const draft = { text: "Bonjour", mentions: [] };
  await c.setDraft("bot", draft);
  const first = c.refresh();
  await started.promise;
  await c.enqueue({ ...command, attachments: [] }, draft);
  const second = c.refresh();
  await posted.promise;
  assert.equal(pollSignal?.aborted, true);
  assert.deepEqual(paths, ["/m/view?after=0", "/m/view", "/m/commands"]);
  assert.deepEqual(bodies, [JSON.stringify({ ...command, attachments: [] })]);
  const cached = JSON.parse(f.data.get(`mino:space:${deviceId}`) ?? "null");
  assert.equal(cached.queue[0].bytes, bodies[0]);
  assert.equal(cached.queue[0].state, "unknown");
  assert.equal(cached.drafts.bot.text, "");
  assert.equal((await reload(f.storage)).drafts.bot?.text, "");
  await c.setDraft("bot", { text: "La suite", mentions: [] });
  assert.equal((await reload(f.storage)).drafts.bot?.text, "La suite");
  reply.resolve({
    ok: true,
    replayed: false,
    result: { kind: "message", messageId: "m", workId: "w" },
    view: { ...f.snapshot, rev: 3 },
  });
  await Promise.all([first, second]);
  heldPoll.resolve({ ...f.snapshot, rev: 1 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(c.local.snapshot?.rev, 3);
  assert.equal(c.local.queue.length, 0);
  assert.equal(c.local.drafts.bot.text, "La suite");
  assert.equal(bodies.length, 1);
});

test("older view and command replies cannot replace a newer snapshot or purge its drafts", async () => {
  const f = fixture();
  let gets = 0;
  const c = new Controller(f.storage, async (_s, _p, body) => {
    if (!body) {
      gets++;
      return gets === 1
        ? { ...f.snapshot, rev: 10 }
        : { ...f.snapshot, rev: 9, purged: { botIds: ["bot"], workIds: [] } };
    }
    return {
      ok: true,
      replayed: false,
      result: { kind: "message", messageId: "m", workId: "w" },
      view: { ...f.snapshot, rev: 8 },
    };
  });
  await c.boot();
  await c.refresh();
  await c.setDraft("bot", { text: "Révision récente", mentions: [] });
  await c.enqueue({ ...command, attachments: [] });
  await c.refresh();
  assert.equal(c.local.snapshot?.rev, 10);
  assert.equal(c.local.drafts.bot.text, "Révision récente");
  assert.equal(c.local.queue.length, 0);
  assert.equal(JSON.parse(f.data.get(`mino:space:${deviceId}`) ?? "null").snapshot.rev, 10);
});

test("preempted poll still fetches purges before replay", { timeout: 1000 }, async () => {
  const f = fixture();
  const started = deferred<void>();
  const held = deferred<unknown>();
  let posts = 0;
  const c = new Controller(f.storage, async (_s, path, body) => {
    if (body) {
      posts++;
      throw Error("Purged commands must never be sent");
    }
    if (path.includes("after=")) {
      started.resolve();
      return held.promise;
    }
    return { ...f.snapshot, rev: 2, purged: { botIds: ["bot"], workIds: [] } };
  });
  await c.boot();
  await c.setDraft("bot", { text: "À supprimer", mentions: [] });
  const refreshing = c.refresh();
  await started.promise;
  await c.enqueue({ ...command, attachments: [] });
  await refreshing;
  held.resolve(f.snapshot);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(posts, 0);
  assert.equal(c.local.snapshot?.rev, 2);
  assert.equal(c.local.queue.length, 0);
  assert.equal(c.local.drafts.bot, undefined);
});

test("revocation after poll preemption prevents a late snapshot from restoring private data", { timeout: 1000 }, async () => {
  const f = fixture();
  const started = deferred<void>();
  const held = deferred<unknown>();
  let posts = 0;
  const c = new Controller(f.storage, async (_s, path, body) => {
    if (body) posts++;
    if (path.includes("after=")) {
      started.resolve();
      return held.promise;
    }
    throw new RemoteError(401, "revoked", "revoked");
  });
  await c.boot();
  const refreshing = c.refresh();
  await started.promise;
  await c.enqueue({ ...command, attachments: [] });
  await refreshing;
  held.resolve({ ...f.snapshot, rev: 100 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(posts, 0);
  assert.equal(f.getSecret(), null);
  assert.equal(f.data.size, 0);
  assert.equal(c.connection.kind, "revoked");
  assert.equal(c.local.snapshot, null);
  assert.equal(c.local.queue.length, 0);
});

test("forget completes during a held POST and its late reply cannot affect a new pairing", { timeout: 1000 }, async () => {
  const f = fixture();
  const started = deferred<void>();
  const held = deferred<unknown>();
  const c = new Controller(f.storage, async (_s, _p, body) => {
    if (!body) return f.snapshot;
    started.resolve();
    return held.promise;
  });
  await c.boot();
  await c.enqueue({ ...command, attachments: [] });
  const refreshing = c.refresh();
  await started.promise;
  await c.forget();
  await c.pair(
    {
      version: 1,
      url: session.url,
      spaceId: "another-space",
      pairingId: deviceId,
      secret: "b".repeat(64),
      expiresAt: new Date(Date.now() + 100000).toISOString(),
    },
    { deviceId, deviceToken: "c".repeat(64), deviceName: "New phone" },
  );
  const newSecret = f.getSecret();
  held.resolve({
    ok: true,
    replayed: false,
    result: { kind: "message", messageId: "m", workId: "w" },
    view: { ...f.snapshot, rev: 100 },
  });
  await refreshing;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.getSecret(), newSecret);
  assert.equal(c.connection.kind, "pairing");
  assert.equal(c.local.snapshot, null);
  assert.equal(c.local.queue.length, 0);
  assert.equal(f.data.size, 0);
});

test("an aborted old refresh cannot revoke a newer successful refresh", { timeout: 1000 }, async () => {
  const f = fixture();
  const started = deferred<void>();
  const held = deferred<unknown>();
  let gets = 0;
  const c = new Controller(f.storage, async () => {
    gets++;
    if (gets === 1) {
      started.resolve();
      return held.promise;
    }
    return { ...f.snapshot, rev: 2 };
  });
  await c.boot();
  const abort = new AbortController();
  const first = c.refresh(abort.signal);
  await started.promise;
  abort.abort();
  await first;
  await c.refresh();
  held.reject(new RemoteError(401, "revoked", "late old response"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(c.connection.kind, "online");
  assert.equal(c.local.snapshot?.rev, 2);
  assert.ok(f.getSecret());
});


test("pairing bases accept origins and reject arbitrary paths", () => {
  assert.throws(() => safeBase("https://example.com/private"));
  assert.throws(() => safeBase("http://127.0.0.1:4317/proxy", true));
  assert.equal(safeBase("https://example.com/"), "https://example.com");
});

test('actual HTTP refusal reaches the outbox and is not retried as a network failure', async () => {
  const { createTransport } = await import('../src/network');
  const f = fixture(); let posts = 0;
  const network = createTransport(false, async (_url, init) => {
    if (init?.method === 'POST') { posts++; return new Response(JSON.stringify({ok:false,code:'stale_base',message:'La version a changé.',view:f.snapshot}),{status:409}); }
    return new Response(JSON.stringify(f.snapshot),{status:200});
  });
  const c = new Controller(f.storage,network); await c.boot(); await c.enqueue({...command,attachments:[]}); await c.refresh();
  assert.equal(c.local.queue[0]?.state,'refused'); assert.equal(c.local.queue[0]?.message,'La version a changé.'); assert.equal(c.connection.kind,'online');
  await c.refresh(); assert.equal(posts,1);
  const unauthorized=createTransport(false,async()=>new Response(JSON.stringify({ok:false,code:'device_unauthorized',message:'Retiré'}),{status:401}));
  await assert.rejects(()=>unauthorized(session,'/m/commands','{}'),e=>e instanceof RemoteError&&e.status===401);
});

test('expired pairing is explained and the claim is cleared instead of retrying forever', async () => {
 const f=fixture();let calls=0;const c=new Controller(f.storage,async()=>{calls++;throw new RemoteError(403,'pairing_expired','Ce code a expiré.');});
 await c.boot();await c.pair({version:1,url:session.url,spaceId:'space',pairingId:deviceId,secret:'b'.repeat(64),expiresAt:new Date(Date.now()+60000).toISOString()},{deviceId,deviceName:'iPhone',deviceToken:session.token});await c.refresh();
 assert.equal(c.connection.kind,'revoked');assert.equal(f.getSecret(),null);await c.refresh();assert.equal(calls,1);
});

test('browser cookie resumes pending approval and survives reload without a JavaScript token', async () => {
  const f = fixture();
  const cookie = { kind: 'cookie', url: session.url, spaceId: session.spaceId, deviceId };
  await f.storage.writeSecret(JSON.stringify({ session: cookie, claim: null }));
  let approved = false;
  let reads = 0;
  const transport: Transport = async (_s, path) => {
    if (path === '/m/pair/status') return { state: approved ? 'active' : 'pending', deviceId, spaceId: 'space', confirmCode: '271828' };
    reads++;
    return f.snapshot;
  };
  const first = new Controller(f.storage, transport);
  await first.boot(); await first.refresh();
  assert.deepEqual(first.connection, { kind: 'pairing', confirmCode: '271828' });
  assert.equal(reads, 0);
  approved = true;
  await first.refresh();
  assert.equal(first.connection.kind, 'online');
  await first.setDraft('bot', { text: 'Mon brouillon', mentions: [] });
  const second = new Controller(f.storage, transport);
  await second.boot(); await second.refresh();
  assert.equal(second.connection.kind, 'online');
  assert.equal(second.local.drafts.bot?.text, 'Mon brouillon');
  assert.equal(JSON.parse(f.getSecret() ?? '{}').session.token, undefined);
});

test('cookie transport stays on the current origin and never sends a bearer', async () => {
  const { createTransport } = await import('../src/network');
  const cookie = { kind: 'cookie' as const, url: session.url, spaceId: session.spaceId, deviceId };
  const network = createTransport(false, async (url, init) => {
    assert.equal(url, '/m/commands');
    assert.equal(init?.credentials, 'same-origin');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('Authorization'), null);
    assert.equal(headers.get('X-Mino-Web'), '1');
    return new Response(JSON.stringify({ ok: false, code: 'stale_base', message: 'Version modifiée.' }), { status: 409 });
  });
  const reply = await network(cookie, '/m/commands', '{}');
  assert.deepEqual(reply, { ok: false, code: 'stale_base', message: 'Version modifiée.' });
});

const zeroCounts = { messages: 0, files: 0, deliverables: 0, publications: 0, memories: 0, waiting: 0, keptReplies: 0, keptDeliverables: 0, keptMentions: 0, tasks: 0, routines: 0, subscriptions: 0 };
const bot = (id: string, name: string) => ({ id, name, title: "", shape: "sprout", color: "#8de343", instructions: "", replyStyle: "", contextSize: "", choice: { model: null, effort: null, speed: "standard" }, memories: [], memoryChars: 0, deletion: zeroCounts });
const message = (id: string, text: string, role: "user" | "assistant" = "assistant") => ({ id, threadBotId: "bot", botId: "bot", role, text, workId: "", createdAt: "2026-12-01T00:00:00Z", mentions: [], attachments: [] });
const work = (id: string, requestMessageId: string, state: "running" | "done") => ({ next: { kind: "none", reason: "" }, lastFact: { kind: "none" }, id, threadBotId: "bot", botId: "bot", taskId: null, requestMessageId, state, title: "Travail", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", attempt: null, versions: [], proposals: [] });
const cacheKey = `mino:space:${deviceId}`;

test("a refresh keeps unchanged rows, replaces changed rows, flags only new messages and notifies once", async () => {
  const f = fixture();
  const first = { ...f.snapshot, rev: 1, bots: [bot("bot", "Nova")], messages: [message("m1", "Bonjour", "user"), message("m2", "Réponse")], works: [work("w1", "m1", "running")] };
  const second = { ...first, rev: 2, messages: [message("m1", "Bonjour", "user"), message("m2", "Réponse corrigée"), message("m3", "Suite")], works: [work("w1", "m1", "done")] };
  const replies = [first, second];
  const c = new Controller(f.storage, async () => JSON.parse(JSON.stringify(replies.shift())));
  await c.boot();
  await c.refresh();
  const before = c.local.snapshot;
  let emits = 0;
  c.subscribe(() => emits++);
  await c.refresh();
  const after = c.local.snapshot;
  assert.ok(before && after);
  assert.equal(emits, 1);
  assert.deepEqual([...c.newMessageIds], ["m3"]);
  assert.equal(after.messages[0], before.messages[0]);
  assert.notEqual(after.messages[1], before.messages[1]);
  assert.notEqual(after.works[0], before.works[0]);
  assert.equal(after.bots, before.bots);
  assert.deepEqual(after, MobileSnapshotSchema.parse(second));
});

test("the cache text is exactly the JSON of the controller state after each refresh", async () => {
  const f = fixture();
  const first = { ...f.snapshot, rev: 1, bots: [bot("bot", "Nova")], messages: [message("m1", "Ligne\n« Été » — \"guillemets\" \\ 🎉", "user")], works: [work("w1", "m1", "running")] };
  const second = { ...first, rev: 2, messages: [...first.messages, message("m2", "Réponse\tsuivante")], works: [work("w1", "m1", "done")] };
  const replies = [first, second];
  const c = new Controller(f.storage, async () => JSON.parse(JSON.stringify(replies.shift())));
  await c.boot();
  await c.setDraft("bot", { text: "Brouillon", mentions: [] });
  for (let i = 0; i < 2; i++) {
    await c.refresh();
    const text = f.data.get(cacheKey) ?? "";
    assert.equal(text, JSON.stringify(c.local));
  }
});

test("keystrokes leave the snapshot cache untouched and the last draft survives a restart", async () => {
  const f = fixture();
  const c = new Controller(f.storage, async () => f.snapshot);
  await c.boot();
  await c.refresh();
  const cache = f.data.get(cacheKey);
  const sizes: number[] = [];
  const write = f.storage.write;
  f.storage.write = async (k, v) => {
    sizes.push(v.length);
    await write(k, v);
  };
  for (const text of ["B", "Bo", "Bon"]) await c.setDraft("bot", { text, mentions: [] });
  assert.equal(f.data.get(cacheKey), cache);
  assert.ok(sizes.length === 3 && sizes.every((size) => size < 200));
  assert.equal((await reload(f.storage)).drafts.bot?.text, "Bon");
});

test("a cache written before the separate drafts record keeps its drafts", async () => {
  const f = fixture();
  f.data.set(cacheKey, JSON.stringify({ drafts: { bot: { text: "Ancien brouillon", mentions: [] } }, selected: "bot", queue: [], snapshot: f.snapshot, lastSeen: 1 }));
  const c = new Controller(f.storage, async () => f.snapshot);
  await c.boot();
  assert.equal(c.local.drafts.bot?.text, "Ancien brouillon");
  assert.equal(c.local.snapshot?.rev, 1);
  await c.setDraft("bot", { text: "Nouveau", mentions: [] });
  assert.equal((await reload(f.storage)).drafts.bot?.text, "Nouveau");
});

test("an older drafts record cannot restore a sent draft or a purged bot draft after a restart", async () => {
  const f = fixture();
  const c = new Controller(f.storage, async () => ({ ...f.snapshot, rev: 2, purged: { botIds: ["gone"], workIds: [] } }));
  await c.boot();
  const draft = { text: "Bonjour", mentions: [] };
  await c.setDraft("bot", draft);
  await c.setDraft("gone", { text: "Privé", mentions: [] });
  await c.enqueue({ ...command, attachments: [] }, draft);
  let restored = await reload(f.storage);
  assert.equal(restored.drafts.bot?.text, "");
  assert.equal(restored.queue[0]?.command.requestId, command.requestId);
  await c.refresh();
  restored = await reload(f.storage);
  assert.equal(restored.drafts.gone, undefined);
});

test("a second tab writing a newer draft wins over an older tab that refreshed twice", async () => {
  const f = fixture();
  let rev = 1;
  const nextSnapshot = async () => ({ ...f.snapshot, rev: ++rev });
  const tab1 = new Controller(f.storage, nextSnapshot);
  const tab2 = new Controller(f.storage, nextSnapshot);
  await tab1.boot();
  await tab2.boot();
  await tab1.setDraft("bot", { text: "Brouillon onglet 1", mentions: [] });
  await tab1.refresh();
  await tab1.refresh();
  await tab2.setDraft("bot", { text: "Brouillon onglet 2", mentions: [] });
  const restored = await reload(f.storage);
  assert.equal(restored.drafts.bot?.text, "Brouillon onglet 2");
});

test("a second tab editing another bot does not resurrect a draft already sent by the first tab", async () => {
  const f = fixture();
  const initial = { text: "Déjà envoyé", mentions: [] };
  const seed = new Controller(f.storage, async () => f.snapshot);
  await seed.boot();
  await seed.setDraft("bot", initial);

  const tab1 = new Controller(f.storage, async () => f.snapshot);
  const tab2 = new Controller(f.storage, async () => f.snapshot);
  await tab1.boot();
  await tab2.boot();

  await tab1.enqueue({ ...command, attachments: [] }, initial);
  await tab2.setDraft("other-bot", { text: "Autre brouillon", mentions: [] });

  const restored = await reload(f.storage);
  assert.equal(restored.drafts.bot?.text, "");
  assert.equal(restored.drafts["other-bot"]?.text, "Autre brouillon");
});

test("corrupt JSON in the separate drafts key preserves pairing and the send queue", async () => {
  const f = fixture();
  const c = new Controller(f.storage, async () => f.snapshot);
  await c.boot();
  await c.refresh();
  await c.enqueue({ ...command, attachments: [] });
  f.data.set(`${cacheKey}:drafts`, "{");
  const booted = new Controller(f.storage, async () => {
    throw Error("offline");
  });
  await booted.boot();
  assert.notEqual(booted.connection.kind, "revoked");
  assert.equal(booted.local.queue.length, 1);
  assert.equal(booted.local.queue[0]?.command.requestId, command.requestId);
  assert.equal(f.data.has(`${cacheKey}:drafts`), false);
});

test("a view from a ready API engine is applied with its command reply and kept after a restart; an unknown account keeps the last view", async () => {
  const f = fixture();
  const engine = { state: "ready", account: "api", models: [{ id: "gpt-5", displayName: "GPT-5", isDefault: true, efforts: ["low"], defaultEffort: "low", speeds: [] }] };
  const view = { ...f.snapshot, rev: 2, engine };
  const views: unknown[] = [view, { ...view, rev: 3, engine: { ...engine, account: "autre" } }];
  const c = new Controller(f.storage, async (_s, _path, body) =>
    body ? { ok: true, replayed: false, result: { kind: "message", messageId: "m", workId: "w" }, view } : JSON.parse(JSON.stringify(views.shift())));
  await c.boot();
  await c.enqueue({ ...command, attachments: [] });
  await c.refresh();
  assert.deepEqual([c.connection.kind, c.local.queue.length, c.local.snapshot?.engine], ["online", 0, engine]);
  assert.deepEqual((await reload(f.storage)).snapshot?.engine, engine);
  await c.refresh();
  assert.deepEqual([c.connection.kind, c.local.snapshot?.rev, c.local.snapshot?.engine], ["offline", 2, engine]);
});

test("the API cache keeps the conversation and queued message readable by a phone that only knows the chatgpt account", async () => {
  const f = fixture();
  const engine = { state: "ready", account: "api", models: [] };
  const view = { ...f.snapshot, engine, bots: [bot("bot", "Nova")], messages: [message("m1", "Bonjour", "user")] };
  const c = new Controller(f.storage, async () => view);
  await c.boot();
  await c.refresh();
  await c.setDraft("bot", { text: "Brouillon", mentions: [] });
  await c.enqueue({ ...command, attachments: [] });

  const cached = JSON.parse(f.data.get(cacheKey) ?? "null");
  const legacyView = MobileSnapshotSchema.parse(cached.snapshot);
  assert.equal(legacyView.engine.state, "unavailable");
  assert.equal(legacyView.messages[0]?.text, "Bonjour");
  assert.equal(cached.queue[0].bytes, c.local.queue[0]?.bytes);
  assert.deepEqual((await reload(f.storage)).snapshot, c.local.snapshot);

  cached.snapshot.apiEngine.account = "autre";
  f.data.set(cacheKey, JSON.stringify(cached));
  const unreadable = await reload(f.storage);
  assert.equal(unreadable.snapshot?.engine.state, "unavailable");
  assert.equal(unreadable.queue[0]?.bytes, c.local.queue[0]?.bytes);
  assert.equal(unreadable.drafts.bot?.text, "Brouillon");

  f.data.set(cacheKey, JSON.stringify({ ...cached, snapshot: legacyView }));
  const restored = await reload(f.storage);
  assert.ok(f.getSecret());
  assert.equal(restored.queue[0]?.bytes, c.local.queue[0]?.bytes);
  assert.equal(restored.drafts.bot?.text, "Brouillon");
});

test("a ready API account replaces the old cache notice at the same revision without replacing the conversation", async () => {
  const f = fixture();
  const engine = { state: "ready", account: "api", models: [] };
  const view = { ...f.snapshot, rev: 2, engine };
  const saved = { ...view, messages: [message("m1", "Bonjour", "user")], engine: { state: "unavailable", message: "Mise à jour" } };
  const responses = [saved, view, { ...saved, rev: 1 }];
  const c = new Controller(f.storage, async () => responses.shift());
  await c.boot();
  await c.refresh();
  const messages = c.local.snapshot?.messages;
  await c.refresh();
  assert.deepEqual(c.local.snapshot?.engine, engine);
  assert.equal(c.local.snapshot?.messages, messages);
  await c.refresh();
  assert.deepEqual(c.local.snapshot?.engine, engine);
  assert.deepEqual((await reload(f.storage)).snapshot, c.local.snapshot);
});

const opus = { state: "ready", account: "chatgpt", models: [{ id: "opus-test", displayName: "Opus de test", isDefault: true, efforts: ["high"], defaultEffort: "high", speeds: [] }] };
const pinned = (engine: string | null) => ({ ...bot("mino", "Mino"), engine });

test("an unreadable cached pin preserves the queue and hides the default models until a valid view arrives", async () => {
  for (const account of ["chatgpt", "api"]) {
    const f = fixture();
    const view = { ...f.snapshot, engine: { ...opus, account }, bots: [pinned("local")] };
    const first = new Controller(f.storage, async () => view);
    await first.boot();
    await first.refresh();
    await first.setDraft("mino", { text: "Brouillon", mentions: [] });
    await first.enqueue({ ...command, botId: "mino", attachments: [] });
    const cached = JSON.parse(f.data.get(cacheKey) ?? "null");
    cached.snapshot.bots[0].engine = "LOCAL";
    f.data.set(cacheKey, JSON.stringify(cached));

    const sent: string[] = [];
    let valid = false;
    const phone = new Controller(f.storage, async (_session, _path, body) => {
      if (!body) return valid ? view : { ...view, bots: [pinned("LOCAL")] };
      sent.push(body);
      return { ok: true, replayed: true, result: { kind: "message", messageId: "m", workId: "w" }, view };
    });
    await phone.boot();
    assert.ok(f.getSecret());
    assert.equal(phone.local.snapshot?.engine.state, "unavailable");
    assert.equal(phone.local.snapshot?.bots[0]?.engine, undefined);
    assert.equal(phone.local.drafts.mino?.text, "Brouillon");
    await phone.refresh();
    assert.equal(phone.connection.kind, "offline");
    assert.deepEqual(sent, []);
    assert.equal(phone.local.queue[0]?.bytes, first.local.queue[0]?.bytes);

    valid = true;
    await phone.refresh();
    assert.deepEqual(sent, [first.local.queue[0]?.bytes]);
    assert.equal(phone.local.queue.length, 0);
    assert.equal(phone.local.snapshot?.bots[0]?.engine, "local");
    assert.deepEqual(phone.local.snapshot?.engine, view.engine);
    assert.equal(phone.local.drafts.mino?.text, "Brouillon");
  }
});

test("an unreadable pin never excuses a different space or a corrupted queued command", async () => {
  for (const problem of ["space", "command"]) {
    const f = fixture();
    const c = new Controller(f.storage, async () => ({ ...f.snapshot, bots: [pinned("local")] }));
    await c.boot();
    await c.refresh();
    await c.enqueue({ ...command, botId: "mino", attachments: [] });
    const saved = JSON.parse(f.data.get(cacheKey) ?? "null");
    saved.snapshot.bots[0].engine = "LOCAL";
    if (problem === "space") saved.snapshot.spaceId = "other";
    else saved.queue[0].bytes = "{}";
    f.data.set(cacheKey, JSON.stringify(saved));
    const restored = await reload(f.storage);
    assert.equal(f.getSecret(), null);
    assert.equal(restored.queue.length, 0);
    assert.equal(restored.snapshot, null);
  }
});

test("a pinned Bot reads the catalog of its own engine with this session, this Bot and this engine", async () => {
  const f = fixture();
  const view = { ...f.snapshot, bots: [pinned("claude")] };
  const paths: string[] = [];
  const c = new Controller(f.storage, async (s, path) => {
    paths.push(path);
    assert.deepEqual(s, session);
    return path === "/m/view" || path.startsWith("/m/view?") ? view : opus;
  });
  await c.boot();
  await c.refresh();
  assert.equal(c.local.snapshot?.bots[0]?.engine, "claude");
  assert.deepEqual(await c.pinnedCatalog("mino", "claude"), opus);
  assert.equal(paths.at(-1), "/m/catalog/pinned?botId=mino&engine=claude");
  await assert.rejects(c.pinnedCatalog("mino", "codex"), /moteur de ce Bot a changé/, "a pin the view does not show is never read");
  await assert.rejects(c.pinnedCatalog("absent", "claude"), /moteur de ce Bot a changé/);
  assert.equal(paths.filter(path => path.startsWith("/m/catalog")).length, 1);
});

test("a pinned catalog that answers after another pin, a sign-out or a cancel is never returned", async () => {
  const f = fixture();
  let view = { ...f.snapshot, rev: 1, bots: [pinned("claude")] };
  let answer: (value: unknown) => void = () => {};
  let asked: () => void = () => {};
  const c = new Controller(f.storage, async (_s, path) => {
    if (!path.startsWith("/m/catalog")) return view;
    asked();
    return new Promise(resolve => { answer = resolve; });
  });
  await c.boot();
  await c.refresh();
  const late = async (change: () => Promise<unknown> | void) => {
    const read = new Promise<void>(r => { asked = r; });
    const reply = c.pinnedCatalog("mino", "claude");
    await read;
    await change();
    answer(opus);
    return reply;
  };
  view = { ...view, rev: 2, bots: [pinned("codex")] };
  await assert.rejects(late(() => c.refresh()), /moteur de ce Bot a changé/, "another pin");
  view = { ...view, rev: 3, bots: [pinned("claude")] };
  await c.refresh();
  const abort = new AbortController();
  const read = new Promise<void>(r => { asked = r; });
  const cancelled = c.pinnedCatalog("mino", "claude", abort.signal);
  await read;
  abort.abort();
  answer(opus);
  await assert.rejects(cancelled, /annulée/);
  await assert.rejects(late(() => c.forget()), /association a changé/, "a sign-out");
});

test("a view at the same revision gives the pins an older cache did not keep, without replacing the conversation", async () => {
  const f = fixture();
  const saved = { ...f.snapshot, rev: 2, bots: [bot("mino", "Mino")], messages: [message("m1", "Bonjour", "user")] };
  const responses = [saved, { ...saved, bots: [pinned("claude")], messages: [] }];
  const c = new Controller(f.storage, async () => responses.shift());
  await c.boot();
  await c.refresh();
  const messages = c.local.snapshot?.messages;
  assert.equal(c.local.snapshot?.bots[0]?.engine, undefined);
  await c.refresh();
  assert.equal(c.local.snapshot?.bots[0]?.engine, "claude");
  assert.equal(c.local.snapshot?.messages, messages);
  assert.deepEqual((await reload(f.storage)).snapshot, c.local.snapshot);
});

async function cachedPhone() {
  const f = fixture();
  const view = { ...f.snapshot, rev: 3, engine: opus, bots: [pinned("claude"), bot("nova", "Nova")], messages: [message("m1", "Historique", "user")] };
  const first = new Controller(f.storage, async () => view);
  await first.boot();
  await first.refresh();
  await first.setDraft("mino", { text: "Ancien", mentions: [] });
  await first.setDraft("nova", { text: "Nova", mentions: [] });
  await first.enqueue({ ...command, requestId: "request-0001", botId: "mino", attachments: [] });
  await first.enqueue({ ...command, requestId: "request-0002", botId: "nova", attachments: [] });
  await first.setDraft("mino", { text: "Récent", mentions: [] });
  const bytes = first.local.queue.map((p) => p.bytes);
  const edit = (main: (cache: any) => void, drafts: (record: any) => void = () => {}) => {
    const cache = JSON.parse(f.data.get(cacheKey) ?? "null");
    const record = JSON.parse(f.data.get(`${cacheKey}:drafts`) ?? "null");
    main(cache);
    drafts(record);
    f.data.set(cacheKey, JSON.stringify(cache));
    f.data.set(`${cacheKey}:drafts`, JSON.stringify(record));
  };
  const sent: string[] = [];
  const phone = (answer: () => unknown = () => view) =>
    new Controller(f.storage, async (_session, _path, body) => {
      if (!body) return answer();
      sent.push(body);
      return { ok: true, replayed: false, result: { kind: "message", messageId: "m", workId: "w" }, view };
    });
  return { f, view, bytes, edit, sent, phone };
}
const draftTexts = (local: { drafts: Record<string, { text: string }> }) =>
  Object.fromEntries(Object.entries(local.drafts).map(([id, d]) => [id, d.text]));

test("an unknown cached account, alone or with an unknown pin, keeps the conversation and hides the models until a valid view at the same revision", async () => {
  for (const pinBroken of [false, true]) {
    const p = await cachedPhone();
    p.edit((cache) => {
      cache.snapshot.engine.account = "futur";
      if (pinBroken) cache.snapshot.bots[0].engine = "futur";
    });
    let valid = false;
    const phone = p.phone(() => (valid ? p.view : { ...p.view, engine: { ...opus, account: "futur" } }));
    await phone.boot();
    assert.ok(p.f.getSecret());
    assert.equal(phone.local.snapshot?.messages[0]?.text, "Historique");
    assert.equal(phone.local.snapshot?.engine.state, "unavailable");
    assert.equal(phone.local.snapshot?.bots[0]?.engine, pinBroken ? undefined : "claude");
    assert.deepEqual(draftTexts(phone.local), { mino: "Récent", nova: "Nova" });
    assert.deepEqual(phone.local.queue.map((q) => q.bytes), p.bytes);
    await phone.refresh();
    assert.equal(phone.connection.kind, "offline");
    assert.deepEqual(p.sent, []);
    valid = true;
    await phone.refresh();
    assert.deepEqual(phone.local.snapshot?.engine, opus);
    assert.equal(phone.local.snapshot?.bots[0]?.engine, "claude");
    assert.equal(phone.local.snapshot?.rev, 3);
    assert.deepEqual(p.sent, p.bytes);
  }
});

test("a malformed cached view drops only the view and keeps the drafts and the verified queue of the same space", async () => {
  for (const damage of ["message", "schema"]) {
    const p = await cachedPhone();
    p.edit((cache) => {
      if (damage === "message") cache.snapshot.messages[0].role = "inconnu";
      else cache.snapshot.schemaVersion = 2;
    });
    const phone = p.phone();
    await phone.boot();
    const booted = phone.local;
    assert.ok(p.f.getSecret());
    assert.equal(booted.snapshot, null);
    assert.deepEqual(draftTexts(booted), { mino: "Récent", nova: "Nova" });
    assert.deepEqual(booted.queue.map((q) => [q.bytes, q.state]), p.bytes.map((b) => [b, "unknown"]));
    await phone.refresh();
    assert.equal(phone.local.snapshot?.messages[0]?.text, "Historique");
    assert.deepEqual(p.sent, p.bytes);
  }
});

test("a damaged draft in either key keeps the latest valid drafts of both keys", async () => {
  for (const key of ["main", "drafts"]) {
    const p = await cachedPhone();
    p.edit(
      (cache) => { if (key === "main") cache.drafts.nova = 4; },
      (record) => { if (key === "drafts") record.nova = { text: 42 }; },
    );
    const local = await reload(p.f.storage);
    assert.ok(p.f.getSecret());
    assert.deepEqual(draftTexts(local), { mino: "Récent", nova: "Nova" });
    assert.deepEqual(local.queue.map((q) => q.bytes), p.bytes);
  }
});

test("a failed storage read changes nothing on disk, sends nothing and the next start recovers everything", async () => {
  for (const failing of [cacheKey, `${cacheKey}:drafts`]) {
    const p = await cachedPhone();
    const disk = new Map(p.f.data);
    const secret = p.f.getSecret();
    const read = p.f.storage.read;
    let fail = true;
    p.f.storage.read = async (k) => {
      if (fail && k === failing) {
        fail = false;
        throw Error("EIO");
      }
      return read(k);
    };
    const phone = p.phone();
    await assert.rejects(phone.boot());
    await Promise.all([phone.refresh(), phone.refresh()]);
    await phone.setDraft("mino", { text: "Tapé", mentions: [] });
    assert.deepEqual(p.sent, []);
    assert.deepEqual(p.f.data, disk);
    assert.equal(p.f.getSecret(), secret);

    const next = p.phone();
    await next.boot();
    assert.equal(next.local.snapshot?.messages[0]?.text, "Historique");
    assert.deepEqual(draftTexts(next.local), { mino: "Récent", nova: "Nova" });
    await next.refresh();
    assert.deepEqual(p.sent, p.bytes);
  }
});

test("an unverifiable cache keeps the pairing and the separate drafts without exposing the cache; a certain space also keeps its queue", async () => {
  for (const damage of ["json", "space", "purges"]) {
    const p = await cachedPhone();
    if (damage === "json") p.f.data.set(cacheKey, "{");
    else p.edit((cache) => {
      if (damage === "space") cache.snapshot.spaceId = 7;
      else cache.snapshot.purged = "inconnu";
    });
    const drafts = p.f.data.get(`${cacheKey}:drafts`);
    const phone = p.phone();
    await phone.boot();
    assert.ok(p.f.getSecret());
    assert.notEqual(phone.connection.kind, "revoked");
    assert.equal(phone.local.snapshot, null);
    assert.deepEqual(phone.local.queue, []);
    assert.deepEqual(phone.local.drafts, {});
    await phone.refresh();
    assert.equal(phone.connection.kind, "online");
    assert.deepEqual(p.sent, damage === "purges" ? p.bytes : []);
    assert.equal(p.f.data.get(`${cacheKey}:drafts`), drafts);
    assert.deepEqual(draftTexts(await reload(p.f.storage)), { mino: "Récent", nova: "Nova" });
  }
});

test("another space still resets the pairing when the account, the view and the drafts are unreadable too", async () => {
  const p = await cachedPhone();
  p.edit((cache) => {
    cache.snapshot.spaceId = "autre";
    cache.snapshot.engine.account = "futur";
    cache.snapshot.messages[0].role = "inconnu";
    cache.snapshot.purged = "inconnu";
    cache.drafts.nova = 4;
  });
  const restored = await reload(p.f.storage);
  assert.equal(p.f.getSecret(), null);
  assert.equal(restored.snapshot, null);
  assert.deepEqual(restored.queue, []);
  assert.deepEqual(restored.drafts, {});
  assert.equal(p.f.data.size, 0);
});

test("unreadable purges in the same space hold the drafts and the queue until a view of this space purges them, on disk too", async () => {
  const p = await cachedPhone();
  p.edit((cache) => { cache.snapshot.purged = "inconnu"; });
  const purgedView = { ...p.view, rev: 4, purged: { botIds: ["nova"], workIds: [] }, bots: [pinned("claude")] };
  const a = p.phone(() => purgedView);
  await a.boot();
  assert.deepEqual([a.local.snapshot, a.local.drafts, a.local.queue], [null, {}, []]);
  await a.refresh();
  assert.deepEqual(p.sent, [p.bytes[0]]);
  assert.deepEqual(draftTexts(a.local), { mino: "Récent" });
  assert.deepEqual(Object.keys(JSON.parse(p.f.data.get(`${cacheKey}:drafts`) ?? "null")), ["mino"]);

  p.edit((cache) => { cache.snapshot.messages[0].role = "inconnu"; });
  const b = new Controller(p.f.storage, async () => { throw Error("offline"); });
  await b.boot();
  await b.select("mino");
  assert.deepEqual(draftTexts(await reload(p.f.storage)), { mino: "Récent" });
});

test("unreadable purges never excuse an altered or undecodable queued command", async () => {
  for (const damage of ["altered", "undecodable"]) {
    const p = await cachedPhone();
    p.edit((cache) => {
      cache.snapshot.purged = "inconnu";
      if (damage === "altered") cache.queue[0].command.text = "Altéré";
      else cache.queue[0].bytes = "{";
    });
    let requests = 0;
    const phone = new Controller(p.f.storage, async () => {
      requests++;
      throw new RemoteError(401, "revoked", "Révoqué");
    });
    await phone.boot();
    await phone.refresh();
    assert.equal(phone.connection.kind, "revoked");
    assert.equal(p.f.getSecret(), null);
    assert.equal(p.f.data.size, 0);
    assert.equal(requests, 0);
  }
});

test("while the purges are unknown the held queue is never overwritten, nothing new is queued and a typed draft wins", async () => {
  const p = await cachedPhone();
  p.edit((cache) => { cache.snapshot.purged = "inconnu"; });
  const main = p.f.data.get(cacheKey);
  const phone = p.phone(() => { throw Error("offline"); });
  await phone.boot();
  await phone.refresh();
  await phone.select("mino").catch(() => {});
  await assert.rejects(phone.enqueue({ ...command, requestId: "request-0003", botId: "mino", attachments: [] }));
  await phone.setDraft("mino", { text: "Tapé", mentions: [] });
  assert.equal(p.f.data.get(cacheKey), main);

  const next = p.phone();
  await next.boot();
  await next.refresh();
  assert.deepEqual(p.sent, p.bytes);
  assert.deepEqual(draftTexts(next.local), { mino: "Tapé", nova: "Nova" });
});

test("a valid drafts record is authoritative: a draft it no longer holds does not come back from a stale main copy", async () => {
  const f = fixture();
  const view = { ...f.snapshot, bots: [bot("gone", "Gone"), bot("keep", "Keep")] };
  const purgedView = { ...view, rev: 2, bots: [bot("keep", "Keep")], purged: { botIds: ["gone"], workIds: [] } };
  const seed = new Controller(f.storage, async () => view);
  await seed.boot();
  await seed.setDraft("gone", { text: "À purger", mentions: [] });
  await seed.setDraft("keep", { text: "À garder", mentions: [] });
  const stale = new Controller(f.storage, async () => view);
  await stale.boot();
  await stale.refresh();
  const active = new Controller(f.storage, async () => purgedView);
  await active.boot();
  await active.refresh();
  await stale.select("keep");
  assert.deepEqual(Object.keys(JSON.parse(f.data.get(cacheKey) ?? "null").drafts), ["gone", "keep"]);
  assert.deepEqual(Object.keys((await reload(f.storage)).drafts), ["keep"]);
});

test("an empty main cache is held like unreadable JSON, then the drafts return with the first view of this space", async () => {
  for (const damaged of ["", "{", "{}"]) {
    const p = await cachedPhone();
    p.f.data.set(cacheKey, damaged);
    const phone = p.phone();
    await phone.boot();
    assert.ok(p.f.getSecret());
    assert.deepEqual(phone.local.drafts, {});
    await phone.refresh();
    assert.deepEqual(draftTexts(phone.local), { mino: "Récent", nova: "Nova" });
    assert.deepEqual(p.sent, []);
  }
});

test("a view whose first write failed is saved with its purges by the next reception at the same revision, then a stable view writes nothing", async () => {
  for (const damaged of [false, true]) {
    const p = await cachedPhone();
    p.edit((cache) => {
      cache.queue = [];
      if (damaged) cache.snapshot.messages[0].role = "inconnu";
    });
    const view = { ...p.view, rev: 4, purged: { botIds: ["nova"], workIds: [] }, bots: [pinned("claude")], messages: [message("m1", "Récupéré", "user")] };
    const phone = p.phone(() => view);
    await phone.boot();
    const write = p.f.storage.write;
    const writes: string[] = [];
    let fail = true;
    p.f.storage.write = async (k, v) => {
      if (fail && k === cacheKey) {
        fail = false;
        throw Error("EIO");
      }
      writes.push(k);
      await write(k, v);
    };
    await phone.refresh();
    assert.equal(phone.connection.kind, "offline");
    await phone.refresh();
    assert.equal(phone.connection.kind, "online");
    assert.deepEqual(Object.keys(JSON.parse(p.f.data.get(`${cacheKey}:drafts`) ?? "null")), ["mino"]);
    const count = writes.length;
    await phone.refresh();
    assert.equal(writes.length, count);
    const restored = await reload(p.f.storage);
    assert.equal(restored.snapshot?.messages[0]?.text, "Récupéré");
    assert.deepEqual(draftTexts(restored), { mino: "Récent" });
  }
});

test("a draft kept only in the main copy and the queue survive a recovery whose account and purges were unreadable", async () => {
  const p = await cachedPhone();
  p.edit((cache) => {
    cache.snapshot.engine.account = "futur";
    cache.snapshot.purged = "inconnu";
  });
  p.f.data.delete(`${cacheKey}:drafts`);
  const phone = p.phone();
  await phone.boot();
  assert.deepEqual(phone.local.drafts, {});
  await phone.refresh();
  assert.deepEqual(p.sent, p.bytes);
  assert.deepEqual(draftTexts(await reload(p.f.storage)), { mino: "Ancien", nova: "Nova" });
});

test("a damaged entry of the drafts record still recovers its main copy after a keystroke on another bot", async () => {
  const p = await cachedPhone();
  p.edit(() => {}, (record) => { record.nova = { text: 42 }; });
  const phone = p.phone();
  await phone.boot();
  await phone.setDraft("mino", { text: "Tapé", mentions: [] });
  assert.deepEqual(draftTexts(await reload(p.f.storage)), { mino: "Tapé", nova: "Nova" });
});

test("a purge whose drafts write failed is completed on disk at the next start", async () => {
  const p = await cachedPhone();
  const purgedView = { ...p.view, rev: 4, purged: { botIds: ["nova"], workIds: [] }, bots: [pinned("claude")] };
  const write = p.f.storage.write;
  let fail = true;
  p.f.storage.write = async (k, v) => {
    if (fail && k === `${cacheKey}:drafts`) {
      fail = false;
      throw Error("EIO");
    }
    await write(k, v);
  };
  const phone = p.phone(() => purgedView);
  await phone.boot();
  await phone.refresh();
  assert.ok("nova" in JSON.parse(p.f.data.get(`${cacheKey}:drafts`) ?? "null"));
  await reload(p.f.storage);
  assert.deepEqual(Object.keys(JSON.parse(p.f.data.get(`${cacheKey}:drafts`) ?? "null")), ["mino"]);
});

const draftsKey = `${cacheKey}:drafts`;
function failOnce(storage: Storage, op: "read" | "write" | "remove", key: string, skip = 0) {
  const original = storage[op] as (k: string, v: string) => Promise<never>;
  let calls = 0;
  storage[op] = (async (k: string, v: string) => {
    if (k === key && calls++ === skip) throw Error("EIO");
    return original(k, v);
  }) as never;
}

test("a failed cleanup at start loads nothing, then nothing is written or sent until a start completes it", async () => {
  for (const failing of ["write", "read", "remove"] as const) {
    const p = await cachedPhone();
    if (failing === "remove") p.f.data.set(draftsKey, "{");
    else p.edit((cache) => {
      cache.snapshot.purged = { botIds: ["nova"], workIds: [] };
      cache.snapshot.messages[0].role = "inconnu";
    });
    const disk = new Map(p.f.data);
    failOnce(p.f.storage, failing, draftsKey, failing === "read" ? 1 : 0);
    const phone = p.phone();
    await assert.rejects(phone.boot());
    await phone.select("mino").catch(() => {});
    await phone.enqueue({ ...command, requestId: "request-0003", botId: "mino", attachments: [] }).catch(() => {});
    await phone.refresh();
    assert.notEqual(phone.connection.kind, "online", failing);
    assert.deepEqual(p.sent, [], failing);
    assert.deepEqual(p.f.data, disk, failing);

    const next = p.phone();
    await next.boot();
    assert.deepEqual(draftTexts(next.local), failing === "remove" ? { mino: "Ancien", nova: "Nova" } : { mino: "Récent" }, failing);
  }
});

test("after a failed start, forget erases the readable association and a new pairing replaces it; nothing else replaces it", async () => {
  const grant = { version: 1 as const, url: session.url, spaceId: "autre", pairingId: "d52c7d8e-9641-4fc0-9b49-c90301c7c653", secret: "c".repeat(64), expiresAt: new Date(Date.now() + 60000).toISOString() };
  const device = { deviceId: "c52c7d8e-9641-4fc0-9b49-c90301c7c653", deviceName: "Téléphone", deviceToken: "b".repeat(64) };
  const cookie = { kind: "cookie" as const, url: session.url, spaceId: session.spaceId, deviceId };
  for (const unreadable of ["cache", "secret"] as const) {
    for (const action of ["forget", "pair", "browser"] as const) {
      const p = await cachedPhone();
      const disk = new Map(p.f.data);
      const secret = p.f.getSecret();
      if (unreadable === "cache") failOnce(p.f.storage, "read", cacheKey);
      else {
        const readSecret = p.f.storage.readSecret;
        p.f.storage.readSecret = async () => {
          p.f.storage.readSecret = readSecret;
          throw Error("EIO");
        };
      }
      const phone = p.phone();
      await assert.rejects(phone.boot());
      const run = () =>
        action === "forget" ? phone.forget() : action === "pair" ? phone.pair(grant, device) : phone.connectBrowser(cookie);
      const label = `${unreadable} ${action}`;
      if (unreadable === "cache" && action !== "browser") {
        await run();
        assert.equal(p.f.data.size, 0, label);
        assert.equal(JSON.parse(p.f.getSecret() ?? "null")?.session.deviceId ?? null, action === "pair" ? device.deviceId : null, label);
        continue;
      }
      await assert.rejects(run(), label);
      await phone.refresh();
      assert.deepEqual(p.sent, [], label);
      assert.deepEqual(p.f.data, disk, label);
      assert.equal(p.f.getSecret(), secret, label);
      const next = p.phone();
      await next.boot();
      assert.deepEqual(draftTexts(next.local), { mino: "Récent", nova: "Nova" }, label);
    }
  }
});

test("a purge reaches the drafts key when the main cache cannot be written, and the next refresh asks again for the unsaved view at once", async () => {
  const p = await cachedPhone();
  p.edit((cache) => { cache.queue = []; });
  const purgedView = { ...p.view, rev: 4, purged: { botIds: ["nova"], workIds: [] }, bots: [pinned("claude")] };
  const paths: string[] = [];
  const phone = new Controller(p.f.storage, async (_session, path) => {
    paths.push(path);
    return purgedView;
  });
  await phone.boot();
  failOnce(p.f.storage, "write", cacheKey);
  await phone.refresh();
  assert.deepEqual(phone.connection, { kind: "offline", message: "Accès aux données locales impossible. Relancez l’application." });
  assert.deepEqual(draftTexts(await reload(p.f.storage)), { mino: "Récent" });
  await phone.refresh();
  await phone.refresh();
  assert.deepEqual(paths, ["/m/view?after=3", "/m/view", "/m/view?after=4"]);
});

test("held drafts are released as the drafts key holds them when the view arrives, with an edit another tab made meanwhile", async () => {
  const p = await cachedPhone();
  p.edit((cache) => { delete cache.snapshot.purged; });
  const phone = p.phone();
  await phone.boot();
  const tab = p.phone(() => { throw Error("offline"); });
  await tab.boot();
  await tab.setDraft("mino", { text: "Autre onglet", mentions: [] });
  await phone.refresh();
  assert.deepEqual(draftTexts(phone.local), { mino: "Autre onglet", nova: "Nova" });
});

test("a main cache without a queue keeps the pairing, the view and the drafts", async () => {
  const p = await cachedPhone();
  p.edit((cache) => { delete cache.queue; });
  const phone = p.phone();
  await phone.boot();
  assert.ok(p.f.getSecret());
  assert.equal(phone.local.snapshot?.messages[0]?.text, "Historique");
  assert.deepEqual(draftTexts(phone.local), { mino: "Récent", nova: "Nova" });
  assert.deepEqual(phone.local.queue, []);
});

test("a queued command for a Bot whose purge is readable stays inert when the cached view is malformed", async () => {
  const p = await cachedPhone();
  p.edit((cache) => {
    cache.snapshot.purged = { botIds: ["nova"], workIds: [] };
    cache.snapshot.messages[0].role = "inconnu";
  });
  const phone = p.phone();
  await phone.boot();
  await phone.refresh();
  assert.deepEqual(p.sent, [p.bytes[0]]);
});

function failSecretWipeOnce(storage: Storage) {
  const writeSecret = storage.writeSecret;
  storage.writeSecret = async (value) => {
    if (value === null) {
      storage.writeSecret = writeSecret;
      throw Error("EIO");
    }
    return writeSecret(value);
  };
}
const failWipe = (storage: Storage, step: "secret" | "cache" | "drafts") =>
  step === "secret" ? failSecretWipeOnce(storage) : failOnce(storage, "remove", step === "cache" ? cacheKey : draftsKey);
const cookie = { kind: "cookie" as const, url: session.url, spaceId: session.spaceId, deviceId };

test("a reset that cannot erase at start refuses the browser, and a new start of the same controller finishes the erase without the old drafts", async () => {
  for (const step of ["secret", "cache", "drafts"] as const) {
    const p = await cachedPhone();
    p.edit((cache) => { cache.snapshot.spaceId = "autre"; });
    failWipe(p.f.storage, step);
    const phone = p.phone();
    await assert.rejects(phone.boot(), step);
    assert.equal(phone.connection.kind, "revoked", step);
    await assert.rejects(phone.connectBrowser(cookie), step);
    await phone.refresh();
    assert.deepEqual(p.sent, [], step);
    assert.deepEqual(draftTexts(phone.local), {}, step);

    const restarted = p.phone();
    await restarted.boot();
    assert.deepEqual(draftTexts(restarted.local), {}, step);

    await phone.boot();
    assert.deepEqual(draftTexts(phone.local), {}, step);
    assert.deepEqual([...p.f.data.keys()], [], step);
    assert.equal(p.f.getSecret(), null, step);
  }
});

test("an interrupted erase is finished on both keys by the next forget or pairing, and the browser stays refused meanwhile", async () => {
  const grant = { version: 1 as const, url: session.url, spaceId: "autre", pairingId: "d52c7d8e-9641-4fc0-9b49-c90301c7c653", secret: "c".repeat(64), expiresAt: new Date(Date.now() + 60000).toISOString() };
  const device = { deviceId: "c52c7d8e-9641-4fc0-9b49-c90301c7c653", deviceName: "Téléphone", deviceToken: "b".repeat(64) };
  for (const start of ["failed", "normal"] as const) {
    for (const action of ["forget", "pair"] as const) {
      for (const step of ["secret", "cache", "drafts"] as const) {
        const label = `${start} ${action} ${step}`;
        const p = await cachedPhone();
        if (start === "failed") failOnce(p.f.storage, "read", cacheKey);
        const phone = p.phone();
        if (start === "failed") await assert.rejects(phone.boot(), label);
        else await phone.boot();
        failWipe(p.f.storage, step);
        const run = () => (action === "forget" ? phone.forget() : phone.pair(grant, device));
        await assert.rejects(run(), label);
        assert.equal(phone.connection.kind, "revoked", label);
        assert.deepEqual(draftTexts(phone.local), {}, label);
        await assert.rejects(phone.connectBrowser(cookie), label);
        await phone.refresh();
        assert.deepEqual(p.sent, [], label);
        await run();
        assert.deepEqual([...p.f.data.keys()], [], label);
        assert.equal(JSON.parse(p.f.getSecret() ?? "null")?.session.deviceId ?? null, action === "pair" ? device.deviceId : null, label);
      }
    }
  }
});

test("held drafts take the last successful write of either tab, and an edit this tab has not written yet stays", async () => {
  const p = await cachedPhone();
  p.edit((cache) => { delete cache.snapshot.purged; });
  const phone = p.phone();
  await phone.boot();
  const tab = p.phone(() => { throw Error("offline"); });
  await tab.boot();
  await phone.setDraft("mino", { text: "Onglet 1", mentions: [] });
  await tab.setDraft("mino", { text: "Onglet 2", mentions: [] });
  await phone.refresh();
  assert.deepEqual(draftTexts(phone.local), { mino: "Onglet 2", nova: "Nova" });
  assert.equal(JSON.parse(p.f.data.get(draftsKey) ?? "null").mino.text, "Onglet 2");

  const q = await cachedPhone();
  q.edit((cache) => { delete cache.snapshot.purged; });
  const held = q.phone();
  await held.boot();
  const other = q.phone(() => { throw Error("offline"); });
  await other.boot();
  await other.setDraft("mino", { text: "Onglet 2", mentions: [] });
  const read = q.f.storage.read;
  let typing: Promise<void> | undefined;
  q.f.storage.read = async (key) => {
    if (key === draftsKey && !typing) typing = held.setDraft("mino", { text: "Saisie en cours", mentions: [] });
    return read(key);
  };
  await held.refresh();
  await typing;
  assert.deepEqual(draftTexts(held.local), { mino: "Saisie en cours", nova: "Nova" });
  assert.equal(JSON.parse(q.f.data.get(draftsKey) ?? "null").mino.text, "Saisie en cours");
});

test("a late view that releases held drafts keeps out a draft another tab removed, and a damaged entry takes this tab's last written copy", async () => {
  for (const change of ["removed", "damaged"] as const) {
    const p = await cachedPhone();
    p.edit((cache) => { delete cache.snapshot.purged; });
    const late = deferred<unknown>();
    const phone = p.phone(() => late.promise);
    await phone.boot();
    await phone.setDraft("mino", { text: "Saisie écrite", mentions: [] });
    const refresh = phone.refresh();
    if (change === "removed") {
      const tab = p.phone(() => ({ ...p.view, rev: 5, bots: [bot("nova", "Nova")], purged: { botIds: ["mino"], workIds: [] } }));
      await tab.boot();
      await tab.refresh();
      assert.equal("mino" in JSON.parse(p.f.data.get(draftsKey) ?? "null"), false);
    } else {
      const record = JSON.parse(p.f.data.get(draftsKey) ?? "null");
      record.mino = { text: 5 };
      p.f.data.set(draftsKey, JSON.stringify(record));
    }
    late.resolve({ ...p.view, rev: 4 });
    await refresh;
    const expected = change === "removed" ? { nova: "Nova" } : { mino: "Saisie écrite", nova: "Nova" };
    assert.deepEqual(draftTexts(phone.local), expected, change);
    assert.deepEqual(draftTexts(JSON.parse(p.f.data.get(cacheKey) ?? "null")), expected, change);
  }
});

test("a sign-out whose credential erase fails leaves an erase instruction, and the next start only finishes the erase", async () => {
  const p = await cachedPhone();
  const phone = p.phone();
  await phone.boot();
  failSecretWipeOnce(p.f.storage);
  await assert.rejects(phone.forget(), /données locales/);
  assert.equal(phone.connection.kind, "revoked");
  assert.ok(p.f.getSecret());

  const paths: string[] = [];
  const restarted = new Controller(p.f.storage, async (_session, path) => {
    paths.push(path);
    return p.view;
  });
  await restarted.boot();
  assert.equal(restarted.connection.kind, "revoked");
  assert.deepEqual(draftTexts(restarted.local), {});
  assert.deepEqual(restarted.local.queue, []);
  await restarted.refresh();
  assert.deepEqual(paths, []);
  assert.deepEqual([...p.f.data.keys()], []);
  assert.equal(p.f.getSecret(), null);
});

test("a revocation whose local erase fails ends the refresh without an error, says the erase was interrupted, and nothing returns", async () => {
  for (const step of ["secret", "cache", "drafts"] as const) {
    const p = await cachedPhone();
    const phone = new Controller(p.f.storage, async () => {
      throw new RemoteError(401, "revoked", "Révoqué");
    });
    await phone.boot();
    failWipe(p.f.storage, step);
    await phone.refresh();
    assert.equal(phone.connection.kind, "revoked", step);
    assert.match(phone.connection.kind === "revoked" ? phone.connection.message : "", /effacement/i, step);
    assert.deepEqual(draftTexts(phone.local), {}, step);

    const restarted = p.phone();
    await restarted.boot();
    assert.deepEqual(draftTexts(restarted.local), {}, step);
    await restarted.refresh();
    assert.deepEqual(p.sent, [], step);

    await phone.recover();
    assert.deepEqual([...p.f.data.keys()], [], step);
    assert.equal(p.f.getSecret(), null, step);
  }
});

for (const ok of [false, true]) {
  test(`a draft cleanup error cannot rearm a command the PC ${ok ? "accepted" : "refused"}`, async () => {
    const f = fixture();
    const next = { ...f.snapshot, rev: 2, purged: { botIds: ["nova"], workIds: [] } };
    const read = f.storage.read;
    let fail = false;
    let posts = 0;
    f.storage.read = async (key) => {
      if (fail && key.endsWith(":drafts")) {
        fail = false;
        throw Error("EIO");
      }
      return read(key);
    };
    const transport: Transport = async (_session, _path, body) => {
      if (!body) return posts ? next : f.snapshot;
      posts++;
      fail = true;
      return ok
        ? { ok, replayed: false, result: { kind: "message", messageId: "m", workId: "w" }, view: next }
        : { ok, message: "Refus du PC", view: next };
    };
    const phone = new Controller(f.storage, transport);
    await phone.boot();
    await phone.enqueue({ ...command, attachments: [] });
    await phone.refresh();
    assert.equal(phone.connection.kind, "offline");
    const restored = new Controller(f.storage, transport);
    await restored.boot();
    await restored.refresh();
    assert.equal(posts, 1);
    assert.deepEqual(restored.local.queue.map((p) => p.state), ok ? [] : ["refused"]);
  });
}

test("an interrupted credential erase finishes without having to read a draft", async () => {
  const p = await cachedPhone();
  const phone = p.phone();
  await phone.boot();
  failSecretWipeOnce(p.f.storage);
  await assert.rejects(phone.forget(), /données locales/);
  const read = p.f.storage.read;
  p.f.storage.read = async (key) => {
    if (key.endsWith(":drafts")) throw Error("EIO");
    return read(key);
  };
  const after = p.phone();
  await after.boot();
  assert.equal(after.connection.kind, "revoked");
  assert.equal(p.f.getSecret(), null);
  assert.equal(p.f.data.size, 0);
});

function recordCrashStates(storage: Storage, data: Map<string, string>, secret: () => string | null) {
  const states: { secret: string | null; data: Map<string, string> }[] = [];
  const keep = () => states.push({ secret: secret(), data: new Map(data) });
  const { writeSecret, write, remove } = storage;
  storage.writeSecret = async (value) => { await writeSecret(value); keep(); };
  storage.write = async (key, value) => { await write(key, value); keep(); };
  storage.remove = async (key) => { await remove(key); keep(); };
  return states;
}
async function restartFrom(state: { secret: string | null; data: Map<string, string> }, view: unknown) {
  const f = fixture();
  await f.storage.writeSecret(state.secret);
  for (const [key, value] of state.data) f.data.set(key, value);
  const sent: string[] = [];
  const paths: string[] = [];
  const phone = new Controller(f.storage, async (_session, path, body) => {
    paths.push(path);
    if (body) sent.push(body);
    return view;
  });
  await phone.boot();
  await phone.refresh();
  return { f, phone, sent, paths };
}

test("a sign-out or a revocation stopped after any finished write never brings back the pairing, its drafts or its queue, and the next start ends the erase", async () => {
  for (const trigger of ["forget", "revoked"] as const) {
    const p = await cachedPhone();
    const phone = new Controller(p.f.storage, async () => {
      throw new RemoteError(401, "revoked", "Révoqué");
    });
    await phone.boot();
    const states = recordCrashStates(p.f.storage, p.f.data, p.f.getSecret);
    if (trigger === "forget") await phone.forget();
    else await phone.refresh();
    assert.ok(states.length >= 2, trigger);
    for (const [i, state] of states.entries()) {
      const label = `${trigger} ${i}`;
      assert.equal(state.secret?.includes("a".repeat(64)) ?? false, false, label);
      const next = await restartFrom(state, p.view);
      assert.notEqual(next.phone.connection.kind, "online", label);
      assert.notEqual(next.phone.connection.kind, "pairing", label);
      assert.deepEqual(draftTexts(next.phone.local), {}, label);
      assert.deepEqual(next.phone.local.queue, [], label);
      assert.deepEqual(next.paths, [], label);
      assert.deepEqual([...next.f.data.keys()], [], label);
      assert.equal(next.f.getSecret(), null, label);
    }
  }
});

test("an erase stopped by one failed step is ended by the next start, and nothing of the old pairing returns", async () => {
  const steps = ["instruction", "drafts", "cache", "identity"] as const;
  for (const step of steps) {
    const p = await cachedPhone();
    const phone = p.phone();
    await phone.boot();
    if (step === "drafts" || step === "cache") failOnce(p.f.storage, "remove", step === "cache" ? cacheKey : draftsKey);
    else {
      const writeSecret = p.f.storage.writeSecret;
      p.f.storage.writeSecret = async (value) => {
        if ((value === null) === (step === "identity")) {
          p.f.storage.writeSecret = writeSecret;
          throw Error("EIO");
        }
        return writeSecret(value);
      };
    }
    const forgot = await phone.forget().then(() => "ok", (error: Error) => error.message);
    assert.equal(forgot, step === "instruction" ? "ok" : "Accès aux données locales impossible. Relancez l’application.", step);
    assert.equal(phone.connection.kind, "revoked", step);
    assert.equal(p.f.getSecret()?.includes("a".repeat(64)) ?? false, false, step);
    const next = await restartFrom({ secret: p.f.getSecret(), data: new Map(p.f.data) }, p.view);
    assert.deepEqual(draftTexts(next.phone.local), {}, step);
    assert.deepEqual(next.paths, [], step);
    assert.deepEqual([...next.f.data.keys()], [], step);
    assert.equal(next.f.getSecret(), null, step);
  }
});

test("when neither the erase instruction nor the identity erase can be written, the main cache mark of an older version still ends the erase", async () => {
  for (const source of ["fallback", "older version"] as const) {
    const p = await cachedPhone();
    const phone = p.phone();
    await phone.boot();
    if (source === "older version") p.f.data.set(cacheKey, "mino:effacement-a-terminer");
    else {
      const writeSecret = p.f.storage.writeSecret;
      let failures = 0;
      p.f.storage.writeSecret = async (value) => {
        if (failures++ < 2) throw Error("EIO");
        p.f.storage.writeSecret = writeSecret;
        return writeSecret(value);
      };
      await assert.rejects(phone.forget(), /données locales/);
      assert.equal(p.f.data.get(cacheKey), "mino:effacement-a-terminer");
    }
    const next = await restartFrom({ secret: p.f.getSecret(), data: new Map(p.f.data) }, p.view);
    assert.equal(next.phone.connection.kind, "revoked", source);
    assert.deepEqual(draftTexts(next.phone.local), {}, source);
    assert.deepEqual(next.paths, [], source);
    assert.deepEqual([...next.f.data.keys()], [], source);
    assert.equal(next.f.getSecret(), null, source);
  }
});

test("an erase instruction names only a space and a device: it erases their two keys and nothing else, and any other shape is refused", async () => {
  const other = `mino:autre:${deviceId}`;
  const valid = { erase: { spaceId: "space", deviceId } };
  for (const stored of [
    valid,
    { erase: { ...valid.erase, url: session.url } },
    { erase: { ...valid.erase, token: "a".repeat(64) } },
    { erase: { spaceId: "space", deviceId: "../mino-browser-identity-v1" } },
    { erase: other },
    { erase: [cacheKey] },
  ]) {
    const f = fixture();
    for (const key of [cacheKey, draftsKey, other, `${other}:drafts`, "mino-browser-identity-v1"]) f.data.set(key, "{}");
    await f.storage.writeSecret(JSON.stringify(stored));
    const phone = new Controller(f.storage, async () => {
      throw Error("Aucune requête attendue");
    });
    await phone.boot();
    const label = JSON.stringify(stored);
    assert.equal(phone.connection.kind, "revoked", label);
    assert.equal(f.getSecret(), null, label);
    assert.deepEqual(
      [...f.data.keys()],
      stored === valid
        ? [other, `${other}:drafts`, "mino-browser-identity-v1"]
        : [cacheKey, draftsKey, other, `${other}:drafts`, "mino-browser-identity-v1"],
      label,
    );
  }
});

test("a saved pairing whose address the phone refuses erases the conversation and the drafts of its own space only", async () => {
  const f = fixture();
  const other = `mino:autre:${deviceId}`;
  for (const key of [cacheKey, draftsKey, other]) f.data.set(key, "{}");
  await f.storage.writeSecret(JSON.stringify({ session: { ...session, url: "https://example.com/ancien" }, claim: null }));
  const phone = new Controller(f.storage, async () => {
    throw Error("Aucune requête attendue");
  });
  await phone.boot();
  assert.equal(phone.connection.kind, "revoked");
  assert.equal(f.getSecret(), null);
  assert.deepEqual([...f.data.keys()], [other]);
});

test("an erase instruction read from the disk is never written again nor removed before both keys, even when a retry runs in the same process", async () => {
  const f = fixture();
  const instruction = JSON.stringify({ erase: { spaceId: "space", deviceId } });
  await f.storage.writeSecret(instruction);
  f.data.set(cacheKey, "{}");
  f.data.set(draftsKey, "{}");
  const writeSecret = f.storage.writeSecret;
  f.storage.writeSecret = async (value) => {
    if (value !== null) throw Error("EIO");
    return writeSecret(value);
  };
  failOnce(f.storage, "remove", draftsKey);
  const phone = new Controller(f.storage, async () => {
    throw Error("Aucune requête attendue");
  });
  await assert.rejects(phone.boot(), /données locales/);
  assert.equal(f.getSecret(), instruction);
  failOnce(f.storage, "remove", cacheKey);
  await assert.rejects(phone.recover(), /données locales/);
  assert.equal(f.getSecret(), instruction);
  assert.deepEqual([...f.data.keys()], [cacheKey]);
  await phone.recover();
  assert.equal(f.getSecret(), null);
  assert.deepEqual([...f.data.keys()], []);
  assert.equal(phone.connection.kind, "revoked");
});

test("forget resumes a durable erase without rewriting its instruction, even if the same removal fails twice", async () => {
  const p = await cachedPhone();
  const { storage } = p.f;
  const instruction = JSON.stringify({ erase: { spaceId: session.spaceId, deviceId } });
  await storage.writeSecret(instruction);
  const phone = p.phone();
  failOnce(storage, "remove", draftsKey);
  await assert.rejects(phone.boot(), /données locales/);
  const write = storage.writeSecret;
  storage.writeSecret = async value => {
    if (value !== null) throw Error("EIO");
    await write(value);
  };
  failOnce(storage, "remove", draftsKey);
  await assert.rejects(phone.forget(), /données locales/);
  assert.equal(p.f.getSecret(), instruction);
  await p.phone().boot();
  assert.equal(p.f.getSecret(), null);
  assert.equal(p.f.data.size, 0);
  assert.deepEqual(p.sent, []);
});

test("a late view during sign-out does not fetch the profile photo or allow a catalog request", async () => {
  const f = fixture();
  const pending = Promise.withResolvers<unknown>();
  const started = Promise.withResolvers<void>();
  const logout = Promise.withResolvers<void>();
  const calls: string[] = [];
  const phone = new Controller(f.storage, async (_session, path) => {
    calls.push(path);
    if (path.startsWith("/m/view")) {
      started.resolve();
      return pending.promise;
    }
    return opus;
  }, false, async () => {
    calls.push("photo");
    return null;
  });
  await phone.boot();
  const refreshing = phone.refresh();
  await started.promise;
  const leaving = phone.disconnectBrowser(() => logout.promise);
  pending.resolve({ ...f.snapshot, bots: [pinned("claude")], profile: { name: null, photo: { sha256: "a".repeat(64), mediaType: "image/png" } } });
  await refreshing;
  const catalog = phone.pinnedCatalog("mino", "claude");
  logout.resolve();
  await assert.rejects(catalog, /Déconnexion en cours/);
  await leaving;
  assert.deepEqual(calls, ["/m/view?after=0"]);
});

test("failure to store a command refusal reports the disk failure and keeps the refusal in memory", async () => {
  const f = fixture();
  let posts = 0;
  const send: Transport = async (_session, path) => {
    if (path !== "/m/commands") return f.snapshot;
    posts++;
    failOnce(f.storage, "write", cacheKey);
    return { ok: false, message: "Commande refusée." };
  };
  const phone = new Controller(f.storage, send);
  await phone.boot();
  await phone.refresh();
  await phone.enqueue({ ...command, attachments: [] });
  await phone.refresh();
  assert.equal(phone.local.queue[0]?.state, "refused");
  assert.equal(posts, 1);
  assert.deepEqual(phone.connection, { kind: "offline", message: "Accès aux données locales impossible. Relancez l’application." });
  await phone.refresh();
  assert.deepEqual(phone.connection, { kind: "online" });
  const restarted = new Controller(f.storage, send);
  await restarted.boot();
  assert.equal(restarted.local.queue[0]?.state, "refused");
  await restarted.refresh();
  assert.equal(posts, 1);
});

test("a failed read on the first verified view reports local storage and keeps the held drafts and queue", async () => {
  const p = await cachedPhone();
  p.edit((cache) => { cache.snapshot.purged = null; });
  const phone = p.phone();
  await phone.boot();
  failOnce(p.f.storage, "read", draftsKey);
  await phone.refresh();
  assert.deepEqual(phone.connection, { kind: "offline", message: "Accès aux données locales impossible. Relancez l’application." });
  assert.deepEqual(p.sent, []);
  await phone.refresh();
  assert.deepEqual(p.sent, p.bytes);
  assert.equal(phone.local.drafts.mino?.text, "Récent");
});

test("a failed local activation write is explained and the next active status persists the pairing", async () => {
  const f = fixture();
  const claim = { pairingId: deviceId, secret: "b".repeat(64), deviceId, deviceName: "Phone", deviceToken: session.token };
  await f.storage.writeSecret(JSON.stringify({ session, claim }));
  const write = f.storage.writeSecret;
  f.storage.writeSecret = async () => { f.storage.writeSecret = write; throw Error("EIO"); };
  const phone = new Controller(f.storage, async (_session, path) =>
    path.startsWith("/m/pair/") ? { state: "active", deviceId, spaceId: session.spaceId, confirmCode: "123456" } : f.snapshot);
  await phone.boot();
  await phone.refresh();
  assert.deepEqual(phone.connection, { kind: "offline", message: "Accès aux données locales impossible. Relancez l’application." });
  assert.deepEqual(JSON.parse(f.getSecret()!).claim, claim);
  await phone.refresh();
  assert.equal(JSON.parse(f.getSecret()!).claim, null);
  assert.equal(phone.local.snapshot?.rev, 1);
});

test("a confirmed QR request only polls status, including after a failed local activation write", async () => {
  const f = fixture();
  const claim = { pairingId: deviceId, secret: "b".repeat(64), deviceId, deviceName: "Phone", deviceToken: session.token };
  await f.storage.writeSecret(JSON.stringify({ session, claim }));
  let approved = false;
  const calls: string[] = [];
  const phone = new Controller(f.storage, async (_session, path) => {
    calls.push(path);
    if (path === "/m/pair/claim" && calls.length > 1)
      throw new RemoteError(429, "rate_limit", "Trop de tentatives.");
    return path.startsWith("/m/pair/") ? { state: approved ? "active" : "pending", deviceId, spaceId: session.spaceId, confirmCode: "123456" } : f.snapshot;
  });
  await phone.boot();
  await phone.refresh();
  assert.equal(phone.connection.kind, "pairing");
  const write = f.storage.writeSecret;
  f.storage.writeSecret = async () => { f.storage.writeSecret = write; throw Error("EIO"); };
  approved = true;
  await phone.refresh();
  assert.deepEqual(phone.connection, { kind: "offline", message: "Accès aux données locales impossible. Relancez l’application." });
  await phone.refresh();
  assert.deepEqual(calls, ["/m/pair/claim", "/m/pair/status", "/m/pair/status", "/m/pair/status", "/m/view?after=0"]);
  assert.deepEqual(JSON.parse(f.getSecret()!), { session, claim: null });
  assert.deepEqual(phone.connection, { kind: "online" });
});

for (const client of ["QR", "browser"]) test(`a failed first ${client} pairing write leaves no session for the next refresh`, async () => {
  const f = fixture();
  await f.storage.writeSecret(null);
  f.storage.writeSecret = async () => { throw Error("EIO"); };
  const calls: string[] = [];
  const phone = new Controller(f.storage, async (_session, path) => { calls.push(path); return f.snapshot; });
  await phone.boot();
  const pair = client === "QR" ? phone.pair(
    { version: 1, url: session.url, spaceId: session.spaceId, pairingId: deviceId, secret: "b".repeat(64), expiresAt: new Date(Date.now() + 60000).toISOString() },
    { deviceId, deviceToken: session.token, deviceName: "Phone" },
  ) : phone.connectBrowser({ kind: "cookie", url: session.url, deviceId, spaceId: session.spaceId });
  const failure = await pair.then(() => null, (error: Error) => error.message);
  await phone.refresh();
  assert.deepEqual(calls, []);
  assert.equal(failure, "Accès aux données locales impossible. Relancez l’application.");
  assert.equal(f.getSecret(), null);
  assert.deepEqual(phone.connection, { kind: "unpaired" });
});

test("an approval is still queued if its pre-send write fails before any POST", async () => {
  const f = fixture();
  const snapshot = withOpenProposal(f.snapshot);
  const sent: string[] = [];
  const phone = new Controller(f.storage, async (_s, _path, body) => {
    if (!body) return snapshot;
    sent.push(body);
    return { ok: false, code: "stale_base", message: "La version a changé.", view: snapshot };
  });
  await phone.boot();
  await phone.refresh();
  await phone.enqueue({
    type: "publication.approve", requestId: "approve-1234", proposalId: "proposal",
    action: "publish", destination: "carnet", versionId: "v", payloadSha256: "a".repeat(64),
  });
  const bytes = phone.local.queue[0]!.bytes;
  failOnce(f.storage, "write", cacheKey);
  await phone.refresh();
  assert.deepEqual(sent, []);
  assert.equal(JSON.parse(f.data.get(cacheKey)!).queue[0].state, "queued");
  assert.equal((await reload(f.storage)).queue[0]?.state, "unknown");
  assert.equal(phone.local.queue[0]?.state, "queued");
  await phone.refresh();
  await phone.refresh();
  assert.deepEqual(sent, [bytes]);
  assert.equal((await reload(f.storage)).queue[0]?.state, "refused");
});
