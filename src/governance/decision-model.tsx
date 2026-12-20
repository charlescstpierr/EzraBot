import { useState } from "react";
import { KeyRound, RefreshCw, Trash2 } from "lucide-react";
import type {
  DecisionCheck,
  DecisionInput,
  DecisionView,
  ProvidersConfigView,
} from "../../server/src/provider-config-protocol";
import {
  DECISION_DEFAULT_MODEL,
  DECISION_PRESET_IDS,
  presetAddress,
  type DecisionPresetId,
} from "../../server/src/provider-presets";
import {
  checkDecisionModel,
  removeDecisionModel,
  saveDecisionModel,
} from "../api";
import { ENV_LOCK, SourceBadge } from "./config-kit";

const FAILURES: Record<NonNullable<DecisionCheck["failure"]>, string> = {
  timeout: "Pas de réponse en 2 secondes.",
  http: "Le service a refusé la requête ou ne répond pas. Vérifiez la clé, l’adresse et le modèle.",
  schema:
    "La réponse ne suit pas le format de l’API Decisions. Vérifiez l’adresse et le modèle.",
  aborted: "La vérification a été interrompue.",
};

type Run = (work: () => Promise<string>) => void;

const PRESET_LABELS: Record<DecisionPresetId, string> = {
  openrouter: "OpenRouter",
  custom: "Personnalisé",
};

/** Reads the form: the preset, its address, the model, the key if typed, and the capture option. */
function readForm(form: HTMLFormElement): DecisionInput {
  const field = (name: string) =>
    (form.elements.namedItem(name) as HTMLInputElement | null)?.value.trim() ??
    "";
  const preset =
    DECISION_PRESET_IDS.find((id) => id === field("preset")) ?? "custom";
  const apiKey = field("apiKey");
  const capture = form.elements.namedItem(
    "screenshots",
  ) as HTMLInputElement | null;
  return {
    preset,
    ...(field("baseUrl") ? { baseUrl: field("baseUrl") } : {}),
    model: field("model"),
    ...(apiKey ? { apiKey } : {}),
    screenshots: capture?.checked ?? false,
  };
}

/**
 * The decision model: a service of OpenRouter's Decisions API, its key and its model, apart from the chat engines. Later
 * browser tools ask it to pick one target in a closed list. Off by default. « Vérifier » sends one fictitious page,
 * never the person's data.
 */
export function DecisionCard({
  entry,
  onView,
}: {
  entry: DecisionView;
  onView: (view: ProvidersConfigView) => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [done, setDone] = useState(""),
    [check, setCheck] = useState<DecisionCheck | null>(null);
  const run: Run = (work) => {
    setBusy(true);
    setError("");
    setDone("");
    setCheck(null);
    work()
      .then(setDone, (failure: unknown) =>
        setError(failure instanceof Error ? failure.message : "Échec."),
      )
      .finally(() => setBusy(false));
  };
  const verify = () =>
    run(async () => {
      setCheck(await checkDecisionModel());
      return "";
    });
  return (
    <article className="ez-gov-card" aria-label="Modèle de décision">
      <DecisionIntro entry={entry} />
      {entry.configured && (
        <DecisionSummary entry={entry} busy={busy} check={check} onVerify={verify} />
      )}
      {entry.source === "env" ? (
        <p className="ez-gov-hint">{ENV_LOCK}</p>
      ) : (
        <DecisionForm
          entry={entry}
          busy={busy}
          onSave={(input) =>
            run(async () => {
              onView(await saveDecisionModel(input));
              return entry.configured
                ? "Modèle de décision mis à jour."
                : "Modèle de décision activé.";
            })
          }
        />
      )}
      <DecisionRemoval
        entry={entry}
        busy={busy}
        onRemove={() =>
          run(async () => {
            onView(await removeDecisionModel());
            return "Modèle de décision retiré.";
          })
        }
      />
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

/** The title, what the model is for, and what will leave the PC when a browser tool uses it. */
function DecisionIntro({ entry }: { entry: DecisionView }) {
  return (
    <>
      <h3>
        Modèle de décision{" "}
        <span className={entry.configured ? "badge running" : "badge"}>
          {entry.configured ? "Activé" : "Éteint"}
        </span>{" "}
        <SourceBadge source={entry.source} />
      </h3>
      <p className="ez-gov-hint">
        Un modèle qui choisit une cible dans une liste fermée pour les outils du
        navigateur, et qui donne un second avis sur la page avant un clic ou une
        saisie. Par défaut : Gemini Decision 2 de Google, par l’API
        Decisions d’OpenRouter. Il ne sert pas au chat et ne remplace aucun
        fournisseur. Facturé par le service choisi.
      </p>
      <p className="notice" role="note" aria-label="Données envoyées">
        Ce qui quittera le PC quand un outil du navigateur s’en servira : la
        question du Bot et la liste des cibles possibles, avec le nom et un
        court contexte de chacune. Avant un clic ou une saisie : l’intention du
        Bot, le rôle, le texte et le nom de la cible, et le texte proche lu par
        le contrôle de la page, texte caché compris, sans l’adresse de la page
        ni celle du lien. La capture de la page part
        seulement si l’option est cochée. Le modèle ne reçoit aucun outil, aucun
        secret ni historique.
      </p>
    </>
  );
}

/** The saved setting, and « Vérifier »: one request with a fixed fictitious page. */
function DecisionSummary({
  entry,
  busy,
  check,
  onVerify,
}: {
  entry: DecisionView;
  busy: boolean;
  check: DecisionCheck | null;
  onVerify: () => void;
}) {
  const preset = entry.preset === "openrouter" ? "OpenRouter · " : "";
  return (
    <>
      <p className="ez-gov-figure">
        {preset}Adresse : <code>{entry.baseUrl}</code> · modèle{" "}
        <code>{entry.model}</code> · capture{" "}
        {entry.screenshots ? "envoyée" : "non envoyée"}
      </p>
      <button
        type="button"
        className="outline"
        disabled={busy}
        title="Envoyer une seule requête de test avec une page fictive"
        onClick={onVerify}
      >
        <RefreshCw size={14} aria-hidden="true" /> Vérifier
      </button>
      {check && <DecisionCheckLine check={check} />}
    </>
  );
}

/** The key is typed in a password field that is emptied as soon as it is sent; no answer ever returns it. */
function DecisionForm({
  entry,
  busy,
  onSave,
}: {
  entry: DecisionView;
  busy: boolean;
  onSave: (input: DecisionInput) => void;
}) {
  const [keyGen, setKeyGen] = useState(0);
  const action = entry.configured ? "Mettre à jour" : "Activer";
  return (
    <form
      className="ez-gov-field"
      aria-label="Configurer le modèle de décision"
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const input = readForm(form);
        // The key field is emptied before the answer, even on a refusal: a key never stays in the page.
        const secret = form.elements.namedItem("apiKey") as HTMLInputElement | null;
        if (secret) secret.value = "";
        onSave(input);
      }}
    >
      <DecisionFields
        key={entry.preset ?? ""}
        entry={entry}
        busy={busy}
        onDestinationChange={() => setKeyGen((n) => n + 1)}
      />
      <label className="ez-gov-hint ez-gov-field">
        {entry.configured
          ? "Nouvelle clé API (facultatif)"
          : "Clé API du service"}
        <input
          key={keyGen}
          name="apiKey"
          type="password"
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="off"
          maxLength={256}
          required={!entry.configured}
          disabled={busy}
        />
      </label>
      {entry.configured && (
        <p className="ez-gov-hint">
          Laissez vide pour garder la clé enregistrée avec cette adresse.
        </p>
      )}
      <label className="ez-gov-check">
        <input
          key={String(entry.screenshots)}
          name="screenshots"
          type="checkbox"
          defaultChecked={entry.screenshots}
          disabled={busy}
        />
        Envoyer aussi la capture de la page
      </label>
      <button className="black" disabled={busy}>
        {busy ? "Enregistrement…" : action}
        <KeyRound size={15} aria-hidden="true" />
      </button>
    </form>
  );
}

/**
 * The preset, the address and the model. OpenRouter shows its own address read-only; « Personnalisé » takes the address
 * of a proxy that speaks the Decisions API. The model starts with Gemini Decision 2. Its parent remounts it when the
 * saved preset changes.
 */
function DecisionFields({
  entry,
  busy,
  onDestinationChange,
}: {
  entry: DecisionView;
  busy: boolean;
  onDestinationChange: () => void;
}) {
  const [preset, setPreset] = useState<DecisionPresetId>(
    entry.preset ?? "openrouter",
  );
  const locked = presetAddress(preset, undefined);
  return (
    <>
      <label className="ez-gov-hint ez-gov-field">
        Préréglage
        <select
          name="preset"
          value={preset}
          disabled={busy}
          onChange={(event) => {
            setPreset(event.target.value === "openrouter" ? "openrouter" : "custom");
            onDestinationChange();
          }}
        >
          {DECISION_PRESET_IDS.map((id) => (
            <option key={id} value={id}>
              {PRESET_LABELS[id]}
            </option>
          ))}
        </select>
      </label>
      <label className="ez-gov-hint ez-gov-field">
        Adresse du service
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
            placeholder="https://proxy.example/api/v1"
            defaultValue={entry.preset === preset ? (entry.baseUrl ?? "") : ""}
            disabled={busy}
            onInput={onDestinationChange}
          />
        )}
      </label>
      <label className="ez-gov-hint ez-gov-field">
        Modèle (identifiant du service)
        <input
          key={entry.model ?? ""}
          name="model"
          type="text"
          autoComplete="off"
          spellCheck={false}
          maxLength={200}
          required
          placeholder={DECISION_DEFAULT_MODEL}
          defaultValue={entry.model ?? DECISION_DEFAULT_MODEL}
          disabled={busy}
        />
      </label>
    </>
  );
}

/** « Retirer » asks once more, then erases the key and turns the model off. A setting from the environment stays. */
function DecisionRemoval({
  entry,
  busy,
  onRemove,
}: {
  entry: DecisionView;
  busy: boolean;
  onRemove: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  if (entry.source === "env") {
    return (
      <button
        type="button"
        className="outline"
        disabled
        title="Réglé par une variable d’environnement du serveur"
      >
        <Trash2 size={14} aria-hidden="true" /> Retirer
      </button>
    );
  }
  if (!entry.configured) return null;
  if (!confirming) {
    return (
      <button
        type="button"
        className="outline"
        disabled={busy}
        onClick={() => setConfirming(true)}
      >
        <Trash2 size={14} aria-hidden="true" /> Retirer
      </button>
    );
  }
  return (
    <div
      className="notice"
      role="group"
      aria-label="Retrait du modèle de décision"
    >
      <p>
        La clé sera effacée. Les outils du navigateur reprendront leur chemin
        sans modèle de décision. Aucun autre fournisseur ne prendra le relais.
      </p>
      <div className="actions">
        <button
          type="button"
          className="black"
          disabled={busy}
          onClick={() => {
            setConfirming(false);
            onRemove();
          }}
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
  );
}

function DecisionCheckLine({ check }: { check: DecisionCheck }) {
  // Rounded down: a pick at 99.7 % never shows as a certain 100 %.
  const confidence =
    check.confidence === null
      ? ""
      : ` · confiance ${Math.floor(check.confidence * 100)} %`;
  const answered = `en ${check.ms} ms${confidence} · modèle ${check.model ?? "inconnu"}.`;
  let text = `${FAILURES[check.failure ?? "schema"]} (${check.ms} ms)`;
  if (check.correct) text = `Bonne cible choisie ${answered}`;
  else if (check.valid)
    text =
      check.confidence === null
        ? `Le modèle s’est abstenu ${answered}`
        : `Réponse conforme, mais pas la bonne cible, ${answered}`;
  return (
    <p
      className={check.correct ? "ez-gov-hint" : "notice"}
      role="status"
      aria-label="Résultat de la vérification"
    >
      {text}
    </p>
  );
}
