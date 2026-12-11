import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Square, Volume2 } from "lucide-react";
import {
  LIMITS,
  isAutomaticTrigger,
  type BotView,
  type MessageView,
} from "../../server/src/protocol";
import type { DraftBook } from "../../server/web/drafts";
import { profilePhotoUrl } from "../api";
import type { ReplyPartial } from "../../server/src/live-protocol";
import { stillWriting } from "../../server/web/live-replies";
import type { Port } from "../port";
import { Mascot } from "../Mascot";
import { Markdown } from "../Markdown";
import { storageRead, storageWrite } from "./pending";
import type { SendBook } from "./send-book";
import { useDictation, useSpeechPlayback } from "./voice";
import { InlineVisualMessage, StreamingVisualMessage } from "./inline-visual";
import { useTheme, type ThemeMode } from "../theme";
import { ThreadBar } from "./threads";
import { SkillDraftModal } from "./skill-draft-modal";
import { MessageFiles } from "./files";
import {
  ChatComposer,
  composers,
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
  /** Shown above the composer, such as the Bots' open browser. */
  aside?: ReactNode;
};
const TRIGGERS: Record<"routine" | "event" | "voice" | "checkin", string> = {
  routine: "Routine",
  event: "Événement",
  voice: "Voix",
  checkin: "Bilan",
};
const TIME = new Intl.DateTimeFormat("fr-CA", {
  hour: "2-digit",
  minute: "2-digit",
});
/**
 * A thread mounts only its latest messages: enough to fill a tall window, few enough that opening a thread lays out
 * little. Older ones load by steps, on request or to reach a focused message.
 */
const INITIAL_WINDOW = 24;
const WINDOW_STEP = 50;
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
/** One saved message of the thread. It renders again only when its own inputs change, not for each piece of a reply being written. */
const MessageRow = memo(function MessageRow({
  m,
  author,
  port,
  slots,
  theme,
  photo,
  focused,
  speaking,
  listening,
  speak,
}: {
  m: MessageView;
  /** The Bot that wrote `m`, if it still exists. */
  author: BotView | undefined;
  port: Port;
  slots: Props["slots"];
  theme: ThemeMode;
  photo: string | null;
  focused: boolean;
  speaking: boolean;
  listening: boolean;
  speak(id: string, text: string): void;
}) {
  // A routine, an event or a check-in asked, not the person: their request keeps its system label.
  const automatic =
    m.role === "user" && m.trigger && isAutomaticTrigger(m.trigger)
      ? TRIGGERS[m.trigger.kind]
      : null;
  const person = m.role === "user" && !automatic;
  return (
    <div className={`ez-chat-row ez-chat-row-${m.role}`}>
      {m.role === "assistant" && author && (
        <Mascot shape={author.shape} color={author.color} size={32} />
      )}
      <article
        data-message-id={m.id}
        className={`ez-chat-message ez-chat-${m.role}${focused ? " ez-chat-focused" : ""}`}
      >
        <div className="ez-chat-author">
          <strong>
            {m.role === "assistant"
              ? (author?.name ?? "Bot supprimé")
              : (automatic ?? port.view.profile.name ?? "Vous")}
          </strong>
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
        {m.trigger?.kind === "routine" && (
          <button
            className="ez-chat-trigger"
            onClick={() =>
              m.trigger?.kind === "routine" &&
              port.go({
                page: "routines",
                routineId: m.trigger.routineId,
              })
            }
          >
            Demande programmée du {m.trigger.date}, que personne n’a tapée. Elle
            n’accorde aucun droit. Voir la routine
          </button>
        )}
        {m.trigger?.kind === "event" &&
          (() => {
            const subscriptionId = m.trigger.subscriptionId;
            const sub = port.view.events.subscriptions.find(
              (candidate) => candidate.id === subscriptionId,
            );
            return (
              <button
                className="ez-chat-trigger"
                onClick={() => port.go({ page: "events", subscriptionId })}
              >
                Demande créée par l’événement{" "}
                {sub ? sub.triggerSlug : "d’un abonnement"}
                {sub?.account ? `, compte « ${sub.account.alias} »` : ""}, que
                personne n’a tapée. Elle n’accorde aucun droit. Voir
                l’abonnement
              </button>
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
        {m.stamp && (
          <small className="ez-chat-stamp">
            {m.stamp.model} · {m.stamp.effort} · {m.stamp.speed}
          </small>
        )}
        {slots.task(m)}
        {slots.mission(m)}
        {slots.tools(m)}
        {slots.memory(m)}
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
    </div>
  );
});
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
  port,
  botId,
  focusMessageId,
  source,
  drafts,
  book,
  live,
  slots,
  aside,
  threadId,
  pickThread,
}: Props & { threadId: string; pickThread(id: string): void }) {
  const bot = port.view.bots.find((b) => b.id === botId);
  const thread = bot?.threads.find((t) => t.id === threadId);
  const draftId = draftIdOf(port.view.spaceId, botId, threadId);
  /** Shows an error in the composer of this thread shown now. */
  const report = useCallback(
    (message: string) => composers.get(draftId)?.fail(message),
    [draftId],
  );
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const atBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [focused, setFocused] = useState<string>();
  const [teaching, setTeaching] = useState(false);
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
  const running = useMemo(() => {
    const asked = new Set(messages.map((m) => m.id));
    return port.view.works.filter(
      (w) =>
        w.attempt?.lane === "chat" &&
        w.attempt.state === "running" &&
        asked.has(w.requestMessageId),
    );
  }, [port.view.works, messages]);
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
  const answering = running.map(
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
    ...writing.filter((p) => !answering.some((a) => a.workId === p.workId)),
  ];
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
  /** Each Bot by id, once per view: the rows find their author without scanning the list. */
  const botsById = useMemo(
    () => new Map(port.view.bots.map((b) => [b.id, b])),
    [port.view.bots],
  );
  const rows = useMemo(
    () =>
      visibleMessages.map((m) => (
        <MessageRow
          key={m.id}
          m={m}
          author={botsById.get(m.botId)}
          port={port}
          slots={slots}
          theme={theme}
          photo={photo}
          focused={focused === m.id}
          speaking={speech.speakingId === m.id}
          listening={dictation.listening}
          speak={speak}
        />
      )),
    [
      visibleMessages,
      botsById,
      port,
      slots,
      theme,
      photo,
      focused,
      speech.speakingId,
      dictation.listening,
      speak,
    ],
  );
  useEffect(() => {
    if (follow.current && scroll.current)
      scroll.current.scrollTop = messages.length
        ? scroll.current.scrollHeight
        : 0;
  }, [messages.length, port.view.rev, writtenChars, threadId]);
  useLayoutEffect(() => {
    const node = scroll.current;
    const before = beforeEarlier.current;
    if (!node || !before) return;
    beforeEarlier.current = null;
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
    <section className="ez-chat">
      {thread && (
        <ThreadBar
          port={port}
          bot={bot}
          selected={thread}
          select={pickThread}
          fail={report}
          teach={messages.length ? () => setTeaching(true) : undefined}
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
      <div
        className="ez-chat-scroll"
        ref={scroll}
        onScroll={() => {
          const node = scroll.current;
          if (!node) return;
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
        {replies.map((p, i) => {
          const author = botsById.get(p.botId);
          return (
            <div key={p.workId} className="ez-chat-row ez-chat-row-assistant">
              {author && (
                <Mascot
                  shape={author.shape}
                  color={author.color}
                  size={32}
                  live={
                    i < replies.length - 1
                      ? undefined
                      : p.reply
                        ? "writing"
                        : "thinking"
                  }
                />
              )}
              <article
                className="ez-chat-message ez-chat-assistant ez-chat-live"
                aria-busy={!p.final}
              >
                <div className="ez-chat-author">
                  <strong>{author?.name ?? "Bot supprimé"}</strong>
                  <small>écrit…</small>
                </div>
                {p.reply ? (
                  <StreamingVisualMessage text={p.reply} final={p.final} />
                ) : (
                  <p>…</p>
                )}
              </article>
            </div>
          );
        })}
      </div>
      <ChatComposer
        port={port}
        bot={bot}
        botId={botId}
        threadId={threadId}
        thread={thread}
        source={source}
        drafts={drafts}
        book={book}
        aside={aside}
        pickThread={pickThread}
        dictation={dictation}
        speech={speech}
        latest={
          !atBottom && (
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
          )
        }
      />
    </section>
  );
}
