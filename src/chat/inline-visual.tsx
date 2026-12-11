import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Code2, Download, Maximize2, X } from "lucide-react";
import {
  INLINE_VISUAL_LIMITS,
  parseInlineVisuals,
  parseStreamingInlineVisuals,
  type InlineVisualBlock,
  type InlineVisualKind,
} from "../../server/src/inline-visuals";
import { Markdown } from "../Markdown";
import { CopyButton, downloadFile } from "../documents/preview";
import type { ThemeMode } from "../theme";
import type { VisualSnapshot } from "./visual-export";

type Parsed = ReturnType<typeof parseInlineVisuals>;
const PARSE_CACHE_ENTRIES = 500;
const PARSE_CACHE_CHARS = 2_000_000;
/** Parsed replies by source text, least recently used first. A thread shown again is not parsed again. Never mutated. */
const parsedReplies = new Map<string, Parsed>();
let parsedChars = 0;
function parsedReply(text: string): Parsed {
  const hit = parsedReplies.get(text);
  if (hit !== undefined) {
    parsedReplies.delete(text);
    parsedReplies.set(text, hit);
    return hit;
  }
  const parsed = parseInlineVisuals(text);
  parsedReplies.set(text, parsed);
  parsedChars += text.length;
  for (const oldest of parsedReplies.keys()) {
    if (
      parsedReplies.size <= PARSE_CACHE_ENTRIES &&
      parsedChars <= PARSE_CACHE_CHARS
    )
      break;
    parsedReplies.delete(oldest);
    parsedChars -= oldest.length;
  }
  return parsed;
}

/** A card's height before its frame reports one, shared by the streaming skeleton and the saved card. */
const INITIAL_HEIGHT_BY_KIND: Record<InlineVisualKind, number> = {
  mermaid: 280,
  visual: 320,
};

const clampHeight = (height: number) =>
  Math.min(
    INLINE_VISUAL_LIMITS.maxHeightPx,
    Math.max(INLINE_VISUAL_LIMITS.minHeightPx, Math.ceil(height)),
  );

/**
 * The last height each frame measured, keyed by `messageId:index:theme`, so a card reopened in this tab starts at its
 * real size. Kept in `sessionStorage` when the page may use it; the oldest entries go first past `max`.
 */
const VisualHeightCache = {
  storageKey: "ezrabot.visualHeights",
  max: 200,
  entries: null as Map<string, number> | null,
  load(): Map<string, number> {
    if (this.entries) return this.entries;
    this.entries = new Map();
    try {
      const saved: unknown = JSON.parse(
        sessionStorage.getItem(this.storageKey) ?? "[]",
      );
      if (Array.isArray(saved))
        for (const entry of saved.slice(-this.max))
          if (
            Array.isArray(entry) &&
            typeof entry[0] === "string" &&
            typeof entry[1] === "number" &&
            Number.isFinite(entry[1])
          )
            this.entries.set(entry[0], clampHeight(entry[1]));
    } catch {
      // Storage blocked or unreadable: the cache lives in memory only.
    }
    return this.entries;
  },
  get(key: string): number | undefined {
    return this.load().get(key);
  },
  set(key: string, height: number) {
    const entries = this.load();
    if (entries.get(key) === height) return;
    entries.delete(key);
    entries.set(key, height);
    for (const oldest of entries.keys()) {
      if (entries.size <= this.max) break;
      entries.delete(oldest);
    }
    try {
      sessionStorage.setItem(this.storageKey, JSON.stringify([...entries]));
    } catch {
      // Storage full or blocked: the memory copy still serves this page.
    }
  },
};

/**
 * Chromium and Firefox keep the reading position themselves when content above it changes size (`overflow-anchor`).
 * Elsewhere, a card entirely above the visible part of the thread moves the scroll by its own change of height.
 */
const nativeScrollAnchoring =
  typeof CSS !== "undefined" && CSS.supports("overflow-anchor", "auto");

type ScrollerAnchorState = {
  lastScrollTop: number;
  heights: Map<HTMLElement, number>;
  observer: ResizeObserver;
  onScroll: () => void;
};

const scrollerStates = new WeakMap<HTMLElement, ScrollerAnchorState>();

function domOrder(a: HTMLElement, b: HTMLElement): number {
  if (a === b) return 0;
  return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
    ? -1
    : 1;
}

function observeCardInScroller(
  scroller: HTMLElement,
  element: HTMLElement,
): () => void {
  let state = scrollerStates.get(scroller);
  if (!state) {
    const created: ScrollerAnchorState = {
      lastScrollTop: scroller.scrollTop,
      heights: new Map(),
      onScroll() {
        const nextMax = Math.max(
          0,
          scroller.scrollHeight - scroller.clientHeight,
        );
        if (
          created.lastScrollTop > nextMax &&
          Math.abs(scroller.scrollTop - nextMax) <= 1
        ) {
          let pendingDelta = 0;
          for (const [card, prev] of created.heights) {
            pendingDelta += card.offsetHeight - prev;
          }
          if (pendingDelta < 0) return;
        }
        created.lastScrollTop = scroller.scrollTop;
      },
      observer: new ResizeObserver(() => {
        const maxScroll = Math.max(
          0,
          scroller.scrollHeight - scroller.clientHeight,
        );
        const clamped = created.lastScrollTop - scroller.scrollTop;
        const scrollerTop = scroller.getBoundingClientRect().top;
        const cards = [...created.heights.keys()].sort(domOrder);
        let cumulativeShift = 0;
        let aboveDelta = 0;
        let anyChanged = false;
        for (const card of cards) {
          const prev = created.heights.get(card)!;
          const next = card.offsetHeight;
          const delta = next - prev;
          created.heights.set(card, next);
          if (delta !== 0) anyChanged = true;
          const oldBottom =
            card.getBoundingClientRect().bottom -
            (cumulativeShift + delta) -
            clamped;
          cumulativeShift += delta;
          if (delta !== 0 && oldBottom <= scrollerTop) aboveDelta += delta;
        }
        if (!anyChanged) return;
        const prevMaxScroll = Math.max(0, maxScroll - cumulativeShift);
        const wasAtBottom = prevMaxScroll - created.lastScrollTop <= 2;
        if (wasAtBottom) {
          scroller.scrollTop = maxScroll;
        } else if (aboveDelta !== 0) {
          scroller.scrollTop = Math.max(
            0,
            Math.min(maxScroll, created.lastScrollTop + aboveDelta),
          );
        }
        created.lastScrollTop = scroller.scrollTop;
      }),
    };
    scroller.addEventListener("scroll", created.onScroll, { passive: true });
    scrollerStates.set(scroller, created);
    state = created;
  }
  state.heights.set(element, element.offsetHeight);
  state.observer.observe(element);
  return () => {
    state.observer.unobserve(element);
    state.heights.delete(element);
    if (state.heights.size === 0) {
      state.observer.disconnect();
      scroller.removeEventListener("scroll", state.onScroll);
      scrollerStates.delete(scroller);
    }
  };
}

function useScrollAnchor(card: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const element = card.current;
    if (!element || nativeScrollAnchoring || typeof ResizeObserver === "undefined")
      return;
    const scroller = element.closest<HTMLElement>(".ez-chat-scroll");
    if (!scroller) return;
    return observeCardInScroller(scroller, element);
  }, [card]);
}

/**
 * At most `maxConcurrentIframes` frames across the page. Pinned cards (an open modal) stay mounted first; the most
 * recently seen or asked-for cards hold the remaining slots so scrolling back does not reload them.
 */
type SlotEntry = { notify: (mounted: boolean) => void; pinned: boolean };
const slots: SlotEntry[] = [];
function grant() {
  let remaining: number = INLINE_VISUAL_LIMITS.maxConcurrentIframes;
  for (const entry of slots) {
    if (!entry.pinned) continue;
    entry.notify(true);
    remaining = Math.max(0, remaining - 1);
  }
  for (const entry of slots) {
    if (entry.pinned) continue;
    entry.notify(remaining > 0);
    if (remaining > 0) remaining -= 1;
  }
}
function promote(notify: (mounted: boolean) => void, pinned = false) {
  const at = slots.findIndex((entry) => entry.notify === notify);
  const existing = at === -1 ? { notify, pinned } : slots.splice(at, 1)[0]!;
  existing.pinned = pinned || existing.pinned;
  slots.unshift(existing);
  grant();
}
function setPinned(notify: (mounted: boolean) => void, pinned: boolean) {
  const entry = slots.find((item) => item.notify === notify);
  if (entry) {
    const wasPinned = entry.pinned;
    entry.pinned = pinned;
    if (pinned || wasPinned) promote(notify, pinned);
    else grant();
  } else if (pinned) {
    promote(notify, true);
  }
}
function release(notify: (mounted: boolean) => void) {
  const at = slots.findIndex((entry) => entry.notify === notify);
  if (at === -1) return;
  slots.splice(at, 1);
  grant();
}

let observer: IntersectionObserver | null = null;
const onVisible = new Map<Element, () => void>();
function observe(element: Element, visible: () => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    visible();
    return () => {};
  }
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries)
        if (entry.isIntersecting) onVisible.get(entry.target)?.();
    },
    { rootMargin: "200px 0px" },
  );
  onVisible.set(element, visible);
  observer.observe(element);
  return () => {
    onVisible.delete(element);
    observer?.unobserve(element);
  };
}

function useFrameSlot(card: RefObject<HTMLElement | null>, pinned = false) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    const element = card.current;
    const stop = element ? observe(element, () => promote(setMounted)) : () => {};
    return () => {
      stop();
      release(setMounted);
    };
  }, [card]);
  useEffect(() => {
    setPinned(setMounted, pinned);
  }, [pinned]);
  return { mounted, request: () => promote(setMounted, pinned) };
}

function parseSnapshot(data: Record<string, unknown>): VisualSnapshot | null {
  if (data.format === "svg" && typeof data.data === "string")
    return data.data.length <= INLINE_VISUAL_LIMITS.svgSnapshotMaxBytes
      ? { format: "svg", data: data.data }
      : null;
  if (
    data.format === "png" &&
    typeof data.data === "string" &&
    data.data.startsWith("data:image/png;base64,") &&
    data.data.length <= INLINE_VISUAL_LIMITS.pngSnapshotMaxBytes
  )
    return { format: "png", data: data.data };
  return null;
}

/**
 * Listens to the frame only: a message counts when it comes from the sandboxed (`null`) origin of this very frame and
 * has the expected shape. Inline heights are clamped, applied at most once every `heightThrottleMs` and remembered under
 * `heightKey`; modal frames report snapshots only so they never overwrite the inline card height.
 */
function useFrameBridge(
  frame: RefObject<HTMLIFrameElement | null>,
  active: boolean,
  src: string,
  heightKey: string,
  measureHeight: boolean,
  instanceKey: string,
) {
  const [measured, setMeasured] = useState<{
    src: string;
    instanceKey: string;
    height: number;
  } | null>(null);
  const snapshot = useRef<{ src: string; snapshot: VisualSnapshot } | null>(
    null,
  );
  useEffect(() => {
    snapshot.current = null;
  }, [src]);
  useEffect(() => {
    if (!active) return;
    let last = 0;
    let pending: number | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const apply = () => {
      timer = undefined;
      last = Date.now();
      if (pending === null) return;
      const height = pending;
      pending = null;
      VisualHeightCache.set(heightKey, height);
      setMeasured({ src, instanceKey, height });
    };
    const onMessage = (event: MessageEvent) => {
      const own = frame.current?.contentWindow;
      if (event.origin !== "null" || !own || event.source !== own) return;
      const data: unknown = event.data;
      if (!data || typeof data !== "object") return;
      const message = data as Record<string, unknown>;
      if (message.type === "ezrabot:visual-height") {
        if (
          !measureHeight ||
          typeof message.height !== "number" ||
          !Number.isFinite(message.height)
        )
          return;
        pending = clampHeight(message.height);
        const wait =
          INLINE_VISUAL_LIMITS.heightThrottleMs - (Date.now() - last);
        if (wait <= 0) apply();
        else timer ??= setTimeout(apply, wait);
      } else if (message.type === "ezrabot:visual-snapshot") {
        const valid = parseSnapshot(message);
        if (valid) snapshot.current = { src, snapshot: valid };
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      if (timer) clearTimeout(timer);
    };
  }, [frame, active, src, heightKey, measureHeight, instanceKey]);
  const currentSnapshot = () =>
    snapshot.current?.src === src ? snapshot.current.snapshot : null;
  return {
    measuredHeight: measured?.src === src ? measured.height : null,
    measuredForInstance: measured?.instanceKey === instanceKey,
    lastHeight: measured?.height ?? null,
    currentSnapshot,
  };
}

function CodePanel({ block }: { block: InlineVisualBlock }) {
  return (
    <div className="ez-visual-code">
      <div className="ez-visual-code-actions">
        <CopyButton text={block.code} label="Copier" />
      </div>
      <pre>
        <code>{block.code}</code>
      </pre>
    </div>
  );
}

function IconAction({
  label,
  icon,
  onClick,
  expanded,
}: {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  expanded?: boolean;
}) {
  return (
    <button
      type="button"
      className="ez-visual-action"
      aria-label={label}
      title={label}
      aria-expanded={expanded}
      onClick={onClick}
    >
      {icon}
    </button>
  );
}

function CodeToggle({ open, toggle }: { open: boolean; toggle: () => void }) {
  return (
    <IconAction
      label={open ? "Masquer le code" : "Voir le code"}
      icon={<Code2 size={15} aria-hidden="true" />}
      expanded={open}
      onClick={toggle}
    />
  );
}

/** The attribution EzraBot writes outside every visual, in words, so a visual cannot pass itself off as the app. */
function Attribution({
  id,
  badge,
  title,
}: {
  id?: string;
  badge: string;
  title: string;
}) {
  return (
    <span id={id} className="ez-visual-label">
      <span className="ez-visual-badge">{badge}</span>
      <span className="ez-visual-separator" aria-hidden="true">
        ·
      </span>
      <span className="ez-visual-title">{title}</span>
    </span>
  );
}

/** `id` names the figure: its caption also holds the actions, whose labels are not part of the visual's name. */
function Caption({
  id,
  badge,
  title,
  children,
}: {
  id: string;
  badge: string;
  title: string;
  children?: ReactNode;
}) {
  return (
    <figcaption className="ez-visual-caption">
      <Attribution id={id} badge={badge} title={title} />
      {children && <div className="ez-visual-actions">{children}</div>}
    </figcaption>
  );
}

type DegradedStatus = Exclude<InlineVisualBlock["status"], "ready">;

const DEGRADED: Record<DegradedStatus, { badge: string; note: string }> = {
  too_large: {
    badge: "Visuel non affiché",
    note: `Visuel trop volumineux (limite : ${INLINE_VISUAL_LIMITS.maxCharsPerBlock.toLocaleString("fr-CA")} caractères)`,
  },
  limit_reached: {
    badge: "Visuel non affiché",
    note: `Limite de ${INLINE_VISUAL_LIMITS.maxPerMessage} visuels par message atteinte`,
  },
  incomplete: {
    badge: "Visuel incomplet",
    note: "Ce visuel a été interrompu avant la fin de la réponse.",
  },
};

function DegradedCard({
  block,
  status,
}: {
  block: InlineVisualBlock;
  status: DegradedStatus;
}) {
  const [code, setCode] = useState(false);
  const labelId = useId();
  return (
    <div
      className="ez-visual-card ez-visual-degraded"
      data-visual-card=""
      data-visual-kind={block.kind}
      data-visual-index={block.index}
      data-visual-status={status}
      data-code-open={code}
    >
      <figure aria-labelledby={labelId} className="ez-visual-figure">
        <p className="ez-visual-note">{DEGRADED[status].note}</p>
        <Caption
          id={labelId}
          badge={DEGRADED[status].badge}
          title={block.title}
        >
          <CodeToggle open={code} toggle={() => setCode(!code)} />
        </Caption>
      </figure>
      {code && <CodePanel block={block} />}
    </div>
  );
}

function VisualCard({
  messageId,
  block,
  theme,
}: {
  messageId: string;
  block: InlineVisualBlock;
  theme: ThemeMode;
}) {
  const card = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [code, setCode] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [exportError, setExportError] = useState("");
  const [loadedInstanceKey, setLoadedInstanceKey] = useState<string | null>(
    null,
  );
  const labelId = useId();
  const { mounted, request } = useFrameSlot(card, expanded);
  const inlineActive = mounted && !expanded;
  const src = `/api/messages/${encodeURIComponent(messageId)}/visuals/${block.index}?theme=${theme}`;
  const inlineKey = inlineActive ? src : null;
  const [mountSeq, setMountSeq] = useState(0);
  const [prevInlineKey, setPrevInlineKey] = useState<string | null>(inlineKey);
  if (inlineKey !== prevInlineKey) {
    setPrevInlineKey(inlineKey);
    if (inlineKey !== null) setMountSeq((n) => n + 1);
  }
  useScrollAnchor(card);
  const heightKey = `${messageId}:${block.index}:${theme}`;
  const instanceKey = `${mountSeq}:${src}`;
  const { measuredHeight, measuredForInstance, lastHeight, currentSnapshot } =
    useFrameBridge(
      frame,
      mounted,
      src,
      heightKey,
      inlineActive,
      instanceKey,
    );
  const height =
    measuredHeight ??
    VisualHeightCache.get(heightKey) ??
    lastHeight ??
    INITIAL_HEIGHT_BY_KIND[block.kind];
  const ready = measuredForInstance || loadedInstanceKey === instanceKey;

  useEffect(() => {
    if (expanded) dialog.current?.showModal();
  }, [expanded]);

  const iframe = (
    <iframe
      key={expanded ? `modal:${src}` : instanceKey}
      ref={frame}
      className="ez-visual-frame"
      src={src}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      loading="lazy"
      title={block.title}
      style={expanded ? undefined : { height }}
      onLoad={() => {
        if (!expanded) setLoadedInstanceKey(instanceKey);
      }}
    />
  );

  return (
    <div
      ref={card}
      className="ez-visual-card"
      data-visual-card=""
      data-visual-kind={block.kind}
      data-visual-index={block.index}
      data-code-open={code}
    >
      <figure aria-labelledby={labelId} className="ez-visual-figure">
        <div
          className="ez-visual-surface"
          data-ready={inlineActive ? ready : undefined}
        >
          {inlineActive ? (
            iframe
          ) : (
            <div className="ez-visual-placeholder" style={{ height }}>
              {expanded ? (
                <span>Visuel ouvert en grand.</span>
              ) : (
                <button
                  type="button"
                  className="ez-visual-show"
                  onClick={request}
                >
                  Afficher le visuel
                </button>
              )}
            </div>
          )}
          {expanded && (
            <dialog
              ref={dialog}
              className="ez-visual-modal"
              aria-label={`Visuel généré : ${block.title}`}
              onClose={() => setExpanded(false)}
            >
              <header className="ez-visual-header">
                <Attribution badge="Visuel généré" title={block.title} />
                <IconAction
                  label="Fermer"
                  icon={<X size={16} aria-hidden="true" />}
                  onClick={() => dialog.current?.close()}
                />
              </header>
              {mounted && iframe}
            </dialog>
          )}
        </div>
        <Caption id={labelId} badge="Visuel généré" title={block.title}>
          <IconAction
            label="Agrandir"
            icon={<Maximize2 size={15} aria-hidden="true" />}
            onClick={() => {
              request();
              setExpanded(true);
            }}
          />
          <IconAction
            label="Télécharger HTML"
            icon={<Download size={15} aria-hidden="true" />}
            onClick={async () => {
              setExportError("");
              const snapshot = currentSnapshot();
              try {
                // The export kit loads at the first download: it stays out of the chat bundle.
                const { buildStaticVisualExportHtml, visualExportFilename } =
                  await import("./visual-export");
                downloadFile(
                  visualExportFilename(block.title, block.index),
                  buildStaticVisualExportHtml({
                    kind: block.kind,
                    title: block.title,
                    code: block.code,
                    theme,
                    snapshot,
                  }),
                  "text/html;charset=utf-8",
                );
              } catch {
                setExportError(
                  "Le téléchargement a échoué. Rechargez la page puis réessayez.",
                );
              }
            }}
          />
          <CodeToggle open={code} toggle={() => setCode(!code)} />
        </Caption>
      </figure>
      {exportError && (
        <p className="ez-chat-error" role="alert">
          {exportError}
        </p>
      )}
      {code && <CodePanel block={block} />}
    </div>
  );
}

/**
 * A saved reply. Its `mermaid` and `visual` blocks run in a sandboxed frame served by the PC, and only when the server
 * allowed this message's provenance; otherwise the reply stays plain Markdown, code included.
 */
export function InlineVisualMessage({
  messageId,
  text,
  visualsAllowed,
  theme,
}: {
  messageId: string;
  text: string;
  visualsAllowed: boolean;
  theme: ThemeMode;
}) {
  const parsed = useMemo(
    () => (visualsAllowed ? parsedReply(text) : null),
    [text, visualsAllowed],
  );
  if (!parsed || parsed.blocks.length === 0) return <Markdown text={text} />;
  return (
    <>
      {parsed.segments.map((segment, i) =>
        segment.kind === "markdown" ? (
          <Markdown key={i} text={segment.text} />
        ) : segment.kind === "visual" ? (
          segment.block.status === "ready" ? (
            <VisualCard
              key={i}
              messageId={messageId}
              block={segment.block}
              theme={theme}
            />
          ) : (
            <DegradedCard
              key={i}
              block={segment.block}
              status={segment.block.status}
            />
          )
        ) : null,
      )}
    </>
  );
}

function StreamingCard({
  kind,
  title,
  incomplete,
}: {
  kind: InlineVisualKind;
  title: string;
  incomplete: boolean;
}) {
  const labelId = useId();
  return (
    <div
      className={`ez-visual-card ez-visual-streaming${incomplete ? " ez-visual-streaming-incomplete" : ""}`}
      data-visual-streaming={incomplete ? "incomplete" : "writing"}
      role="status"
    >
      <figure aria-labelledby={labelId} className="ez-visual-figure">
        <div
          className="ez-visual-skeleton"
          style={{ height: INITIAL_HEIGHT_BY_KIND[kind] }}
        />
        <Caption
          id={labelId}
          badge={incomplete ? "Visuel incomplet" : "Création du visuel…"}
          title={title}
        >
          <span className="ez-visual-actions-spacer" aria-hidden="true" />
        </Caption>
      </figure>
    </div>
  );
}

/**
 * A reply still being written: each visual block is a calm skeleton, shaped like the card that replaces it once the
 * message is saved. Its partial code never runs and is never shown.
 */
export function StreamingVisualMessage({
  text,
  final,
}: {
  text: string;
  final: boolean;
}) {
  const segments = useMemo(
    () => parseStreamingInlineVisuals(text, final),
    [text, final],
  );
  if (!segments.some((segment) => segment.kind === "streaming"))
    return <Markdown text={text} />;
  return (
    <>
      {segments.map((segment, i) =>
        segment.kind === "markdown" ? (
          <Markdown key={i} text={segment.text} />
        ) : segment.kind === "streaming" ? (
          <StreamingCard
            key={i}
            kind={segment.visualKind}
            title={segment.title}
            incomplete={segment.incomplete}
          />
        ) : null,
      )}
    </>
  );
}
