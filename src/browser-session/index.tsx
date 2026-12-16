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
  useAnswer,
  type BrowserTask,
  type Call,
} from "./preview";
import "./style.css";

/** How often the list of open sessions is read again. */
export const LIST_REFRESH_MS = 5_000;

/**
 * Servers that answered 503: they run without a browser for as long as they run. A card mounted again, at each change
 * of Bot, does not ask them again.
 */
const unavailableBases = new Set<string>();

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
 * conversation: every conversation shows it as a short card, with the step that waits for an answer.
 */
export function BrowserSessionCard({
  csrfToken,
  baseUrl = "",
  thread,
  works,
  bots,
  onOpen,
}: {
  csrfToken: string;
  baseUrl?: string;
  thread: { botId: string; threadId: string };
  works: readonly WorkView[];
  bots: readonly Pick<BotView, "id" | "name">[];
  onOpen: (sessionId: string) => void;
}) {
  const [sessions, setSessions] = useState<BrowserSessionView[]>([]);
  /** A server without a browser answers 503: the card stops asking. */
  const currentBase = useRef(baseUrl);
  currentBase.current = baseUrl;
  const [unavailable, setUnavailable] = useState(() =>
    unavailableBases.has(baseUrl),
  );
  useEffect(() => {
    setUnavailable(unavailableBases.has(baseUrl));
  }, [baseUrl]);
  /** Only the latest read is shown: an older reply that arrives late never brings back a settled request. */
  const reads = useRef({ sent: 0, shown: 0 });
  const call = useCallback<Call>(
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
      const reply = (await res.json()) as BrowserSessionReply;
      if (
        res.status === 503 &&
        !reply.ok &&
        typeof reply.error === "string" &&
        /navigateur des Bots n['’]est pas (configuré|disponible)/i.test(
          reply.error,
        )
      ) {
        unavailableBases.add(baseUrl);
        if (currentBase.current === baseUrl) setUnavailable(true);
      }
      return reply;
    },
    [baseUrl, csrfToken],
  );
  const refresh = useCallback(async () => {
    try {
      const read = ++reads.current.sent;
      const reply = await call("GET", PATH);
      if (read < reads.current.shown) return;
      reads.current.shown = read;
      if (reply.ok) setSessions(reply.sessions ?? []);
    } catch {
      // The full page reports a missing list. Here the card just stays as it was.
    }
  }, [call]);
  useEffect(() => {
    if (unavailable) return;
    void refresh();
    const timer = setInterval(() => void refresh(), LIST_REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh, unavailable]);

  const { botId, threadId } = thread;
  const tasks = useMemo(
    () => threadTasks(works, bots, botId, threadId),
    [works, bots, botId, threadId],
  );
  const open = sessions.filter((session) => session.mode !== "closed");
  const owned = open.flatMap((session) => {
    const task = session.origin && tasks.get(session.origin.workId);
    return task ? [{ session, task }] : [];
  });
  const loose = open.filter((session) =>
    !session.origin || (session.approval && !tasks.has(session.origin.workId)),
  );
  const free = loose.find((item) => item.approval) ?? loose[0];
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
          call={call}
          refresh={refresh}
          onOpen={onOpen}
        />
      )}
    </>
  );
}

function FreeSessionCard({
  session,
  call,
  refresh,
  onOpen,
}: {
  session: BrowserSessionView;
  call: Call;
  refresh: () => Promise<void>;
  onOpen: (sessionId: string) => void;
}) {
  const { approval, pending, error, answer, watchButton, detailBox } =
    useAnswer(session, call, refresh);
  return (
    <section
      className={`ez-bss-card${approval ? " waiting" : ""}`}
      aria-label="Navigateur des Bots"
    >
      <Globe size={18} aria-hidden="true" />
      <div className="ez-bss-card-text">
        <strong>
          {approval ? "Un Bot attend votre accord" : "Le navigateur des Bots est ouvert"}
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
        <span className="ez-bss-card-url">{session.url}</span>
        {error && (
          <p className="ez-bss-card-error" role="alert">
            {error}
          </p>
        )}
      </div>
      {approval && (
        <ApprovalButtons key={approval.id} pending={pending} answer={answer} />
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
