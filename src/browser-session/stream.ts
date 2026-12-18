import {
  BROWSER_SESSIONS_PATH as PATH,
  type BrowserSessionFrameEvent,
  type BrowserSessionReply,
  type BrowserSessionStreamState,
} from "../../server/src/browser-session-protocol";

type StreamEvent =
  | { event: "session"; data: BrowserSessionStreamState }
  | { event: "frame"; data: BrowserSessionFrameEvent };

export type Shown = { src: string; seq: number; width: number; height: number };

export const toShown = (frame: BrowserSessionFrameEvent): Shown => ({
  src: `data:image/png;base64,${frame.png}`,
  seq: frame.frameSeq,
  width: frame.width,
  height: frame.height,
});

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
    { headers: { "x-mino-csrf": csrfToken }, credentials: "same-origin", signal },
  );
  if (!res.ok || !res.body) {
    const reply = (await res.json()) as BrowserSessionReply;
    return reply.ok ? "Le flux est indisponible." : reply.error;
  }
  await readEvents(res.body, onEvent);
  return null;
}
