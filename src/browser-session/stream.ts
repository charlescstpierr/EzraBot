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

async function readEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: StreamEvent) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    for (
      let cut = buffer.indexOf("\n\n");
      cut >= 0;
      cut = buffer.indexOf("\n\n")
    ) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (event === "session" && data)
        onEvent({ event, data: JSON.parse(data) as BrowserSessionStreamState });
      else if (event === "frame" && data)
        onEvent({ event, data: JSON.parse(data) as BrowserSessionFrameEvent });
    }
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
