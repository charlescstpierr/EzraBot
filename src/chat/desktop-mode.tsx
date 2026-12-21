import { useEffect, useRef, useState } from "react";
import { AppWindow } from "lucide-react";

type Session = { ref: string; generation: number; botName: string };
type LeaveTarget = {
  generation?: number;
  ref?: string;
  botId?: string;
  threadId?: string;
};
type Bridge = {
  enter(botId: string, threadId: string): Promise<unknown>;
  leave(target?: LeaveTarget): Promise<unknown>;
  onEnded(listener: (ended: unknown) => void): () => void;
  report?(state: { generation: number; activity: WidgetActivity; reply: string }): void;
};

/** What the widget of the desktop app says the Bot does (docs/desktop.md#widget-du-mode-bureau). */
export type WidgetActivity = "idle" | "thinking" | "replying";
const REPLY_MAX = 600;

const MODE_SLOT_ID = "ez-desktop-mode";
const MODE_TOGGLE_EVENT = "ez-desktop-mode-toggle";

function bridge(): Bridge | null {
  const api = (window as { ezrabotDesktop?: { mode?: Bridge } }).ezrabotDesktop;
  return api?.mode ?? null;
}

const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;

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

function targetOfOutcome(outcome: unknown): LeaveTarget | null {
  if (!record(outcome) || outcome.ok !== true || !record(outcome.session))
    return null;
  const s = outcome.session;
  const target: LeaveTarget = {};
  if (typeof s.generation === "number") target.generation = s.generation;
  if (typeof s.ref === "string") target.ref = s.ref;
  return Object.keys(target).length > 0 ? target : null;
}

const ENDED: Record<string, string> = {
  expired: "Mode bureau fermé après 30 minutes sans message.",
  conversation: "Mode bureau fermé : ce fil a été archivé ou son Bot retiré.",
  engine: "Mode bureau fermé : le moteur du Bot a changé.",
  link: "Mode bureau fermé : la liaison avec l’application a été coupée.",
};

export type DesktopMode = {
  available: boolean;
  ref: string | null;
  generation: number | null;
  botName: string;
  opening: boolean;
  notice: string;
  toggle: () => void;
  leave: () => void;
};

function leaveCurrent(
  api: Bridge | null,
  current: Session | null,
  isOpening: boolean,
  botId: string,
  threadId: string,
): void {
  if (!api) return;
  if (current) {
    void api.leave({ generation: current.generation, ref: current.ref });
  } else if (isOpening) {
    void api.leave({ botId, threadId });
  }
}

function settleEnterOutcome(
  outcome: unknown,
  ctx: {
    api: Bridge;
    cancelled: boolean;
    place: { spaceId: string; botId: string; threadId: string };
    endedEarly: Map<number, string>;
    setSession: (next: Session | null) => void;
    setNotice: (next: string) => void;
  },
): void {
  if (ctx.cancelled) {
    const stale = targetOfOutcome(outcome);
    if (stale) void ctx.api.leave(stale);
    return;
  }
  const opened = sessionOf(outcome, ctx.place);
  if (opened) {
    const earlyReason = ctx.endedEarly.get(opened.generation);
    if (earlyReason !== undefined) {
      ctx.endedEarly.delete(opened.generation);
      ctx.setNotice(ENDED[earlyReason] ?? "");
    } else ctx.setSession(opened);
    return;
  }
  const mismatched = targetOfOutcome(outcome);
  if (mismatched) void ctx.api.leave(mismatched);
  ctx.setNotice(
    record(outcome) && typeof outcome.message === "string"
      ? outcome.message
      : "Le mode bureau n’a pas pu s’ouvrir. Le chat reste ouvert.",
  );
}

export function useDesktopMode(
  spaceId: string,
  botId: string,
  threadId: string,
  overlayOpen = false,
): DesktopMode {
  const api = bridge();
  const [session, setLive] = useState<Session | null>(null);
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState("");
  const live = useRef<Session | null>(null);
  const pending = useRef<{ endedEarly: Map<number, string> } | null>(null);
  const setSession = (next: Session | null) => {
    live.current = next;
    setLive(next);
  };

  useEffect(() => {
    if (!api) return;
    const stop = api.onEnded((ended) => {
      if (!record(ended) || typeof ended.generation !== "number") return;
      const reason = typeof ended.reason === "string" ? ended.reason : "";
      if (live.current?.generation === ended.generation) {
        live.current = null;
        setLive(null);
        setNotice(ENDED[reason] ?? "");
        return;
      }
      pending.current?.endedEarly.set(ended.generation, reason);
    });
    return () => {
      stop();
      const current = live.current;
      live.current = null;
      leaveCurrent(api, current, pending.current !== null, botId, threadId);
      pending.current = null;
    };
  }, [api, botId, threadId]);

  useEffect(() => {
    if (!overlayOpen || !api) return;
    const current = live.current;
    if (current) setSession(null);
    leaveCurrent(api, current, pending.current !== null, botId, threadId);
    pending.current = null;
  }, [overlayOpen, api, botId, threadId]);

  async function enter() {
    if (!api || pending.current || overlayOpen) return;
    const attempt = { endedEarly: new Map<number, string>() };
    pending.current = attempt;
    setOpening(true);
    setNotice("");
    try {
      const outcome = await api.enter(botId, threadId);
      settleEnterOutcome(outcome, {
        api,
        cancelled: pending.current !== attempt,
        place: { spaceId, botId, threadId },
        endedEarly: attempt.endedEarly,
        setSession,
        setNotice,
      });
    } finally {
      if (!pending.current || pending.current === attempt) {
        pending.current = null;
        setOpening(false);
      }
    }
  }
  function leave() {
    const current = live.current;
    setSession(null);
    leaveCurrent(api, current, false, botId, threadId);
  }
  return {
    available: api !== null, ref: session?.ref ?? null, generation: session?.generation ?? null, botName: session?.botName ?? "",
    opening, notice, toggle: () => (live.current ? leave() : void enter()), leave,
  };
}

export function DesktopModeButton({ mode }: { mode: DesktopMode }) {
  const host = useRef<HTMLSpanElement>(null);
  const toggleRef = useRef(mode.toggle);

  useEffect(() => {
    toggleRef.current = mode.toggle;
  }, [mode.toggle]);

  useEffect(() => {
    const node = host.current;
    if (!node || !mode.available) return;
    const onToggle = () => toggleRef.current();
    node.addEventListener(MODE_TOGGLE_EVENT, onToggle);
    return () => node.removeEventListener(MODE_TOGGLE_EVENT, onToggle);
  }, [mode.available]);

  if (!mode.available) return null;
  const on = mode.ref !== null;
  return (
    <span
      ref={host}
      id={MODE_SLOT_ID}
      className="ez-desktop-mode-host"
      data-active={on ? "1" : "0"}
      data-opening={mode.opening ? "1" : "0"}
    >
      <button
        type="button"
        className="icon ez-desktop-mode-toggle"
        aria-pressed={on}
        aria-busy={mode.opening}
        disabled={mode.opening}
        aria-label={on ? "Quitter le mode bureau" : "Passer en mode bureau"}
        title={
          on ? "Quitter le mode bureau" : "Mode bureau : même Bot, même fil"
        }
        onClick={mode.toggle}
      >
        <AppWindow size={20} aria-hidden="true" />
      </button>
    </span>
  );
}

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

/** The widget's word for what the thread header shows: thinking, writing, or nothing. */
function widgetActivity(live: "thinking" | "writing" | undefined | null): WidgetActivity {
  if (live === null) return "idle";
  return live === "writing" ? "replying" : "thinking";
}

/** While the mode is open, tells the desktop widget what the Bot does and its latest reply. */
export function useModeReport(
  mode: DesktopMode,
  activity: { live: "thinking" | "writing" | undefined } | null,
  latestReply: string,
) {
  const reply = latestReply.slice(0, REPLY_MAX);
  const { generation } = mode;
  const doing = widgetActivity(activity === null ? null : activity.live);
  useEffect(() => {
    if (generation !== null) bridge()?.report?.({ generation, activity: doing, reply });
  }, [generation, doing, reply]);
}
