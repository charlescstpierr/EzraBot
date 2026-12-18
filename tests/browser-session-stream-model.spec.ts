import { expect, test } from "@playwright/test";
import type {
  BrowserSessionFrameEvent,
  BrowserSessionStreamState,
} from "../server/src/browser-session-protocol";
import { watchSession } from "../src/browser-session/stream";

type Event =
  | { event: "session"; data: BrowserSessionStreamState }
  | { event: "frame"; data: BrowserSessionFrameEvent };

const sse = ({ event, data }: Event) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const bytes = (events: Event[]) =>
  new TextEncoder().encode(events.map(sse).join(""));

const session = (error: string): Event => ({
  event: "session",
  data: { id: "s1", mode: "control", error },
});

const frame = (frameSeq: number, size: number): Event => {
  const raw = Buffer.alloc(size, `frame-${frameSeq}-0123456789`);
  return {
    event: "frame",
    data: {
      frameSeq,
      width: 1280,
      height: 800,
      capturedAt: 1_700_000_000_000 + frameSeq,
      png: raw.toString("base64"),
    },
  };
};

const SMALL: Event[] = [
  session("Échec réseau — à revoir 🧭"),
  frame(1, 30),
  session("ok"),
  frame(2, 3),
];

const chunked = (all: Uint8Array, size: number) => {
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < all.length; i += size)
    chunks.push(all.subarray(i, i + size));
  return chunks;
};

type Ending = "close" | "error" | "open";

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

function watch(chunks: Uint8Array[], ending: Ending = "close") {
  const events: Event[] = [];
  const waiters: { count: number; resolve: () => void }[] = [];
  globalThis.fetch = async (_url, init) => {
    let next = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener("abort", () =>
          controller.error(new DOMException("aborted", "AbortError")),
        );
      },
      pull(controller) {
        if (next < chunks.length) controller.enqueue(chunks[next++]);
        else if (ending === "close") controller.close();
        else if (ending === "error") controller.error(new Error("coupure"));
      },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const abort = new AbortController();
  const result = watchSession(
    {
      baseUrl: "http://pc.test",
      csrfToken: "jeton",
      sessionId: "s1",
      controllerId: "c1",
      signal: abort.signal,
    },
    (event) => {
      events.push(event);
      for (const waiter of waiters)
        if (events.length >= waiter.count) waiter.resolve();
    },
  );
  const received = (count: number) =>
    new Promise<void>((resolve) => {
      if (events.length >= count) resolve();
      else waiters.push({ count, resolve });
    });
  return { events, result, received, abort };
}

test("each event arrives once, in order, wherever the bytes are cut", async () => {
  const all = bytes(SMALL);
  for (let cut = 0; cut <= all.length; cut++) {
    const run = watch([all.subarray(0, cut), all.subarray(cut)]);
    await expect(run.result).resolves.toBeNull();
    expect(run.events, `cut at byte ${cut}`).toEqual(SMALL);
  }
  const byByte = watch(chunked(all, 1));
  await expect(byByte.result).resolves.toBeNull();
  expect(byByte.events).toEqual(SMALL);
});

test("several events in one chunk all arrive in order", async () => {
  const run = watch([bytes(SMALL)]);
  await expect(run.result).resolves.toBeNull();
  expect(run.events).toEqual(SMALL);
});

test("large frames cut in 64 KiB chunks keep every image byte and the order", async () => {
  const events = [
    frame(1, 900_000),
    session("après la première image"),
    frame(2, 1_200_000),
    frame(3, 10),
  ];
  const all = bytes(events);
  for (const size of [64 * 1024, 64 * 1024 + 1, 64 * 1024 - 3]) {
    const run = watch(chunked(all, size));
    await expect(run.result).resolves.toBeNull();
    expect(run.events).toEqual(events);
  }
});

test("an unfinished last event is dropped when the stream ends", async () => {
  const whole = bytes(SMALL.slice(0, 2));
  const partial = new TextEncoder().encode(sse(SMALL[2]));
  for (const keep of [1, partial.length - 2, partial.length - 1]) {
    const run = watch([whole, partial.subarray(0, keep)]);
    await expect(run.result).resolves.toBeNull();
    expect(run.events).toEqual(SMALL.slice(0, 2));
  }
});

test("a dropped connection rejects after the events already received", async () => {
  const all = bytes(SMALL);
  const run = watch(chunked(all.subarray(0, all.length - 5), 7), "error");
  await expect(run.result).rejects.toThrow("coupure");
  expect(run.events).toEqual(SMALL.slice(0, 3));
});

test("aborting the watch rejects and stops delivery", async () => {
  const run = watch(chunked(bytes(SMALL.slice(0, 2)), 5), "open");
  await run.received(2);
  run.abort.abort();
  await expect(run.result).rejects.toMatchObject({ name: "AbortError" });
  expect(run.events).toEqual(SMALL.slice(0, 2));
});
