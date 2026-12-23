import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { CalendarClock, Info, Square, Volume2, Zap } from "lucide-react";
import { LIMITS } from "../../server/src/constants";
import type { BotView, MessageView, ThreadView, WorkView } from "../../server/src/protocol";
import type { DesktopTurnTrace } from "../../server/src/desktop-trace-protocol";
import type { DraftBook } from "../../server/web/drafts";
import { profilePhotoUrl } from "../api";
import type { ReplyPartial } from "../../server/src/live-protocol";
import { stillWriting } from "../../server/web/live-replies";
import type { Port } from "../port";
import { Mascot } from "../Mascot";
import { modelLabel, ThreadHeader, type ThreadActivity } from "./header";
import { scheduleLabel } from "../routines/schedule";
import { Markdown } from "../Markdown";
import { useProposalIds } from "../memory/proposals";
import { storageRead, storageWrite } from "./pending";
import type { SendBook } from "./send-book";
import { useDictation, useSpeechPlayback } from "./voice";
import { InlineVisualMessage, StreamingVisualMessage } from "./inline-visual";
import { useTheme, type ThemeMode } from "../theme";
import { botTint } from "../theme/scheme";
import { ThreadBar } from "./threads";
import {
  DesktopModeButton,
  DesktopModeStatus,
  useDesktopMode,
  useModeReport,
} from "./desktop-mode";
import { useWidgetDrafts } from "./widget-drafts";
import { SkillDraftModal } from "./skill-draft-modal";
import { MessageFiles } from "./files";
import { DesktopTrace, useDesktopTraces } from "./desktop-trace";
import { NonTaskWorkControls, answeringInChat } from "../documents/work";
import {
  ChatComposer,
  appendDraft,
  composers,
  type AttachPage,
  draftIdOf,
  sentWorks,
  withText,
} from "./composer";
import "./style.css";

/** A saved document version the person picked in the reader, to prepare a service action from it with the next message. */
export type SourceChoice = {
  ref: { workId: string; versionId: string };
  label: ReactNode;
  /** Why nothing can be prepared with this bot now, or null. */
  blocked: string | null;
  clear(): void;
};
type Props = {
  largeText: boolean;
  port: Port;
  botId: string;
  focusMessageId?: string;
  source?: SourceChoice;
  drafts: DraftBook;
  /** Every human send of this space, frozen before it leaves and kept with its receipt. */
  book: SendBook;
  /** Replies being written, in every thread. */
  live: readonly ReplyPartial[];
  slots: {
    task(message: MessageView): ReactNode;
    mission(message: MessageView): ReactNode;
    tools(message: MessageView): ReactNode;
    /** How the Honcho recall of a bot reply ended, with its sources. */
    memory(message: MessageView): ReactNode;
  };
  /** Shown in the transcript under the newest messages, such as the Bots' browser of this conversation. */
  browser?: (thread: { botId: string; threadId: string }) => ReactNode;
  attach: AttachPage;
  overlayOpen?: boolean;
  /** Told the thread shown, at the start and after each switch, so the menu marks the same thread. */
  onThread?: (threadId: string) => void;
  /** Starts the dictation once the thread shows, for « Parler à » on the card of the Bot. */
  dictate?: boolean;
  /** Told that the dictation asked by `dictate` has started, so it starts only once. */
  onDictate?: () => void;
};
const TRIGGERS: Record<"routine" | "event" | "voice" | "checkin", string> = {
  routine: "Routine",
  event: "Événement",
  voice: "Voix",
  checkin: "Bilan",
};
const CHANNEL_THREADS = {
  room: {
    author: "Salon",
    source: "d’un salon Telegram ou Slack",
    target: "le salon",
  },
  private: {
    author: "Conversation privée",
    source: "d’une conversation privée Telegram ou Slack",
    target: "cette conversation",
  },
} as const;
const channelThreadKind = (thread: ThreadView | undefined) =>
  thread?.privateChat ? "private" : "room";
const TIME = new Intl.DateTimeFormat("fr-CA", {
  hour: "2-digit",
  minute: "2-digit",
});
/**
 * A thread mounts only its latest messages: enough to fill a tall window, few enough that opening a thread lays out
 * little. Older ones load by steps, on request or to reach a focused message.
 */
const INITIAL_WINDOW = 18;
const WINDOW_STEP = 50;

function isAutomaticTrigger(
  trigger: MessageView["trigger"] | undefined,
): boolean {
  return (
    trigger?.kind === "routine" ||
    trigger?.kind === "event" ||
    trigger?.kind === "checkin"
  );
}

function sameAttachments(
  a: MessageView["attachments"],
  b: MessageView["attachments"],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++)
    if (a[i]!.name !== b[i]!.name || a[i]!.chars !== b[i]!.chars) return false;
  return true;
}

function sameFiles(a: MessageView["files"], b: MessageView["files"]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!,
      y = b[i]!;
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.mediaType !== y.mediaType ||
      x.byteLength !== y.byteLength ||
      x.pageCount !== y.pageCount ||
      x.truncated !== y.truncated ||
      x.chars !== y.chars ||
      x.note !== y.note
    )
      return false;
  }
  return true;
}

function sameTrigger(
  a: MessageView["trigger"],
  b: MessageView["trigger"],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "routine" && b.kind === "routine")
    return a.routineId === b.routineId && a.date === b.date;
  if (a.kind === "event" && b.kind === "event")
    return a.subscriptionId === b.subscriptionId;
  return true;
}

function sameStamp(a: MessageView["stamp"], b: MessageView["stamp"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.model === b.model && a.effort === b.effort && a.speed === b.speed;
}

function sameMessage(a: MessageView, b: MessageView): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.role === b.role &&
    a.botId === b.botId &&
    a.text === b.text &&
    a.createdAt === b.createdAt &&
    a.visualsAllowed === b.visualsAllowed &&
    Boolean(a.handoff) === Boolean(b.handoff) &&
    sameTrigger(a.trigger, b.trigger) &&
    sameAttachments(a.attachments, b.attachments) &&
    sameFiles(a.files, b.files) &&
    sameStamp(a.stamp, b.stamp)
  );
}
/** How many latest messages to mount so the focused one shows, with a few before it for context. */
function windowFor(
  messages: readonly { id: string }[],
  focusMessageId: string | undefined,
  count: number,
): number {
  const index = focusMessageId
    ? messages.findIndex((m) => m.id === focusMessageId)
    : -1;
  if (index < 0 || messages.length - index <= count) return count;
  return messages.length - Math.max(0, index - 5);
}
function earlierLabel(hidden: number): string {
  const next = Math.min(WINDOW_STEP, hidden);
  const load =
    next === 1
      ? "Afficher le message précédent"
      : `Afficher les ${next} messages précédents`;
  return `${load} (${hidden} masqué${hidden > 1 ? "s" : ""})`;
}
export function ChatPage(props: Props) {
  return (
    <Conversation
      key={`${props.port.view.spaceId}:${props.botId}`}
      {...props}
    />
  );
}
/** What the header says while replies are in flight, with the name of the Bot that thinks or writes: the moving one, else the first waiting one. */
function threadActivity(
  moving: { reply: string; botId: string } | undefined,
  waiting: { botId: string } | undefined,
  nameOf: (botId: string) => string,
): ThreadActivity | null {
  if (moving?.reply)
    return { label: `${nameOf(moving.botId)} écrit…`, live: "writing" };
  if (moving)
    return { label: `${nameOf(moving.botId)} réfléchit…`, live: "thinking" };
  if (waiting)
    return { label: `${nameOf(waiting.botId)} attend son tour…`, live: undefined };
  return null;
}

/** A request that a routine or an event sent, shown as a card in its bubble. The button names the whole fact for screen readers. */
function TriggerCard({
  icon,
  title,
  said,
  action,
  open,
}: {
  icon: ReactNode;
  title: string;
  said: string;
  action: string;
  open: () => void;
}) {
  return (
    <div className="ez-chat-card">
      <div className="ez-chat-card-head">
        <span className="ez-chat-card-icon">{icon}</span>
        <span>
          <strong>{title}</strong>
          <small>{said}</small>
        </span>
      </div>
      <button
        type="button"
        className="ez-chat-card-open"
        aria-label={`${action}. ${said}`}
        onClick={open}
      >
        {action}
      </button>
    </div>
  );
}

type MessageRowProps = {
  m: MessageView;
  authorName: string | undefined;
  authorShape: BotView["shape"] | undefined;
  authorColor: string | undefined;
  requestAuthor: string | null;
  eventSubSlug: string | undefined;
  eventSubAlias: string | undefined;
  /** When the routine that sent this request runs, while it exists. */
  routineSlot: string | undefined;
  go: Port["go"];
  slots: Props["slots"];
  hasTask: boolean;
  hasMission: boolean;
  hasTools: boolean;
  hasMemory: boolean;
  desktopTurns: readonly DesktopTurnTrace[] | undefined;
  theme: ThemeMode;
  photo: string | null;
  focused: boolean;
  speaking: boolean;
  listening: boolean;
  speak(id: string, text: string): void;
};
/** One saved message of the thread. It renders again only when its own inputs change, not for unrelated view updates or live reply chunks. */
const MessageRow = memo(
  function MessageRow({
    m,
    authorName,
    authorShape,
    authorColor,
    requestAuthor,
    eventSubSlug,
    eventSubAlias,
    routineSlot,
    go,
    slots,
    hasTask,
    hasMission,
    hasTools,
    hasMemory,
    desktopTurns,
    theme,
    photo,
    focused,
    speaking,
    listening,
    speak,
  }: MessageRowProps) {
    const guest = m.role === "assistant" && m.botId !== m.threadBotId;
    // A routine, an event or a check-in asked, not the person: their request keeps its system label.
    const automatic =
      m.role === "user" && m.trigger && isAutomaticTrigger(m.trigger)
        ? TRIGGERS[m.trigger.kind]
        : null;
    const person = m.role === "user" && !automatic;
    // Time, read aloud and model stamp. In a Bot bubble they come last in the page too, so Tab follows what the eye sees.
    const meta = (
      <>
        {m.trigger?.kind === "voice" && (
          <span className="ez-chat-voice">{TRIGGERS.voice}</span>
        )}
        <time dateTime={m.createdAt}>
          {TIME.format(new Date(m.createdAt))}
        </time>
        {m.role === "assistant" && m.text.trim() && (
          <button
            type="button"
            className="ez-chat-speak"
            data-tts-message={m.id}
            aria-pressed={speaking}
            aria-label="Lecture de la réponse"
            disabled={listening}
            title={
              listening
                ? "Arrêtez la dictée pour écouter la réponse"
                : speaking
                  ? "Arrêter la lecture"
                  : "Écouter la réponse avec la voix du navigateur"
            }
            onClick={() => speak(m.id, m.text)}
          >
            {speaking ? (
              <Square size={12} aria-hidden="true" />
            ) : (
              <Volume2 size={14} aria-hidden="true" />
            )}
          </button>
        )}
        {m.stamp && (
          <details className="ez-chat-stamp">
            <summary aria-label="Réglage utilisé" title="Réglage utilisé">
              <Info size={14} aria-hidden="true" />
            </summary>
            <small>
              {m.stamp.model} · {m.stamp.effort} · {m.stamp.speed}
            </small>
          </details>
        )}
      </>
    );
    const content = (
      <>
        {guest && (
          <p className="ez-chat-guest" aria-hidden="true">
            {authorShape && authorColor && (
              <Mascot shape={authorShape} color={authorColor} size={18} />
            )}
            {authorName ?? "Bot supprimé"}
          </p>
        )}
        <div className="ez-chat-author">
          {/* The header names the Bot of the thread: its own replies keep the name for screen readers only. */}
          <strong className={m.role === "assistant" ? "ez-chat-sr" : undefined}>
            {m.role === "assistant"
              ? (authorName ?? "Bot supprimé")
              : (automatic ?? requestAuthor ?? "Vous")}
          </strong>
          {m.role === "user" && meta}
        </div>
        {m.role === "assistant" ? (
          <InlineVisualMessage
            messageId={m.id}
            text={m.text}
            visualsAllowed={m.visualsAllowed}
            theme={theme}
          />
        ) : (
          <Markdown text={m.text} />
        )}
        {m.trigger?.kind === "routine" &&
          (() => {
            const { routineId, date } = m.trigger;
            const said = `Demande programmée du ${date}, que personne n’a tapée. Elle n’accorde aucun droit.`;
            return (
              <TriggerCard
                icon={<CalendarClock size={18} aria-hidden="true" />}
                title={routineSlot ? `Routine · ${routineSlot}` : "Demande programmée"}
                said={said}
                action="Voir la routine"
                open={() => go({ page: "routines", routineId })}
              />
            );
          })()}
        {m.trigger?.kind === "event" &&
          (() => {
            const subscriptionId = m.trigger.subscriptionId;
            const source = eventSubSlug ?? "d’un abonnement";
            const account =
              eventSubAlias === undefined ? "" : `, compte « ${eventSubAlias} »`;
            const said = `Demande créée par l’événement ${source}${account}, que personne n’a tapée. Elle n’accorde aucun droit.`;
            return (
              <TriggerCard
                icon={<Zap size={18} aria-hidden="true" />}
                title="Abonnement à un événement"
                said={said}
                action="Voir l’abonnement"
                open={() => go({ page: "events", subscriptionId })}
              />
            );
          })()}
        {!!m.attachments.length && (
          <ul className="ez-chat-files">
            {m.attachments.map((f, i) => (
              <li key={i}>
                {f.name} · {f.chars} caractères
              </li>
            ))}
          </ul>
        )}
        {m.files && <MessageFiles files={m.files} />}
      </>
    );
    return (
      <div className={`ez-chat-row ez-chat-row-${m.role}`}>
        <article
          data-message-id={m.id}
          className={`ez-chat-message ez-chat-${m.role}${focused ? " ez-chat-focused" : ""}`}
        >
          {m.role === "user" ? (
            <div className="ez-chat-bubble">
              {content}
            </div>
          ) : (
            content
          )}
          {hasTask && slots.task(m)}
          {hasMission && slots.mission(m)}
          {hasMemory && slots.memory(m)}
          {desktopTurns?.map((turn) => (
            <DesktopTrace key={turn.attemptId} turn={turn} />
          ))}
          {m.role === "assistant" && (
            <div className="ez-chat-author">{meta}</div>
          )}
        </article>
        {person && photo && (
          <img
            className="ez-chat-photo"
            src={photo}
            alt=""
            width={32}
            height={32}
          />
        )}
        {hasTools && <div className="ez-chat-tools">{slots.tools(m)}</div>}
      </div>
    );
  },
  (prev, next) => {
    const prevDynamic =
      prev.hasTask || prev.hasMission || prev.hasTools || prev.hasMemory;
    const nextDynamic =
      next.hasTask || next.hasMission || next.hasTools || next.hasMemory;
    if ((prevDynamic || nextDynamic) && prev.slots !== next.slots) return false;
    return (
      prev.hasTask === next.hasTask &&
      prev.hasMission === next.hasMission &&
      prev.hasTools === next.hasTools &&
      prev.hasMemory === next.hasMemory &&
      prev.desktopTurns === next.desktopTurns &&
      prev.authorName === next.authorName &&
      prev.authorShape === next.authorShape &&
      prev.authorColor === next.authorColor &&
      prev.requestAuthor === next.requestAuthor &&
      prev.eventSubSlug === next.eventSubSlug &&
      prev.eventSubAlias === next.eventSubAlias &&
      prev.routineSlot === next.routineSlot &&
      prev.go === next.go &&
      prev.theme === next.theme &&
      prev.photo === next.photo &&
      prev.focused === next.focused &&
      prev.speaking === next.speaking &&
      prev.listening === next.listening &&
      prev.speak === next.speak &&
      sameMessage(prev.m, next.m)
    );
  },
);
/** Picks the thread. Each thread gets its own composer: draft, files, pending send and errors never cross threads. */
function Conversation(props: Props) {
  const { port, botId, focusMessageId } = props;
  const bot = port.view.bots.find((b) => b.id === botId);
  const threadKey = `mimobot:${port.view.spaceId}:${botId}:thread`;
  const [threadChoice, setThreadChoice] = useState(() => {
    const focus = port.view.messages.find((m) => m.id === focusMessageId);
    return focus?.threadId ?? storageRead(threadKey) ?? botId;
  });
  const thread =
    bot?.threads.find((t) => t.id === threadChoice) ??
    bot?.threads.find((t) => t.isDefault);
  const threadId = thread?.id ?? botId;
  const { onThread } = props;
  useEffect(() => onThread?.(threadId), [onThread, threadId]);
  function pickThread(id: string) {
    setThreadChoice(id);
    storageWrite(threadKey, id === botId ? null : id);
  }
  useEffect(() => {
    const focus = port.view.messages.find((m) => m.id === focusMessageId);
    if (focus?.threadId && focus.threadId !== threadId)
      setThreadChoice(focus.threadId);
    // Only a new focus moves the thread; the person may switch away afterwards.
  }, [focusMessageId]);
  return (
    <Thread
      key={threadId}
      {...props}
      threadId={threadId}
      pickThread={pickThread}
    />
  );
}
function Thread({
  largeText,
  port,
  botId,
  focusMessageId,
  source,
  drafts,
  book,
  live,
  slots,
  browser,
  attach,
  overlayOpen = false,
  dictate = false,
  onDictate,
  threadId,
  pickThread,
}: Props & { threadId: string; pickThread(id: string): void }) {
  const bot = port.view.bots.find((b) => b.id === botId);
  const thread = bot?.threads.find((t) => t.id === threadId);
  const room = thread?.room === true;
  const channel = CHANNEL_THREADS[channelThreadKind(thread)];
  const draftId = draftIdOf(port.view.spaceId, botId, threadId);
  /** Shows an error in the composer of this thread shown now. */
  const report = useCallback(
    (message: string) => composers.get(draftId)?.fail(message),
    [draftId],
  );
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const atBottomRef = useRef(true);
  /** True while our own bottom-pin `scrollTop = 1e9` write is awaiting its scroll event, so `onScroll` skips reading layout. */
  const programmaticBottom = useRef(false);
  const programmaticReset = useRef<number | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [focused, setFocused] = useState<string>();
  const [teaching, setTeaching] = useState(false);
  const desktop = useDesktopMode(
    port.view.spaceId,
    botId,
    threadId,
    overlayOpen,
  );
  const photo = profilePhotoUrl(port.view.profile.photo);
  const theme = useTheme().resolved;
  // A live reply renders this thread for each piece it writes: what depends only on the view is computed once per view.
  const messages = useMemo(
    () =>
      port.view.messages.filter(
        (m) => m.threadBotId === botId && (m.threadId ?? botId) === threadId,
      ),
    [port.view.messages, botId, threadId],
  );
  const [windowState, setWindowState] = useState(() => ({
    count: windowFor(messages, focusMessageId, INITIAL_WINDOW),
    focus: focusMessageId,
    len: messages.length,
  }));
  let effectiveWindow = windowState.count;
  // A focus jump widens the window once for that target, before the focus effect looks for its row.
  if (focusMessageId !== windowState.focus && focusMessageId) {
    effectiveWindow = windowFor(messages, focusMessageId, effectiveWindow);
  }
  // While reading above the bottom, keep the first mounted message pinned when new messages arrive.
  if (
    messages.length > windowState.len &&
    !follow.current &&
    effectiveWindow < messages.length
  ) {
    effectiveWindow = Math.min(
      messages.length,
      effectiveWindow + (messages.length - windowState.len),
    );
  }
  if (
    effectiveWindow !== windowState.count ||
    focusMessageId !== windowState.focus ||
    messages.length !== windowState.len
  ) {
    setWindowState({
      count: effectiveWindow,
      focus: focusMessageId,
      len: messages.length,
    });
  }
  const setVisibleCount = (count: number) =>
    setWindowState({ count, focus: focusMessageId, len: messages.length });
  const hiddenCount = Math.max(0, messages.length - effectiveWindow);
  const visibleMessages = useMemo(
    () => (hiddenCount > 0 ? messages.slice(hiddenCount) : messages),
    [messages, hiddenCount],
  );
  /** The scroll box before « Afficher les messages précédents », so the rows added above leave the reading place still. */
  const beforeEarlier = useRef<{ height: number; top: number } | null>(null);
  const restoringEarlier = useRef(false);
  const restoringReset = useRef<number | null>(null);
  const liveWorks = useMemo(() => {
    const asked = new Set(messages.map((m) => m.id));
    const works = new Map<string, WorkView>();
    for (const work of port.view.works) {
      if (!asked.has(work.requestMessageId)) continue;
      if (
        (work.attempt?.lane === "chat" && work.attempt.state === "running") ||
        answeringInChat(work, port.view.tools.proposals)
      )
        works.set(work.id, work);
    }
    return works;
  }, [port.view.works, port.view.tools.proposals, messages]);
  /** A reply shows only in the thread its work is known to belong to. Until then it waits, hidden. */
  function threadOf(workId: string): string | undefined {
    const work = port.view.works.find((w) => w.id === workId);
    if (work) return work.threadId ?? botId;
    const sent = sentWorks.get(workId);
    if (sent) return sent;
    const entry = book
      .snapshot(botId)
      .find(
        (e) => e.fact.kind === "accepted" && e.fact.receipt.workId === workId,
      );
    return entry && (entry.command.threadId ?? botId);
  }
  const writing = live.filter(
    (p) =>
      p.threadBotId === botId &&
      threadOf(p.workId) === threadId &&
      stillWriting(p, port.view.works),
  );
  const writtenChars = writing.reduce((n, p) => n + p.reply.length, 0);
  const answering = Array.from(
    liveWorks.values(),
    (w) =>
      writing.find((p) => p.workId === w.id) ?? {
        workId: w.id,
        botId: w.botId,
        reply: "",
        final: false,
      },
  );
  const replies = [
    ...answering,
    ...writing.filter((p) => !liveWorks.has(p.workId)),
  ];
  const animatedReply = replies.reduce<string | undefined>(
    (last, p) =>
      liveWorks.get(p.workId)?.state === "pending" ? last : p.workId,
    undefined,
  );
  const dictation = useDictation({
    append(words) {
      const spoken = words.trim();
      if (!spoken) return;
      composers.get(draftId)?.apply((draft) => {
        const before = draft.text;
        const joined =
          before && !/\s$/.test(before)
            ? `${before} ${spoken}`
            : before + spoken;
        return withText(draft, joined.slice(0, LIMITS.messageChars));
      }, true);
    },
    fail: report,
  });
  const speech = useSpeechPlayback({
    blocked: dictation.listening,
    fail: report,
  });
  const latestSpeak = useRef(speech.speak);
  latestSpeak.current = speech.speak;
  const speak = useCallback(
    (id: string, text: string) => latestSpeak.current(id, text),
    [],
  );
  // Asked once, by the card that opened this thread: `onDictate` clears the request, so it never starts again.
  const startAsked = useEffectEvent(() => {
    onDictate?.();
    speech.stop();
    dictation.start();
  });
  useEffect(() => {
    if (dictate) startAsked();
  }, [dictate]);
  /** Each Bot by id, once per view: the rows find their author without scanning the list. */
  const botsById = useMemo(
    () => new Map(port.view.bots.map((b) => [b.id, b])),
    [port.view.bots],
  );
  const activity = threadActivity(
    replies.find((p) => p.workId === animatedReply),
    replies[0],
    (id) => botsById.get(id)?.name ?? "Bot supprimé",
  );
  let lastReply = "";
  for (let i = messages.length - 1; i >= 0 && !lastReply; i--)
    if (messages[i]?.role === "assistant") lastReply = messages[i]?.text ?? "";
  useModeReport(
    desktop,
    activity,
    replies.find((p) => p.workId === animatedReply)?.reply || lastReply,
  );
  useWidgetDrafts({
    mode: desktop,
    botId,
    threadId,
    book,
    keep: (place, text) =>
      appendDraft(drafts, port.view.spaceId, place, text),
  });
  const subscriptionsById = useMemo(
    () => new Map(port.view.events.subscriptions.map((s) => [s.id, s])),
    [port.view.events.subscriptions],
  );
  const routineSlots = useMemo(
    () => new Map(port.view.routines.map((r) => [r.id, scheduleLabel(r)])),
    [port.view.routines],
  );
  /** Message ids that actually render a document task/work card, built once per view. */
  const taskMessageIds = useMemo(() => {
    const ids = new Set<string>();
    for (const task of port.view.tasks) ids.add(task.requestMessageId);
    for (const work of port.view.works)
      if (
        (work.state !== "done" || work.versions.length > 0) &&
        !answeringInChat(work, port.view.tools.proposals)
      )
        ids.add(work.requestMessageId);
    return ids;
  }, [port.view.tasks, port.view.works, port.view.tools.proposals]);
  /** Message ids that actually render a tool proposal, source note or connection card. */
  const toolMessageIds = useMemo(() => {
    const ids = new Set<string>();
    for (const proposal of port.view.tools.proposals)
      ids.add(proposal.messageId);
    for (const src of port.view.tools.sources) ids.add(src.messageId);
    for (const connection of port.view.tools.connections)
      ids.add(connection.messageId);
    return ids;
  }, [port.view.tools]);
  const proposalIds = useProposalIds(botId, threadId);
  const userIdsWithMemoryTrace = useMemo(() => {
    const ids = new Set<string>(proposalIds);
    const scope = port.view.memory.scopes.find((s) => s.botId === botId);
    if (!scope) return ids;
    for (const id of scope.excludedMessageIds) ids.add(id);
    if (scope.state === "preparing" || scope.state === "active")
      for (const id of scope.authorizedMessageIds) ids.add(id);
    return ids;
  }, [port.view.memory.scopes, botId, proposalIds]);
  const desktopTraces = useDesktopTraces(botId, threadId, port.view.rev);
  const requestAuthor = room ? channel.author : port.view.profile.name;
  const rows = useMemo(
    () =>
      visibleMessages.map((m) => {
        const author = m.role === "assistant" ? botsById.get(m.botId) : undefined;
        const eventSub =
          m.trigger?.kind === "event"
            ? subscriptionsById.get(m.trigger.subscriptionId)
            : undefined;
        return (
          <MessageRow
            key={m.id}
            m={m}
            authorName={author?.name}
            authorShape={author?.shape}
            authorColor={author?.color}
            requestAuthor={m.role === "user" ? requestAuthor : null}
            eventSubSlug={eventSub?.triggerSlug}
            eventSubAlias={eventSub?.account?.alias}
            routineSlot={
              m.trigger?.kind === "routine"
                ? routineSlots.get(m.trigger.routineId)
                : undefined
            }
            go={port.go}
            slots={slots}
            hasTask={taskMessageIds.has(m.id)}
            hasMission={Boolean(m.handoff)}
            hasTools={toolMessageIds.has(m.id)}
            hasMemory={
              m.role === "user"
                ? userIdsWithMemoryTrace.has(m.id)
                : Boolean(port.view.memory.recalls[m.id])
            }
            desktopTurns={desktopTraces.get(m.id)}
            theme={theme}
            photo={m.role === "user" && !room ? photo : null}
            focused={focused === m.id}
            speaking={speech.speakingId === m.id}
            listening={m.role === "assistant" ? dictation.listening : false}
            speak={speak}
          />
        );
      }),
    [
      visibleMessages,
      botsById,
      subscriptionsById,
      routineSlots,
      requestAuthor,
      room,
      port.go,
      port.view.memory.recalls,
      slots,
      taskMessageIds,
      toolMessageIds,
      userIdsWithMemoryTrace,
      desktopTraces,
      theme,
      photo,
      focused,
      speech.speakingId,
      dictation.listening,
      speak,
    ],
  );
  useEffect(
    () => () => {
      if (programmaticReset.current !== null) {
        cancelAnimationFrame(programmaticReset.current);
        programmaticReset.current = null;
      }
      if (restoringReset.current !== null) {
        cancelAnimationFrame(restoringReset.current);
        restoringReset.current = null;
      }
    },
    [],
  );
  const pinBottom = useCallback((top: number) => {
    const node = scroll.current;
    if (!follow.current || !node) return;
    programmaticBottom.current = true;
    if (programmaticReset.current !== null)
      cancelAnimationFrame(programmaticReset.current);
    programmaticReset.current = requestAnimationFrame(() => {
      programmaticReset.current = null;
      programmaticBottom.current = false;
    });
    // Pure write: avoids reading `scrollHeight` (which forces a synchronous layout on startup and bot switch).
    node.scrollTop = top;
  }, []);
  useEffect(
    () => pinBottom(visibleMessages.length ? 1e9 : 0),
    [
      pinBottom,
      visibleMessages.length,
      port.view.rev,
      writtenChars,
      threadId,
      largeText,
    ],
  );
  // Before a scroll event that comes late can read the new lines as the person moving up.
  useLayoutEffect(() => {
    if (desktopTraces.size) pinBottom(1e9);
  }, [desktopTraces, pinBottom]);
  const browserBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = browserBox.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => pinBottom(1e9));
    observer.observe(box);
    return () => observer.disconnect();
  }, [pinBottom]);
  useLayoutEffect(() => {
    const node = scroll.current;
    const before = beforeEarlier.current;
    if (!node || !before) return;
    beforeEarlier.current = null;
    restoringEarlier.current = true;
    if (restoringReset.current !== null)
      cancelAnimationFrame(restoringReset.current);
    restoringReset.current = requestAnimationFrame(() => {
      restoringReset.current = null;
      restoringEarlier.current = false;
    });
    node.scrollTop = before.top + node.scrollHeight - before.height;
  }, [effectiveWindow]);
  const scrolledFocus = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!focusMessageId) {
      scrolledFocus.current = undefined;
      return;
    }
    if (scrolledFocus.current === focusMessageId) return;
    const node = scroll.current?.querySelector(
      `[data-message-id="${CSS.escape(focusMessageId)}"]`,
    );
    if (!node) return;
    scrolledFocus.current = focusMessageId;
    follow.current = false;
    node.scrollIntoView({ block: "center", behavior: "smooth" });
    setFocused(focusMessageId);
    const timer = setTimeout(() => setFocused(undefined), 2400);
    return () => clearTimeout(timer);
  }, [focusMessageId, messages.length]);
  if (!bot)
    return (
      <section className="ez-chat-empty">
        <p>Aucun Bot dans ce fil.</p>
        <button onClick={() => port.go({ page: "characters" })}>
          Choisir un Bot
        </button>
      </section>
    );
  return (
    <section
      className="ez-chat"
      style={{ "--ez-bot-tint": botTint(bot.color, theme) } as CSSProperties}
    >
      {thread && (
        <ThreadBar
          port={port}
          bot={bot}
          selected={thread}
          select={pickThread}
          fail={report}
          teach={messages.length && !room ? () => setTeaching(true) : undefined}
          actions={room ? undefined : <DesktopModeButton mode={desktop} />}
        />
      )}
      {teaching && thread && (
        <SkillDraftModal
          port={port}
          botId={botId}
          threadId={thread.id}
          close={() => setTeaching(false)}
        />
      )}
      <div className="ez-chat-stage">
      <ThreadHeader
        bot={bot}
        model={modelLabel(port.view, bot)}
        activity={activity}
        open={() => port.go({ page: "characters", botId })}
      />
      <div
        className="ez-chat-scroll"
        ref={scroll}
        onFocus={(e) => {
          // A control reached with the keyboard never stays hidden under the floating header.
          // Focus that follows a tap leaves the thread still, so the next control stays under the finger.
          const node = scroll.current;
          if (!node || e.target === node || !e.target.matches(":focus-visible"))
            return;
          // The top padding of the scroll is the height the header covers (`.ez-chat-stage > .ez-chat-scroll`).
          const clearance = parseFloat(getComputedStyle(node).paddingTop) || 0;
          const top =
            e.target.getBoundingClientRect().top -
            node.getBoundingClientRect().top;
          if (top < clearance) node.scrollTop -= clearance - top;
        }}
        onScroll={() => {
          const node = scroll.current;
          if (!node) return;
          if (restoringEarlier.current) {
            restoringEarlier.current = false;
            if (restoringReset.current !== null) {
              cancelAnimationFrame(restoringReset.current);
              restoringReset.current = null;
            }
            return;
          }
          if (programmaticBottom.current) {
            programmaticBottom.current = false;
            if (programmaticReset.current !== null) {
              cancelAnimationFrame(programmaticReset.current);
              programmaticReset.current = null;
            }
            atBottomRef.current = true;
            follow.current = true;
            return;
          }
          const nearBottom =
            node.scrollHeight - node.scrollTop - node.clientHeight < 100;
          const wasAtBottom = atBottomRef.current;
          atBottomRef.current = nearBottom;
          follow.current = nearBottom;
          setAtBottom(nearBottom);
          if (!wasAtBottom && nearBottom && effectiveWindow > INITIAL_WINDOW)
            setVisibleCount(INITIAL_WINDOW);
        }}
      >
        {hiddenCount > 0 && (
          <button
            type="button"
            className="ez-chat-latest"
            onClick={() => {
              follow.current = false;
              const node = scroll.current;
              if (node)
                beforeEarlier.current = {
                  height: node.scrollHeight,
                  top: node.scrollTop,
                };
              setVisibleCount(effectiveWindow + WINDOW_STEP);
            }}
          >
            {earlierLabel(hiddenCount)}
          </button>
        )}
        {rows}
        {replies.map((p) => {
          const author = botsById.get(p.botId);
          const work = liveWorks.get(p.workId);
          const guest = p.botId !== botId;
          return (
            <div key={p.workId} className="ez-chat-row ez-chat-row-assistant">
              <article
                className="ez-chat-message ez-chat-assistant ez-chat-live"
                aria-busy={!p.final}
              >
                {guest && (
                  <p className="ez-chat-guest" aria-hidden="true">
                    {author && (
                      <Mascot
                        shape={author.shape}
                        color={author.color}
                        size={18}
                      />
                    )}
                    {author?.name ?? "Bot supprimé"}
                  </p>
                )}
                <div className="ez-chat-author">
                  <strong className="ez-chat-sr">
                    {author?.name ?? "Bot supprimé"}
                  </strong>
                  <small className="ez-chat-sr">
                    {work?.state === "pending" ? "en attente…" : "écrit…"}
                  </small>
                </div>
                {p.reply ? (
                  <StreamingVisualMessage text={p.reply} final={p.final} />
                ) : (
                  <span className="ez-chat-dots ez-chat-typing" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                )}
                {work && answeringInChat(work, port.view.tools.proposals) && (
                  <div className="ez-chat-author">
                    <NonTaskWorkControls port={port} work={work} />
                  </div>
                )}
              </article>
            </div>
          );
        })}
        {browser && !room && (
          <div ref={browserBox} className="ez-chat-browser">
            {browser({ botId, threadId })}
          </div>
        )}
      </div>
      {/* « ↓ Derniers messages », shown while the person reads above the bottom. */}
      {!atBottom && (
        <button
          className="ez-chat-latest"
          onClick={() => {
            follow.current = true;
            atBottomRef.current = true;
            if (effectiveWindow > INITIAL_WINDOW)
              setVisibleCount(INITIAL_WINDOW);
            scroll.current?.scrollTo({
              top: scroll.current.scrollHeight,
              behavior: "smooth",
            });
            setAtBottom(true);
          }}
        >
          ↓ Derniers messages
        </button>
      )}
      </div>
      {room ? (
        <div className="ez-chat-compose-area">
          <p className="ez-chat-room" role="status">
            Lecture seule : ce fil reçoit les messages {channel.source} et les
            réponses de {bot.name}. Rien ne part d’ici vers {channel.target}.{" "}
            <button type="button" onClick={() => pickThread(botId)}>
              Ouvrir le fil principal
            </button>
          </p>
        </div>
      ) : (
        <>
          <DesktopModeStatus mode={desktop} />
          <ChatComposer
            port={port}
            bot={bot}
            botId={botId}
            threadId={threadId}
            thread={thread}
            source={source}
            desktopMode={desktop.ref}
            drafts={drafts}
            book={book}
            pickThread={pickThread}
            attach={attach}
            dictation={dictation}
            speech={speech}
          />
        </>
      )}
    </section>
  );
}
