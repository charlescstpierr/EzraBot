import {
  BROWSER_SESSIONS_PATH as PATH,
  type BrowserSessionFrameEvent,
  type BrowserSessionReply,
  type BrowserSessionStreamState,
} from "../../server/src/browser-session-protocol";
import {
  BROWSER_FRAME_MAX_BYTES,
  BROWSER_STREAM_BINARY,
  BROWSER_STREAM_HEADER_MAX_BYTES,
  type BrowserStreamHeader,
} from "../../server/src/browser-session-transport";

export type StreamFrame = Omit<BrowserSessionFrameEvent, "png"> & { png: string | Uint8Array<ArrayBuffer> };

type StreamEvent =
  | { event: "session"; data: BrowserSessionStreamState }
  | { event: "frame"; data: StreamFrame };

function parseBlock(block: string, onEvent: (event: StreamEvent) => void) {
  const event = /^event: (.+)$/m.exec(block)?.[1];
  const data = /^data: (.+)$/m.exec(block)?.[1];
  if (event === "session" && data)
    onEvent({ event, data: JSON.parse(data) as BrowserSessionStreamState });
  else if (event === "frame" && data)
    onEvent({ event, data: JSON.parse(data) as BrowserSessionFrameEvent });
}

async function readEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: StreamEvent) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let parts: string[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const text = decoder.decode(value, { stream: true });
    let start = 0;
    const tail = parts[parts.length - 1];
    if (text.startsWith("\n") && tail?.endsWith("\n")) {
      parts[parts.length - 1] = tail.slice(0, -1);
      parseBlock(parts.join(""), onEvent);
      parts = [];
      start = 1;
    }
    for (
      let cut = text.indexOf("\n\n", start);
      cut >= 0;
      cut = text.indexOf("\n\n", start)
    ) {
      parts.push(text.slice(start, cut));
      parseBlock(parts.join(""), onEvent);
      parts = [];
      start = cut + 2;
    }
    if (start < text.length) parts.push(text.slice(start));
  }
}

const SIZE_BYTES = 4;

const positiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;

function parseHeader(text: string): BrowserStreamHeader {
  const header = JSON.parse(text) as BrowserStreamHeader | null;
  if (!header?.data || typeof header.data !== "object" || Array.isArray(header.data))
    throw new Error("Données de flux invalides.");
  if (header.event === "session" && !("length" in header)) {
    const { id, mode } = header.data;
    if (typeof id === "string" && ["observing", "pausing_agent", "control", "paused", "closed"].includes(mode))
      return header;
  }
  if (header.event === "frame" && positiveInteger(header.length) && header.length <= BROWSER_FRAME_MAX_BYTES) {
    const { frameSeq, width, height, capturedAt } = header.data;
    if (positiveInteger(frameSeq) && positiveInteger(width) && positiveInteger(height) && Number.isFinite(capturedAt))
      return header;
  }
  throw new Error("En-tête de flux invalide.");
}

async function readBinary(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: StreamEvent) => void,
): Promise<void> {
  const reader = body.getReader();
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const size = new Uint8Array(SIZE_BYTES);
  let target = size;
  let filled = 0;
  let header: Extract<BrowserStreamHeader, { event: "frame" }> | null = null;
  const next = (bytes: Uint8Array<ArrayBuffer>) => {
    target = bytes;
    filled = 0;
  };
  const complete = () => {
    if (target === size) {
      const length = new DataView(size.buffer).getUint32(0);
      if (length < 2 || length > BROWSER_STREAM_HEADER_MAX_BYTES)
        throw new Error(`En-tête de ${length} octets refusé.`);
      return next(new Uint8Array(length));
    }
    if (header) {
      onEvent({ event: "frame", data: { ...header.data, png: target } });
      header = null;
      return next(size);
    }
    const parsed = parseHeader(utf8.decode(target));
    if (parsed.event === "session") {
      onEvent(parsed);
      return next(size);
    }
    header = parsed;
    next(new Uint8Array(parsed.length));
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        if (target !== size || filled > 0) throw new Error("Le flux s’est arrêté au milieu d’un événement.");
        return;
      }
      for (let at = 0; at < value.length; ) {
        const take = Math.min(target.length - filled, value.length - at);
        target.set(value.subarray(at, at + take), filled);
        filled += take;
        at += take;
        if (filled === target.length) complete();
      }
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  }
}

/**
 * Watches one session over the authenticated `/stream` route until the stream ends.
 * Without `controllerId` the stream only observes: its end releases no lease.
 * Resolves with the server's refusal, or null once an accepted stream ends. Rejects when the connection drops or `signal` aborts.
 */
export async function watchSession(
  options: {
    baseUrl: string;
    csrfToken: string;
    sessionId: string;
    controllerId?: string;
    signal: AbortSignal;
  },
  onEvent: (event: StreamEvent) => void,
): Promise<string | null> {
  const { baseUrl, csrfToken, sessionId, controllerId, signal } = options;
  const query = controllerId ? `?controllerId=${controllerId}` : "?preview=1";
  const res = await fetch(
    `${baseUrl}${PATH}/${encodeURIComponent(sessionId)}/stream${query}`,
    { headers: { "x-mino-csrf": csrfToken, accept: BROWSER_STREAM_BINARY }, credentials: "same-origin", signal },
  );
  if (!res.ok || !res.body) {
    const reply = (await res.json()) as BrowserSessionReply;
    return reply.ok ? "Le flux est indisponible." : reply.error;
  }
  const type = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  await (type === BROWSER_STREAM_BINARY ? readBinary : readEvents)(res.body, onEvent);
  return null;
}
