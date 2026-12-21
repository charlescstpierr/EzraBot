import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import {
  Globe,
  Hand,
  Lock,
  Moon,
  MousePointer2,
  Power,
  Sun,
} from "lucide-react";
import {
  BROWSER_KEYS,
  BROWSER_SESSIONS_PATH as PATH,
  BROWSER_VIEWPORT,
  type BrowserSessionLease,
  type BrowserSessionMode,
  type BrowserSessionReply,
  type BrowserSessionStreamState,
  type BrowserSessionView,
} from "../../server/src/browser-session-protocol";
import { LIST_REFRESH_MS } from ".";
import { TargetContext, TargetMark } from "./preview";
import { GestureReceipt } from "./receipt";
import { SessionFrame } from "./frame";
import { watchSession, type StreamFrame } from "./stream";
import "../ui/item.css";

const BUSY_RETRIES = 3;
const BUSY_RETRY_MS = 200;
export const MODE_LABELS: Record<BrowserSessionMode, string> = {
  observing: "Observation",
  pausing_agent: "Pause du Bot…",
  control: "Contrôle humain",
  paused: "En veille",
  closed: "Fermée",
};
export const OBSERVE_ONLY_NOTICE =
  "Mode observation uniquement : clavier, souris et presse-papiers verrouillés";
export const CONTROL_NOTICE =
  "Contrôle humain : le Bot attend. Vos clics et touches vont à la page isolée. Presse-papiers fermé.";

export type BrowserSessionPanelProps = {
  csrfToken: string;
  baseUrl?: string;
  /** The sessions to list. Without it, the panel reads the list itself every few seconds. */
  sessions?: BrowserSessionView[];
  onError?: (message: string) => void;
  /** The session to show at once, such as the one a conversation card leads to. */
  watch?: string;
};

type Held = { sessionId: string; lease: BrowserSessionLease };
type PageInput =
  | { kind: "mouse"; x: number; y: number; type: "click" }
  | { kind: "keyboard"; key: string; type: "press" }
  | { kind: "text"; text: string };

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const viewers = (count: number) => `${count} spectateur${count > 1 ? "s" : ""}`;

function host(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Maps a click on the `object-fit: contain` image to page pixels, or null when it lands in the letterbox. */
function pagePoint(event: MouseEvent<HTMLElement>) {
  const box = event.currentTarget.getBoundingClientRect();
  const { width, height } = BROWSER_VIEWPORT;
  const scale = Math.min(box.width / width, box.height / height);
  const left = box.left + (box.width - width * scale) / 2;
  const top = box.top + (box.height - height * scale) / 2;
  const x = Math.floor((event.clientX - left) / scale);
  const y = Math.floor((event.clientY - top) / scale);
  return x >= 0 && x < width && y >= 0 && y < height ? { x, y } : null;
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
  const [frame, setFrame] = useState<StreamFrame | null>(null);
  const [painted, setPainted] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [held, setHeld] = useState<Held | null>(null);
  const [address, setAddress] = useState("");
  const stream = useRef<AbortController | null>(null);
  /** The session whose stream is open. Only its state goes into `live`, so a late or foreign reply cannot hide a request. */
  const streamed = useRef<string | null>(null);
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
  const selfListed = !sessions;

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
    if (!selfListed) return;
    try {
      const reply = await call("GET", PATH);
      if (reply.ok) setFetched(reply.sessions ?? []);
      else report(reply.error);
    } catch {
      report("La liste des sessions est indisponible.");
    }
  }, [call, report, selfListed]);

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
    streamed.current = selectedId;
    void (async () => {
      try {
        const refused = await watchSession(
          {
            baseUrl,
            csrfToken,
            sessionId: selectedId,
            controllerId,
            signal: controller.signal,
          },
          ({ event, data }) => {
            if (controller.signal.aborted) return;
            if (event === "frame") return setFrame(data);
            setLive(data);
            if (data.error) report(data.error);
          },
        );
        if (refused) report(refused);
        setWatching(false);
        void refresh();
      } catch {
        if (!controller.signal.aborted) {
          report("Le flux de la session s’est interrompu.");
          setWatching(false);
          void refresh();
        }
      }
    })();
    return () => {
      controller.abort();
      if (stream.current === controller) stream.current = null;
      streamed.current = null;
      setLive(null);
    };
  }, [baseUrl, controllerId, csrfToken, refresh, report, selectedId, watching]);

  const keep = (session?: BrowserSessionStreamState) => {
    if (session && session.id === streamed.current) setLive(session);
  };

  const rewatch = () => {
    setFrame(null);
    setPainted(null);
    setWatching(true);
  };

  const select = (id: string) => {
    if (id === selectedId) return;
    letGo();
    stream.current?.abort();
    setError(null);
    setSelectedId(id);
    rewatch();
  };

  const look = (id: string) => (id === selectedId ? rewatch() : select(id));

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
      if (!reply.ok) report(reply.error);
    });

  const unlock = (id: string, receiptId: string) =>
    run(async () => {
      const reply = await call(
        "POST",
        `${PATH}/${encodeURIComponent(id)}/unlock`,
        { receiptId },
      );
      if (!reply.ok) return report(reply.error);
      keep(reply.session);
    });

  const wake = (id: string) =>
    run(async () => {
      const reply = await call(
        "POST",
        `${PATH}/${encodeURIComponent(id)}/resume`,
      );
      if (!reply.ok) return report(reply.error);
      rewatch();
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
        if (reply.ok) return;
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
      setFrame(null);
      setPainted(null);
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
      keep(reply.session);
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
      keep(reply.session);
    });

  const listed = list.find((session) => session.id === selectedId);
  const shown =
    live && live.id === selectedId ? { ...listed, ...live } : listed;
  const mode = shown?.mode;
  const generation = shown?.generation ?? 0;
  const lease = held && held.sessionId === selectedId ? held.lease : null;
  const seen = watching && !!selectedId && painted === selectedId;
  const asked = seen ? (shown?.approval ?? null) : null;
  const watchedHint = seen
    ? "Approuvez sous l’image de la page."
    : "En attente de l’image de la page…";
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

  const onScreenClick = (event: MouseEvent<HTMLElement>) => {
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

  const waiting = list.flatMap((listedSession) => {
    const session =
      live && live.id === listedSession.id
        ? { ...listedSession, ...live }
        : listedSession;
    return session.approval ? [{ session, approval: session.approval }] : [];
  });

  return (
    <section className="content-page ez-bss" aria-label="Navigateur des Bots">
      <h1>Navigateur des Bots</h1>
      <p className="ez-bss-lead">
        Un navigateur isolé du reste du PC. Chaque clic ou texte d’un Bot attend
        votre accord.
      </p>
      {waiting.map(({ session, approval }) => {
        const watched = watching && session.id === selectedId;
        return (
          <div
            key={approval.id}
            className="ez-bss-approval"
            role="group"
            aria-label="Action du Bot à approuver"
          >
            <div className="ez-tint ez-tint-warn">
              <b>{host(session.url)}</b>
              <p>
                <span className="ez-bss-sr">Le Bot demande : </span>
                {approval.detail}
              </p>
              <TargetContext target={approval.target} />
              <small>
                {watched ? watchedHint : "Regardez la page avant d’approuver."}
              </small>
            </div>
            <div className="ez-buttons">
              <button
                type="button"
                className="outline"
                disabled={pending}
                onClick={() => void answer(session.id, approval.id, false)}
              >
                Refuser
              </button>
              <button
                type="button"
                className="outline"
                disabled={watched}
                onClick={() => look(session.id)}
              >
                Regarder la page
              </button>
            </div>
          </div>
        );
      })}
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
                  className="ez-item"
                  aria-pressed={session.id === selectedId}
                  onClick={() => select(session.id)}
                >
                  <Globe size={18} aria-hidden="true" />
                  <span className="ez-item-text">
                    <strong>{session.id}</strong>
                    <small>
                      <span className="ez-bss-url">{session.url}</span> ·{" "}
                      {viewers(session.viewerCount)}
                      {session.receipt?.locked && " · geste à vérifier"}
                    </small>
                  </span>
                  <span className={`ez-bss-badge ${session.mode}`}>
                    {MODE_LABELS[session.mode]}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {selectedId && (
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
                <SessionFrame
                  frame={frame}
                  sessionId={selectedId}
                  onReadyChange={(ready) => setPainted(ready ? selectedId : null)}
                  onClick={controlling && seen ? onScreenClick : undefined}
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
              {frame && asked && <TargetMark target={asked.target} />}
            </figure>
            {asked && shown && (
              <div
                key={asked.id}
                className="ez-bss-approval"
                role="group"
                aria-label="Approuver l’action du Bot"
              >
                <div className="ez-tint ez-tint-warn">
                  <b>{host(shown.url ?? "")}</b>
                  <p>
                    <span className="ez-bss-sr">Le Bot demande : </span>
                    {asked.detail}
                  </p>
                  <TargetContext target={asked.target} />
                  <small>Vous voyez la page ci-dessus.</small>
                </div>
                <div className="ez-buttons">
                  <button
                    type="button"
                    className="black"
                    disabled={pending}
                    onClick={() => void answer(shown.id, asked.id, true)}
                  >
                    Approuver
                  </button>
                </div>
              </div>
            )}
            {shown && selectedId && (
              <div className="ez-bss-status">
                <span className={`ez-bss-badge ${shown.mode}`}>
                  {MODE_LABELS[shown.mode]}
                </span>
                <span>{viewers(shown.viewerCount ?? 0)}</span>
                <span className="ez-bss-url">{shown.url}</span>
              </div>
            )}
            {shown?.receipt && selectedId && (
              <GestureReceipt
                receipt={shown.receipt}
                pending={pending}
                onUnlock={(receiptId) => void unlock(selectedId, receiptId)}
              />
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
                  (watching && mode !== "paused")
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
          </div>
        )}
      </div>
      {error && (
        <p className="ez-bss-error" role="alert">
          {error}
        </p>
      )}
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
    </section>
  );
}
