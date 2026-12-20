import { useEffect, useId, useRef, type KeyboardEvent } from "react";
import {
  CalendarClock,
  Fingerprint,
  ListChecks,
  Monitor,
  ShieldCheck,
  X,
  type LucideIcon,
} from "lucide-react";
import type { BotView } from "../../server/src/protocol";
import type { Port } from "../port";
import { ShortDate } from "../ui/work-list";
import type { Badge, BotRow, SegmentId } from "./bot-page-model";

export const ICONS: Record<SegmentId, LucideIcon> = {
  activity: ListChecks,
  approvals: ShieldCheck,
  browser: Monitor,
  routines: CalendarClock,
  memory: Fingerprint,
};

function BadgeMark({ badge }: { badge: Badge }) {
  return (
    <span className={`ez-botpage-badge ${badge.tone}`}>{badge.label}</span>
  );
}

/** The lines of one segment. Each one opens its detail sheet. */
export function RowList({
  rows,
  icon: Icon,
  open,
}: {
  rows: BotRow[];
  icon: LucideIcon;
  open: (row: BotRow, button: HTMLButtonElement) => void;
}) {
  return (
    <ul>
      {rows.map((row) => (
        <li key={row.id}>
          <button
            type="button"
            className="ez-botpage-row"
            aria-haspopup="dialog"
            onClick={(e) => open(row, e.currentTarget)}
          >
            <span className="ez-botpage-ic" aria-hidden="true">
              <Icon size={17} />
            </span>
            <span className="ez-botpage-text">
              <b>{row.title}</b>
              <small>{row.detail}</small>
              {row.date && (
                <small>
                  {row.dateLabel && `${row.dateLabel} `}
                  <ShortDate date={row.date} />
                </small>
              )}
            </span>
            {row.badge && <BadgeMark badge={row.badge} />}
          </button>
        </li>
      ))}
    </ul>
  );
}

const EMPTY: Record<Exclude<SegmentId, "browser">, (name: string) => string> = {
  activity: (name) =>
    `${name} n’a encore rien fait. Ses demandes et leurs résultats s’afficheront ici.`,
  approvals: (name) =>
    `Aucune approbation pour ${name}. Les actions sur vos services et les publications au carnet à approuver s’afficheront ici.`,
  routines: (name) => `${name} n’a aucune routine.`,
  memory: (name) => `${name} n’a encore aucun souvenir.`,
};

/** A segment without data: its icon, one sentence, and the way to add some when there is one. */
export function Empty({
  segment,
  bot,
  port,
  edit,
}: {
  segment: Exclude<SegmentId, "browser">;
  bot: BotView;
  port: Port;
  edit: () => void;
}) {
  const Icon = ICONS[segment];
  return (
    <div className="ez-botpage-empty">
      <Icon size={22} aria-hidden="true" />
      <p>{EMPTY[segment](bot.name)}</p>
      {segment === "routines" && (
        <button
          type="button"
          className="outline"
          onClick={() => port.go({ page: "routines" })}
        >
          Ouvrir les routines
        </button>
      )}
      {segment === "memory" && !bot.memoryScope && (
        <button type="button" className="outline" onClick={edit}>
          Ajouter un souvenir
        </button>
      )}
    </div>
  );
}

/** Keeps the keyboard inside the sheet: Tab loops over its buttons, Échap closes it. */
function sheetKeys(
  e: KeyboardEvent<HTMLDivElement>,
  sheet: HTMLDivElement | null,
  close: () => void,
) {
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    close();
    return;
  }
  if (e.key !== "Tab" || !sheet) return;
  const items = [...sheet.querySelectorAll<HTMLElement>("button")];
  const first = items[0],
    last = items.at(-1);
  if (!first || !last) return;
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

/** The detail of one line, in a sheet at the bottom of the screen. Échap and « Fermer » close it. */
export function DetailSheet({
  row,
  edit,
  go,
  close,
}: {
  row: BotRow;
  edit: (() => void) | null;
  go: (to: BotRow["links"][number]["to"]) => void;
  close: () => void;
}) {
  const sheet = useRef<HTMLDivElement>(null);
  const title = useId();
  useEffect(() => {
    sheet.current
      ?.querySelector<HTMLElement>(".ez-botpage-sheet-close")
      ?.focus({ preventScroll: true });
  }, []);
  return (
    <>
      <div className="ez-botpage-scrim" aria-hidden="true" onClick={close} />
      <div
        ref={sheet}
        className="ez-botpage-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={title}
        onKeyDown={(e) => sheetKeys(e, sheet.current, close)}
      >
        <span className="ez-botpage-grab" aria-hidden="true" />
        <div className="ez-botpage-sheet-top">
          {row.badge ? <BadgeMark badge={row.badge} /> : <span />}
          <button
            type="button"
            className="ez-botpage-round ez-botpage-sheet-close"
            aria-label="Fermer"
            title="Fermer"
            onClick={close}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <h3 id={title}>{row.title}</h3>
        {row.body !== row.title && <p>{row.body}</p>}
        <small>{row.detail}</small>
        {row.date && (
          <small>
            {row.dateLabel && `${row.dateLabel} `}
            <ShortDate date={row.date} />
          </small>
        )}
        {(row.links.length > 0 || edit) && (
          <div className="ez-botpage-sheet-actions">
            {row.links.map((link) => (
              <button
                key={link.label}
                type="button"
                className="black"
                onClick={() => go(link.to)}
              >
                {link.label}
              </button>
            ))}
            {edit && (
              <button type="button" className="outline" onClick={edit}>
                Modifier dans les réglages
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
