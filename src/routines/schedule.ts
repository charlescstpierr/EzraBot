import type { RoutineView } from "../../server/src/protocol";

export const WEEKDAYS = [
  "lun.",
  "mar.",
  "mer.",
  "jeu.",
  "ven.",
  "sam.",
  "dim.",
] as const;

/** When a routine sends its request, in one line: the Routines page and the card of a routine request in the thread. */
export function scheduleLabel(
  schedule: Pick<RoutineView, "time" | "weekdays" | "repeat">,
): string {
  const days =
    schedule.weekdays.length === 7
      ? "tous les jours"
      : schedule.weekdays.map((d) => WEEKDAYS[d - 1]).join(" ");
  if (schedule.repeat?.kind === "interval")
    return `Toutes les ${schedule.repeat.everyMinutes} minutes à partir de ${schedule.time}, ${days}`;
  if (schedule.repeat?.kind === "cron")
    return `Selon l’expression ${schedule.repeat.expression}, ${days}`;
  return `${schedule.time}, ${days}`;
}
