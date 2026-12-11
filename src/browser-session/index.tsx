import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Globe } from "lucide-react";
import {
  BROWSER_SESSIONS_PATH as PATH,
  type BrowserSessionReply,
  type BrowserSessionView,
} from "../../server/src/browser-session-protocol";
import "./style.css";

/** How often the list of open sessions is read again. */
export const LIST_REFRESH_MS = 5_000;

/**
 * Servers that answered 503: they run without a browser for as long as they run. A card mounted again, at each change
 * of Bot, does not ask them again.
 */
const unavailableBases = new Set<string>();

/** The Bots' browser inside a conversation: shown only while a session is open, with the step that waits for an answer. */
export function BrowserSessionCard({
  csrfToken,
  baseUrl = "",
  onOpen,
}: {
  csrfToken: string;
  baseUrl?: string;
  onOpen: (sessionId: string) => void;
}) {
  const [sessions, setSessions] = useState<BrowserSessionView[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ approvalId: string; text: string } | null>(null);
  /** A server without a browser answers 503: the card stops asking. */
  const currentBase = useRef(baseUrl);
  currentBase.current = baseUrl;
  const [unavailable, setUnavailable] = useState(() =>
    unavailableBases.has(baseUrl),
  );
  useEffect(() => {
    setUnavailable(unavailableBases.has(baseUrl));
  }, [baseUrl]);
  const watchButton = useRef<HTMLButtonElement>(null);
  const detailBox = useRef<HTMLParagraphElement>(null);
  /** True from a press on « Approuver » or « Refuser » until that request leaves the card. */
  const answering = useRef(false);
  /** Only the latest read is shown: an older reply that arrives late never brings back a settled request. */
  const reads = useRef({ sent: 0, shown: 0 });
  const call = useCallback(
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

  const open = sessions.filter((session) => session.mode !== "closed");
  const session = open.find((item) => item.approval) ?? open[0];
  const approval = session?.approval ?? null;
  const shownError = approval && error?.approvalId === approval.id ? error.text : null;
  const approvalId = approval?.id ?? null;
  useEffect(() => {
    if (!answering.current) return;
    answering.current = false;
    // The pressed button is gone with its request. Its focus goes to « Regarder », never away from a field the person chose.
    const active = document.activeElement;
    if (!active || active === document.body) watchButton.current?.focus();
  }, [approvalId]);
  useLayoutEffect(() => {
    // A new request is read from its first word, whatever the last one was scrolled to.
    // A scroll still running from a key press goes on after scrollTop = 0.
    // Removing the scroll area for one layout stops it.
    const box = detailBox.current;
    if (!box) return;
    box.style.overflowY = "clip";
    void box.offsetHeight;
    box.style.overflowY = "";
    box.scrollTop = 0;
  }, [approvalId]);
  const answer = async (approve: boolean) => {
    if (!session || !approval || pending) return;
    answering.current = true;
    setPending(true);
    setError(null);
    try {
      const reply = await call(
        "POST",
        `${PATH}/${encodeURIComponent(session.id)}/approval`,
        { approvalId: approval.id, approve },
      );
      if (!reply.ok) setError({ approvalId: approval.id, text: reply.error });
      await refresh();
    } catch {
      setError({ approvalId: approval.id, text: "La réponse n’est pas partie. Réessayez." });
    } finally {
      setPending(false);
    }
  };
  return (
    <>
      {/* Always mounted, so a new request is read out without moving the focus. */}
      <p className="ez-bss-sr" role="status">
        {/* A new node per request: two requests with the same words are both read out. */}
        {approval && (
          <span key={approval.id}>Un Bot attend votre accord : {approval.detail}</span>
        )}
      </p>
      {session && (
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
            {shownError && (
              <p className="ez-bss-card-error" role="alert">
                {shownError}
              </p>
            )}
          </div>
          {approval && (
            // New buttons for each request: a press begun on one request never answers the next.
            <Fragment key={approval.id}>
              <button
                type="button"
                className="black"
                aria-disabled={pending}
                onClick={() => void answer(true)}
              >
                Approuver
              </button>
              <button
                type="button"
                className="outline"
                aria-disabled={pending}
                onClick={() => void answer(false)}
              >
                Refuser
              </button>
            </Fragment>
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
      )}
    </>
  );
}
