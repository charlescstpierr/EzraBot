import { useEffect, useMemo, useState } from "react";
import { Monitor } from "lucide-react";
import {
  DESKTOP_TRACE_PATH,
  type DesktopMeasures,
  type DesktopOutcome,
  type DesktopStepView,
  type DesktopTraceReply,
  type DesktopTurnTrace,
} from "../../server/src/desktop-trace-protocol";
import { csrfToken } from "../api";
import { ACTION_WORDS, inDesktopApp } from "./desktop-gestures";

const EFFECT_WORDS: Record<string, string> = {
  send: "envoyer",
  publish: "publier",
  pay: "payer",
  delete: "supprimer",
  install: "installer",
  password: "toucher à un mot de passe",
  setting: "changer un réglage",
  other: "valider une action",
};
const OUTCOME_WORDS: Record<DesktopOutcome, string> = {
  shown: "image reçue",
  done: "fait",
  refused: "refusé",
  not_asked: "refusé, question non posée",
  not_confirmed: "accord refusé ou sans réponse",
  changed: "écran changé, rien fait",
  stopped: "arrêté par vous",
  unknown: "résultat inconnu",
};
const STOP_WORDS = {
  person: "arrêté par vous",
  closed: "contrôle du bureau arrêté pendant le tour",
};

const NUMBER = new Intl.NumberFormat("fr-CA", { maximumFractionDigits: 1 });
const COST = new Intl.NumberFormat("fr-CA", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});
const count = (n: number, one: string) => `${n} ${one}${n > 1 ? "s" : ""}`;

function duration(ms: number): string {
  if (ms < 100) return "moins de 0,1\u00a0s";
  if (ms < 10_000) return `${NUMBER.format(ms / 1000)}\u00a0s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}\u00a0s`;
  return `${Math.floor(seconds / 60)}\u00a0min ${seconds % 60}\u00a0s`;
}

function summaryOf(measures: DesktopMeasures): string {
  const { gestures, done, totalMs, waitedMs, questions, stop } = measures;
  const waited = waitedMs ? `, dont ${duration(waitedMs)} à vous attendre` : "";
  return [
    gestures
      ? `${count(gestures, "geste")} sur le bureau, ${count(done, "fait")}`
      : "Aucun geste sur le bureau",
    totalMs === null ? "durée incomplète" : `${duration(totalMs)}${waited}`,
    questions && count(questions, "question"),
    stop && STOP_WORDS[stop],
  ]
    .filter(Boolean)
    .join(" · ");
}

function numbersOf(measures: DesktopMeasures): string {
  const { p50Ms, p95Ms, images, tokens, costUsdMicros } = measures;
  return [
    p50Ms !== null &&
      p95Ms !== null &&
      `Gestes faits\u00a0: la moitié en ${duration(p50Ms)} au plus (p50), 95\u00a0% en ${duration(p95Ms)} au plus (p95)`,
    `Images\u00a0: ${images}`,
    `Jetons\u00a0: ${tokens === null ? "non fourni" : NUMBER.format(tokens)}`,
    `Coût\u00a0: ${costUsdMicros === null ? "non fourni" : COST.format(costUsdMicros / 1e6)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function stepText({ effect, outcome, ms, waitedMs }: DesktopStepView): string {
  return [
    effect && `pour ${EFFECT_WORDS[effect] ?? "une action sensible"}`,
    OUTCOME_WORDS[outcome],
    ms === null ? "durée incomplète" : duration(ms),
    waitedMs !== null && `votre réponse\u00a0: ${duration(waitedMs)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** What the Bot did on the desktop during one turn: one line, and the ordered list on demand. */
export function DesktopTrace({ turn }: { turn: DesktopTurnTrace }) {
  return (
    <details className="ez-fold ez-desktop-trace">
      <summary>
        <Monitor size={15} aria-hidden="true" />
        <span>{summaryOf(turn.measures)}</span>
      </summary>
      <ol aria-label="Gestes du Bot sur le bureau">
        {turn.steps.map((step, index) => (
          <li key={index}>
            <b>
              {step.action === "look"
                ? "Lecture de l’écran"
                : (ACTION_WORDS[step.action] ?? "Geste")}
            </b>{" "}
            · {stepText(step)}
          </li>
        ))}
      </ol>
      <small>{numbersOf(turn.measures)}</small>
    </details>
  );
}

/**
 * The turns of this conversation that used the desktop, by the message they are shown under. Read again at each revision
 * of the view, only in the desktop app. The same answer keeps the same objects, so that no message renders again for it.
 */
export function useDesktopTraces(
  botId: string,
  threadId: string,
  rev: number,
): ReadonlyMap<string, readonly DesktopTurnTrace[]> {
  const [answer, setAnswer] = useState("");
  useEffect(() => {
    if (!botId || !inDesktopApp()) return;
    const abort = new AbortController();
    fetch(
      `${DESKTOP_TRACE_PATH}?${new URLSearchParams({ botId, threadId }).toString()}`,
      { headers: { "x-mino-csrf": csrfToken() }, signal: abort.signal },
    )
      .then((reply) => (reply.ok ? reply.text() : null))
      .then((body) => {
        if (body !== null) setAnswer(body);
      })
      .catch(() => {});
    return () => abort.abort();
  }, [botId, threadId, rev]);
  return useMemo(() => {
    const under = new Map<string, DesktopTurnTrace[]>();
    if (!answer) return under;
    for (const turn of (JSON.parse(answer) as DesktopTraceReply).turns)
      under.set(turn.messageId, [...(under.get(turn.messageId) ?? []), turn]);
    return under;
  }, [answer]);
}
