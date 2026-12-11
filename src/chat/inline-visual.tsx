import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Code2, Download, Maximize2, X } from "lucide-react";
import {
  INLINE_VISUAL_LIMITS,
  parseInlineVisuals,
  parseStreamingInlineVisuals,
  type InlineVisualBlock,
} from "../../server/src/inline-visuals";
import { Markdown } from "../Markdown";
import { CopyButton, downloadFile } from "../documents/preview";
import type { ThemeMode } from "../theme";
import {
  buildStaticVisualExportHtml,
  visualExportFilename,
  type VisualSnapshot,
} from "./visual-export";

/** The frame's height until it reports its own. */
const DEFAULT_FRAME_HEIGHT = 240;

/**
 * At most `maxConcurrentIframes` frames across the page. The most recently seen or asked-for cards hold the slots; a
 * card that scrolls out keeps its frame until another card needs the slot, so scrolling back does not reload it.
 */
const slots: Array<(mounted: boolean) => void> = [];
function grant() {
  slots.forEach((notify, i) =>
    notify(i < INLINE_VISUAL_LIMITS.maxConcurrentIframes),
  );
}
function promote(notify: (mounted: boolean) => void) {
  const at = slots.indexOf(notify);
  if (at !== -1) slots.splice(at, 1);
  slots.unshift(notify);
  grant();
}
function release(notify: (mounted: boolean) => void) {
  const at = slots.indexOf(notify);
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

function useFrameSlot(card: RefObject<HTMLElement | null>) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    const element = card.current;
    const stop = element ? observe(element, () => promote(setMounted)) : () => {};
    return () => {
      stop();
      release(setMounted);
    };
  }, [card]);
  return { mounted, request: () => promote(setMounted) };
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
 * has the expected shape. Heights are clamped and applied at most once every `heightThrottleMs`. A snapshot belongs to
 * the document that sent it: a new `src`, such as another theme, drops it.
 */
function useFrameBridge(
  frame: RefObject<HTMLIFrameElement | null>,
  active: boolean,
  src: string,
) {
  const [height, setHeight] = useState<number | null>(null);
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
      if (pending !== null) setHeight(pending);
      pending = null;
    };
    const onMessage = (event: MessageEvent) => {
      const own = frame.current?.contentWindow;
      if (event.origin !== "null" || !own || event.source !== own) return;
      const data: unknown = event.data;
      if (!data || typeof data !== "object") return;
      const message = data as Record<string, unknown>;
      if (message.type === "ezrabot:visual-height") {
        if (
          typeof message.height !== "number" ||
          !Number.isFinite(message.height)
        )
          return;
        pending = Math.min(
          INLINE_VISUAL_LIMITS.maxHeightPx,
          Math.max(INLINE_VISUAL_LIMITS.minHeightPx, Math.ceil(message.height)),
        );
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
  }, [frame, active, src]);
  const currentSnapshot = () =>
    snapshot.current?.src === src ? snapshot.current.snapshot : null;
  return { height, currentSnapshot };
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

function CodeToggle({ open, toggle }: { open: boolean; toggle: () => void }) {
  return (
    <button
      type="button"
      className="ez-visual-action"
      aria-expanded={open}
      onClick={toggle}
    >
      <Code2 size={14} aria-hidden="true" />
      {open ? "Masquer le code" : "Voir le code"}
    </button>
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
  return (
    <section
      className="ez-visual-card ez-visual-degraded"
      data-visual-card=""
      data-visual-kind={block.kind}
      data-visual-index={block.index}
      data-visual-status={status}
    >
      <header className="ez-visual-header">
        <span className="ez-visual-badge">{DEGRADED[status].badge}</span>
        <strong className="ez-visual-title">{block.title}</strong>
        <div className="ez-visual-actions">
          <CodeToggle open={code} toggle={() => setCode(!code)} />
        </div>
      </header>
      <p className="ez-visual-note">{DEGRADED[status].note}</p>
      {code && <CodePanel block={block} />}
    </section>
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
  const card = useRef<HTMLElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [code, setCode] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const { mounted, request } = useFrameSlot(card);
  const src = `/api/messages/${encodeURIComponent(messageId)}/visuals/${block.index}?theme=${theme}`;
  const { height, currentSnapshot } = useFrameBridge(frame, mounted, src);

  useEffect(() => {
    if (expanded) dialog.current?.showModal();
  }, [expanded]);

  const iframe = (
    <iframe
      key={src}
      ref={frame}
      className="ez-visual-frame"
      src={src}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      loading="lazy"
      title={block.title}
      style={expanded ? undefined : { height: height ?? DEFAULT_FRAME_HEIGHT }}
    />
  );

  return (
    <section
      ref={card}
      className="ez-visual-card"
      data-visual-card=""
      data-visual-kind={block.kind}
      data-visual-index={block.index}
    >
      <header className="ez-visual-header">
        <span className="ez-visual-badge">Visuel généré</span>
        <strong className="ez-visual-title">{block.title}</strong>
        <div className="ez-visual-actions">
          <button
            type="button"
            className="ez-visual-action"
            onClick={() => {
              request();
              setExpanded(true);
            }}
          >
            <Maximize2 size={14} aria-hidden="true" />
            Agrandir
          </button>
          <button
            type="button"
            className="ez-visual-action"
            onClick={() =>
              downloadFile(
                visualExportFilename(block.title, block.index),
                buildStaticVisualExportHtml({
                  kind: block.kind,
                  title: block.title,
                  code: block.code,
                  theme,
                  snapshot: currentSnapshot(),
                }),
                "text/html;charset=utf-8",
              )
            }
          >
            <Download size={14} aria-hidden="true" />
            Télécharger HTML
          </button>
          <CodeToggle open={code} toggle={() => setCode(!code)} />
        </div>
      </header>
      {mounted && !expanded ? (
        iframe
      ) : (
        <div
          className="ez-visual-placeholder"
          style={{ height: height ?? DEFAULT_FRAME_HEIGHT }}
        >
          {expanded ? (
            <span>Visuel ouvert en grand.</span>
          ) : (
            <button
              type="button"
              className="ez-visual-action"
              onClick={request}
            >
              Afficher le visuel
            </button>
          )}
        </div>
      )}
      {code && <CodePanel block={block} />}
      {expanded && (
        <dialog
          ref={dialog}
          className="ez-visual-modal"
          aria-label={`Visuel généré : ${block.title}`}
          onClose={() => setExpanded(false)}
        >
          <header className="ez-visual-header">
            <span className="ez-visual-badge">Visuel généré</span>
            <strong className="ez-visual-title">{block.title}</strong>
            <button
              type="button"
              className="ez-visual-action"
              aria-label="Fermer"
              onClick={() => dialog.current?.close()}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </header>
          {mounted && iframe}
        </dialog>
      )}
    </section>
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
    () => (visualsAllowed ? parseInlineVisuals(text) : null),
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

/** A reply still being written: each visual block is a calm placeholder until the message is saved. */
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
          <div
            key={i}
            className={`ez-visual-streaming${segment.incomplete ? " ez-visual-streaming-incomplete" : ""}`}
            data-visual-streaming={
              segment.incomplete ? "incomplete" : "writing"
            }
            role="status"
          >
            <span className="ez-visual-badge">
              {segment.incomplete ? "Visuel incomplet" : "Création du visuel…"}
            </span>
            <span className="ez-visual-title">{segment.title}</span>
          </div>
        ) : null,
      )}
    </>
  );
}
