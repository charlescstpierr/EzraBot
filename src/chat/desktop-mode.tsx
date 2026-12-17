import { useEffect, useRef, useState } from "react";
import { AppWindow } from "lucide-react";

/** What the page keeps of a desktop mode session. It only quotes `ref` in its messages. */
type Session = { ref: string; generation: number; botName: string };
type Bridge = {
  enter(botId: string, threadId: string): Promise<unknown>;
  leave(): Promise<unknown>;
  onEnded(listener: (ended: unknown) => void): () => void;
};

/** Present only in the window of the desktop app (desktop/src/preload.ts). */
function bridge(): Bridge | null {
  const api = (window as { ezrabotDesktop?: { mode?: Bridge } }).ezrabotDesktop;
  return api?.mode ?? null;
}

const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;

/** The session the desktop app opened, only if it is for this exact space, Bot and thread. */
function sessionOf(
  outcome: unknown,
  place: { spaceId: string; botId: string; threadId: string },
): Session | null {
  const s =
    record(outcome) && outcome.ok === true && record(outcome.session)
      ? outcome.session
      : null;
  if (
    !s ||
    typeof s.ref !== "string" ||
    typeof s.generation !== "number" ||
    typeof s.botName !== "string" ||
    s.spaceId !== place.spaceId ||
    s.botId !== place.botId ||
    s.threadId !== place.threadId
  )
    return null;
  return { ref: s.ref, generation: s.generation, botName: s.botName };
}

const ENDED: Record<string, string> = {
  expired: "Mode bureau fermé après 30 minutes sans message.",
  conversation: "Mode bureau fermé : ce fil a été archivé ou son Bot retiré.",
  engine: "Mode bureau fermé : le moteur du Bot a changé.",
  link: "Mode bureau fermé : la liaison avec l’application a été coupée.",
};

export type DesktopMode = {
  available: boolean;
  /** The reference to quote in each message while the mode is on. */
  ref: string | null;
  botName: string;
  opening: boolean;
  notice: string;
  toggle: () => void;
  leave: () => void;
};

/**
 * The desktop mode of one conversation: the same Bot and the same thread, as a conversation only. It ends when the
 * person leaves, when this thread closes in the page, or when the desktop app or the server ends it.
 */
export function useDesktopMode(
  spaceId: string,
  botId: string,
  threadId: string,
): DesktopMode {
  const api = bridge();
  const [session, setLive] = useState<Session | null>(null);
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState("");
  /** The session the desktop app may end, read by its listener and by the cleanup. */
  const live = useRef<Session | null>(null);
  const setSession = (next: Session | null) => {
    live.current = next;
    setLive(next);
  };

  useEffect(() => {
    if (!api) return;
    const stop = api.onEnded((ended) => {
      if (!record(ended) || ended.generation !== live.current?.generation)
        return;
      live.current = null;
      setLive(null);
      setNotice(ENDED[String(ended.reason)] ?? "");
    });
    return () => {
      stop();
      if (live.current) void api.leave();
    };
  }, [api]);

  async function enter() {
    if (!api || opening) return;
    setOpening(true);
    setNotice("");
    try {
      const outcome = await api.enter(botId, threadId);
      const opened = sessionOf(outcome, { spaceId, botId, threadId });
      if (opened) return setSession(opened);
      if (record(outcome) && outcome.ok === true) void api.leave();
      setNotice(
        record(outcome) && typeof outcome.message === "string"
          ? outcome.message
          : "Le mode bureau n’a pas pu s’ouvrir. Le chat reste ouvert.",
      );
    } finally {
      setOpening(false);
    }
  }
  function leave() {
    setSession(null);
    void api?.leave();
  }
  return {
    available: api !== null,
    ref: session?.ref ?? null,
    botName: session?.botName ?? "",
    opening,
    notice,
    toggle: () => (session ? leave() : void enter()),
    leave,
  };
}

/** The header button of the conversation, beside « ··· ». Shown only in the desktop app. */
export function DesktopModeButton({ mode }: { mode: DesktopMode }) {
  if (!mode.available) return null;
  const on = mode.ref !== null;
  return (
    <button
      type="button"
      className="icon ez-desktop-mode-toggle"
      aria-pressed={on}
      aria-busy={mode.opening}
      disabled={mode.opening}
      aria-label={on ? "Quitter le mode bureau" : "Passer en mode bureau"}
      title={on ? "Quitter le mode bureau" : "Mode bureau : même Bot, même fil"}
      onClick={mode.toggle}
    >
      <AppWindow size={20} aria-hidden="true" />
    </button>
  );
}

/** Above the composer while the mode is on, and once after it ends on its own. */
export function DesktopModeStatus({ mode }: { mode: DesktopMode }) {
  if (mode.ref === null)
    return mode.notice ? (
      <p className="ez-desktop-mode ez-desktop-mode-notice" role="status">
        {mode.notice}
      </p>
    ) : null;
  return (
    <div className="ez-desktop-mode" role="status">
      <AppWindow size={16} aria-hidden="true" />
      <span>
        <strong>Mode bureau</strong> · conversation avec {mode.botName}, sans
        outil ni vue de l’écran
      </span>
      <button type="button" className="ez-thread-link" onClick={mode.leave}>
        Quitter
      </button>
    </div>
  );
}
