import { deepStrictEqual } from "node:assert";
import { expect, test } from "@playwright/test";
import type {
  BrowserSessionFrameEvent,
  BrowserSessionStreamState,
} from "../server/src/browser-session-protocol";
import {
  BROWSER_FRAME_MAX_BYTES,
  BROWSER_PATCH_MAX_RANGES,
  BROWSER_STREAM_BINARY,
  BROWSER_STREAM_HEADER_MAX_BYTES,
  BROWSER_STREAM_PATCH,
} from "../server/src/browser-session-transport";
import { watchSession, type StreamFrame } from "../src/browser-session/stream";
import { binaryEvent } from "./fixtures/browser-frame";

type Event =
  | { event: "session"; data: BrowserSessionStreamState }
  | { event: "frame"; data: BrowserSessionFrameEvent };
type Received =
  | { event: "session"; data: BrowserSessionStreamState }
  | { event: "frame"; data: StreamFrame };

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
type Watch = { ending?: Ending; type?: string | null };

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

function watch(
  chunks: Uint8Array[],
  { ending = "close", type = "text/event-stream" }: Watch = {},
) {
  const events: Received[] = [];
  const waiters: { count: number; resolve: () => void }[] = [];
  const sent: { accept: string | null; cancelled: boolean } = { accept: null, cancelled: false };
  globalThis.fetch = async (_url, init) => {
    sent.accept = new Headers(init?.headers).get("accept");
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
      cancel() {
        sent.cancelled = true;
      },
    });
    return new Response(body, {
      headers: type === null ? {} : { "content-type": type },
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
  return { events, result, received, abort, sent };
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
  const run = watch(chunked(all.subarray(0, all.length - 5), 7), { ending: "error" });
  await expect(run.result).rejects.toThrow("coupure");
  expect(run.events).toEqual(SMALL.slice(0, 3));
});

test("aborting the watch rejects and stops delivery", async () => {
  const run = watch(chunked(bytes(SMALL.slice(0, 2)), 5), { ending: "open" });
  await run.received(2);
  run.abort.abort();
  await expect(run.result).rejects.toMatchObject({ name: "AbortError" });
  expect(run.events).toEqual(SMALL.slice(0, 2));
});

const BINARY = { type: BROWSER_STREAM_BINARY };
const packed = (events: Event[]) => {
  const parts = events.map(({ event, data }) => binaryEvent(event, data));
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  parts.reduce((at, part) => (all.set(part, at), at + part.length), 0);
  return all;
};
const raw = (events: Event[]): Received[] =>
  events.map((item) =>
    item.event === "frame"
      ? { event: "frame", data: { ...item.data, png: new Uint8Array(Buffer.from(item.data.png, "base64")) } }
      : item,
  );
const prefix = (size: number) => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, size);
  return bytes;
};
const header = (value: unknown) => {
  const json = new TextEncoder().encode(JSON.stringify(value));
  const bytes = new Uint8Array(4 + json.length);
  bytes.set(prefix(json.length));
  bytes.set(json, 4);
  return bytes;
};

test("the page asks for the binary stream and reads text/event-stream from a server that ignores it", async () => {
  for (const type of ["text/event-stream", "text/event-stream; charset=utf-8", null]) {
    const run = watch([bytes(SMALL)], { type });
    await expect(run.result).resolves.toBeNull();
    expect(run.sent.accept).toBe(`${BROWSER_STREAM_PATCH}, ${BROWSER_STREAM_BINARY}`);
    expect(run.events, `content-type ${type}`).toEqual(SMALL);
  }
});

test("binary: each event arrives once, in order, with the raw PNG bytes, wherever the bytes are cut", async () => {
  const all = packed(SMALL);
  for (let cut = 0; cut <= all.length; cut++) {
    const run = watch([all.subarray(0, cut), all.subarray(cut)], BINARY);
    await expect(run.result).resolves.toBeNull();
    expect(run.events, `cut at byte ${cut}`).toEqual(raw(SMALL));
  }
  for (const type of [BROWSER_STREAM_BINARY, `${BROWSER_STREAM_BINARY}; v=1`, BROWSER_STREAM_BINARY.toUpperCase()]) {
    const byByte = watch(chunked(all, 1), { type });
    await expect(byByte.result).resolves.toBeNull();
    expect(byByte.events).toEqual(raw(SMALL));
  }
  const whole = watch([all], BINARY);
  await expect(whole.result).resolves.toBeNull();
  expect(whole.events).toEqual(raw(SMALL));
});

test("binary: large frames up to the limit keep every byte and the order across odd chunks", async () => {
  const events = [
    frame(1, 900_000),
    session("après la première image"),
    frame(2, BROWSER_FRAME_MAX_BYTES),
    frame(3, 10),
  ];
  const all = packed(events);
  const expected = raw(events);
  for (const size of [64 * 1024, 64 * 1024 + 1, 64 * 1024 - 3, 1_000_003]) {
    const run = watch(chunked(all, size), BINARY);
    await expect(run.result).resolves.toBeNull();
    deepStrictEqual(run.events, expected);
  }
});

test("binary: a size past its limit or a bad header rejects at once and cancels the body", async () => {
  const meta = { frameSeq: 1, width: 1, height: 1, capturedAt: 1 };
  const refused: [string, Uint8Array][] = [
    ["empty header", prefix(0)],
    ["header past the limit", prefix(BROWSER_STREAM_HEADER_MAX_BYTES + 1)],
    ["frame past the limit", header({ event: "frame", data: meta, length: BROWSER_FRAME_MAX_BYTES + 1 })],
    ["frame without bytes", header({ event: "frame", data: meta, length: 0 })],
    ["frame without length", header({ event: "frame", data: meta })],
    ["fractional length", header({ event: "frame", data: meta, length: 1.5 })],
    ["unknown event", header({ event: "ping", data: {} })],
    ["session without data", header({ event: "session" })],
    ["session with bytes", header({ event: "session", data: { id: "s1", mode: "paused" }, length: 3 })],
    ["session with an array", header({ event: "session", data: [] })],
    ["unknown mode", header({ event: "session", data: { id: "s1", mode: "unknown" } })],
    ["invalid dimensions", header({ event: "frame", data: { ...meta, width: -1 }, length: 3 })],
    ["missing sequence", header({ event: "frame", data: { ...meta, frameSeq: null }, length: 3 })],
    ["null header", header(null)],
    ["not JSON", (() => { const bytes = header("xx"); bytes[4] = 0x7b; return bytes; })()],
    ["invalid UTF-8", (() => { const bytes = header("xx"); bytes[5] = 0xff; return bytes; })()],
  ];
  for (const [label, bytes] of refused) {
    const run = watch([packed(SMALL.slice(0, 2)), bytes], { ...BINARY, ending: "open" });
    await expect(run.result, label).rejects.toThrow();
    expect(run.events, label).toEqual(raw(SMALL.slice(0, 2)));
    expect(run.sent.cancelled, label).toBe(true);
  }
});

test("binary: a stream cut inside an event rejects after the events already received", async () => {
  const all = packed(SMALL);
  const first = packed(SMALL.slice(0, 1)).length;
  const second = packed(SMALL.slice(0, 2)).length;
  for (const keep of [first + 2, first + 10, second - 1]) {
    const run = watch([all.subarray(0, keep)], BINARY);
    await expect(run.result, `kept ${keep} bytes`).rejects.toThrow();
    expect(run.events).toEqual(raw(SMALL.slice(0, 1)));
  }
  const dropped = watch(chunked(all.subarray(0, all.length - 5), 7), { ...BINARY, ending: "error" });
  await expect(dropped.result).rejects.toThrow("coupure");
  expect(dropped.events).toEqual(raw(SMALL.slice(0, 3)));
});

test("binary: aborting the watch rejects and stops delivery", async () => {
  const run = watch(chunked(packed(SMALL.slice(0, 2)), 5), { ...BINARY, ending: "open" });
  await run.received(2);
  run.abort.abort();
  await expect(run.result).rejects.toMatchObject({ name: "AbortError" });
  expect(run.events).toEqual(raw(SMALL.slice(0, 2)));
});

const PATCH = { type: BROWSER_STREAM_PATCH };
const join = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const meta = (frameSeq: number) => ({ frameSeq, width: 1280, height: 800, capturedAt: 1_700_000_000_000 + frameSeq });
const patch = (frameSeq: number, size: number, ranges: [number, number][], payload = "", headerOverrides: object = {}) => {
  const body = new TextEncoder().encode(payload);
  return join(header({ event: "patch", data: meta(frameSeq), base: frameSeq - 1, size, ranges, length: body.length, ...headerOverrides }), body);
};
const BASE = frame(1, 100);
const BASE_BYTES = Buffer.from((BASE.data as BrowserSessionFrameEvent).png, "base64");
const shown = (frameSeq: number, png: Buffer): Received => ({ event: "frame", data: { ...meta(frameSeq), png: new Uint8Array(png) } });

test("v2: patches rebuild each frame byte for byte from the frame before, wherever the bytes are cut", async () => {
  const two = Buffer.from(BASE_BYTES).fill("A", 10, 15);
  const four = Buffer.concat([Buffer.from("BB"), two.subarray(2), Buffer.alloc(20, "C")]);
  const five = Buffer.concat([four.subarray(0, 49), Buffer.from("D")]);
  const all = join(
    packed([SMALL[0]!, BASE]),
    patch(2, 100, [[10, 5]], "AAAAA"),
    patch(3, 100, []),
    packed([session("entre deux images")]),
    patch(4, 120, [[0, 2], [100, 20]], `BB${"C".repeat(20)}`),
    patch(5, 50, [[49, 1]], "D"),
    patch(6, 50, []),
  );
  const expected = [
    ...raw([SMALL[0]!, BASE]), shown(2, two), shown(3, two), ...raw([session("entre deux images")]), shown(4, four), shown(5, five), shown(6, five),
  ];
  for (let cut = 0; cut <= all.length; cut++) {
    const run = watch([all.subarray(0, cut), all.subarray(cut)], PATCH);
    await expect(run.result).resolves.toBeNull();
    deepStrictEqual(run.events, expected, `cut at byte ${cut}`);
  }
  const byByte = watch(chunked(all, 1), PATCH);
  await expect(byByte.result).resolves.toBeNull();
  deepStrictEqual(byByte.events, expected);
  const adjacent = Array.from({ length: BROWSER_PATCH_MAX_RANGES }, (_, at): [number, number] => [at, 1]);
  const most = watch([join(packed([BASE]), patch(2, 100, adjacent, "E".repeat(adjacent.length)))], PATCH);
  await expect(most.result).resolves.toBeNull();
  deepStrictEqual(most.events.at(-1), shown(2, Buffer.from(BASE_BYTES).fill("E", 0, adjacent.length)));
});

test("v2: a patch without its base, with other dimensions or with bad ranges rejects at once and cancels the body", async () => {
  const refused: [string, Uint8Array][] = [
    ["other base", patch(2, 100, [], "", { base: 9 })],
    ["same sequence as its base", patch(1, 100, [], "", { base: 1 })],
    ["other width", patch(2, 100, [], "", { data: { ...meta(2), width: 1281 } })],
    ["other height", patch(2, 100, [], "", { data: { ...meta(2), height: 801 } })],
    ["size past the limit", patch(2, BROWSER_FRAME_MAX_BYTES + 1, [])],
    ["no size", patch(2, 100, [], "", { size: 0 })],
    ["too many ranges", patch(2, 100, Array.from({ length: BROWSER_PATCH_MAX_RANGES + 1 }, (_, at) => [at, 1]), "E".repeat(65))],
    ["overlapping ranges", patch(2, 100, [[10, 5], [12, 5]], "EEEEEEEEEE")],
    ["unsorted ranges", patch(2, 100, [[20, 5], [10, 5]], "EEEEEEEEEE")],
    ["range past the size", patch(2, 100, [[98, 5]], "EEEEE")],
    ["empty range", patch(2, 100, [[10, 0]])],
    ["negative offset", patch(2, 100, [[-1, 2]], "EE")],
    ["fractional offset", patch(2, 100, [[1.5, 2]], "EE")],
    ["range that is not a pair", patch(2, 100, [[10, 2, 1]] as never, "EE")],
    ["ranges that are not a list", patch(2, 100, {} as never)],
    ["length other than the ranges", patch(2, 100, [[10, 5]], "EEEEEE")],
    ["growth with a hole at the end", patch(2, 120, [[100, 10]], "EEEEEEEEEE")],
    ["growth with a hole past the base", patch(2, 120, [[110, 10]], "EEEEEEEEEE")],
  ];
  for (const [label, bytes] of refused) {
    const run = watch([packed([SMALL[0]!, BASE]), bytes], { ...PATCH, ending: "open" });
    await expect(run.result, label).rejects.toThrow();
    deepStrictEqual(run.events, raw([SMALL[0]!, BASE]), label);
    expect(run.sent.cancelled, label).toBe(true);
  }
  const v1 = watch([packed([BASE]), patch(2, 100, [])], { ...BINARY, ending: "open" });
  await expect(v1.result, "a patch on v1").rejects.toThrow();
  expect(v1.sent.cancelled).toBe(true);
});

test("v2: a new stream never patches from the frames of an earlier one", async () => {
  const first = watch([packed([SMALL[0]!, BASE])], PATCH);
  await expect(first.result).resolves.toBeNull();
  const again = watch([packed([SMALL[0]!]), patch(2, 100, [])], { ...PATCH, ending: "open" });
  await expect(again.result).rejects.toThrow();
  deepStrictEqual(again.events, raw([SMALL[0]!]));
  expect(again.sent.cancelled).toBe(true);
});
