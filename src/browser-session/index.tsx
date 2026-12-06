import { useCallback, useEffect, useRef, useState } from "react";
import { Lock, Moon, Power, Sun } from "lucide-react";
import {
  BROWSER_SESSIONS_PATH as PATH,
  type BrowserSessionFrameEvent,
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
  paused: "En veille",
  closed: "Fermée",
};
export const OBSERVE_ONLY_NOTICE =
  "Mode observation uniquement : clavier, souris et presse-papiers verrouillés côté serveur";

export type BrowserSessionPanelProps = {
  csrfToken: string;
  baseUrl?: string;
  /** The sessions to list. Without it, the panel reads the list itself every few seconds. */
  sessions?: BrowserSessionView[];
  onError?: (message: string) => void;
};

type Shown = { src: string; seq: number; width: number; height: number };

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const viewers = (count: number) => `${count} spectateur${count > 1 ? "s" : ""}`;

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
}: BrowserSessionPanelProps) {
  const [fetched, setFetched] = useState<BrowserSessionView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [watching, setWatching] = useState(false);
  const [live, setLive] = useState<BrowserSessionStreamState | null>(null);
  const [frame, setFrame] = useState<Shown | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const stream = useRef<AbortController | null>(null);
  const errorSink = useRef(onError);
  const list = sessions ?? fetched;

  useEffect(() => {
    errorSink.current = onError;
  }, [onError]);

  const report = useCallback((message: string) => {
    setError(message);
    errorSink.current?.(message);
  }, []);

  const call = useCallback(
    async (method: "GET" | "POST" | "DELETE", path: string) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { "x-mino-csrf": csrfToken },
        credentials: "same-origin",
      });
      return (await res.json()) as BrowserSessionReply;
    },
    [baseUrl, csrfToken],
  );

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
          `${baseUrl}${PATH}/${encodeURIComponent(selectedId)}/stream`,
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
  }, [baseUrl, csrfToken, report, selectedId, watching]);

  const select = (id: string) => {
    if (id === selectedId) return;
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

  const listed = list.find((session) => session.id === selectedId);
  const shown =
    live && live.id === selectedId ? { ...listed, ...live } : listed;
  const mode = shown?.mode;

  return (
    <section className="ez-bss" aria-label="Poste isolé">
      <h2>Poste isolé</h2>
      <p className="ez-bss-lead">
        Chaque session Chromium tourne dans son propre conteneur. Vous regardez
        ce que fait l’agent.
      </p>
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
          <p className="ez-bss-lock" role="note">
            <Lock size={14} aria-hidden="true" />
            {OBSERVE_ONLY_NOTICE}
          </p>
          <figure className="ez-bss-screen">
            {frame && selectedId ? (
              <img
                src={frame.src}
                width={frame.width}
                height={frame.height}
                alt={`Écran de la session ${selectedId}, trame ${frame.seq}`}
                draggable={false}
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
