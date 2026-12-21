import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import {
  FileText,
  Folder,
  Image,
  Mic,
  Plus,
  Square,
  UserPlus,
  X,
} from "lucide-react";
import { ATTACHMENT_LIMITS, CommandSchema, LIMITS } from "../protocol-lite";
import type {
  BotView,
  RichMediaType,
  ThreadView,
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
import { discardAttachment, uid, uploadAttachment } from "../api";
import type { Port } from "../port";
import { Mascot } from "../Mascot";
import {
  forgetPending,
  isSendable,
  readPending,
  storageRead,
  storageWrite,
} from "./pending";
import type { FrozenSend, SendAttempt, SendBook } from "./send-book";
import { FrozenSendNote } from "./frozen-send";
import { PROVIDER, type useDictation, type useSpeechPlayback } from "./voice";
import { proposeFrom } from "../memory/proposals";
import {
  ComposerFiles,
  RICH_ACCEPT,
  isImage,
  isText,
  pickFolder,
  readPreview,
  richType,
  type Picked,
  type Staged,
} from "./files";
import { readStaged, updateStaged, useStaged } from "./staged";
import type { SourceChoice } from ".";

const BLOCKED: Record<
  Extract<SendAttempt, { kind: "blocked" }>["reason"],
  string
> = {
  invalid:
    "Cet envoi en attente est illisible. Écrivez à nouveau votre message.",
  conflict:
    "Un autre onglet a gardé une version différente de cet envoi. Rechargez la page avant de réessayer.",
  purged: "Ce Bot a été supprimé. Le message n’est pas parti.",
  "desktop-mode":
    "Cet envoi ne correspond pas au mode actuel. Revenez au mode d’origine avant de réessayer.",
  durable: "Le message n’est pas parti. Réessayez.",
  unavailable:
    "Le stockage local est indisponible : le message n’est pas parti. Réessayez.",
  "storage-error":
    "Le stockage local est plein ou en erreur : le message n’est pas parti. Libérez de l’espace puis réessayez.",
  saturated:
    "Trop d’envois attendent encore leur confirmation. Le message n’est pas parti : réessayez plus tard.",
};
const empty = (): PromptContent => ({ text: "", files: [], mentions: [] });
export const picked = (files: ArrayLike<File>): Picked[] =>
  Array.from(files, (file) => ({ file, name: file.name }));
const tooMany = `Maximum ${LIMITS.attachments} fichiers par message, fichiers texte compris. Retirez-en avant d’en ajouter.`;
/** The thread of each work this page sent, known from the send receipt before the view lists the work. */
export const sentWorks = new Map<string, string>();
/** Single-line height (matches `.ez-chat-composer textarea`) and growth ceiling in CSS pixels. */
const ONE_LINE_HEIGHT = 40;
const MAX_COMPOSER_HEIGHT = 160;
export type DraftEdit = (draft: PromptContent) => PromptContent;
/**
 * The composer shown now for each draft. A file read or a send can end after a thread switch:
 * its change then goes to this composer, never to the stale copy of the composer that started it.
 */
export const composers = new Map<
  string,
  {
    apply: (edit: DraftEdit, save: boolean) => void;
    fail: (message: string) => void;
  }
>();
/** The key of a thread's draft in `composers`. */
export function draftIdOf(spaceId: string, botId: string, threadId: string) {
  const key = `mimobot:${spaceId}:${botId}`;
  return `${key}|${threadId === botId ? botId : `${botId}::${threadId}`}`;
}
/**
 * Adds `text` after the draft of a thread, in its composer shown now or in storage. Nothing is sent.
 * docs/desktop.md#dictée-locale-dans-le-widget
 */
export function appendDraft(
  drafts: DraftBook,
  spaceId: string,
  place: { botId: string; threadId: string },
  text: string,
) {
  const edit: DraftEdit = (draft) => {
    const before = draft.text;
    const joined =
      before && !/\s$/.test(before) ? `${before} ${text}` : before + text;
    return withText(draft, joined.slice(0, LIMITS.messageChars));
  };
  const live = composers.get(draftIdOf(spaceId, place.botId, place.threadId));
  if (live) return live.apply(edit, true);
  const scope = {
    kind: "prompt",
    botId:
      place.threadId === place.botId
        ? place.botId
        : `${place.botId}::${place.threadId}`,
  } as const;
  drafts.write(scope, edit(drafts.read(scope) ?? empty()));
}
/** The draft with new text: its mentions follow the characters they named. */
export function withText(draft: PromptContent, value: string): PromptContent {
  return {
    ...draft,
    text: value,
    mentions: rebase(draft.text, value, draft.mentions ?? []),
  };
}
/** The drafts this page has shown. A draft present at the first opening of its thread came back from this browser's storage. */
const shown = new Set<string>();
const count = (n: number, one: string, many: string) =>
  n ? [`${n} ${n > 1 ? many : one}`] : [];
/** True when the text and text files of the draft are those of the frozen send. */
const textFrozen = (held: FrozenSend | null, draft: PromptContent) =>
  held !== null &&
  trimForSend(draft.text, draft.mentions ?? []).text === held.command.text &&
  JSON.stringify(draft.files) === JSON.stringify(held.command.attachments);
/** True when the temporary files of the composer are exactly those the frozen send cites. */
const stagedFrozen = (held: FrozenSend, staged: readonly Staged[]) =>
  JSON.stringify(staged.map((s) => s.file?.id ?? null)) ===
  JSON.stringify(held.command.files ?? []);
/**
 * Says exactly what came back with a draft after a reload or a closed page; null when nothing came back.
 * A temporary file comes back as a server reference only: the file itself may have expired.
 */
function resumeNote(
  draft: PromptContent,
  staged: readonly Staged[],
  frozen: boolean,
): string | null {
  const parts = [
    ...(draft.text.trim() ? ["le texte"] : []),
    ...count(draft.files.length, "fichier texte", "fichiers texte"),
  ];
  if (!parts.length && !staged.length) return null;
  const listed = parts.length ? ` : ${parts.join(" et ")}` : "";
  return `${frozen ? "Message" : "Brouillon"} retrouvé sur cet appareil${listed}.${references(staged.length)}`;
}
/** Says that only the server reference of `n` temporary files came back: the files themselves may have expired. */
function references(n: number): string {
  if (n === 0) return "";
  if (n === 1)
    return " Seule la référence du fichier temporaire revient : joignez-le à nouveau s’il a expiré (24 h après son dépôt).";
  return ` Seule la référence des ${n} fichiers temporaires revient : joignez-les à nouveau s’ils ont expiré (24 h après leur dépôt).`;
}
/** What the composer says about the network while a typed draft waits. */
const NETWORK_NOTES = {
  offline: "Hors ligne. Votre texte reste dans cette page.",
  back: "Réseau rétabli. Votre texte est toujours là.",
} as const;
function useDraftRecovery(hasText: boolean, pending: boolean, busy: boolean) {
  const [expanded, setExpanded] = useState(false);
  const [network, setNetwork] = useState<"offline" | "back" | null>(() =>
    navigator.onLine === false ? "offline" : null,
  );
  useEffect(() => {
    const offline = () => setNetwork("offline");
    const online = () =>
      setNetwork((previous) =>
        previous === "offline" && hasText && !pending ? "back" : null,
      );
    window.addEventListener("offline", offline);
    window.addEventListener("online", online);
    return () => {
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", online);
    };
  }, [hasText, pending]);
  const visible = !pending && !busy && (hasText || expanded);
  return {
    network: visible ? network : null,
    expanded: visible && expanded && network !== null,
    setExpanded,
    dismissReturn: () => {
      if (network === "back" && !expanded) setNetwork(null);
    },
  };
}

/** What the composer says about a chosen document version that nothing blocks. */
const sourceNote = (botName: string) =>
  `Seule cette version enregistrée sera transmise à ${botName}. Précisez votre demande : l’action exacte attendra votre approbation.`;
// The same element each render, so typing never draws these icons again.
const PLUS_ICON = <Plus size={18} aria-hidden="true" />;
const MIC_ICON = <Mic size={17} aria-hidden="true" />;
const STOP_ICON = <Square size={14} aria-hidden="true" />;
const DISMISS_ICON = <X size={16} aria-hidden="true" />;
/** Says what a full or missing local storage puts at risk: the send in progress first, else the draft. */
function StorageNote({
  sendAtRisk,
  draftAtRisk,
}: {
  sendAtRisk: boolean;
  draftAtRisk: boolean;
}) {
  if (sendAtRisk)
    return (
      <p role="status">
        Le stockage local est indisponible ou plein. Gardez cette page ouverte
        pour conserver votre envoi.
      </p>
    );
  if (!draftAtRisk) return null;
  return (
    <p role="status">
      Le stockage local est indisponible ou plein : ce brouillon reste dans
      cette page seulement. Gardez cette page ouverte pour ne pas le perdre.
    </p>
  );
}
/** The Pièces jointes page of the app: `slot` is its body while it is open, else null. */
export type AttachPage = {
  slot: HTMLElement | null;
  open: () => void;
  close: () => void;
};
/**
 * The writing area of one thread: draft, files, mentions, pending send and errors. Typing renders only this part,
 * never the messages of the thread above it.
 */
export function ChatComposer({
  port,
  bot,
  botId,
  threadId,
  thread,
  source,
  drafts,
  book,
  pickThread,
  attach,
  dictation,
  speech,
  desktopMode,
}: {
  port: Port;
  bot: BotView;
  botId: string;
  threadId: string;
  thread: ThreadView | undefined;
  source: SourceChoice | undefined;
  drafts: DraftBook;
  book: SendBook;
  pickThread(id: string): void;
  attach: AttachPage;
  dictation: ReturnType<typeof useDictation>;
  speech: ReturnType<typeof useSpeechPlayback>;
  /** The desktop mode reference while the mode is on: each message stays with this Bot, as a conversation only. */
  desktopMode: string | null;
}) {
  const isDefault = threadId === botId;
  // The default thread keeps the draft key it had before threads.
  const scope = {
    kind: "prompt",
    botId: isDefault ? botId : `${botId}::${threadId}`,
  } as const;
  const key = `mimobot:${port.view.spaceId}:${botId}`;
  const pendingKey = `${key}:pending`;
  const stagedKey = `${key}:files:${threadId}`;
  const ownThread = (command: { threadId?: string }) =>
    (command.threadId ?? botId) === threadId;
  const [initial] = useState<PromptContent>(() => {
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
  const current = useRef<PromptContent>(initial);
  const [hasText, setHasText] = useState(() => initial.text.trim().length > 0);
  const hasTextRef = useRef(hasText);
  const [files, setFiles] = useState<PromptContent["files"]>(initial.files);
  const filesRef = useRef(files);
  const draftId = draftIdOf(port.view.spaceId, botId, threadId);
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
    const trimmed = trimForSend(initial.text, initial.mentions ?? []);
    if (
      trimmed.text === saved.command.text &&
      JSON.stringify(initial.files) ===
        JSON.stringify(saved.command.attachments) &&
      JSON.stringify(trimmed.spans) ===
        JSON.stringify(saved.command.mentions ?? [])
    ) {
      return { ...legacy, raw: initial };
    }
    return legacy;
  });
  const pendingRef = useRef(pending);
  const [resumed, setResumed] = useState(() => {
    if (shown.has(draftId)) return null;
    const restored = readStaged(stagedKey);
    return resumeNote(
      initial,
      restored,
      pending !== null &&
        textFrozen(pending, initial) &&
        stagedFrozen(pending, restored),
    );
  });
  // Follows only whether the typed draft is the frozen send, so typing renders nothing more.
  const [draftTextFrozen, setDraftTextFrozen] = useState(() =>
    textFrozen(pending, initial),
  );
  const follow = () =>
    setDraftTextFrozen(textFrozen(pendingRef.current, current.current));
  const [busy, setBusy] = useState(false);
  const { network, expanded, setExpanded, dismissReturn } = useDraftRecovery(
    hasText,
    !!pending,
    busy,
  );
  const resumedRef = useRef(resumed !== null);
  useEffect(() => {
    shown.add(draftId);
  }, [draftId]);
  /** The note of a draft found again goes away at the first change: it describes the draft as it came back. */
  function settle() {
    dismissReturn();
    if (!resumedRef.current) return;
    resumedRef.current = false;
    setResumed(null);
  }
  const captureRef = useRef<Capture | null>(null);
  const sending = useRef(false);
  const [error, setError] = useState("");
  /** Offered only when this bot has service rights. On by default; every action still waits for the person's approval. */
  const canUseServices =
    port.view.tools.status.state === "ready" &&
    (port.view.tools.grants[botId]?.length ?? 0) > 0;
  const [useServices, setUseServices] = useState(true);
  const [storageError, setStorageError] = useState(false);
  const [fan, setFan] = useState(false);
  const fanBox = useRef<HTMLDivElement>(null);
  /** Counts each « Inviter un Bot » choice: every one moves the focus to the first character, even when the list is already open. */
  const [fanFocus, setFanFocus] = useState(0);
  useEffect(() => {
    attach.slot?.querySelector<HTMLElement>("input")?.focus();
  }, [attach.slot]);
  useEffect(() => {
    if (fanFocus) fanBox.current?.querySelector<HTMLElement>("button")?.focus();
  }, [fanFocus]);
  const composer = useRef<HTMLFormElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const caretRef = useRef(0);
  const hideQueryRef = useRef(false);
  const [query, setQuery] = useState<{ start: number; query: string } | null>(
    null,
  );
  const queryRef = useRef<{ start: number; query: string } | null>(null);
  const [foreignTick, refreshForeign] = useState(0);
  const listOpen = Boolean(fan || query);
  function updateQuery(nextText: string, nextCaret: number, unhide = false) {
    if (unhide) hideQueryRef.current = false;
    const prev = queryRef.current;
    if (hideQueryRef.current || !nextText.includes("@")) {
      if (prev !== null) {
        queryRef.current = null;
        setQuery(null);
      }
      return;
    }
    const next = mentionQuery(nextText, nextCaret);
    if (prev?.start !== next?.start || prev?.query !== next?.query) {
      queryRef.current = next;
      setQuery(next);
    }
  }
  function dismissQuery() {
    hideQueryRef.current = true;
    if (queryRef.current !== null) {
      queryRef.current = null;
      setQuery(null);
    }
  }
  useEffect(() => {
    if (!listOpen) return;
    // A press or focus outside the composer, such as on « ··· », closes the list of Bots: two menus are never open together.
    const away = (event: Event) => {
      const target = event.target as Node;
      if (
        composer.current?.contains(target) ||
        fanBox.current?.contains(target)
      )
        return;
      setFan(false);
      dismissQuery();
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
  const draftStatus = useSyncExternalStore(
    drafts.onStatus,
    drafts.status,
    () => "durable" as const,
  );

  const widthRef = useRef(0);
  const grownRef = useRef(false);
  const atCeilingRef = useRef(false);
  const lastSizedTextRef = useRef("");
  const lastSizedWidthRef = useRef(0);

  function resizeTextarea(value: string, force = false) {
    const node = textarea.current;
    if (!node) return;
    const width = widthRef.current;
    // Use an upper bound for wide glyphs (`W`, emoji) with no artificial floor so narrow screens never clip line 2.
    const safeChars = width > 24 ? Math.floor((width - 24) / 16) : 0;
    const definitelyOneLine =
      !value.includes("\n") && value.length <= safeChars;
    // Fast path: already 1 line and guaranteed to fit on 1 line -> zero layout reads or style writes, even on ResizeObserver mount.
    if (!grownRef.current && definitelyOneLine) return;
    if (!force && grownRef.current && definitelyOneLine) {
      node.style.height = "";
      node.style.overflowY = "";
      grownRef.current = false;
      atCeilingRef.current = false;
      lastSizedTextRef.current = value;
      return;
    }
    if (
      !force &&
      value.startsWith(lastSizedTextRef.current) &&
      lastSizedWidthRef.current === width
    ) {
      lastSizedTextRef.current = value;
      if (atCeilingRef.current) return;
      const scrollHeight = node.scrollHeight;
      if (scrollHeight > ONE_LINE_HEIGHT) {
        const capped = Math.min(MAX_COMPOSER_HEIGHT, scrollHeight);
        const nextHeight = `${capped}px`;
        if (node.style.height !== nextHeight) node.style.height = nextHeight;
        const overflow = scrollHeight > MAX_COMPOSER_HEIGHT;
        const nextOverflow = overflow ? "auto" : "hidden";
        if (node.style.overflowY !== nextOverflow)
          node.style.overflowY = nextOverflow;
        grownRef.current = true;
        atCeilingRef.current = overflow;
      }
      return;
    }
    lastSizedTextRef.current = value;
    lastSizedWidthRef.current = width;
    node.style.height = `${ONE_LINE_HEIGHT}px`;
    const scrollHeight = node.scrollHeight;
    if (scrollHeight <= ONE_LINE_HEIGHT) {
      node.style.height = "";
      node.style.overflowY = "";
      grownRef.current = false;
      atCeilingRef.current = false;
    } else {
      const capped = Math.min(MAX_COMPOSER_HEIGHT, scrollHeight);
      node.style.height = `${capped}px`;
      const overflow = scrollHeight > MAX_COMPOSER_HEIGHT;
      node.style.overflowY = overflow ? "auto" : "hidden";
      grownRef.current = true;
      atCeilingRef.current = overflow;
    }
  }
  function syncTextarea(nextText: string) {
    const node = textarea.current;
    if (node && node.value !== nextText) node.value = nextText;
    resizeTextarea(nextText);
  }
  function syncDraftUi(next: PromptContent, fromDom: boolean) {
    current.current = next;
    settle();
    follow();
    const nextHasText = next.text.trim().length > 0;
    if (nextHasText !== hasTextRef.current) {
      hasTextRef.current = nextHasText;
      setHasText(nextHasText);
    }
    if (next.files !== filesRef.current) {
      filesRef.current = next.files;
      setFiles(next.files);
    }
    if (!fromDom) {
      syncTextarea(next.text);
      const pos = Math.min(caretRef.current, next.text.length);
      caretRef.current = pos;
      updateQuery(next.text, pos, false);
    }
  }
  /** Programmatic edit: writes storage at once and updates the DOM textarea if its value changed. */
  function change(next: PromptContent) {
    drafts.write(scope, next);
    syncDraftUi(next, false);
  }
  function hold(next: FrozenSend | null) {
    pendingRef.current = next;
    setPending(next);
    follow();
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
      else syncDraftUi(next, false);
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
  function startDictationWithoutPlayback() {
    speech.stop();
    dictation.start();
  }
  // Typing waits a moment before reaching storage. A composer that leaves writes its draft first.
  useEffect(() => () => drafts.flush(), [drafts]);
  useEffect(() => {
    const update = () => refreshForeign((n) => n + 1);
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, []);
  // Resize on mount only when a non-empty saved draft is restored; an empty composer does zero layout work.
  useEffect(() => {
    if (current.current.text) resizeTextarea(current.current.text, true);
  }, []);
  useEffect(() => {
    const node = textarea.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      if (!width || width === widthRef.current) return;
      const prevWidth = widthRef.current;
      widthRef.current = width;
      if (
        prevWidth !== 0 &&
        (grownRef.current || current.current.text.length > 12)
      ) {
        resizeTextarea(current.current.text, true);
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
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
      const inMode = desktopMode ? { desktopMode: true as const } : {};
      if (desktopMode && (source || trimmed.spans.length)) {
        setError(
          "Le mode bureau reste une conversation avec ce Bot : retirez les @ ou quittez le mode bureau.",
        );
        return;
      }
      if (source && (source.blocked || trimmed.spans.length)) {
        setError(
          source.blocked ??
            "Retirez les @ : une action depuis une version se prépare avec ce Bot seulement.",
        );
        return;
      }
      sending.current = true;
      try {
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
                  canUseServices && useServices && !desktopMode
                    ? "message.send"
                    : "message.say",
                requestId: uid(),
                botId,
                text: trimmed.text,
                attachments: raw.files,
                mentions: trimmed.spans,
                ...place,
                ...inMode,
              },
        );
        if (!command.success || !isSendable(command.data)) {
          setError(
            "Le message ou les pièces jointes dépassent les limites autorisées.",
          );
          sending.current = false;
          return;
        }
        captureRef.current = drafts.write(scope, raw);
        saved = {
          command: command.data,
          raw,
          draftNonce: captureRef.current.nonce,
        };
        hold(saved);
      } catch (reason) {
        sending.current = false;
        setError(failure(reason));
        return;
      }
    } else {
      const savedIsDesktop =
        saved.command.type === "message.say" &&
        saved.command.desktopMode === true;
      if (savedIsDesktop && !desktopMode) {
        setError(
          "Cet envoi en attente appartient au mode bureau. Rouvrez le mode bureau pour le réessayer.",
        );
        return;
      }
      if (!savedIsDesktop && desktopMode) {
        setError(
          "Un envoi du chat normal attend sa confirmation. Quittez le mode bureau pour le réessayer.",
        );
        return;
      }
      if (
        !captureRef.current &&
        JSON.stringify(current.current) === JSON.stringify(saved.raw)
      ) {
        captureRef.current = drafts.write(scope, current.current);
      }
      sending.current = true;
    }
    setExpanded(false);
    setBusy(true);
    setError("");
    try {
      const attempt = await book.run(
        saved,
        desktopMode ? { desktopModeRef: desktopMode } : undefined,
      );
      setStorageError(book.status() === "storage-error");
      if (attempt.kind === "blocked") {
        setError(BLOCKED[attempt.reason]);
        // Keep the frozen copy on storage failure or mode mismatch so the same requestId can be retried.
        if (
          attempt.reason !== "storage-error" &&
          attempt.reason !== "unavailable" &&
          attempt.reason !== "desktop-mode"
        ) {
          hold(null);
          captureRef.current = null;
        }
        return;
      }
      forgetPending(pendingKey, botId, saved.command.requestId);
      const outcome = attempt.outcome;
      if (outcome.kind === "accepted" && outcome.result.kind === "message") {
        sentWorks.set(outcome.result.workId, threadId);
        if (!outcome.result.taskId)
          proposeFrom(outcome.view, {
            messageId: outcome.result.messageId,
            threadId,
            command: saved.command,
          });
      }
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
        const keepUncertainDesktop =
          saved.command.type === "message.say" &&
          saved.command.desktopMode === true &&
          attempt.entry.fact.kind === "unknown" &&
          outcome.kind === "refused" &&
          outcome.code === "invalid_transition";
        if (outcome.kind !== "unknown" && !keepUncertainDesktop) {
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
    const caret = caretRef.current;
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
    caretRef.current = inserted.caret;
    change({
      ...before,
      text: inserted.text,
      mentions: [
        ...rebase(before.text, inserted.text, before.mentions ?? []),
        inserted.span,
      ],
    });
    setFan(false);
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(inserted.caret, inserted.caret);
    });
  }
  const loadingFiles = useRef(false);
  const [readingFiles, setReadingFiles] = useState(false);
  const staged = useStaged(stagedKey);
  // Only the files the frozen send cites are bound to it: a file added since stays free.
  const held = useMemo(() => new Set(pending?.command.files ?? []), [pending]);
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
    settle();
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
    settle();
    const removed = readStaged(stagedKey).find((s) => s.key === key);
    updateStaged(stagedKey, (all) => all.filter((s) => s.key !== key));
    if (removed?.file) void discardAttachment(removed.file.id);
  }
  const uploading = staged.some((s) => !s.file);
  const attachmentChoices = (
    <div
      className="ez-chat-plus-menu"
      hidden={!attach.slot}
      onChange={attach.close}
    >
      <label className="ez-chat-attachment">
        <FileText size={18} aria-hidden="true" />
        <span className="ez-item-text">Joindre des fichiers texte</span>
        {PLUS_ICON}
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
        <Image size={18} aria-hidden="true" />
        <span className="ez-item-text">
          Joindre une image, un PDF ou un DOCX
        </span>
        {PLUS_ICON}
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
        <Folder size={18} aria-hidden="true" />
        <span className="ez-item-text">Joindre un dossier</span>
        {PLUS_ICON}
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
      {!desktopMode && (
        <button
          type="button"
          aria-label="Inviter un Bot"
          aria-expanded={fan}
          onClick={() => {
            attach.close();
            setFan(true);
            setFanFocus((n) => n + 1);
          }}
        >
          <UserPlus size={18} aria-hidden="true" />
          <span className="ez-item-text">Inviter un Bot</span>
          {PLUS_ICON}
        </button>
      )}
    </div>
  );
  return (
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
      {expanded && <h1 className="ez-recovery-title">Reprendre mon message</h1>}
      {foreign.map((d) => (
        <div className="ez-chat-foreign" key={d.id}>
          <p>Brouillon d’une autre page · {d.content.text.slice(0, 100)}</p>
          <button
            onClick={() => {
              const adopted = drafts.adopt(scope, d.id);
              if (adopted) syncDraftUi(adopted, false);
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
      <StorageNote
        sendAtRisk={storageError}
        draftAtRisk={draftStatus !== "durable"}
      />
      {network && (
        <p
          className={`ez-attach-note ez-chat-network-${network}`}
          role="status"
        >
          <span>{NETWORK_NOTES[network]}</span>
          {!expanded && (
            <button
              type="button"
              className="ez-resume-link"
              onClick={() => {
                setExpanded(true);
                textarea.current?.focus();
              }}
            >
              Reprendre mon message
            </button>
          )}
        </p>
      )}
      <div className="ez-compose-notices">
        {pending && !busy && (
          <FrozenSendNote
            held={pending}
            staged={staged}
            draftIsFrozen={draftTextFrozen && stagedFrozen(pending, staged)}
            desktopMode={desktopMode !== null}
          />
        )}
        {resumed && (
          <div className="ez-attach-note" role="status">
            <p>{resumed}</p>
            <button
              type="button"
              aria-label="Masquer ce rappel"
              title="Masquer ce rappel"
              onClick={settle}
            >
              {DISMISS_ICON}
            </button>
          </div>
        )}
        {thread?.archivedAt && (
          <p role="status">Ce fil est archivé. Désarchivez-le pour y écrire.</p>
        )}
        {error && (
          <p className="ez-chat-error" role="alert">
            {error}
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
            <small>{source.blocked ?? sourceNote(bot?.name ?? "ce Bot")}</small>
            <button type="button" onClick={source.clear}>
              Retirer la version source
            </button>
          </div>
        )}
        <ComposerFiles
          texts={files}
          staged={staged}
          held={held}
          removeText={(i) =>
            change({
              ...current.current,
              files: current.current.files.filter((_, index) => index !== i),
            })
          }
          removeStaged={removeStaged}
          focusMessage={() => textarea.current?.focus()}
        />
      </div>
      <div
        className={
          dictation.listening
            ? "ez-chat-dictation ez-chat-listening"
            : "ez-chat-dictation"
        }
        aria-live="polite"
      >
        {dictation.announce && <p>{dictation.announce}</p>}
        {speech.announce && <p className="ez-chat-spoken">{speech.announce}</p>}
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
        <div className="ez-chat-plus">
          <button
            type="button"
            aria-label="Ajouter"
            onClick={() => {
              setFan(false);
              dismissQuery();
              attach.open();
            }}
          >
            {PLUS_ICON}
          </button>
          {attach.slot
            ? createPortal(attachmentChoices, attach.slot)
            : attachmentChoices}
        </div>
        <textarea
          ref={textarea}
          rows={1}
          aria-label="Message"
          placeholder="Message"
          maxLength={LIMITS.messageChars}
          defaultValue={initial.text}
          onChange={(e) => {
            const node = e.currentTarget;
            const value = node.value;
            const pos = node.selectionStart;
            caretRef.current = pos;
            const prev = current.current;
            const next: PromptContent =
              prev.mentions && prev.mentions.length > 0
                ? withText(prev, value)
                : { ...prev, text: value };
            current.current = next;
            settle();
            follow();
            drafts.writeSoon(port.view.spaceId, scope, next);
            const nextHasText = value.trim().length > 0;
            if (nextHasText !== hasTextRef.current) {
              hasTextRef.current = nextHasText;
              setHasText(nextHasText);
            }
            updateQuery(value, pos, true);
            resizeTextarea(value);
          }}
          onSelect={(e) => {
            const pos = e.currentTarget.selectionStart;
            caretRef.current = pos;
            if (current.current.text.includes("@") || queryRef.current !== null)
              updateQuery(current.current.text, pos, false);
          }}
          onBlur={() => drafts.flush()}
          onPaste={(e) => {
            const files = picked(e.clipboardData.files);
            if (!files.length) return;
            e.preventDefault();
            addAny(files);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setFan(false);
              dismissQuery();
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
          {dictation.listening ? STOP_ICON : MIC_ICON}
        </button>
        {/* « Envoyer » appears once there is something to send. The microphone stays, so a dictation can go on. */}
        <button
          type="submit"
          className={busy || pending ? "ez-send-label" : undefined}
          hidden={!hasText && !pending && !busy}
          aria-label="Envoyer le message"
          disabled={busy || readingFiles || uploading || (!hasText && !pending)}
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
            dismissQuery();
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
              dismissQuery();
              textarea.current?.focus();
            }}
          >
            Fermer
          </button>
        </div>
      )}
      {expanded && (
        <button
          type="button"
          className="ez-recovery-back"
          onClick={() => {
            setExpanded(false);
            textarea.current?.focus();
          }}
        >
          Revenir au fil
        </button>
      )}
      {canUseServices && !source && !desktopMode && (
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
  );
}
