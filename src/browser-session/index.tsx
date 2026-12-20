import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Globe } from "lucide-react";
import {
  BROWSER_SESSIONS_PATH as PATH,
  type BrowserSessionReply,
  type BrowserSessionView,
} from "../../server/src/browser-session-protocol";
import type { BotView, WorkView } from "../../server/src/protocol";
import {
  ApprovalButtons,
  SessionPreview,
  TargetContext,
  useAnswer,
  type BrowserTask,
  type Call,
} from "./preview";
import "./style.css";

/** How often the list of open sessions is read again when the live stream is absent. */
export const LIST_REFRESH_MS = 5_000;
const RETRY_BASE_MS = 250;
const MAX_RETRY_SHIFT = 5;

export type BrowserSessionSignals = {
  /** Calls `listener` when the browser list may have changed or when the PC stream reconnects. */
  subscribe(listener: () => void): () => void;
  /** True while `/api/stream` is connected: at rest, the card waits for signals instead of polling. */
  live(): boolean;
};

const isBrowserUnavailable = (status: number, reply: BrowserSessionReply) =>
  status === 503 &&
  !reply.ok &&
  typeof reply.error === "string" &&
  /navigateur des Bots n['’]est pas (configuré|disponible)/i.test(reply.error);

type ReadState = {
  sent: number;
  shown: number;
  inFlight: number;
  queued: boolean;
  signals: number;
  failures: number;
  retry: ReturnType<typeof setTimeout> | undefined;
  active: boolean;
  unavailable: boolean;
};

type ListRequest = (
  method: "GET" | "POST",
  path: string,
  payload?: unknown,
) => Promise<{ status: number; reply: BrowserSessionReply }>;

const retryDelayMs = (failures: number) =>
  Math.min(LIST_REFRESH_MS, RETRY_BASE_MS * 2 ** Math.min(failures, MAX_RETRY_SHIFT));

function clearReadRetry(state: ReadState) {
  if (state.retry !== undefined) {
    clearTimeout(state.retry);
    state.retry = undefined;
  }
}

type ListReaderOptions = {
  baseUrl: string;
  unavailableBases?: Set<string>;
  request: ListRequest;
  setSessions: (sessions: BrowserSessionView[]) => void;
  setUnavailable: (unavailable: boolean) => void;
};

function applyListReply(
  state: ReadState,
  options: ListReaderOptions,
  read: number,
  startSignal: number,
  status: number,
  reply: BrowserSessionReply,
): "skip" | "unavailable" | "ok" | "failed" {
  if (!state.active || read < state.shown) return "skip";
  if (isBrowserUnavailable(status, reply)) {
    if (read < state.sent || startSignal !== state.signals) return "skip";
    state.shown = read;
    state.failures = 0;
    clearReadRetry(state);
    options.unavailableBases?.add(options.baseUrl);
    state.unavailable = true;
    options.setUnavailable(true);
    options.setSessions([]);
    return "unavailable";
  }
  if (!reply.ok) return "failed";
  state.shown = read;
  state.failures = 0;
  clearReadRetry(state);
  if (state.unavailable) {
    options.unavailableBases?.delete(options.baseUrl);
    state.unavailable = false;
    options.setUnavailable(false);
  }
  options.setSessions(reply.sessions ?? []);
  return "ok";
}

function createListReader(options: ListReaderOptions) {
  const { baseUrl, unavailableBases, request, setUnavailable } = options;
  const state: ReadState = {
    sent: 0,
    shown: 0,
    inFlight: 0,
    queued: false,
    signals: 0,
    failures: 0,
    retry: undefined,
    active: true,
    unavailable: unavailableBases?.has(baseUrl) ?? false,
  };

  const scheduleRetry = () => {
    const delay = retryDelayMs(state.failures);
    state.failures += 1;
    clearReadRetry(state);
    state.retry = setTimeout(() => {
      state.retry = undefined;
      if (state.active && !state.unavailable) void read(true);
    }, delay);
  };

  const onFailed = (readId: number) => {
    if (!state.active || readId < state.shown) return;
    state.shown = readId;
    if (readId === state.sent && !state.queued && !state.unavailable) scheduleRetry();
  };

  async function read(coalesce: boolean) {
    if (coalesce && state.inFlight > 0) {
      state.queued = true;
      return;
    }
    if (!coalesce) state.queued = false;
    clearReadRetry(state);
    do {
      state.queued = false;
      const readId = ++state.sent;
      const startSignal = state.signals;
      state.inFlight += 1;
      let outcome: "skip" | "unavailable" | "ok" | "failed";
      try {
        const { status, reply } = await request("GET", PATH);
        outcome = applyListReply(state, options, readId, startSignal, status, reply);
      } catch {
        outcome = "failed";
      } finally {
        state.inFlight -= 1;
      }
      if (outcome === "unavailable") return;
      if (outcome === "failed") onFailed(readId);
    } while (state.active && state.inFlight === 0 && state.queued && !state.unavailable);
  }

  return {
    read,
    isUnavailable: () => state.unavailable,
    onSignal() {
      state.signals += 1;
      state.failures = 0;
      clearReadRetry(state);
      unavailableBases?.delete(baseUrl);
      if (state.unavailable) {
        state.unavailable = false;
        setUnavailable(false);
      }
      void read(true);
    },
    dispose() {
      state.active = false;
      state.queued = false;
      clearReadRetry(state);
    },
  };
}

/** Reads the browser sessions of the PC, again on each signal or every few seconds without the live stream. */
export function useBrowserSessionList({
  csrfToken,
  baseUrl,
  unavailableBases,
  signals,
}: {
  csrfToken: string;
  baseUrl: string;
  unavailableBases?: Set<string>;
  signals?: BrowserSessionSignals;
}) {
  const [sessions, setSessions] = useState<BrowserSessionView[]>([]);
  const [unavailable, setUnavailable] = useState(
    () => unavailableBases?.has(baseUrl) ?? false,
  );
  const request = useCallback<ListRequest>(
    async (method, path, payload) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          "x-mino-csrf": csrfToken,
          ...(payload === undefined ? {} : { "content-type": "application/json" }),
        },
        credentials: "same-origin",
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
      return { status: res.status, reply: (await res.json()) as BrowserSessionReply };
    },
    [baseUrl, csrfToken],
  );
  const call = useCallback<Call>(
    async (method, path, payload) => (await request(method, path, payload)).reply,
    [request],
  );
  const readerRef = useRef<ReturnType<typeof createListReader> | null>(null);
  const refresh = useCallback(async () => {
    await readerRef.current?.read(false);
  }, []);
  useEffect(() => {
    const reader = createListReader({
      baseUrl,
      unavailableBases,
      request,
      setSessions,
      setUnavailable,
    });
    readerRef.current = reader;
    setUnavailable(reader.isUnavailable());
    const unsubscribe = signals?.subscribe(() => reader.onSignal());
    if (!reader.isUnavailable()) void reader.read(true);
    const timer = setInterval(() => {
      if (!reader.isUnavailable() && !signals?.live()) void reader.read(true);
    }, LIST_REFRESH_MS);
    return () => {
      unsubscribe?.();
      clearInterval(timer);
      reader.dispose();
      if (readerRef.current === reader) readerRef.current = null;
    };
  }, [baseUrl, unavailableBases, request, signals]);
  return { sessions, unavailable, call, refresh };
}

/** The tasks of one conversation, by work id. Only a session one of them opened shows its screen there. */
function threadTasks(
  works: readonly WorkView[],
  bots: readonly Pick<BotView, "id" | "name">[],
  botId: string,
  threadId: string,
) {
  const names = new Map(bots.map((bot) => [bot.id, bot.name]));
  const tasks = new Map<string, BrowserTask>();
  for (const work of works)
    if (work.threadBotId === botId && (work.threadId ?? botId) === threadId)
      tasks.set(work.id, {
        workId: work.id,
        title: work.title.trim() || "Navigateur des Bots",
        botName: names.get(work.botId) ?? "Bot supprimé",
      });
  return tasks;
}

/**
 * The Bots' browser inside a conversation, shown only while a session is open.
 * A session a Bot of this conversation opened shows its live screen. A session opened from the PC belongs to no
 * conversation until the person gives it to one: every conversation shows it as a short card, and the one it was given to
 * keeps that card. A card also shows a step that waits for an answer.
 */
export function BrowserSessionCard({
  csrfToken,
  baseUrl = "",
  unavailableBases,
  signals,
  thread,
  works,
  bots,
  onOpen,
}: {
  csrfToken: string;
  baseUrl?: string;
  unavailableBases?: Set<string>;
  signals?: BrowserSessionSignals;
  thread: { botId: string; threadId: string };
  works: readonly WorkView[];
  bots: readonly Pick<BotView, "id" | "name">[];
  onOpen: (sessionId: string) => void;
}) {
  const { sessions, unavailable, call, refresh } = useBrowserSessionList({
    csrfToken,
    baseUrl,
    unavailableBases,
    signals,
  });

  const { botId, threadId } = thread;
  const tasks = useMemo(
    () => threadTasks(works, bots, botId, threadId),
    [works, bots, botId, threadId],
  );
  const open = unavailable ? [] : sessions.filter((session) => session.mode !== "closed");
  const owned = open.flatMap((session) => {
    const task = session.origin && tasks.get(session.origin.workId);
    return task ? [{ session, task }] : [];
  });
  const here = (session: BrowserSessionView) =>
    session.origin
      ? tasks.has(session.origin.workId)
      : sameThread(session, thread);
  // A session no conversation owns yet, one the person gave to this conversation, and one whose step waits for an answer.
  const loose = open.filter(
    (session) =>
      (!session.origin && (!session.thread || here(session))) ||
      (session.approval && !here(session)),
  );
  const free =
    loose.find((item) => item.approval) ??
    loose.find((item) => item.thread) ??
    loose[0];
  const shown = [...owned.map(({ session }) => session), ...(free ? [free] : [])];
  return (
    <>
      {/* Always mounted, so a new request is read out without moving the focus. */}
      <p className="ez-bss-sr" role="status">
        {/* A new node per request: two requests with the same words are both read out. */}
        {shown.map(
          ({ approval }) =>
            approval && (
              <span key={approval.id}>Un Bot attend votre accord : {approval.detail}</span>
            ),
        )}
      </p>
      {owned.map(({ session, task }) => (
        <SessionPreview
          key={JSON.stringify([session.id, task.workId])}
          session={session}
          task={task}
          call={call}
          refresh={refresh}
          baseUrl={baseUrl}
          csrfToken={csrfToken}
          onOpen={onOpen}
        />
      ))}
      {free && (
        <FreeSessionCard
          key={free.id}
          session={free}
          thread={thread}
          call={call}
          refresh={refresh}
          onOpen={onOpen}
        />
      )}
    </>
  );
}

type Thread = { botId: string; threadId: string };

const sameThread = (session: BrowserSessionView, thread: Thread) =>
  session.thread?.botId === thread.botId &&
  session.thread.threadId === thread.threadId;

/** Gives a session opened on the PC to this conversation: its Bot may then read it, and asks the PC before each click or typing. */
function useAttach(
  session: BrowserSessionView,
  thread: Thread,
  call: Call,
  refresh: () => Promise<void>,
) {
  const [attaching, setAttaching] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const attach = async () => {
    if (attaching) return;
    setAttaching(true);
    setRefused(null);
    try {
      const reply = await call(
        "POST",
        `${PATH}/${encodeURIComponent(session.id)}/attach`,
        { botId: thread.botId, threadId: thread.threadId, instance: session.instance },
      );
      if (!reply.ok) setRefused(reply.error);
      await refresh();
    } catch {
      setRefused("Le navigateur n’a pas répondu. Réessayez.");
    } finally {
      setAttaching(false);
    }
  };
  return { attaching, refused, attach };
}

function freeTitle(waiting: boolean, attached: boolean) {
  if (waiting) return "Un Bot attend votre accord";
  return attached
    ? "Le navigateur est confié à ce fil"
    : "Le navigateur des Bots est ouvert";
}

function FreeSessionCard({
  session,
  thread,
  call,
  refresh,
  onOpen,
}: {
  session: BrowserSessionView;
  thread: Thread;
  call: Call;
  refresh: () => Promise<void>;
  onOpen: (sessionId: string) => void;
}) {
  const { approval, pending, error, answer, watchButton, detailBox } =
    useAnswer(session, call, refresh);
  const { attaching, refused, attach } = useAttach(
    session,
    thread,
    call,
    refresh,
  );
  const attached = !session.origin && sameThread(session, thread);
  return (
    <section
      className={`ez-bss-card${approval ? " waiting" : ""}`}
      aria-label="Navigateur des Bots"
    >
      <Globe size={18} aria-hidden="true" />
      <div className="ez-bss-card-text">
        <strong>
          {freeTitle(!!approval, attached)}
        </strong>
        {approval && (
          // A long request scrolls inside the card, so the conversation stays readable on a small screen.
          <p
            ref={detailBox}
            className="ez-bss-card-detail"
            role="region"
            aria-label="Détail de la demande"
            tabIndex={0}
          >
            {approval.detail}
          </p>
        )}
        {approval && <TargetContext target={approval.target} />}
        <span className="ez-bss-card-url">{session.url}</span>
        {(error ?? refused) && (
          <p className="ez-bss-card-error" role="alert">
            {error ?? refused}
          </p>
        )}
      </div>
      {approval && (
        <ApprovalButtons key={approval.id} pending={pending} answer={answer} />
      )}
      {!session.origin && !session.thread && (
        <button
          type="button"
          className="outline"
          aria-disabled={attaching}
          title="Le Bot de ce fil pourra lire cette page. Il demandera votre accord avant chaque défilement, clic ou saisie."
          onClick={() => void attach()}
        >
          Confier à ce fil
        </button>
      )}
      <button
        ref={watchButton}
        type="button"
        className="outline"
        onClick={() => onOpen(session.id)}
      >
        Regarder
      </button>
    </section>
  );
}
