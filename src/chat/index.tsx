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
import { Mic, Plus, Square, Volume2, X } from "lucide-react";
import {
  ATTACHMENT_LIMITS,
  CommandSchema,
  LIMITS,
  isAutomaticTrigger,
  type MessageView,
  type RichMediaType,
} from "../../server/src/protocol";
import type {
  Capture,
  DraftBook,
  PromptContent,
} from "../../server/web/drafts";
import {
  inCode,
  insertMention,
  mentionQuery,
  rebase,
  trimForSend,
} from "../../server/web/mentions";
import {
  discardAttachment,
  profilePhotoUrl,
  uid,
  uploadAttachment,
} from "../api";
import type { ReplyPartial } from "../../server/src/live-protocol";
import { stillWriting } from "../../server/web/live-replies";
import type { Port } from "../port";
import { Mascot } from "../Mascot";
import { Markdown } from "../Markdown";
import {
  forgetPending,
  isSendable,
  readPending,
  storageRead,
  storageWrite,
} from "./pending";
import type { FrozenSend, SendAttempt, SendBook } from "./send-book";
import { PROVIDER, useDictation, useSpeechPlayback } from "./voice";
import { InlineVisualMessage, StreamingVisualMessage } from "./inline-visual";
import { useTheme, type ThemeMode } from "../theme";
import { useDismiss } from "./dismiss";
import { ThreadBar } from "./threads";
import { SkillDraftModal } from "./skill-draft-modal";
import {
  MessageFiles,
  RICH_ACCEPT,
  StagedFiles,
  isImage,
  isText,
  pickFolder,
  readPreview,
  richType,
  type Picked,
} from "./files";
import { readStaged, updateStaged, useStaged } from "./staged";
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
const BLOCKED: Record<
  Extract<SendAttempt, { kind: "blocked" }>["reason"],
  string
> = {
  invalid:
    "Cet envoi en attente est illisible. Écrivez à nouveau votre message.",
  conflict:
    "Un autre onglet a gardé une version différente de cet envoi. Rechargez la page avant de réessayer.",
  purged: "Ce Bot a été supprimé. Le message n’est pas parti.",
  durable: "Le message n’est pas parti. Réessayez.",
  unavailable:
    "Le stockage local est indisponible : le message n’est pas parti. Réessayez.",
  "storage-error":
    "Le stockage local est plein ou en erreur : le message n’est pas parti. Libérez de l’espace puis réessayez.",
  saturated:
    "Trop d’envois attendent encore leur confirmation. Le message n’est pas parti : réessayez plus tard.",
};
const TIME = new Intl.DateTimeFormat("fr-CA", {
  hour: "2-digit",
  minute: "2-digit",
});
const empty = (): PromptContent => ({ text: "", files: [], mentions: [] });
const picked = (files: ArrayLike<File>): Picked[] =>
  Array.from(files, (file) => ({ file, name: file.name }));
const tooMany = `Maximum ${LIMITS.attachments} fichiers par message, fichiers texte compris. Retirez-en avant d’en ajouter.`;
/** The thread of each work this page sent, known from the send receipt before the view lists the work. */
const sentWorks = new Map<string, string>();
/** A thread mounts only its latest messages. Older ones load by steps, on request or to reach a focused message. */
const INITIAL_WINDOW = 50;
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
/** The composer sizes itself in CSS (`field-sizing: content`) where the browser can. Elsewhere script measures it. */
const NATIVE_FIELD_SIZING =
  typeof CSS !== "undefined" &&
  typeof CSS.supports === "function" &&
  CSS.supports("field-sizing", "content");
type DraftEdit = (draft: PromptContent) => PromptContent;
/**
 * The composer shown now for each draft. A file read or a send can end after a thread switch:
 * its change then goes to this composer, never to the stale copy of the composer that started it.
 */
const composers = new Map<
  string,
  {
    apply: (edit: DraftEdit, save: boolean) => void;
    fail: (message: string) => void;
  }
>();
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
  port: Port;
  slots: Props["slots"];
  theme: ThemeMode;
  photo: string | null;
  focused: boolean;
  speaking: boolean;
  listening: boolean;
  speak(id: string, text: string): void;
}) {
  const author = port.view.bots.find((b) => b.id === m.botId);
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
  const isDefault = threadId === botId;
  // The default thread keeps the draft key it had before threads.
  const scope = {
    kind: "prompt",
    botId: isDefault ? botId : `${botId}::${threadId}`,
  } as const;
  const key = `mimobot:${port.view.spaceId}:${botId}`;
  const pendingKey = `${key}:pending`;
  const stagedKey = `${key}:files:${threadId}`;
  const bot = port.view.bots.find((b) => b.id === botId);
  const thread = bot?.threads.find((t) => t.id === threadId);
  const ownThread = (command: { threadId?: string }) =>
    (command.threadId ?? botId) === threadId;
  const [content, setContent] = useState<PromptContent>(() => {
    const saved = drafts.read(scope);
    const legacy = isDefault ? storageRead(`${key}:draft`) : null;
    if (saved) return saved;
    if (legacy !== null) {
      const migrated = { ...empty(), text: legacy };
      drafts.write(scope, migrated);
      if (drafts.status() === "durable") storageWrite(`${key}:draft`, null);
      return migrated;
    }
    return empty();
  });
  const current = useRef(content);
  const draftId = `${key}|${scope.botId}`;
  const waitingIn = () =>
    book
      .snapshot(botId)
      .filter(
        (entry) =>
          !entry.conflict &&
          !ownThread(entry.command) &&
          (entry.fact.kind === "queued" || entry.fact.kind === "unknown"),
      )
      .map((entry) => entry.command.threadId ?? botId)
      .filter((id, i, all) => all.indexOf(id) === i);
  const [waitingElsewhere, setWaitingElsewhere] = useState(waitingIn);
  const [pending, setPending] = useState<FrozenSend | null>(() => {
    // A send waits in its own thread: Enter in another thread never resends it.
    const waiting = book
      .snapshot(botId)
      .find(
        (entry) =>
          !entry.conflict &&
          ownThread(entry.command) &&
          (entry.fact.kind === "queued" || entry.fact.kind === "unknown"),
      );
    if (waiting)
      return {
        command: waiting.command,
        raw: waiting.raw,
        draftNonce: waiting.draftNonce,
      };
    // A send saved before the book: it joins the book at its next retry, with the same requestId.
    const saved = readPending(pendingKey, botId);
    if (!saved || !ownThread(saved.command)) return null;
    const legacy = { ...saved, draftNonce: saved.command.requestId };
    const trimmed = trimForSend(content.text, content.mentions ?? []);
    if (
      trimmed.text === saved.command.text &&
      JSON.stringify(content.files) ===
        JSON.stringify(saved.command.attachments) &&
      JSON.stringify(trimmed.spans) ===
        JSON.stringify(saved.command.mentions ?? [])
    ) {
      return { ...legacy, raw: content };
    }
    return legacy;
  });
  const pendingRef = useRef(pending);
  const captureRef = useRef<Capture | null>(null);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** Offered only when this bot has service rights. On by default; every action still waits for the person's approval. */
  const canUseServices =
    port.view.tools.status.state === "ready" &&
    (port.view.tools.grants[botId]?.length ?? 0) > 0;
  const [useServices, setUseServices] = useState(true);
  const [storageError, setStorageError] = useState(false);
  const [fan, setFan] = useState(false);
  const [plus, setPlus] = useState(false);
  const plusBox = useRef<HTMLDivElement>(null);
  const plusButton = useRef<HTMLButtonElement>(null);
  const fanBox = useRef<HTMLDivElement>(null);
  /** Counts each « Inviter un Bot » choice: every one moves the focus to the first character, even when the list is already open. */
  const [fanFocus, setFanFocus] = useState(0);
  const closePlus = useCallback(() => setPlus(false), []);
  useDismiss(plusBox, plus, closePlus);
  useEffect(() => {
    if (fanFocus) fanBox.current?.querySelector<HTMLElement>("button")?.focus();
  }, [fanFocus]);
  const composer = useRef<HTMLFormElement>(null);
  const [hideQuery, setHideQuery] = useState(false);
  const [caret, setCaret] = useState(0);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const atBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [focused, setFocused] = useState<string>();
  const [foreignTick, refreshForeign] = useState(0);
  const [teaching, setTeaching] = useState(false);
  const photo = profilePhotoUrl(port.view.profile.photo);
  const theme = useTheme().resolved;
  // Typing re-renders this thread on every key: what depends only on the view is computed once per view.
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
  const query = hideQuery ? null : mentionQuery(content.text, caret);
  const listOpen = Boolean(fan || query);
  useEffect(() => {
    if (!listOpen) return;
    // A press or focus outside the composer, such as on « ··· », closes the list of Bots: two menus are never open together.
    const away = (event: Event) => {
      const target = event.target as Node;
      if (composer.current?.contains(target) || fanBox.current?.contains(target)) return;
      setFan(false);
      setHideQuery(true);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("focusin", away);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("focusin", away);
    };
  }, [listOpen]);
  const choices = port.view.bots.filter(
    (b) =>
      b.id !== botId &&
      (!query ||
        b.name.toLocaleLowerCase().includes(query.query.toLocaleLowerCase())),
  );
  // Reading other pages' drafts walks every storage key. It changes only on a storage event, an adopt or a dismiss.
  const foreign = useMemo(
    () => drafts.others(scope),
    [drafts, scope.botId, port.view.spaceId, foreignTick],
  );

  function change(next: PromptContent) {
    current.current = next;
    drafts.write(scope, next);
    setContent(next);
  }
  function text(value: string) {
    change({
      ...current.current,
      text: value,
      mentions: rebase(
        current.current.text,
        value,
        current.current.mentions ?? [],
      ),
    });
  }
  function hold(next: FrozenSend | null) {
    pendingRef.current = next;
    setPending(next);
  }
  /** Changes this thread's draft in the composer shown now, or in storage when no composer shows it. */
  function reach(edit: DraftEdit, save = true) {
    const live = composers.get(draftId);
    if (live) live.apply(edit, save);
    else if (save) drafts.write(scope, edit(drafts.read(scope) ?? empty()));
  }
  /** Shows an error that ends after a thread switch in this thread's composer shown now; none when the thread is closed. */
  function report(message: string) {
    composers.get(draftId)?.fail(message);
  }
  useEffect(() => {
    const apply = (edit: DraftEdit, save: boolean) => {
      const next = edit(current.current);
      if (save) change(next);
      else {
        current.current = next;
        setContent(next);
      }
    };
    const entry = { apply, fail: setError };
    composers.set(draftId, entry);
    return () => {
      if (composers.get(draftId) === entry) composers.delete(draftId);
    };
  }, [draftId]);
  // A send started by an earlier composer of this thread ends here: its notice follows the book.
  useEffect(
    () =>
      book.subscribe(() => {
        setWaitingElsewhere(waitingIn());
        const held = pendingRef.current;
        if (!held || sending.current) return;
        const same = book
          .snapshot(botId)
          .filter((e) => e.command.requestId === held.command.requestId);
        if (
          !same.length ||
          same.some(
            (e) =>
              e.conflict ||
              e.fact.kind === "queued" ||
              e.fact.kind === "unknown",
          )
        )
          return;
        hold(null);
        captureRef.current = null;
        if (same.some((e) => e.fact.kind === "refused"))
          setError("Le message n’est pas parti : le serveur l’a refusé.");
      }),
    [book, botId],
  );
  const dictation = useDictation({
    append(words) {
      const spoken = words.trim();
      if (!spoken) return;
      const before = current.current.text;
      const joined =
        before && !/\s$/.test(before) ? `${before} ${spoken}` : before + spoken;
      text(joined.slice(0, LIMITS.messageChars));
    },
    fail: setError,
  });
  const speech = useSpeechPlayback({
    blocked: dictation.listening,
    fail: setError,
  });
  const latestSpeak = useRef(speech.speak);
  latestSpeak.current = speech.speak;
  const speak = useCallback(
    (id: string, text: string) => latestSpeak.current(id, text),
    [],
  );
  const rows = useMemo(
    () =>
      visibleMessages.map((m) => (
        <MessageRow
          key={m.id}
          m={m}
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
  function startDictationWithoutPlayback() {
    speech.stop();
    dictation.start();
  }
  useEffect(() => {
    const update = () => refreshForeign((n) => n + 1);
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, []);
  const sized = useRef<{ text: string; width: number } | null>(null);
  useEffect(() => {
    const node = textarea.current;
    if (NATIVE_FIELD_SIZING || !node) return;
    const width = node.clientWidth;
    const before = sized.current;
    sized.current = { text: content.text, width };
    // Text added at the end at the same width never removes a line. The box only grows, so it is not collapsed first:
    // collapsing it lays out the whole page again on each key.
    if (
      before !== null &&
      before.width === width &&
      content.text.startsWith(before.text)
    ) {
      if (node.scrollHeight > node.clientHeight)
        node.style.height = `${Math.min(160, node.scrollHeight)}px`;
      return;
    }
    node.style.height = "auto";
    node.style.height = `${Math.min(160, node.scrollHeight)}px`;
  }, [content.text]);
  useEffect(() => {
    const node = textarea.current;
    if (NATIVE_FIELD_SIZING || !node || typeof ResizeObserver === "undefined")
      return;
    const observer = new ResizeObserver(() => {
      const width = node.clientWidth;
      if (sized.current && sized.current.width === width) return;
      sized.current = { text: current.current.text, width };
      node.style.height = "auto";
      node.style.height = `${Math.min(160, node.scrollHeight)}px`;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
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

  async function send() {
    if (sending.current || loadingFiles.current || !bot) return;
    if (staged.some((s) => !s.file)) {
      setError("Attendez la fin de l’envoi des fichiers joints.");
      return;
    }
    // Late words of an open dictation must not change the draft that leaves.
    dictation.cancel();
    let saved = pendingRef.current;
    if (!saved) {
      const raw = current.current;
      const trimmed = trimForSend(raw.text, raw.mentions ?? []);
      if (!trimmed.text) return;
      if (thread?.archivedAt) {
        setError("Ce fil est archivé. Désarchivez-le pour y écrire.");
        return;
      }
      const files = staged.flatMap((s) => (s.file ? [s.file.id] : []));
      const place = {
        ...(threadId === botId ? {} : { threadId }),
        ...(files.length ? { files } : {}),
      };
      if (source && (source.blocked || trimmed.spans.length)) {
        setError(
          source.blocked ??
            "Retirez les @ : une action depuis une version se prépare avec ce Bot seulement.",
        );
        return;
      }
      const command = CommandSchema.safeParse(
        source
          ? {
              type: "message.send",
              requestId: uid(),
              botId,
              text: trimmed.text,
              attachments: raw.files,
              source: source.ref,
              ...place,
            }
          : {
              type:
                canUseServices && useServices ? "message.send" : "message.say",
              requestId: uid(),
              botId,
              text: trimmed.text,
              attachments: raw.files,
              mentions: trimmed.spans,
              ...place,
            },
      );
      if (!command.success || !isSendable(command.data)) {
        setError(
          "Le message ou les pièces jointes dépassent les limites autorisées.",
        );
        return;
      }
      captureRef.current = drafts.write(scope, raw);
      saved = {
        command: command.data,
        raw,
        draftNonce: captureRef.current.nonce,
      };
      hold(saved);
    } else if (
      !captureRef.current &&
      JSON.stringify(current.current) === JSON.stringify(saved.raw)
    ) {
      captureRef.current = drafts.write(scope, current.current);
    }
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const attempt = await book.run(saved);
      setStorageError(book.status() === "storage-error");
      if (attempt.kind === "blocked") {
        setError(BLOCKED[attempt.reason]);
        // Only a storage failure keeps a frozen copy to retry with the same requestId.
        if (
          attempt.reason !== "storage-error" &&
          attempt.reason !== "unavailable"
        ) {
          hold(null);
          captureRef.current = null;
        }
        return;
      }
      forgetPending(pendingKey, botId, saved.command.requestId);
      const outcome = attempt.outcome;
      if (outcome.kind === "accepted" && outcome.result.kind === "message")
        sentWorks.set(outcome.result.workId, threadId);
      if (outcome.kind === "accepted") {
        // The draft was already removed from storage: only the composer shown now clears.
        if (captureRef.current && drafts.acknowledge(captureRef.current))
          reach(empty, false);
        hold(null);
        captureRef.current = null;
        const sent = new Set(saved.command.files ?? []);
        updateStaged(stagedKey, (all) =>
          all.filter((s) => !s.file || !sent.has(s.file.id)),
        );
        if (saved.command.type === "message.send" && saved.command.source)
          source?.clear();
      } else {
        setError(
          outcome.kind === "refused"
            ? `${outcome.message} (${outcome.code})`
            : outcome.kind === "rejected"
              ? `${outcome.message} (${outcome.status})`
              : outcome.message,
        );
        if (outcome.kind !== "unknown") {
          hold(null);
          captureRef.current = null;
        }
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  function invite(id: string) {
    const selected = port.view.bots.find((b) => b.id === id);
    if (!selected) return;
    const before = current.current;
    const insertion = mentionQuery(before.text, caret);
    const at = insertion
      ? { start: insertion.start, caret }
      : { start: before.text.length, caret: before.text.length };
    const source =
      insertion || !before.text || /\s$/.test(before.text)
        ? before.text
        : before.text + " ";
    if (source !== before.text) {
      at.start++;
      at.caret++;
    }
    if (inCode(source, at.start)) {
      setError("Sortez du bloc de code pour inviter un Bot.");
      return;
    }
    const inserted = insertMention(source, at, selected);
    change({
      ...before,
      text: inserted.text,
      mentions: [
        ...rebase(before.text, inserted.text, before.mentions ?? []),
        inserted.span,
      ],
    });
    setCaret(inserted.caret);
    setFan(false);
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(inserted.caret, inserted.caret);
    });
  }
  const loadingFiles = useRef(false);
  const [readingFiles, setReadingFiles] = useState(false);
  const staged = useStaged(stagedKey);
  const attached = () =>
    current.current.files.length + readStaged(stagedKey).length;
  /** Reads text files for the composer. Throws the message of the first file it refuses. */
  async function readTexts(files: readonly Picked[]) {
    const additions: PromptContent["files"] = [];
    for (const { file, name: picked } of files) {
      const name = picked.trim();
      if (
        !name ||
        name.length > LIMITS.attachmentNameChars ||
        /[\x00-\x1f\x7f\\]/.test(name) ||
        name.split("/").some((part) => !part || part === "." || part === "..")
      )
        throw Error("Nom de fichier invalide.");
      if (!isText(file)) throw Error("Choisissez un fichier texte.");
      if (file.size > LIMITS.attachmentChars * 4)
        throw Error(`${name} dépasse la taille autorisée.`);
      const value = new TextDecoder("utf-8", { fatal: true }).decode(
        await file.arrayBuffer(),
      );
      if (value.includes("\0") || value.length > LIMITS.attachmentChars)
        throw Error(
          `${name} est trop long ou contient des données non textuelles.`,
        );
      additions.push({ name, text: value });
    }
    return additions;
  }
  /** Adds read texts to this thread's draft. Binary files may have joined while they were read, and the thread may have a newer composer. */
  function joinTexts(additions: PromptContent["files"]) {
    reach((draft) => {
      if (
        draft.files.length + readStaged(stagedKey).length + additions.length >
        LIMITS.attachments
      )
        throw Error(tooMany);
      return { ...draft, files: [...draft.files, ...additions] };
    });
  }
  const failure = (reason: unknown) =>
    reason instanceof Error ? reason.message : "Lecture du fichier impossible.";
  async function addFiles(files: readonly Picked[]) {
    if (!files.length || loadingFiles.current) return;
    loadingFiles.current = true;
    setReadingFiles(true);
    setError("");
    try {
      if (attached() + files.length > LIMITS.attachments) throw Error(tooMany);
      joinTexts(await readTexts(files));
    } catch (reason) {
      report(failure(reason));
    } finally {
      loadingFiles.current = false;
      setReadingFiles(false);
    }
  }
  /** Shows a chip for a binary file, then sends its bytes to the server. The chip stays busy until `keep` or `drop`. */
  async function upload({ file, name }: Picked, mediaType: RichMediaType) {
    const key = uid();
    updateStaged(stagedKey, (all) => [
      ...all,
      { key, name, size: file.size, mediaType, preview: null, file: null },
    ]);
    const [outcome, preview] = await Promise.all([
      uploadAttachment(file, name, mediaType),
      isImage(mediaType) ? readPreview(file) : Promise.resolve(null),
    ]);
    return { key, name, outcome, preview };
  }
  type Upload = Awaited<ReturnType<typeof upload>>;
  function keep({ key, outcome, preview }: Upload) {
    if (!outcome.ok) return;
    // The chip was removed while its bytes travelled: free the server's place now, not in 24 hours.
    if (!readStaged(stagedKey).some((s) => s.key === key)) {
      void discardAttachment(outcome.file.id);
      return;
    }
    updateStaged(stagedKey, (all) =>
      all.map((s) =>
        s.key === key ? { ...s, preview, file: outcome.file } : s,
      ),
    );
  }
  function drop(uploads: readonly Upload[]) {
    const keys = new Set<string>(uploads.map((u) => u.key));
    updateStaged(stagedKey, (all) => all.filter((s) => !keys.has(s.key)));
    for (const { outcome } of uploads)
      if (outcome.ok) void discardAttachment(outcome.file.id);
  }
  /** Each file is staged on the server, which reads its bytes; a refusal names the file and keeps the draft. */
  async function addRich(files: readonly Picked[]) {
    if (!files.length) return;
    setError("");
    if (attached() + files.length > LIMITS.attachments) {
      setError(tooMany);
      return;
    }
    const unknown = files.find(({ file }) => !richType(file));
    if (unknown) {
      setError(
        `${unknown.name} : format refusé. Formats acceptés : PNG, JPEG, WebP, PDF et DOCX.`,
      );
      return;
    }
    await Promise.all(
      files.map(async (picked) => {
        const mediaType = richType(picked.file);
        if (!mediaType) return;
        const done = await upload(picked, mediaType);
        if (done.outcome.ok) keep(done);
        else {
          drop([done]);
          report(`${done.name} : ${done.outcome.message}`);
        }
      }),
    );
  }
  /** A drop or a paste: binary formats go to the server, every other file is read as text. The limit counts both. */
  function addAny(files: readonly Picked[]) {
    if (attached() + files.length > LIMITS.attachments) {
      setError(tooMany);
      return;
    }
    const rich = files.filter(({ file }) => richType(file));
    void addRich(rich);
    void addFiles(files.filter((entry) => !rich.includes(entry)));
  }
  /** A folder joins whole or not at all: one refused file, read or upload, removes every file of the folder and frees the server's places. */
  async function addFolder(files: readonly File[]) {
    if (!files.length || loadingFiles.current) return;
    const waiting = readStaged(stagedKey).reduce((sum, s) => sum + s.size, 0);
    const folder = pickFolder(
      files,
      LIMITS.attachments - attached(),
      ATTACHMENT_LIMITS.stagedBytes - waiting,
    );
    if (!folder.ok) {
      setError(folder.message);
      return;
    }
    loadingFiles.current = true;
    setReadingFiles(true);
    setError("");
    const binaries = folder.files.flatMap((picked) => {
      const mediaType = richType(picked.file);
      return mediaType ? [{ picked, mediaType }] : [];
    });
    const texts = folder.files.filter(
      (picked) => !binaries.some((b) => b.picked === picked),
    );
    const [read, uploads] = await Promise.all([
      readTexts(texts).then(
        (additions) => ({ ok: true as const, additions }),
        (reason: unknown) => ({ ok: false as const, message: failure(reason) }),
      ),
      Promise.all(binaries.map((b) => upload(b.picked, b.mediaType))),
    ]);
    const refused = uploads.find((u) => !u.outcome.ok);
    let message = !read.ok
      ? read.message
      : refused && !refused.outcome.ok
        ? `${refused.name} : ${refused.outcome.message}`
        : "";
    if (read.ok && !message)
      try {
        joinTexts(read.additions);
      } catch (reason) {
        message = failure(reason);
      }
    if (message) {
      drop(uploads);
      report(`Dossier non joint. ${message}`);
    } else uploads.forEach(keep);
    loadingFiles.current = false;
    setReadingFiles(false);
  }
  function removeStaged(key: string) {
    const removed = readStaged(stagedKey).find((s) => s.key === key);
    updateStaged(stagedKey, (all) => all.filter((s) => s.key !== key));
    if (removed?.file) void discardAttachment(removed.file.id);
  }
  if (!bot)
    return (
      <section className="ez-chat-empty">
        <p>Aucun Bot dans ce fil.</p>
        <button onClick={() => port.go({ page: "characters" })}>
          Choisir un Bot
        </button>
      </section>
    );
  const uploading = staged.some((s) => !s.file);
  return (
    <section className="ez-chat">
      {thread && (
        <ThreadBar
          port={port}
          bot={bot}
          selected={thread}
          select={pickThread}
          fail={setError}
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
          const author = port.view.bots.find((b) => b.id === p.botId);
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
      <div
        className="ez-chat-compose-area"
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes("Files")) e.preventDefault();
        }}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          addAny(picked(e.dataTransfer.files));
        }}
      >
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
        {foreign.map((d) => (
          <div className="ez-chat-foreign" key={d.id}>
            <p>Brouillon d’une autre page · {d.content.text.slice(0, 100)}</p>
            <button
              onClick={() => {
                const adopted = drafts.adopt(scope, d.id);
                if (adopted) {
                  current.current = adopted;
                  setContent(adopted);
                }
                refreshForeign((n) => n + 1);
              }}
            >
              Reprendre ce brouillon
            </button>
            <button
              onClick={() => {
                drafts.dismiss(scope, d.id);
                refreshForeign((n) => n + 1);
              }}
            >
              Masquer
            </button>
          </div>
        ))}
        {(storageError || drafts.status() !== "durable") && (
          <p role="status">
            Le stockage local est indisponible ou plein. Gardez cette page
            ouverte pour conserver votre envoi.
          </p>
        )}
        {thread?.archivedAt && (
          <p role="status">Ce fil est archivé. Désarchivez-le pour y écrire.</p>
        )}
        {error && (
          <p className="ez-chat-error" role="alert">
            {error}
          </p>
        )}
        {pending && !busy && (
          <p role="status">
            Un envoi attend sa confirmation. Réessayez avec la même commande.
            {pending.command.type === "message.send" &&
              pending.command.source &&
              " Il cite la version de document choisie."}
          </p>
        )}
        {waitingElsewhere.map((id) => (
          <p role="status" key={id}>
            Un message du fil «{" "}
            {bot.threads.find((t) => t.id === id)?.title ?? "d’origine"} »
            attend sa confirmation. Il ne part pas d’ici.{" "}
            <button type="button" onClick={() => pickThread(id)}>
              Ouvrir ce fil
            </button>
          </p>
        ))}
        {source && !pending && (
          <div className="ez-chat-source" role="status">
            <p>
              <strong>Version source</strong> {source.label}
            </p>
            <small>
              {source.blocked ??
                `Seule cette version enregistrée sera transmise à ${bot?.name ?? "ce Bot"}. Précisez votre demande : l’action exacte attendra votre approbation.`}
            </small>
            <button type="button" onClick={source.clear}>
              Retirer la version source
            </button>
          </div>
        )}
        <ul className="ez-chat-files">
          {content.files.map((file, i) => (
            <li key={i}>
              {file.name}
              <button
                type="button"
                aria-label={`Retirer ${file.name}`}
                onClick={() =>
                  change({
                    ...current.current,
                    files: current.current.files.filter(
                      (_, index) => index !== i,
                    ),
                  })
                }
              >
                ×
              </button>
            </li>
          ))}
        </ul>
        <StagedFiles
          files={staged}
          locked={pending !== null}
          remove={removeStaged}
        />
        {aside}
        <div
          className={
            dictation.listening
              ? "ez-chat-dictation ez-chat-listening"
              : "ez-chat-dictation"
          }
          aria-live="polite"
        >
          {dictation.announce && <p>{dictation.announce}</p>}
          {speech.announce && (
            <p className="ez-chat-spoken">{speech.announce}</p>
          )}
          {dictation.interim && (
            <p className="ez-chat-interim">
              <span>Transcription provisoire :</span> {dictation.interim}
            </p>
          )}
        </div>
        <form
          ref={composer}
          className="ez-chat-composer"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <div className="ez-chat-plus" ref={plusBox}>
            <button
              ref={plusButton}
              type="button"
              aria-label="Ajouter"
              aria-expanded={plus}
              onClick={() => {
                setFan(false);
                setHideQuery(true);
                setPlus(!plus);
              }}
            >
              {plus ? (
                <X size={18} aria-hidden="true" />
              ) : (
                <Plus size={18} aria-hidden="true" />
              )}
            </button>
            <div
              className="ez-chat-plus-menu"
              hidden={!plus}
              onChange={() => {
                // Un fichier choisi ferme le menu ; le focus revient sur « + », pas en haut de la page.
                setPlus(false);
                plusButton.current?.focus();
              }}
            >
              <label className="ez-chat-attachment">
                Joindre des fichiers texte
                <input
                  aria-label="Joindre des fichiers texte"
                  type="file"
                  multiple
                  accept="text/*,.txt,.md,.json,.csv,.html,.css,.js,.ts,.xml,.yaml,.yml"
                  disabled={readingFiles}
                  onChange={(e) => {
                    void addFiles(picked(e.target.files ?? []));
                    e.target.value = "";
                  }}
                />
              </label>
              <label className="ez-chat-attachment">
                Joindre une image, un PDF ou un DOCX
                <input
                  aria-label="Joindre une image, un PDF ou un DOCX"
                  type="file"
                  multiple
                  accept={RICH_ACCEPT}
                  onChange={(e) => {
                    void addRich(picked(e.target.files ?? []));
                    e.target.value = "";
                  }}
                />
              </label>
              <label className="ez-chat-attachment">
                Joindre un dossier
                <input
                  aria-label="Joindre un dossier"
                  type="file"
                  ref={(input) => input?.setAttribute("webkitdirectory", "")}
                  onChange={(e) => {
                    void addFolder(Array.from(e.target.files ?? []));
                    e.target.value = "";
                  }}
                />
              </label>
              <button
                type="button"
                aria-label="Inviter un Bot"
                aria-expanded={fan}
                onClick={() => {
                  setPlus(false);
                  setFan(true);
                  setFanFocus((n) => n + 1);
                }}
              >
                Inviter un Bot
              </button>
            </div>
          </div>
          <textarea
            ref={textarea}
            rows={1}
            aria-label="Message"
            placeholder={`Demander à ${bot.name}…`}
            maxLength={LIMITS.messageChars}
            value={content.text}
            onChange={(e) => {
              setHideQuery(false);
              text(e.target.value);
              setCaret(e.target.selectionStart);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onPaste={(e) => {
              const files = picked(e.clipboardData.files);
              if (!files.length) return;
              e.preventDefault();
              addAny(files);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setFan(false);
                setHideQuery(true);
              }
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button
            type="button"
            className="ez-chat-mic"
            aria-label={dictation.listening ? "Arrêter la dictée" : "Dicter"}
            title={
              dictation.listening
                ? `Arrêter la dictée : le micro se coupe, rien d’autre ne s’arrête. ${PROVIDER}.`
                : `Dicter : le texte arrive dans le message, à relire avant l’envoi. ${PROVIDER}.`
            }
            onClick={() =>
              dictation.listening
                ? dictation.stop()
                : startDictationWithoutPlayback()
            }
          >
            {dictation.listening ? (
              <Square size={14} aria-hidden="true" />
            ) : (
              <Mic size={17} aria-hidden="true" />
            )}
          </button>
          <button
            type="submit"
            aria-label="Envoyer le message"
            disabled={
              busy ||
              readingFiles ||
              uploading ||
              (!content.text.trim() && !pending)
            }
          >
            {busy ? "Envoi…" : pending ? "Réessayer" : "↑"}
          </button>
        </form>
        {(fan || query) && (
          <div
            ref={fanBox}
            className="ez-chat-fan bot-fan"
            aria-label="Bots à inviter"
            onKeyDown={(e) => {
              if (e.key !== "Escape") return;
              setFan(false);
              setHideQuery(true);
              textarea.current?.focus();
            }}
          >
            <strong>Inviter dans ce fil</strong>
            {choices.map((b) => (
              <button
                key={b.id}
                type="button"
                aria-label={b.name}
                onClick={() => invite(b.id)}
              >
                <Mascot shape={b.shape} color={b.color} size={30} />
                <span>
                  {b.name}
                  <small>{b.title}</small>
                </span>
              </button>
            ))}
            {!choices.length && <p>Aucun Bot correspondant.</p>}
            <button
              type="button"
              onClick={() => {
                setFan(false);
                setHideQuery(true);
                textarea.current?.focus();
              }}
            >
              Fermer
            </button>
          </div>
        )}
        {canUseServices && !source && (
          <label className="ez-chat-services">
            <input
              type="checkbox"
              checked={useServices}
              disabled={busy || pending !== null}
              onChange={(e) => setUseServices(e.target.checked)}
            />
            <span>
              Utiliser les services connectés
              <small>
                {useServices
                  ? ` Ce message reste dans la conversation : ${bot.name} peut proposer une action, que vous confirmez.`
                  : " Une demande de document part en mode document, sans service."}
              </small>
            </span>
          </label>
        )}
      </div>
    </section>
  );
}
