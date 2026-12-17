import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal } from "lucide-react";
import type {
  BotView,
  Command,
  ThreadView,
} from "../../server/src/protocol";
import { THREAD_LIMITS } from "../protocol-lite";
import { uid } from "../api";
import { useDismiss } from "./dismiss";
import type { Port } from "../port";

type Props = {
  port: Port;
  bot: BotView;
  selected: ThreadView;
  select(threadId: string): void;
  fail(message: string): void;
  /** Opens the capture of this thread as a skill draft. Absent while the thread has no message. */
  teach?: (() => void) | undefined;
  /** Shown in the header before « ··· ». */
  actions?: ReactNode;
};

/** The conversations of one character: switch, create, rename, archive. The default thread is never archived. */
export function ThreadBar({ port, bot, selected, select, fail, teach, actions }: Props) {
  const [busy, setBusy] = useState(false);
  const [showArchived, setShowArchived] = useState(
    selected.archivedAt !== null,
  );
  const [title, setTitle] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  /** Closing the menu also drops an unsaved rename, so it reopens on its actions. */
  const close = useCallback(() => {
    setOpen(false);
    setTitle(null);
  }, []);
  useDismiss(box, open, close);
  const renameButton = useRef<HTMLButtonElement>(null);
  const renaming = useRef(false);
  // When a rename ends inside the open menu, the focus goes back to « Renommer ».
  useEffect(() => {
    if (title === null && renaming.current && open) renameButton.current?.focus();
    renaming.current = title !== null;
  }, [title, open]);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  // Before paint: « ··· » never flashes in the thread before it moves to the header.
  useLayoutEffect(() => setSlot(document.getElementById("ez-header-slot")), []);
  const active = bot.threads.filter((t) => t.archivedAt === null);
  const archived = bot.threads.filter((t) => t.archivedAt !== null);

  async function run(command: Command): Promise<string | null> {
    setBusy(true);
    try {
      const outcome = await port.run.app(command);
      if (outcome.kind === "accepted") {
        fail("");
        return outcome.result.kind === "thread"
          ? outcome.result.threadId
          : null;
      }
      fail(outcome.message);
      return null;
    } finally {
      setBusy(false);
    }
  }
  async function create() {
    const id = await run({
      type: "thread.create",
      requestId: uid(),
      botId: bot.id,
    });
    if (id) {
      setOpen(false);
      select(id);
    }
  }
  async function rename() {
    const next = title?.trim();
    if (!next) return;
    if (
      await run({
        type: "thread.rename",
        requestId: uid(),
        threadId: selected.id,
        title: next,
      })
    )
      setTitle(null);
  }
  async function archive(archived: boolean) {
    const id = await run({
      type: "thread.archive",
      requestId: uid(),
      threadId: selected.id,
      archived,
    });
    if (!id) return;
    if (archived) {
      setOpen(false);
      select(bot.id);
      setShowArchived(false);
    }
  }
  const tab = (thread: ThreadView) => (
    <button
      key={thread.id}
      type="button"
      className="ez-thread-tab"
      aria-pressed={thread.id === selected.id}
      onClick={() => {
        setTitle(null);
        setOpen(false);
        select(thread.id);
      }}
    >
      {thread.title}
    </button>
  );

  const menu = (
    <div className="ez-threads" hidden={!open}>
      <nav aria-label="Fils de conversation">
        {active.map(tab)}
        {showArchived && archived.map(tab)}
        <button
          type="button"
          className="ez-thread-new"
          disabled={busy}
          onClick={() => void create()}
        >
          + Nouveau fil
        </button>
        {archived.length > 0 && (
          <button
            type="button"
            className="ez-thread-link"
            aria-expanded={showArchived}
            onClick={() => setShowArchived(!showArchived)}
          >
            {showArchived
              ? "Masquer les fils archivés"
              : `Fils archivés (${archived.length})`}
          </button>
        )}
      </nav>
      {title === null ? (
        <div className="ez-thread-actions">
          {selected.archivedAt !== null && <small>Fil archivé</small>}
          <button
            type="button"
            className="ez-thread-link"
            ref={renameButton}
            disabled={busy}
            onClick={() => setTitle(selected.title)}
          >
            Renommer
          </button>
          <button
            type="button"
            className="ez-thread-link"
            disabled={busy || selected.isDefault}
            title={
              selected.isDefault
                ? "Le fil principal reste toujours ouvert."
                : undefined
            }
            onClick={() => void archive(selected.archivedAt === null)}
          >
            {selected.archivedAt === null ? "Archiver" : "Désarchiver"}
          </button>
          {teach && (
            <button
              type="button"
              className="ez-thread-link"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                teach();
              }}
            >
              Enseigner une compétence
            </button>
          )}
        </div>
      ) : (
        <form
          className="ez-thread-actions"
          onSubmit={(e) => {
            e.preventDefault();
            void rename();
          }}
        >
          <input
            aria-label="Nom du fil"
            value={title}
            maxLength={THREAD_LIMITS.titleChars}
            autoFocus
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Escape") return;
              // The first Escape only cancels the rename; the menu stays open.
              e.stopPropagation();
              setTitle(null);
            }}
          />
          <button
            type="submit"
            className="ez-thread-link"
            disabled={busy || !title.trim()}
          >
            Enregistrer
          </button>
          <button
            type="button"
            className="ez-thread-link"
            onClick={() => setTitle(null)}
          >
            Annuler
          </button>
        </form>
      )}
    </div>
  );
  const trigger = (
    <div className="ez-threads-menu" ref={box}>
      <button
        type="button"
        className="icon"
        aria-label="Options de la conversation"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <MoreHorizontal size={22} aria-hidden="true" />
      </button>
      {menu}
    </div>
  );
  return slot ? createPortal(<>{actions}{trigger}</>, slot) : <>{actions}{trigger}</>;
}
