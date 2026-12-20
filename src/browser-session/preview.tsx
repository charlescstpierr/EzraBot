import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { ChevronRight, Globe, MousePointer2 } from "lucide-react";
import {
  BROWSER_SESSIONS_PATH as PATH,
  BROWSER_VIEWPORT,
  type BrowserSessionReply,
  type BrowserSessionTarget,
  type BrowserSessionView,
} from "../../server/src/browser-session-protocol";
import { SessionFrame } from "./frame";
import { watchSession, type StreamFrame } from "./stream";

export type Call = (
  method: "GET" | "POST",
  path: string,
  payload?: unknown,
) => Promise<BrowserSessionReply>;

export type BrowserTask = { workId: string; title: string; botName: string };

type Preview = { sessionId: string } & (
  | { kind: "waiting" }
  | { kind: "live"; frame: StreamFrame }
  | { kind: "offline"; reason: string }
);

export function useAnswer(
  session: BrowserSessionView,
  call: Call,
  refresh: () => Promise<void>,
) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ approvalId: string; text: string } | null>(null);
  const watchButton = useRef<HTMLButtonElement>(null);
  const detailBox = useRef<HTMLParagraphElement>(null);
  const answerInFlight = useRef(false);
  const approval = session.approval;
  const approvalId = approval?.id ?? null;
  useEffect(() => {
    if (!answerInFlight.current) return;
    answerInFlight.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) watchButton.current?.focus();
  }, [approvalId]);
  useLayoutEffect(() => {
    // A scroll still running from a key press goes on after scrollTop = 0.
    // Removing the scroll area for one layout stops it.
    const box = detailBox.current;
    if (!box) return;
    box.style.overflowY = "clip";
    box.getBoundingClientRect();
    box.style.overflowY = "";
    box.scrollTop = 0;
  }, [approvalId]);
  const send = async (approve: boolean) => {
    if (!approval || pending) return;
    answerInFlight.current = true;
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
  return {
    approval,
    pending,
    error: approval && error?.approvalId === approval.id ? error.text : null,
    answer: (approve: boolean) => {
      send(approve).catch(() => {});
    },
    watchButton,
    detailBox,
  };
}

const share = (part: number, whole: number) => `${(part / whole) * 100}%`;

export function TargetMark({ target }: { target: BrowserSessionTarget }) {
  const { x, y, width, height } = target.box;
  return (
    <span
      className="ez-bss-target-mark"
      aria-hidden="true"
      style={{
        left: share(x, BROWSER_VIEWPORT.width),
        top: share(y, BROWSER_VIEWPORT.height),
        width: share(width, BROWSER_VIEWPORT.width),
        height: share(height, BROWSER_VIEWPORT.height),
      }}
    />
  );
}

export function TargetContext({ target }: { target: BrowserSessionTarget }) {
  if (!target.context) return null;
  return <p className="ez-bss-target-context">«&nbsp;{target.context}&nbsp;»</p>;
}

/** Give it the request id as `key`: new buttons for each request, so a press begun on one request never answers the next. */
export function ApprovalButtons({
  pending,
  answer,
}: {
  pending: boolean;
  answer: (approve: boolean) => void;
}) {
  return (
    <>
      <button type="button" className="black" aria-disabled={pending} onClick={() => answer(true)}>
        Approuver
      </button>
      <button type="button" className="outline" aria-disabled={pending} onClick={() => answer(false)}>
        Refuser
      </button>
    </>
  );
}

const subscribeVisibility = (change: () => void) => {
  document.addEventListener("visibilitychange", change);
  return () => document.removeEventListener("visibilitychange", change);
};

function useScreenVisible(ref: RefObject<HTMLElement | null>) {
  const [onScreen, setOnScreen] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) =>
      setOnScreen(entries.some((entry) => entry.isIntersecting)),
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref]);
  const pageShown = useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState === "visible",
    () => true,
  );
  return onScreen && pageShown;
}

function usePreview(options: {
  baseUrl: string;
  csrfToken: string;
  sessionId: string;
  watching: boolean;
  workId: string;
}): Preview {
  const { baseUrl, csrfToken, sessionId, watching, workId } = options;
  const [preview, setPreview] = useState<Preview>({ sessionId, kind: "waiting" });
  useEffect(() => {
    if (!watching) return;
    const controller = new AbortController();
    const { signal } = controller;
    let retry: number | undefined;
    const connect = async () => {
      setPreview({ sessionId, kind: "waiting" });
      try {
        const refused = await watchSession({ baseUrl, csrfToken, sessionId, signal }, ({ event, data }) => {
          if (signal.aborted) return;
          if (event === "frame") {
            setPreview({ sessionId, kind: "live", frame: data });
          } else if (data.mode === "closed" || data.origin?.workId !== workId || data.error) {
            setPreview({ sessionId, kind: "offline", reason: data.error ?? "La session est terminée." });
            controller.abort();
          }
        });
        if (signal.aborted) return;
        setPreview({ sessionId, kind: "offline", reason: refused ?? "La session ne diffuse plus d’image." });
      } catch {
        if (signal.aborted) return;
        setPreview({ sessionId, kind: "offline", reason: "Le flux de la session s’est interrompu." });
      }
      retry = window.setTimeout(connect, 5000);
    };
    void connect();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
    };
  }, [baseUrl, csrfToken, sessionId, watching, workId]);
  return watching && preview.sessionId === sessionId ? preview : { sessionId, kind: "waiting" };
}

function activity(session: BrowserSessionView) {
  if (session.approval) return "Attend votre accord pour continuer";
  if (session.mode === "pausing_agent") return "Le Bot se met en pause pour vous laisser la main";
  if (session.mode === "control") return "Une personne a la main sur la page";
  if (session.mode === "paused") return "Session en veille";
  try {
    const { host, pathname } = new URL(session.url);
    return `Sur ${host}${pathname === "/" ? "" : pathname}`;
  } catch {
    return `Sur ${session.url}`;
  }
}

function stateWord(preview: Preview, session: BrowserSessionView, watching: boolean) {
  if (session.mode === "paused") return "En veille";
  if (preview.kind === "offline") return "Hors ligne";
  return preview.kind === "live" && watching ? "En direct" : "Connexion…";
}

function Screen({ preview, session }: { preview: Preview; session: BrowserSessionView }) {
  if (preview.kind === "live")
    return (
      <span className="ez-bss-preview-frame">
        <SessionFrame frame={preview.frame} sessionId={session.id} />
        {session.approval && <TargetMark target={session.approval.target} />}
      </span>
    );
  let text = "En attente de la première image…";
  if (session.mode === "paused") text = "La session est en veille.";
  else if (preview.kind === "offline") text = preview.reason;
  return <p className="ez-bss-preview-empty">{text}</p>;
}

function PreviewHead({
  task,
  state,
  live,
  zoomed,
  toggle,
}: {
  task: BrowserTask;
  state: string;
  live: boolean;
  zoomed: boolean;
  toggle: () => void;
}) {
  return (
    <header className="ez-bss-preview-head">
      <span className="ez-bss-preview-icon" aria-hidden="true">
        <Globe size={28} strokeWidth={1.6} />
        <i className={live ? "live" : undefined} />
      </span>
      <span className="ez-bss-preview-title">
        <strong>{task.title}</strong>
        <small>
          Navigateur de {task.botName} · {state}
        </small>
      </span>
      <button
        type="button"
        className="ez-bss-preview-toggle"
        aria-pressed={zoomed}
        aria-label={zoomed ? "Réduire l’aperçu" : "Agrandir l’aperçu"}
        onClick={toggle}
      >
        <ChevronRight size={20} aria-hidden="true" />
      </button>
    </header>
  );
}

/** Shown away from its thread (onDecide), a step waiting for approval is decided in the thread: one place, one state. */
function ApprovalAction({
  pending,
  answer,
  onDecide,
}: {
  pending: boolean;
  answer: (approve: boolean) => void;
  onDecide?: () => void;
}) {
  if (!onDecide) return <ApprovalButtons pending={pending} answer={answer} />;
  return (
    <button type="button" className="black" onClick={onDecide}>
      Décider dans le fil
    </button>
  );
}

export function SessionPreview({
  session,
  task,
  call,
  refresh,
  baseUrl,
  csrfToken,
  onOpen,
  onDecide,
}: {
  session: BrowserSessionView;
  task: BrowserTask;
  call: Call;
  refresh: () => Promise<void>;
  baseUrl: string;
  csrfToken: string;
  onOpen: (sessionId: string) => void;
  onDecide?: () => void;
}) {
  const view = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const zoomed = focus !== null;
  const watching = useScreenVisible(view) && session.mode !== "paused";
  const preview = usePreview({ baseUrl, csrfToken, sessionId: session.id, workId: task.workId, watching });
  const { approval, pending, error, answer, watchButton, detailBox } = useAnswer(session, call, refresh);
  useLayoutEffect(() => {
    const box = view.current;
    if (focus !== null && box) box.scrollLeft = box.scrollWidth * focus - box.clientWidth / 2;
  }, [focus]);
  const toggle = () => setFocus(zoomed ? null : 0.5);
  return (
    <div className="ez-bss-preview-row">
      <article
        className={`ez-bss-preview${zoomed ? " zoomed" : ""}${approval ? " waiting" : ""}`}
        aria-label={`Navigateur de ${task.botName} : ${task.title}`}
      >
        <PreviewHead
          task={task}
          state={stateWord(preview, session, watching)}
          live={preview.kind === "live" && watching}
          zoomed={zoomed}
          toggle={toggle}
        />
        <div
          ref={view}
          className="ez-bss-preview-view"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            setFocus(zoomed ? null : (event.clientX - rect.left) / rect.width);
          }}
        >
          <Screen preview={preview} session={session} />
        </div>
        {approval && (
          <div className="ez-bss-preview-approval" role="group" aria-label="Action du Bot à approuver">
            <p ref={detailBox} className="ez-bss-card-detail" role="region" aria-label="Détail de la demande" tabIndex={0}>
              {approval.detail}
            </p>
            <TargetContext target={approval.target} />
            {error && (
              <p className="ez-bss-card-error" role="alert">
                {error}
              </p>
            )}
          </div>
        )}
        <footer className="ez-bss-preview-actions">
          {approval && <ApprovalAction key={approval.id} pending={pending} answer={answer} onDecide={onDecide} />}
          <button ref={watchButton} type="button" className="outline" onClick={() => onOpen(session.id)}>
            Regarder
          </button>
        </footer>
      </article>
      <p className="ez-bss-preview-activity">
        <MousePointer2 size={16} aria-hidden="true" />
        <span>{activity(session)}</span>
      </p>
    </div>
  );
}
