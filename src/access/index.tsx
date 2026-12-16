import { ChevronLeft, ChevronRight, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { fetchChannels, fetchDiagnostics, fetchProviderConfig } from "../api";
import { fetchIntegrationsConfig } from "../governance/integrations-api";
import type { Port, Route } from "../port";
import {
  accessGroups,
  type AccessInputs,
  type AccessRow,
  type AccessState,
  type VoiceFacts,
} from "./model";
import type { Where } from "./where";

type Reads = Pick<
  AccessInputs,
  "diagnostics" | "providers" | "integrations" | "channels"
>;
const EMPTY: Reads = {
  diagnostics: null,
  providers: null,
  integrations: null,
  channels: null,
};
/** While this view is open, the settings are read again at this pace, after each change of the view and on focus. */
const REFRESH_MS = 10_000;
/** A read still unanswered after this delay counts as failed, so a stuck request cannot keep the previous answer. */
const READ_DEADLINE_MS = 5_000;

const settle = <T,>(
  promise: Promise<T>,
  remaining: number,
): Promise<T | null> =>
  new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(null), remaining);
    promise
      .then(resolve, () => resolve(null))
      .finally(() => clearTimeout(timer));
  });

/** Each read replaces the last one whole. A failed or stuck read becomes unknown, never the previous answer. */
function useReads(rev: number): { reads: Reads; loaded: boolean } {
  const [state, setState] = useState({ reads: EMPTY, loaded: false });
  const deadline = useRef<number | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const again = () => setTick((n) => n + 1);
    const timer = window.setInterval(again, REFRESH_MS);
    window.addEventListener("focus", again);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", again);
    };
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    // A refresh can replace an in-flight read, but must not extend its deadline.
    const now = performance.now();
    deadline.current ??= now + READ_DEADLINE_MS;
    const remaining = Math.max(0, deadline.current - now);
    void Promise.all([
      settle(fetchDiagnostics(abort.signal), remaining),
      settle(fetchProviderConfig(abort.signal), remaining),
      settle(fetchIntegrationsConfig(abort.signal), remaining),
      settle(fetchChannels(abort.signal), remaining),
    ]).then(([diagnostics, providers, integrations, channels]) => {
      if (abort.signal.aborted) return;
      deadline.current = null;
      setState({
        reads: { diagnostics, providers, integrations, channels },
        loaded: true,
      });
    });
    return () => abort.abort();
  }, [rev, tick]);
  return state;
}

function speechOf(): VoiceFacts["speech"] {
  if (window.__minoSpeechSynthesis) return "unknown";
  let voices: SpeechSynthesisVoice[];
  try {
    voices = window.speechSynthesis.getVoices();
  } catch {
    return "none";
  }
  const french = voices.filter((v) => v.lang.toLowerCase().startsWith("fr"));
  if (!french.length) return "none";
  return french.every((v) => v.localService) ? "local" : "remote";
}

const voiceFacts = (): VoiceFacts => ({
  dictation: Boolean(
    window.__minoSpeechRecognition ??
    window.SpeechRecognition ??
    window.webkitSpeechRecognition,
  ),
  speech: speechOf(),
});

/** The browser lists its voices late: the view reads them again when the list changes. */
function useVoice(): VoiceFacts {
  const [facts, setFacts] = useState(voiceFacts);
  useEffect(() => {
    const synth = (window as { speechSynthesis?: SpeechSynthesis })
      .speechSynthesis;
    const again = () => setFacts(voiceFacts());
    synth?.addEventListener("voiceschanged", again);
    return () => synth?.removeEventListener("voiceschanged", again);
  }, []);
  return facts;
}

const STATE_LABELS: Record<AccessState, string> = {
  on: "Actif",
  demand: "À la demande",
  off: "Inactif",
  unknown: "Inconnu",
};
const WHERE_TITLES: Record<Where["kind"], string> = {
  pc: "Reste sur cet appareil",
  private: "Réseau privé",
  remote: "Hors de ce PC",
  unknown: "Destination inconnue",
  none: "Aucun envoi",
};

function Row({ row, go }: { row: AccessRow; go: (next: Route) => void }) {
  const to = row.control.to;
  return (
    <article
      className="ez-access-row"
      data-state={row.state}
      aria-label={row.service}
    >
      <div className="ez-access-head">
        <strong>{row.service}</strong>
        <span className="ez-access-state">{STATE_LABELS[row.state]}</span>
      </div>
      <p className="ez-access-status">{row.status}</p>
      <dl>
        <dt>Vers</dt>
        <dd>
          <span
            className="ez-access-where"
            data-where={row.where.kind}
            title={WHERE_TITLES[row.where.kind]}
          >
            {row.where.label}
          </span>
        </dd>
        <dt>Données</dt>
        <dd>{row.data}</dd>
      </dl>
      {to ? (
        <button className="ez-access-control" onClick={() => go(to)}>
          {row.control.label}
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      ) : (
        <small className="ez-access-control">{row.control.label}</small>
      )}
    </article>
  );
}

function Header({ back }: { back: () => void }) {
  return (
    <>
      <button className="ez-access-back" onClick={back}>
        <ChevronLeft size={15} aria-hidden="true" />
        Préférences
      </button>
      <ShieldCheck size={28} />
      <h2>Droits et accès</h2>
      <p>Ce qui peut quitter ce PC, service par service.</p>
    </>
  );
}

/** Préférences › Droits et accès: what can leave this PC, by service, for one Bot. No content, key or token. */
export function AccessOverview({
  port,
  go,
  back,
}: {
  port: Port | null;
  go: (next: Route) => void;
  back: () => void;
}) {
  const { reads, loaded } = useReads(port?.view.rev ?? 0);
  const voice = useVoice();
  const [picked, setPicked] = useState<string | null>(null);
  const bots = port?.view.bots ?? [];
  const bot =
    bots.find((b) => b.id === picked) ??
    bots.find((b) => b.id === port?.view.activeBotId) ??
    bots[0];
  if (!port || !bot)
    return (
      <div className="ez-access">
        <Header back={back} />
        <p className="notice">
          {port
            ? "Aucun Bot pour le moment."
            : "Le PC est injoignable. Les accès s’afficheront à la reconnexion."}
        </p>
      </div>
    );
  const groups = accessGroups({
    bot,
    bots,
    activeBotId: port.view.activeBotId,
    memory: port.view.memory.status,
    tools: port.view.tools,
    voice,
    ...reads,
  });
  return (
    <div className="ez-access" aria-busy={!loaded}>
      <Header back={back} />
      {bots.length > 1 && (
        <label className="ez-access-bot">
          Bot
          <select
            aria-label="Bot"
            value={bot.id}
            onChange={(e) => setPicked(e.target.value)}
          >
            {bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {groups.map((group) => (
        <section key={group.title} aria-label={group.title}>
          <h3>{group.title}</h3>
          {group.rows.map((row) => (
            <Row key={row.id} row={row} go={go} />
          ))}
          {group.note && <small>{group.note}</small>}
        </section>
      ))}
    </div>
  );
}
