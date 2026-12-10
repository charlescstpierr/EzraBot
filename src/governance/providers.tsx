import { useEffect, useState, type FormEvent } from "react";
import { KeyRound, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import type {
  ProviderConfigSource,
  ProviderConfigView,
  ProvidersConfigView,
} from "../../server/src/provider-config-protocol";
import type {
  ApiEngineKind,
  DiagnosticsSnapshot,
} from "../../server/src/protocol";
import {
  fetchDiagnostics,
  fetchProviderConfig,
  refreshProviderConfig,
  removeProviderConfig,
  saveProviderConfig,
} from "../api";
import type { Port } from "../port";

const LABELS: Record<ApiEngineKind, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Gemini",
  local: "Local (Ollama / vLLM)",
};
const HINTS: Record<ApiEngineKind, string> = {
  openai:
    "Modèles GPT par l’API d’OpenAI. Facturé par OpenAI selon les jetons.",
  anthropic:
    "Modèles Claude par l’API d’Anthropic. Facturé par Anthropic selon les jetons.",
  gemini:
    "Modèles Gemini par l’API de Google. Facturé par Google selon les jetons.",
  local:
    "Un serveur compatible OpenAI sur cet ordinateur, par exemple Ollama ou vLLM. Gratuit, rien ne quitte le PC.",
};
const STORAGE: Record<ProviderConfigSource, string> = {
  vault: "Trousseau chiffré",
  session: "Session",
  env: "Environnement",
  settings: "Réglages locaux",
};
const STATES = {
  ready: "Prêt",
  starting: "Démarrage",
  unavailable: "Indisponible",
} as const;
const LOCAL_EXAMPLE = "http://127.0.0.1:11434/v1";

type Diagnostic = DiagnosticsSnapshot["providers"][number];

/**
 * OpenAI, Anthropic, Gemini and the local server, configured from the PC without a restart.
 * A key is typed in a password field that is emptied as soon as it is sent; no answer ever returns it.
 */
export function Providers({ port }: { port: Port }) {
  const [view, setView] = useState<ProvidersConfigView | null>(null),
    [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]),
    [error, setError] = useState("");
  const rev = port.view.rev;
  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      fetchProviderConfig(controller.signal),
      fetchDiagnostics(controller.signal).then(
        (snapshot) => snapshot.providers,
        () => [] as Diagnostic[],
      ),
    ]).then(
      ([next, providers]) => {
        setView(next);
        setDiagnostics(providers);
        setError("");
      },
      (failure: unknown) => {
        if (!controller.signal.aborted)
          setError(
            failure instanceof Error
              ? failure.message
              : "Service indisponible.",
          );
      },
    );
    return () => controller.abort();
  }, [rev]);
  return (
    <>
      <p className="ez-gov-lead">
        Ajoutez un fournisseur ici : il est disponible tout de suite pour la
        création d’un Bot et dans ses réglages de modèle, sans redémarrer
        EzraBot. Les clés ne sont jamais réaffichées.
      </p>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {view && (
        <p
          className="notice ez-gov-storage"
          role="note"
          aria-label="Stockage des clés"
        >
          <ShieldCheck size={16} aria-hidden="true" />
          {view.vaultPersistent ? (
            <span>
              <strong>Trousseau chiffré du système.</strong> Les clés sont
              chiffrées par le trousseau de ce PC et reviennent au prochain
              démarrage. Aucune clé n’est écrite en clair sur disque.
            </span>
          ) : (
            <span>
              <strong>
                Mémoire de session uniquement, rien en clair sur disque.
              </strong>{" "}
              Le trousseau chiffré du système n’est pas disponible : les clés
              restent en mémoire jusqu’à l’arrêt d’EzraBot.
            </span>
          )}
        </p>
      )}
      {!view ? (
        !error && <p className="ez-gov-empty">Lecture des fournisseurs…</p>
      ) : (
        <div className="ez-gov-grid">
          {view.providers.map((entry) => (
            <ProviderCard
              key={entry.provider}
              entry={entry}
              diagnostic={diagnostics.find((d) => d.engine === entry.provider)}
              onView={setView}
            />
          ))}
        </div>
      )}
    </>
  );
}

function ProviderCard({
  entry,
  diagnostic,
  onView,
}: {
  entry: ProviderConfigView;
  diagnostic: Diagnostic | undefined;
  onView(view: ProvidersConfigView): void;
}) {
  const { provider } = entry;
  const label = LABELS[provider];
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [done, setDone] = useState(""),
    [confirming, setConfirming] = useState(false),
    [typed, setTyped] = useState(false);
  const fromEnv = entry.source === "env";
  const status = !entry.configured
    ? "Non configuré"
    : diagnostic?.state
      ? STATES[diagnostic.state]
      : "Indisponible";
  async function act(
    work: () => Promise<ProvidersConfigView>,
    message: string,
  ) {
    setBusy(true);
    setError("");
    setDone("");
    try {
      onView(await work());
      setDone(message);
      setConfirming(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Échec.");
    } finally {
      setBusy(false);
    }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const field = (name: string) =>
      (
        form.elements.namedItem(name) as HTMLInputElement | null
      )?.value.trim() ?? "";
    const apiKey = field("apiKey");
    const input =
      provider === "local"
        ? {
            provider,
            baseUrl: field("baseUrl"),
            ...(field("model") ? { model: field("model") } : {}),
            ...(apiKey ? { apiKey } : {}),
          }
        : { provider, apiKey };
    // The key field is emptied before the answer, even on a refusal: a key never stays in the page.
    const secret = form.elements.namedItem("apiKey") as HTMLInputElement | null;
    if (secret) secret.value = "";
    setTyped(false);
    void act(
      () => saveProviderConfig(input),
      entry.configured ? `${label} mis à jour.` : `${label} activé.`,
    );
  }
  const ready = provider === "local" || typed;
  return (
    <article className="ez-gov-card" aria-label={`Fournisseur ${label}`}>
      <h3>
        {label}{" "}
        <span
          className={
            entry.configured && diagnostic?.state === "ready"
              ? "badge running"
              : "badge"
          }
        >
          {status}
        </span>{" "}
        {entry.source && <span className="badge">{STORAGE[entry.source]}</span>}
      </h3>
      <p className="ez-gov-hint">{HINTS[provider]}</p>
      {entry.baseUrl && (
        <p className="ez-gov-figure">
          Adresse : <code>{entry.baseUrl}</code>
          {entry.model && (
            <>
              {" "}
              · modèle <code>{entry.model}</code>
            </>
          )}
        </p>
      )}
      {entry.configured && diagnostic && diagnostic.models.length > 0 && (
        <p className="ez-gov-hint">Modèles : {diagnostic.models.join(", ")}</p>
      )}
      {provider === "local" && entry.configured && (
        <button
          type="button"
          className="outline"
          disabled={busy}
          title="Demander de nouveau au serveur local son état et ses modèles"
          onClick={() => void act(refreshProviderConfig, `${label} vérifié.`)}
        >
          <RefreshCw size={14} aria-hidden="true" /> Vérifier
        </button>
      )}
      {fromEnv ? (
        <p className="ez-gov-hint">
          Réglé par une variable d’environnement du serveur. Changez-la à cet
          endroit, puis redémarrez EzraBot.
        </p>
      ) : (
        <form
          className="ez-gov-field"
          aria-label={`Configurer ${label}`}
          onSubmit={submit}
        >
          {provider === "local" && (
            <>
              <label className="ez-gov-hint ez-gov-field">
                Adresse du serveur (IP de bouclage)
                <input
                  name="baseUrl"
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  required
                  maxLength={2048}
                  placeholder={LOCAL_EXAMPLE}
                  defaultValue={entry.baseUrl ?? ""}
                  disabled={busy}
                />
              </label>
              <label className="ez-gov-hint ez-gov-field">
                Modèle par défaut (facultatif)
                <input
                  name="model"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={200}
                  placeholder="qwen2.5:14b"
                  defaultValue={entry.model ?? ""}
                  disabled={busy}
                />
              </label>
            </>
          )}
          <label className="ez-gov-hint ez-gov-field">
            {provider === "local"
              ? "Clé du serveur (facultatif)"
              : entry.configured
                ? `Nouvelle clé API ${label}`
                : `Clé API ${label}`}
            <input
              name="apiKey"
              type="password"
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              maxLength={256}
              disabled={busy}
              onInput={(event) =>
                setTyped(event.currentTarget.value.trim() !== "")
              }
            />
          </label>
          <button className="black" disabled={busy || !ready}>
            {busy
              ? "Enregistrement…"
              : entry.configured
                ? "Mettre à jour"
                : "Activer"}
            <KeyRound size={15} aria-hidden="true" />
          </button>
        </form>
      )}
      {fromEnv ? (
        <button
          type="button"
          className="outline"
          disabled
          title="Réglé par une variable d’environnement du serveur"
        >
          <Trash2 size={14} aria-hidden="true" /> Retirer
        </button>
      ) : (
        entry.configured &&
        (confirming ? (
          <div
            className="notice"
            role="group"
            aria-label={`Retrait de ${label}`}
          >
            <p>
              Les Bots réglés sur {label} ne répondront plus jusqu’à une
              nouvelle configuration. Aucun autre fournisseur ne prendra le
              relais.
            </p>
            <div className="actions">
              <button
                type="button"
                className="black"
                disabled={busy}
                onClick={() =>
                  void act(
                    () => removeProviderConfig(provider),
                    `${label} retiré.`,
                  )
                }
              >
                Confirmer le retrait
              </button>
              <button
                type="button"
                className="outline"
                disabled={busy}
                onClick={() => setConfirming(false)}
              >
                Annuler
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="outline"
            disabled={busy}
            onClick={() => setConfirming(true)}
          >
            <Trash2 size={14} aria-hidden="true" /> Retirer
          </button>
        ))
      )}
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {done && (
        <p className="ez-gov-hint" role="status">
          {done}
        </p>
      )}
    </article>
  );
}
