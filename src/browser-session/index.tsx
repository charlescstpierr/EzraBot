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
  const [sessions, setSessions] = useState<BrowserSessionView[]>([]);
  /** A server without a browser answers 503: the card stays quiet until a signal says the browser may be back. */
  const currentBase = useRef(baseUrl);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [unavailable, setUnavailable] = useState(
    () => unavailableBases?.has(baseUrl) ?? false,
  );
  const unavailableRef = useRef(unavailable);
  /** Single read path: tracks sequence order to drop stale replies and coalesces burst signals. */
  const reads = useRef({ sent: 0, shown: 0, inFlight: 0, queued: false });
  const request = useCallback(
    async (method: "GET" | "POST", path: string, payload?: unknown) => {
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
  const readList = useCallback(
    async (coalesce: boolean) => {
      if (coalesce && reads.current.inFlight > 0) {
        reads.current.queued = true;
        return;
      }
      if (!coalesce) reads.current.queued = false;
      const base = baseUrl;
      do {
        reads.current.queued = false;
        const read = ++reads.current.sent;
        reads.current.inFlight += 1;
        try {
          const { status, reply } = await request("GET", PATH);
          if (
            !mounted.current ||
            currentBase.current !== base ||
            read < reads.current.shown
          )
            continue;
          reads.current.shown = read;
          if (isBrowserUnavailable(status, reply)) {
            unavailableBases?.add(base);
            unavailableRef.current = true;
            setUnavailable(true);
            setSessions([]);
            return;
          }
          if (reply.ok) setSessions(reply.sessions ?? []);
        } catch {
          // The full page reports a missing list. Here the card just stays as it was.
        } finally {
          reads.current.inFlight -= 1;
        }
      } while (
        mounted.current &&
        currentBase.current === base &&
        reads.current.inFlight === 0 &&
        reads.current.queued &&
        !unavailableRef.current
      );
    },
    [baseUrl, request, unavailableBases],
  );
  const refresh = useCallback(() => readList(false), [readList]);
  useEffect(() => {
    currentBase.current = baseUrl;
    reads.current.queued = false;
    const off = unavailableBases?.has(baseUrl) ?? false;
    unavailableRef.current = off;
    setUnavailable(off);
    if (!off) void readList(true);
    const timer = setInterval(() => {
      if (!unavailableRef.current && !signals?.live()) void readList(true);
    }, LIST_REFRESH_MS);
    return () => clearInterval(timer);
  }, [baseUrl, unavailableBases, readList, signals]);
  useEffect(() => {
    if (!signals) return;
    return signals.subscribe(() => {
      if (unavailableRef.current) {
        unavailableBases?.delete(baseUrl);
        unavailableRef.current = false;
        setUnavailable(false);
      }
      void readList(true);
    });
  }, [signals, baseUrl, unavailableBases, readList]);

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
          title="Le Bot de ce fil pourra lire cette page. Il demandera votre accord avant chaque clic ou saisie."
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
