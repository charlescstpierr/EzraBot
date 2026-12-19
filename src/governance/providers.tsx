import { useEffect, useState, type FormEvent } from "react";
import { ExternalLink, KeyRound, RefreshCw, Trash2 } from "lucide-react";
import type {
  ProviderConfigInput,
  ProviderConfigView,
  ProvidersConfigView,
  RefreshableProvider,
  XaiOAuthState,
} from "../../server/src/provider-config-protocol";
import {
  BEDROCK_REGIONS,
  COMPATIBLE_PRESET_IDS,
  COMPATIBLE_PRESETS,
  presetAddress,
  type BedrockRegion,
  type CompatiblePresetId,
} from "../../server/src/provider-presets";
import type {
  ApiEngineKind,
  DiagnosticsSnapshot,
} from "../../server/src/protocol";
import {
  csrfToken,
  fetchDiagnostics,
  fetchProviderConfig,
  refreshProviderConfig,
  removeProviderConfig,
  saveProviderConfig,
} from "../api";
import type { Port } from "../port";
import { SourceBadge, VaultNotice } from "./config-kit";
import { DecisionCard } from "./decision-model";

const LABELS: Record<ApiEngineKind, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Gemini",
  local: "Local (Ollama / vLLM)",
  xai: "xAI (Grok)",
  compatible: "Passerelle API",
};
const HINTS: Record<ApiEngineKind, string> = {
  openai:
    "Modèles GPT par l’API d’OpenAI. Facturé par OpenAI selon les jetons.",
  anthropic:
    "Modèles Claude par l’API d’Anthropic. Facturé par Anthropic selon les jetons.",
  gemini:
    "Modèles Gemini par l’API de Google. Facturé par Google selon les jetons.",
  local:
    "Un serveur sur ce PC, par exemple Ollama ou vLLM. Gratuit, rien ne quitte le PC.",
  xai: "Modèles Grok par l’API de xAI, avec votre compte xAI ou une clé API. Facturé par xAI selon les jetons.",
  compatible:
    "OpenRouter, Amazon Bedrock, LiteLLM ou un autre serveur compatible OpenAI. Facturé par la passerelle.",
};
const STATES = {
  ready: "Prêt",
  starting: "Démarrage",
  unavailable: "Indisponible",
} as const;
const LOCAL_EXAMPLE = "http://127.0.0.1:11434/v1";
const DECISION_MODEL_EXAMPLE = "anthropic/claude-haiku-5.5";
/** The providers whose models « Vérifier » asks for again. */
const refreshable = (kind: ApiEngineKind): kind is RefreshableProvider =>
  kind === "local" || kind === "xai" || kind === "compatible";
/** How often the page reads the xAI sign-in while it waits for its approval, and only then. */
const OAUTH_POLL_MS = 2000;

type Diagnostic = DiagnosticsSnapshot["providers"][number];
type OAuthAction = "status" | "start" | "cancel" | "disconnect";

/** One call to `/api/providers/oauth/xai/*`. No token ever comes back. */
async function xaiOAuth(
  action: OAuthAction,
  signal?: AbortSignal,
): Promise<XaiOAuthState> {
  const post = action !== "status";
  const response = await fetch(`/api/providers/oauth/xai/${action}`, {
    signal,
    cache: "no-store",
    headers: {
      "x-mino-csrf": csrfToken(),
      ...(post ? { "content-type": "application/json" } : {}),
    },
    ...(post ? { method: "POST", body: "{}" } : {}),
  });
  const data: unknown = await response.json().catch(() => null);
  const { XaiOAuthReplySchema } = await import("../api-schemas");
  const parsed = XaiOAuthReplySchema.safeParse(data);
  if (parsed.success) return parsed.data.oauth;
  const message =
    data !== null &&
    typeof data === "object" &&
    typeof (data as { message?: unknown }).message === "string"
      ? (data as { message: string }).message
      : `Service indisponible (${response.status}).`;
  throw Error(message);
}

/**
 * The AI providers, configured from the PC without a restart.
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
        Un fournisseur ajouté sert tout de suite à vos Bots. Les clés ne sont
        jamais réaffichées.
      </p>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {view && <VaultNotice persistent={view.vaultPersistent} />}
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
          <DecisionCard
            entry={view.decision}
            onView={setView}
            fields={(busy, onDestinationChange) => (
              <CompatibleFields
                entry={view.decision}
                busy={busy}
                decision
                onDestinationChange={onDestinationChange}
              />
            )}
          />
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
    [typed, setTyped] = useState(false),
    [keyGen, setKeyGen] = useState(0),
    [xaiSync, setXaiSync] = useState(0);
  const destination =
    provider === "compatible"
      ? `${entry.preset ?? ""}:${entry.region ?? ""}:${entry.baseUrl ?? ""}`
      : provider === "local"
        ? (entry.baseUrl ?? "")
        : "";
  useEffect(() => {
    setTyped(false);
  }, [destination, keyGen]);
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
      if (provider === "xai") setXaiSync((n) => n + 1);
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
    const optional = (name: string) =>
      field(name) ? { [name]: field(name) } : {};
    const input: ProviderConfigInput =
      provider === "local"
        ? {
            provider,
            baseUrl: field("baseUrl"),
            ...optional("model"),
            ...(apiKey ? { apiKey } : {}),
          }
        : provider === "compatible"
          ? {
              provider,
              preset: COMPATIBLE_PRESET_IDS.find((id) => id === field("preset")) ?? "custom",
              ...optional("baseUrl"),
              ...(field("region")
                ? { region: BEDROCK_REGIONS.find((r) => r.code === field("region"))?.code }
                : {}),
              ...optional("model"),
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
  const keyOptional = provider === "local" || provider === "compatible";
  const ready = keyOptional || typed;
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
        <SourceBadge source={entry.source} />
        {entry.authMode && (
          <>
            {" "}
            <span className="badge">
              {entry.authMode === "oauth" ? "OAuth" : "Clé API"}
            </span>
          </>
        )}
      </h3>
      <p className="ez-gov-hint">{HINTS[provider]}</p>
      {entry.baseUrl && (
        <p className="ez-gov-figure">
          {entry.preset && entry.preset !== "custom" && (
            <>{COMPATIBLE_PRESETS[entry.preset].label} · </>
          )}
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
      {refreshable(provider) && entry.configured && (
        <button
          type="button"
          className="outline"
          disabled={busy}
          title={`Demander de nouveau à ${label} son état et ses modèles`}
          onClick={() =>
            void act(() => refreshProviderConfig(provider), `${label} vérifié.`)
          }
        >
          <RefreshCw size={14} aria-hidden="true" /> Vérifier
        </button>
      )}
      {provider === "xai" && !fromEnv && (
        <XaiSignIn entry={entry} sync={xaiSync} />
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
                  onInput={() => setKeyGen((n) => n + 1)}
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
          {provider === "compatible" && (
            <CompatibleFields
              entry={entry}
              busy={busy}
              onDestinationChange={() => setKeyGen((n) => n + 1)}
            />
          )}
          <label className="ez-gov-hint ez-gov-field">
            {keyOptional
              ? provider === "local"
                ? "Clé du serveur (facultatif)"
                : "Clé API de la passerelle (facultatif)"
              : entry.configured
                ? `Nouvelle clé API ${label}`
                : `Clé API ${label}`}
            <input
              key={`${destination}:${keyGen}`}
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
          {provider === "compatible" &&
            entry.configured &&
            entry.source !== "settings" && (
              <p className="ez-gov-hint">
                Laissez vide pour garder la clé enregistrée avec cette adresse.
              </p>
            )}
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

/**
 * The gateway's preset, its AWS Region for Bedrock, its address and its default model. A locked preset shows its own
 * address read-only; LiteLLM and « Personnalisé » take the address the person types. `decision`: the decision model,
 * whose model is required and never prefilled with the preset's chat model.
 */
function CompatibleFields({
  entry,
  busy,
  onDestinationChange,
  decision = false,
}: {
  entry: Pick<ProviderConfigView, "preset" | "region" | "baseUrl" | "model">;
  busy: boolean;
  onDestinationChange(): void;
  decision?: boolean;
}) {
  const [preset, setPreset] = useState<CompatiblePresetId>(
      entry.preset ?? "openrouter",
    ),
    [region, setRegion] = useState<BedrockRegion>(entry.region ?? "us-east-1");
  useEffect(() => {
    if (entry.preset) setPreset(entry.preset);
    if (entry.region) setRegion(entry.region);
  }, [entry.preset, entry.region]);
  const chosen = COMPATIBLE_PRESETS[preset];
  const locked = presetAddress(preset, region);
  const saved = entry.preset === preset;
  // The decision model is never prefilled with the preset's chat model.
  const suggested = decision ? "" : chosen.defaultModel;
  const optional = chosen.defaultModel ? "" : " (facultatif)";
  const modelLabel = decision ? "Modèle (identifiant du service)" : `Modèle par défaut${optional}`;
  const modelExample = decision ? DECISION_MODEL_EXAMPLE : chosen.defaultModel || "nom du modèle";
  return (
    <>
      <label className="ez-gov-hint ez-gov-field">
        Préréglage
        <select
          name="preset"
          value={preset}
          disabled={busy}
          onChange={(event) => {
            setPreset(
              COMPATIBLE_PRESET_IDS.find((id) => id === event.target.value) ??
                "custom",
            );
            onDestinationChange();
          }}
        >
          {COMPATIBLE_PRESET_IDS.map((id) => (
            <option key={id} value={id}>
              {id === "custom" ? "Personnalisé" : COMPATIBLE_PRESETS[id].label}
            </option>
          ))}
        </select>
      </label>
      {chosen.regions && (
        <label className="ez-gov-hint ez-gov-field">
          Région AWS
          <select
            name="region"
            value={region}
            disabled={busy}
            onChange={(event) => {
              setRegion(
                BEDROCK_REGIONS.find((r) => r.code === event.target.value)
                  ?.code ?? "us-east-1",
              );
              onDestinationChange();
            }}
          >
            {BEDROCK_REGIONS.map((r) => (
              <option key={r.code} value={r.code}>
                {r.name} ({r.code})
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="ez-gov-hint ez-gov-field">
        {decision ? "Adresse du service" : "Adresse de la passerelle"}
        {locked ? (
          <input
            name="baseUrl"
            type="text"
            readOnly
            value={locked}
            disabled={busy}
          />
        ) : (
          <input
            key={`${preset}:${entry.baseUrl ?? ""}`}
            name="baseUrl"
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            required
            maxLength={2048}
            placeholder={chosen.baseUrl || "https://passerelle.example/v1"}
            defaultValue={saved ? (entry.baseUrl ?? "") : chosen.baseUrl}
            disabled={busy}
            onInput={onDestinationChange}
          />
        )}
      </label>
      <label className="ez-gov-hint ez-gov-field">
        {modelLabel}
        <input
          key={`${preset}:${entry.model ?? ""}`}
          name="model"
          type="text"
          autoComplete="off"
          spellCheck={false}
          maxLength={200}
          required={decision}
          placeholder={modelExample}
          defaultValue={saved ? (entry.model ?? "") : suggested}
          disabled={busy}
        />
      </label>
    </>
  );
}

/**
 * « Se connecter avec xAI (Grok) »: the device sign-in. The page reads its state every two seconds only while a code
 * waits for its approval; a connection turns xAI on at once, and the next revision shows it.
 */
function XaiSignIn({
  entry,
  sync,
}: {
  entry: ProviderConfigView;
  sync: number;
}) {
  const [oauth, setOauth] = useState<XaiOAuthState>({ state: "idle" }),
    [pollTick, setPollTick] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    // One read when the card opens or xAI's mode changes, to show a code waiting or clear a reset sign-in.
    const controller = new AbortController();
    xaiOAuth("status", controller.signal).then(setOauth, () => {});
    return () => controller.abort();
  }, [entry.configured, entry.authMode, sync]);
  useEffect(() => {
    if (oauth.state !== "pending") return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      xaiOAuth("status", controller.signal).then(
        (next) => {
          setError("");
          setOauth(next);
        },
        (failure) => {
          if (controller.signal.aborted) return;
          setError(failure instanceof Error ? failure.message : "Échec.");
          setPollTick((tick) => tick + 1);
        },
      );
    }, OAUTH_POLL_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [oauth, pollTick]);
  async function run(action: OAuthAction) {
    setBusy(true);
    setError("");
    try {
      setOauth(await xaiOAuth(action));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Échec.");
    } finally {
      setBusy(false);
    }
  }
  const signedIn = entry.authMode === "oauth";
  return (
    <div
      className="ez-gov-field"
      role="group"
      aria-label="Connexion xAI (Grok)"
    >
      {oauth.state === "pending" ? (
        <div className="notice">
          <p>
            Ouvrez la page de xAI et approuvez le code{" "}
            <code aria-label="Code xAI">{oauth.userCode}</code>.
          </p>
          <div className="actions">
            <a
              className="button black"
              href={oauth.verificationUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Ouvrir la page xAI <ExternalLink size={14} aria-hidden="true" />
            </a>
            <button
              type="button"
              className="outline"
              disabled={busy}
              onClick={() => void run("cancel")}
            >
              Annuler
            </button>
          </div>
        </div>
      ) : signedIn ? (
        <button
          type="button"
          className="outline"
          disabled={busy}
          onClick={() => void run("disconnect")}
        >
          Déconnecter
        </button>
      ) : (
        <button
          type="button"
          className="black"
          disabled={busy}
          onClick={() => void run("start")}
        >
          <KeyRound size={15} aria-hidden="true" /> Se connecter avec xAI (Grok)
        </button>
      )}
      {oauth.state === "connected" && signedIn && (
        <p className="ez-gov-hint" role="status">
          xAI connecté.
        </p>
      )}
      {oauth.state === "cancelled" && (
        <p className="ez-gov-hint" role="status">
          Connexion xAI annulée.
        </p>
      )}
      {oauth.state === "failed" && (
        <p className="notice" role="alert">
          {oauth.message}
        </p>
      )}
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {!signedIn && oauth.state !== "pending" && (
        <p className="ez-gov-hint">Ou collez une clé API xAI ci-dessous.</p>
      )}
    </div>
  );
}
