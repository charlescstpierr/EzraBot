import type { ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
import "./work-list.css";

export type Tone = "neutral" | "active" | "warning" | "danger" | "success";

/** Colour of each key of `statuses`, for work and missions alike. */
export const STATUS_TONES: Record<string, Tone> = {
  pending: "active",
  queued: "active",
  running: "active",
  stopping: "active",
  review: "warning",
  waiting: "warning",
  outdated: "warning",
  accepted: "success",
  done: "success",
  failed: "danger",
  interrupted: "danger",
  cancelled: "neutral",
  stopped: "neutral",
};

/** Time today, day and month this year, the full date otherwise. */
export function ShortDate({ date }: { date: string }) {
  const value = new Date(date),
    now = new Date();
  const text =
    value.toDateString() === now.toDateString()
      ? value.toLocaleTimeString("fr-CA", {
          hour: "2-digit",
          minute: "2-digit",
        })
      : value.toLocaleDateString("fr-CA", {
          day: "numeric",
          month: "short",
          ...(value.getFullYear() === now.getFullYear()
            ? {}
            : { year: "numeric" }),
        });
  return (
    <time
      dateTime={date}
      title={value.toLocaleString("fr-CA", {
        dateStyle: "long",
        timeStyle: "short",
      })}
    >
      {text}
    </time>
  );
}

/** One line of work to open: what it is, its state, and where it leads. */
export function WorkRow({
  icon: Icon,
  tone = "neutral",
  title,
  detail,
  meta,
  state,
  action,
  onOpen,
}: {
  icon: LucideIcon;
  tone?: Tone;
  title: string;
  detail?: ReactNode;
  meta?: ReactNode;
  state?: string;
  action?: string;
  onOpen(): void;
}) {
  return (
    <button
      type="button"
      className={`ez-work-row ez-tone-${tone}`}
      onClick={onOpen}
    >
      <span className="ez-work-row-icon" aria-hidden="true">
        <Icon size={18} />
      </span>
      <span className="ez-work-row-body">
        <strong>{title}</strong>
        {detail && <span className="ez-work-row-detail">{detail}</span>}
        {meta && <small>{meta}</small>}
      </span>
      {(state || action) && (
        <span className="ez-work-row-end">
          {state && <span className="ez-work-row-state">{state}</span>}
          {action && <span className="ez-work-row-action">{action}</span>}
        </span>
      )}
      <ChevronRight className="ez-work-row-go" size={18} aria-hidden="true" />
    </button>
  );
}
