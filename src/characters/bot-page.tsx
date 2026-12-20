import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { ArrowLeft, Pencil, X, Zap } from "lucide-react";
import type { BotView } from "../../server/src/protocol";
import type { Port } from "../port";
import { Mascot } from "../Mascot";
import {
  SEGMENTS,
  activityRows,
  approvalRows,
  botStatus,
  memoryRows,
  routineRows,
  type BotRow,
  type SegmentId,
} from "./bot-page-model";
import { BrowserSegment } from "./bot-page-browser";
import { DetailSheet, Empty, ICONS, RowList } from "./bot-page-rows";
import "./bot-page.css";

/**
 * The page of one Bot, as in Muse: its mascot, what it does now, and five icon segments over the data the server
 * already serves for it. On a phone it rises over the thread; on a PC it opens as a panel at the right of the thread.
 * The pencil opens the settings editor that already exists.
 */
export function BotPage({
  port,
  botId,
  settings,
  openSettings = false,
  initialSegment = "activity",
}: {
  port: Port;
  botId: string;
  /** The existing editor of this Bot: appearance, behaviour, engine, rights, memory and deletion. */
  settings: ReactNode;
  /** Opens on the editor rather than on the page. */
  openSettings?: boolean;
  /** The segment shown first, for a shortcut of the Bot's card. */
  initialSegment?: SegmentId;
}) {
  const bot = port.view.bots.find((b) => b.id === botId);
  const [editing, setEditing] = useState(openSettings);
  // Kept here, so « Revenir » from the editor comes back to the segment it left.
  const [segment, setSegment] = useState<SegmentId>(initialSegment);
  const panel = useRef<HTMLElement>(null);
  const pen = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  const close = useClose(port, botId);
  useEffect(() => {
    // The page takes the focus when it opens, so a keyboard or a screen reader lands on it.
    panel.current
      ?.querySelector<HTMLElement>(".ez-botpage-close")
      ?.focus({ preventScroll: true });
  }, [botId]);
  useEffect(() => {
    if (!editing && wasEditing.current) pen.current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  let body: ReactNode;
  if (!bot)
    body = (
      <div className="ez-botpage-empty">
        <p>Ce Bot n’est plus disponible.</p>
      </div>
    );
  else if (editing) body = <div className="ez-botpage-edit">{settings}</div>;
  else
    body = (
      <Overview
        port={port}
        bot={bot}
        pen={pen}
        segment={segment}
        choose={setSegment}
        edit={() => setEditing(true)}
      />
    );
  return (
    <aside
      ref={panel}
      className="ez-botpage"
      aria-label={bot ? `Page de ${bot.name}` : "Page du Bot"}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented) return;
        if (inField(e.target)) return;
        e.preventDefault();
        if (editing) setEditing(false);
        else close();
      }}
    >
      <Bar
        back={editing ? `Revenir à la page de ${bot?.name ?? "ce Bot"}` : null}
        onBack={() => setEditing(false)}
        onClose={close}
      />
      {body}
    </aside>
  );
}

/** Closes the page on the thread of its Bot. The focus goes back to what opened the page, or to the Bot's mascot. */
function useClose(port: Port, botId: string) {
  // What had the focus when the page opened: a line of the list, or the floating mascot of the thread.
  const [opener] = useState(() => document.activeElement);
  return () => {
    port.go({ page: "chat", botId });
    setTimeout(() => {
      const mascot = document.querySelector<HTMLElement>(".ez-chat-head-bot");
      if (opener instanceof HTMLElement && opener !== document.body)
        opener.focus({ preventScroll: true });
      // The opener may be gone, or sit in the closed phone menu, laid out but hidden: then the mascot takes it.
      if (document.activeElement !== opener)
        mascot?.focus({ preventScroll: true });
    });
  };
}

/** Échap in a field of the editor belongs to that field: it never closes the editor over a draft. */
const inField = (target: EventTarget) =>
  target instanceof Element &&
  !!target.closest(
    "input, textarea, select, [contenteditable]:not([contenteditable='false'])",
  );

/** The top of the page: back to the page while editing, and close. */
function Bar({
  back,
  onBack,
  onClose,
}: {
  back: string | null;
  onBack: () => void;
  onClose: () => void;
}) {
  return (
    <div className="ez-botpage-bar">
      {back ? (
        <button
          type="button"
          className="ez-botpage-round"
          aria-label={back}
          title="Revenir"
          onClick={onBack}
        >
          <ArrowLeft size={18} aria-hidden="true" />
        </button>
      ) : (
        <span />
      )}
      <button
        type="button"
        className="ez-botpage-round ez-botpage-close"
        aria-label="Fermer la page du Bot"
        title="Fermer"
        onClick={onClose}
      >
        <X size={18} aria-hidden="true" />
      </button>
    </div>
  );
}

function rowsOf(segment: SegmentId, port: Port, bot: BotView): BotRow[] {
  switch (segment) {
    case "activity":
      return activityRows(port.view, bot.id);
    case "approvals":
      return approvalRows(port.view, bot.id);
    case "routines":
      return routineRows(port.view, bot.id);
    case "memory":
      return memoryRows(port.view, bot);
    case "browser":
      return [];
  }
}

function Overview({
  port,
  bot,
  pen,
  segment,
  choose,
  edit,
}: {
  port: Port;
  bot: BotView;
  pen: RefObject<HTMLButtonElement | null>;
  segment: SegmentId;
  choose: (id: SegmentId) => void;
  edit: () => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const base = useId();
  const rows = useMemo(() => rowsOf(segment, port, bot), [segment, port, bot]);
  const current = SEGMENTS.find((s) => s.id === segment) ?? SEGMENTS[0];
  // The sheet reads its line again on each view, so a decision taken elsewhere shows at once.
  const open = rows.find((row) => row.id === openId) ?? null;
  let content: ReactNode;
  if (segment === "browser") content = <BrowserSegment port={port} bot={bot} />;
  else if (!rows.length)
    content = <Empty segment={segment} bot={bot} port={port} edit={edit} />;
  else
    content = (
      <RowList
        rows={rows}
        icon={ICONS[segment]}
        open={(row, button) => {
          opener.current = button;
          setOpenId(row.id);
        }}
      />
    );
  return (
    <>
      <Identity port={port} bot={bot} pen={pen} edit={edit} />
      <Segments base={base} name={bot.name} segment={segment} choose={choose} />
      <section
        className="ez-botpage-list"
        role="tabpanel"
        id={`${base}-panel`}
        aria-labelledby={`${base}-tab-${segment}`}
      >
        <h3>{current.label}</h3>
        {content}
      </section>
      {open && (
        <DetailSheet
          row={open}
          edit={segment === "memory" ? edit : null}
          go={(to) => port.go(to)}
          close={() => {
            setOpenId(null);
            opener.current?.focus();
          }}
        />
      )}
    </>
  );
}

/** The mascot in its round, the pencil, the name, and what the Bot does now. */
function Identity({
  port,
  bot,
  pen,
  edit,
}: {
  port: Port;
  bot: BotView;
  pen: RefObject<HTMLButtonElement | null>;
  edit: () => void;
}) {
  const status = botStatus(port.view, bot);
  return (
    <header className="ez-botpage-id">
      <span className="ez-botpage-big">
        <Mascot shape={bot.shape} color={bot.color} size={76} animated />
        <button
          ref={pen}
          type="button"
          className="ez-botpage-pen"
          aria-label={`Modifier la forme, la couleur et les réglages de ${bot.name}`}
          title="Modifier"
          onClick={edit}
        >
          <Pencil size={16} aria-hidden="true" />
        </button>
      </span>
      <h2>{bot.name}</h2>
      {bot.title && <p className="ez-botpage-role">{bot.title}</p>}
      <p className="ez-botpage-state" role="status">
        {status.busy ? (
          <span className="ez-botpage-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        ) : (
          <span className="ez-botpage-bolt" aria-hidden="true">
            <Zap size={12} />
          </span>
        )}
        {status.text}
      </p>
    </header>
  );
}

/** The key that moves the focus to another tab, as in a WAI-ARIA tab list, or null. */
function nextTab(key: string, index: number): number | null {
  const last = SEGMENTS.length - 1;
  if (key === "ArrowRight") return index === last ? 0 : index + 1;
  if (key === "ArrowLeft") return index === 0 ? last : index - 1;
  if (key === "Home") return 0;
  if (key === "End") return last;
  return null;
}

/** The five icon segments, in a pill. Arrows, Home and End move between them. */
function Segments({
  base,
  name,
  segment,
  choose,
}: {
  base: string;
  name: string;
  segment: SegmentId;
  choose: (id: SegmentId) => void;
}) {
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  function move(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    const next = nextTab(e.key, index);
    if (next === null) return;
    e.preventDefault();
    choose(SEGMENTS[next].id);
    tabs.current[next]?.focus();
  }
  return (
    <div
      className="ez-botpage-seg"
      role="tablist"
      aria-label={`Sections de ${name}`}
    >
      {SEGMENTS.map((item, index) => {
        const Icon = ICONS[item.id];
        const selected = item.id === segment;
        return (
          <button
            key={item.id}
            ref={(el) => {
              tabs.current[index] = el;
            }}
            type="button"
            role="tab"
            id={`${base}-tab-${item.id}`}
            aria-controls={`${base}-panel`}
            aria-selected={selected}
            aria-label={item.label}
            title={item.label}
            tabIndex={selected ? 0 : -1}
            className={selected ? "selected" : undefined}
            onClick={() => choose(item.id)}
            onKeyDown={(e) => move(e, index)}
          >
            <Icon size={19} aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );
}
