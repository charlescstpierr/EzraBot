// docs/desktop.md#dictée-locale-dans-le-widget
import { useEffect, useEffectEvent } from "react";
import type { DesktopMode } from "./desktop-mode";
import { BLOCKED, keepsRequestId } from "./blocked-sends";
import type { SendAttempt, SendBook } from "./send-book";

/**
 * What the widget of the desktop app asks this page: send a draft the person read, or keep the draft of a mode that ended.
 * The preload holds a returned draft until this page listens, and tells main once it is taken.
 */
type WidgetBridge = {
  onDictated?(listener: (raw: unknown) => void): () => void;
  dictatedResult?(raw: unknown): void;
  onDraftReturned?(listener: (raw: unknown) => void): () => void;
};

/** `blocked`: nothing left, and the retry keeps the requestId. `refused`: nothing left, and the retry is a new request. */
export type DictatedOutcome = "accepted" | "refused" | "unknown" | "blocked";

const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;

/** The widget's sends this page handed to its send book, by requestId, for the life of the page. */
const widgetSends = new Map<string, Promise<SendAttempt>>();

/** Nothing left, and nothing waits to leave: the text is still only the person's. */
const leftNothing = (attempt: SendAttempt) =>
  attempt.kind === "blocked" || attempt.outcome.kind === "refused";

/**
 * Whether a draft the mode gave back stays out of the composer: its send is accepted, or the send book still holds it
 * and shows it in its thread. A send this page started is waited for. One it never took, or that left nothing, gives
 * its text back to the composer.
 */
async function sentElsewhere(
  book: SendBook,
  botId: string,
  requestId: string,
): Promise<boolean> {
  const running = widgetSends.get(requestId);
  if (running) return !leftNothing(await running);
  return book
    .snapshot(botId)
    .some(
      (entry) =>
        entry.command.requestId === requestId &&
        entry.durability.frozen &&
        entry.fact.kind !== "refused",
    );
}

function bridge(): WidgetBridge | null {
  const api = (window as { ezrabotDesktop?: { mode?: WidgetBridge } })
    .ezrabotDesktop;
  return api?.mode ?? null;
}

/** The outcome the widget shows: only an accepted send clears its draft. A blocked send gives the keyboard's reason. */
export function dictatedOutcome(attempt: SendAttempt): {
  outcome: DictatedOutcome;
  message: string;
} {
  if (attempt.kind === "blocked")
    return {
      outcome: keepsRequestId(attempt.reason) ? "blocked" : "refused",
      message: BLOCKED[attempt.reason],
    };
  const { outcome } = attempt;
  if (outcome.kind === "accepted") return { outcome: "accepted", message: "" };
  if (outcome.kind === "unknown")
    return { outcome: "unknown", message: outcome.message };
  return { outcome: "refused", message: outcome.message };
}

/**
 * The widget's draft reaches the thread in two ways only. « Envoyer » in the widget: the same send book as the keyboard,
 * one requestId chosen by the app, the mode's mark and the dictation mark. The end of the mode with a draft: the text
 * joins this thread's composer, and nothing is sent.
 */
export function useWidgetDrafts(options: {
  mode: DesktopMode;
  botId: string;
  threadId: string;
  book: SendBook;
  /** Adds a returned draft after the draft of its thread, in its composer or in storage. */
  keep: (place: { botId: string; threadId: string }, text: string) => void;
}) {
  const { mode, botId, threadId, book, keep: keepDraft } = options;
  const send = useEffectEvent((api: WidgetBridge, raw: unknown) => {
    if (!record(raw) || typeof raw.requestId !== "string") return;
    if (typeof raw.text !== "string" || !raw.text.trim()) return;
    if (raw.generation !== mode.generation || mode.ref === null) return;
    const { requestId, text } = raw;
    const command = {
      type: "message.say",
      requestId,
      botId,
      text,
      attachments: [],
      ...(threadId === botId ? {} : { threadId }),
      desktopMode: true,
      dictated: true,
    };
    const frozen = {
      command,
      raw: { text, files: [] },
      draftNonce: `widget-${requestId}`,
    } as Parameters<SendBook["run"]>[0];
    const attempt = book.run(frozen, { desktopModeRef: mode.ref });
    widgetSends.set(requestId, attempt);
    void attempt.then((attempt) =>
      api.dictatedResult?.({
        generation: raw.generation,
        requestId,
        ...dictatedOutcome(attempt),
      }),
    );
  });
  const keep = useEffectEvent((raw: unknown) => {
    if (!record(raw) || typeof raw.text !== "string") return;
    if (typeof raw.botId !== "string" || typeof raw.threadId !== "string")
      return;
    const text = raw.text.trim();
    if (!text) return;
    const place = { botId: raw.botId, threadId: raw.threadId };
    if (typeof raw.requestId !== "string") return keepDraft(place, text);
    void sentElsewhere(book, raw.botId, raw.requestId).then((held) => {
      if (!held) keepDraft(place, text);
    });
  });
  useEffect(() => {
    const api = bridge();
    if (!api?.onDictated || !api.onDraftReturned) return;
    const stopSends = api.onDictated((raw) => send(api, raw));
    const stopDrafts = api.onDraftReturned(keep);
    return () => {
      stopSends();
      stopDrafts();
    };
  }, []);
}
