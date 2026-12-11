import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import {
  Check,
  Globe,
  Hand,
  Lock,
  Moon,
  MousePointer2,
  Power,
  Sun,
  X,
} from "lucide-react";
import {
  BROWSER_KEYS,
  BROWSER_SESSIONS_PATH as PATH,
  BROWSER_VIEWPORT,
  type BrowserSessionFrameEvent,
  type BrowserSessionLease,
  type BrowserSessionMode,
  type BrowserSessionReply,
  type BrowserSessionStreamState,
  type BrowserSessionView,
} from "../../server/src/browser-session-protocol";
import "./style.css";

const LIST_REFRESH_MS = 5_000;
const BUSY_RETRIES = 3;
const BUSY_RETRY_MS = 200;
const MODE_LABELS: Record<BrowserSessionMode, string> = {
  observing: "Observation",
  pausing_agent: "Pause du Bot…",
  control: "Contrôle humain",
  paused: "En veille",
  closed: "Fermée",
};
export const OBSERVE_ONLY_NOTICE =
  "Mode observation uniquement : clavier, souris et presse-papiers verrouillés côté serveur";
export const CONTROL_NOTICE =
  "Contrôle humain : le Bot attend. Vos clics et vos touches vont à la page isolée. Le presse-papiers reste fermé.";

export type BrowserSessionPanelProps = {
  csrfToken: string;
  baseUrl?: string;
  /** The sessions to list. Without it, the panel reads the list itself every few seconds. */
  sessions?: BrowserSessionView[];
  onError?: (message: string) => void;
  /** The session to show at once, such as the one a conversation card leads to. */
  watch?: string;
};

type Shown = { src: string; seq: number; width: number; height: number };
type Held = { sessionId: string; lease: BrowserSessionLease };
type PageInput =
  | { kind: "mouse"; x: number; y: number; type: "click" }
  | { kind: "keyboard"; key: string; type: "press" }
  | { kind: "text"; text: string };

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const viewers = (count: number) => `${count} spectateur${count > 1 ? "s" : ""}`;

/** Maps a click on the `object-fit: contain` image to page pixels, or null when it lands in the letterbox. */
function pagePoint(event: MouseEvent<HTMLImageElement>) {
  const box = event.currentTarget.getBoundingClientRect();
  const { width, height } = BROWSER_VIEWPORT;
  const scale = Math.min(box.width / width, box.height / height);
  const left = box.left + (box.width - width * scale) / 2;
  const top = box.top + (box.height - height * scale) / 2;
  const x = Math.floor((event.clientX - left) / scale);
  const y = Math.floor((event.clientY - top) / scale);
  return x >= 0 && x < width && y >= 0 && y < height ? { x, y } : null;
}

async function readEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: string, data: unknown) => void,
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
      if (event && data) onEvent(event, JSON.parse(data));
    }
  }
}

export function BrowserSessionPanel({
  csrfToken,
  baseUrl = "",
  sessions,
  onError,
  watch,
}: BrowserSessionPanelProps) {
  const [fetched, setFetched] = useState<BrowserSessionView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(watch ?? null);
  const [watching, setWatching] = useState(Boolean(watch));
  const [live, setLive] = useState<BrowserSessionStreamState | null>(null);
  const [frame, setFrame] = useState<Shown | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [held, setHeld] = useState<Held | null>(null);
  const [address, setAddress] = useState("");
  const stream = useRef<AbortController | null>(null);
  const errorSink = useRef(onError);
  // Made once per mount: `useRef(crypto.randomUUID())` would draw a new id on every render and throw it away.
  const controllerIdRef = useRef<string | null>(null);
  controllerIdRef.current ??= crypto.randomUUID();
  const controllerId = controllerIdRef.current;
  /** The live lease. Written with the state but at once, so a queued input or a late reply reads the truth. */
  const heldRef = useRef<Held | null>(null);
  /** Moves on each session switch and on unmount, so a takeover reply that comes back late knows it lost its viewer. */
  const viewToken = useRef(0);
  const inputs = useRef<Promise<void>>(Promise.resolve());
  const list = sessions ?? fetched;

  const hold = useCallback((next: Held | null) => {
    heldRef.current = next;
    setHeld(next);
  }, []);

  useEffect(() => {
    errorSink.current = onError;
  }, [onError]);

  const report = useCallback((message: string) => {
    setError(message);
    errorSink.current?.(message);
  }, []);

  const call = useCallback(
    async (
      method: "GET" | "POST" | "DELETE",
      path: string,
      payload?: unknown,
    ) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          "x-mino-csrf": csrfToken,
          ...(payload === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        credentials: "same-origin",
        keepalive: payload !== undefined,
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
      return (await res.json()) as BrowserSessionReply;
    },
    [baseUrl, csrfToken],
  );

  const releaseLease = useCallback(
    (sessionId: string, leaseId: string) =>
      void call("POST", `${PATH}/${encodeURIComponent(sessionId)}/release`, {
        leaseId,
      }).catch(() => {}),
    [call],
  );

  /** Gives the lease back without waiting. The server also ends it when this panel's stream closes. */
  const letGo = useCallback(() => {
    viewToken.current += 1;
    const current = heldRef.current;
    if (!current) return;
    hold(null);
    releaseLease(current.sessionId, current.lease.leaseId);
  }, [hold, releaseLease]);

  useEffect(() => letGo, [letGo]);

  const refresh = useCallback(async () => {
    if (sessions) return;
    try {
      const reply = await call("GET", PATH);
      if (reply.ok) setFetched(reply.sessions ?? []);
      else report(reply.error);
    } catch {
      report("La liste des sessions est indisponible.");
    }
  }, [call, report, sessions]);

  useEffect(() => {
    if (sessions) return;
    void refresh();
    const timer = setInterval(() => void refresh(), LIST_REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh, sessions]);

  useEffect(() => {
    if (!selectedId || !watching) return;
    const controller = new AbortController();
    stream.current = controller;
    setLive(null);
    void (async () => {
      try {
        const res = await fetch(
          `${baseUrl}${PATH}/${encodeURIComponent(selectedId)}/stream?controllerId=${controllerId}`,
          {
            headers: { "x-mino-csrf": csrfToken },
            credentials: "same-origin",
            signal: controller.signal,
          },
        );
        if (!res.ok || !res.body) {
          const reply = (await res.json()) as BrowserSessionReply;
          report(reply.ok ? "Le flux est indisponible." : reply.error);
          setWatching(false);
          return;
        }
        await readEvents(res.body, (event, data) => {
          if (event === "session") {
            const next = data as BrowserSessionStreamState;
            setLive(next);
            if (next.error) report(next.error);
          } else if (event === "frame") {
            const next = data as BrowserSessionFrameEvent;
            setFrame({
              src: `data:image/png;base64,${next.png}`,
              seq: next.frameSeq,
              width: next.width,
              height: next.height,
            });
          }
        });
        setWatching(false);
      } catch {
        if (!controller.signal.aborted) {
          report("Le flux de la session s’est interrompu.");
          setWatching(false);
        }
      }
    })();
    return () => {
      controller.abort();
      if (stream.current === controller) stream.current = null;
    };
  }, [baseUrl, controllerId, csrfToken, report, selectedId, watching]);

  const select = (id: string) => {
    if (id === selectedId) return;
    letGo();
    stream.current?.abort();
    setFrame(null);
    setLive(null);
    setError(null);
    setSelectedId(id);
    setWatching(true);
  };

  const run = async (step: () => Promise<void>) => {
    setPending(true);
    setError(null);
    try {
      await step();
    } catch {
      report("Le serveur ne répond pas.");
    } finally {
      setPending(false);
      void refresh();
    }
  };

  const openSession = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const url = address.trim();
    if (!url) return;
    void run(async () => {
      const reply = await call("POST", PATH, { url });
      if (!reply.ok) return report(reply.error);
      setAddress("");
      if (reply.session) {
        const opened = reply.session;
        setFetched((current) => [
          ...current.filter((session) => session.id !== opened.id),
          opened,
        ]);
        select(opened.id);
      }
    });
  };

  const answer = (id: string, approvalId: string, approve: boolean) =>
    run(async () => {
      const reply = await call(
        "POST",
        `${PATH}/${encodeURIComponent(id)}/approval`,
        { approvalId, approve },
      );
      if (!reply.ok) return report(reply.error);
      if (reply.session) setLive(reply.session);
    });

  const wake = (id: string) =>
    run(async () => {
      const reply = await call(
        "POST",
        `${PATH}/${encodeURIComponent(id)}/resume`,
      );
      if (!reply.ok) return report(reply.error);
      setWatching(true);
    });

  const sleep = (id: string) =>
    run(async () => {
      stream.current?.abort();
      setWatching(false);
      for (let attempt = 1; ; attempt += 1) {
        const reply = await call(
          "POST",
          `${PATH}/${encodeURIComponent(id)}/suspend`,
        );
        if (reply.ok) {
          if (reply.session) setLive(reply.session);
          return;
        }
        if (reply.code !== "busy" || attempt >= BUSY_RETRIES)
          return report(reply.error);
        await wait(BUSY_RETRY_MS);
      }
    });

  const close = (id: string) =>
    run(async () => {
      stream.current?.abort();
      setWatching(false);
      const reply = await call("DELETE", `${PATH}/${encodeURIComponent(id)}`);
      if (!reply.ok) return report(reply.error);
      setSelectedId(null);
      setLive(null);
      setFrame(null);
    });

  const takeOver = (id: string) =>
    run(async () => {
      const token = viewToken.current;
      const reply = await call(
        "POST",
        `${PATH}/${encodeURIComponent(id)}/takeover`,
        { controllerId },
      );
      if (token !== viewToken.current) {
        if (reply.ok && reply.lease) releaseLease(id, reply.lease.leaseId);
        return;
      }
      if (!reply.ok) return report(reply.error);
      if (reply.lease) hold({ sessionId: id, lease: reply.lease });
      if (reply.session) setLive(reply.session);
    });

  const giveBack = (id: string, lease: BrowserSessionLease) =>
    run(async () => {
      hold(null);
      const reply = await call(
        "POST",
        `${PATH}/${encodeURIComponent(id)}/release`,
        { leaseId: lease.leaseId },
      );
      if (!reply.ok) return report(reply.error);
      if (reply.session) setLive(reply.session);
    });

  const listed = list.find((session) => session.id === selectedId);
  const shown =
    live && live.id === selectedId ? { ...listed, ...live } : listed;
  const mode = shown?.mode;
  const approval = shown?.approval ?? null;
  const generation = shown?.generation ?? 0;
  const lease = held && held.sessionId === selectedId ? held.lease : null;
  const controlling =
    !!lease && mode === "control" && generation === lease.generation;

  useEffect(() => {
    if (!held) return;
    if (
      held.sessionId !== selectedId ||
      mode === "closed" ||
      generation > held.lease.generation
    )
      hold(null);
  }, [generation, held, hold, mode, selectedId]);

  const send = (input: PageInput) => {
    if (!selectedId || !lease) return;
    const id = selectedId;
    const holds = () =>
      heldRef.current?.sessionId === id &&
      heldRef.current.lease.leaseId === lease.leaseId;
    inputs.current = inputs.current.then(async () => {
      if (!holds()) return;
      try {
        const reply = await call(
          "POST",
          `${PATH}/${encodeURIComponent(id)}/input`,
          {
            ...input,
            leaseId: lease.leaseId,
            generation: lease.generation,
          },
        );
        if (reply.ok) return;
        if (!holds()) return;
        if (reply.code === "stale_lease" || reply.code === "observe_only")
          hold(null);
        report(reply.error);
      } catch {
        report("Le serveur ne répond pas.");
      }
    });
  };

  const onScreenClick = (event: MouseEvent<HTMLImageElement>) => {
    const point = pagePoint(event);
    if (point) send({ kind: "mouse", type: "click", ...point });
  };

  const onScreenKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key.length === 1) send({ kind: "text", text: event.key });
    else if (Object.hasOwn(BROWSER_KEYS, event.key))
      send({ kind: "keyboard", key: event.key, type: "press" });
    else return;
    event.preventDefault();
  };

  return (
    <section className="content-page ez-bss" aria-label="Navigateur des Bots">
      <h2>Navigateur des Bots</h2>
      <p className="ez-bss-lead">
        Vos Bots visitent des sites dans ce navigateur, séparé du reste de votre
        ordinateur. Vous les regardez faire. Chaque clic ou texte d’un Bot
        attend votre accord.
      </p>
      <form
        className="ez-bss-open"
        aria-label="Ouvrir une session"
        onSubmit={openSession}
      >
        <label>
          <Globe size={14} aria-hidden="true" />
          <input
            type="url"
            inputMode="url"
            required
            maxLength={2048}
            placeholder="https://exemple.org/"
            aria-label="Adresse publique à ouvrir"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
          />
        </label>
        <button
          type="submit"
          className="black"
          disabled={pending || !address.trim()}
        >
          Ouvrir une session
        </button>
      </form>
      <div className="ez-bss-layout">
        <ul className="ez-bss-list" aria-label="Sessions actives">
          {list.length === 0 && (
            <li className="ez-bss-empty">Aucune session ouverte.</li>
          )}
          {list.map((listedSession) => {
            const session =
              live && live.id === listedSession.id
                ? { ...listedSession, ...live }
                : listedSession;
            return (
              <li key={session.id}>
                <button
                  type="button"
                  className={session.id === selectedId ? "selected" : undefined}
                  aria-pressed={session.id === selectedId}
                  onClick={() => select(session.id)}
                >
                  <span className="ez-bss-row">
                    <strong>{session.id}</strong>
                    <span className={`ez-bss-badge ${session.mode}`}>
                      {MODE_LABELS[session.mode]}
                    </span>
                  </span>
                  <span className="ez-bss-url">{session.url}</span>
                  <span className="ez-bss-meta">
                    Génération {session.generation} ·{" "}
                    {viewers(session.viewerCount)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        <div className="ez-bss-stage">
          <p
            className={`ez-bss-lock${controlling ? " control" : ""}`}
            role="note"
          >
            {controlling ? (
              <MousePointer2 size={14} aria-hidden="true" />
            ) : (
              <Lock size={14} aria-hidden="true" />
            )}
            {controlling ? CONTROL_NOTICE : OBSERVE_ONLY_NOTICE}
          </p>
          <figure
            className={`ez-bss-screen${controlling ? " control" : ""}`}
            tabIndex={controlling ? 0 : undefined}
            onKeyDown={controlling ? onScreenKey : undefined}
            aria-label={
              controlling ? "Page isolée sous votre contrôle" : undefined
            }
          >
            {frame && selectedId ? (
              <img
                src={frame.src}
                width={frame.width}
                height={frame.height}
                alt={`Écran de la session ${selectedId}, trame ${frame.seq}`}
                draggable={false}
                onClick={controlling ? onScreenClick : undefined}
              />
            ) : (
              <figcaption>
                {selectedId
                  ? mode === "paused"
                    ? "La session est en veille."
                    : "En attente de la première image…"
                  : "Choisissez une session pour la regarder."}
              </figcaption>
            )}
          </figure>
          {approval && selectedId && (
            <div
              className="ez-bss-approval"
              role="group"
              aria-label="Action du Bot à approuver"
            >
              <p>
                <strong>Le Bot demande :</strong> {approval.detail}
              </p>
              <div className="ez-bss-approval-actions">
                <button
                  type="button"
                  className="black"
                  disabled={pending}
                  onClick={() => void answer(selectedId, approval.id, true)}
                >
                  <Check size={14} aria-hidden="true" />
                  Approuver
                </button>
                <button
                  type="button"
                  className="outline"
                  disabled={pending}
                  onClick={() => void answer(selectedId, approval.id, false)}
                >
                  <X size={14} aria-hidden="true" />
                  Refuser
                </button>
              </div>
            </div>
          )}
          {shown && selectedId && (
            <div className="ez-bss-status">
              <span className={`ez-bss-badge ${shown.mode}`}>
                {MODE_LABELS[shown.mode]}
              </span>
              <span>Génération {shown.generation ?? "–"}</span>
              <span>{viewers(shown.viewerCount ?? 0)}</span>
              <span className="ez-bss-url">{shown.url}</span>
            </div>
          )}
          <div className="ez-bss-actions">
            {lease ? (
              <button
                type="button"
                className="outline"
                disabled={!selectedId || pending}
                onClick={() => selectedId && void giveBack(selectedId, lease)}
              >
                <Hand size={14} aria-hidden="true" />
                Rendre la main
              </button>
            ) : (
              <button
                type="button"
                className="black"
                disabled={
                  !selectedId || pending || !watching || mode !== "observing"
                }
                onClick={() => selectedId && void takeOver(selectedId)}
              >
                <Hand size={14} aria-hidden="true" />
                Prendre la main
              </button>
            )}
            <button
              type="button"
              className="outline"
              disabled={
                !selectedId ||
                pending ||
                mode === "closed" ||
                (watching && mode === "observing")
              }
              onClick={() => selectedId && void wake(selectedId)}
            >
              <Sun size={14} aria-hidden="true" />
              Réveiller
            </button>
            <button
              type="button"
              className="outline"
              disabled={!selectedId || pending || mode !== "observing"}
              onClick={() => selectedId && void sleep(selectedId)}
            >
              <Moon size={14} aria-hidden="true" />
              Mettre en veille
            </button>
            <button
              type="button"
              className="outline danger"
              disabled={!selectedId || pending || mode === "closed"}
              onClick={() => selectedId && void close(selectedId)}
            >
              <Power size={14} aria-hidden="true" />
              Fermer
            </button>
          </div>
          {error && (
            <p className="ez-bss-error" role="alert">
              {error}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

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
