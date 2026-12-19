import { useState, type ReactNode } from "react";
import { KeyRound, RefreshCw, Trash2 } from "lucide-react";
import type {
  DecisionCheck,
  DecisionInput,
  DecisionView,
  ProvidersConfigView,
} from "../../server/src/provider-config-protocol";
import {
  BEDROCK_REGIONS,
  COMPATIBLE_PRESET_IDS,
  COMPATIBLE_PRESETS,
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
    "La réponse ne respecte pas le schéma attendu. Essayez un autre modèle.",
  aborted: "La vérification a été interrompue.",
};

type Run = (work: () => Promise<string>) => void;

/** Reads the form: the preset, its Region, its address, the model, the key if typed, and the capture option. */
function readForm(form: HTMLFormElement): DecisionInput {
  const field = (name: string) =>
    (form.elements.namedItem(name) as HTMLInputElement | null)?.value.trim() ??
    "";
  const preset =
    COMPATIBLE_PRESET_IDS.find((id) => id === field("preset")) ?? "custom";
  const region = BEDROCK_REGIONS.find((r) => r.code === field("region"))?.code;
  const apiKey = field("apiKey");
  const capture = form.elements.namedItem(
    "screenshots",
  ) as HTMLInputElement | null;
  return {
    preset,
    ...(field("baseUrl") ? { baseUrl: field("baseUrl") } : {}),
    ...(region ? { region } : {}),
    model: field("model"),
    ...(apiKey ? { apiKey } : {}),
    screenshots: capture?.checked ?? false,
  };
}

/**
 * The decision model: an OpenAI-compatible service, its key and its model, apart from the chat engines. Later browser
 * tools ask it to pick one target in a closed list. Off by default. « Vérifier » sends one fictitious page, never the
 * person's data. `fields` draws the preset, address and model fields of the gateway card.
 */
export function DecisionCard({
  entry,
  onView,
  fields,
}: {
  entry: DecisionView;
  onView: (view: ProvidersConfigView) => void;
  fields: (busy: boolean, onDestinationChange: () => void) => ReactNode;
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
          fields={fields}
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
        Un petit modèle rapide qui choisit une cible dans une liste fermée pour
        les outils du navigateur. Il ne sert pas au chat et ne remplace aucun
        fournisseur. Facturé par le service choisi.
      </p>
      <p className="notice" role="note" aria-label="Données envoyées">
        Ce qui quittera le PC quand un outil du navigateur s’en servira : le
        texte visible de la page et la liste des cibles. La capture de la page
        part seulement si l’option est cochée. Le modèle ne reçoit aucun outil,
        aucun secret ni historique.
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
  const preset =
    entry.preset && entry.preset !== "custom"
      ? `${COMPATIBLE_PRESETS[entry.preset].label} · `
      : "";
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
  fields,
  onSave,
}: {
  entry: DecisionView;
  busy: boolean;
  fields: (busy: boolean, onDestinationChange: () => void) => ReactNode;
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
      {fields(busy, () => setKeyGen((n) => n + 1))}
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
  const model = check.model ?? "inconnu";
  let text = `${FAILURES[check.failure ?? "schema"]} (${check.ms} ms)`;
  if (check.correct) text = `Bonne cible choisie en ${check.ms} ms · modèle ${model}.`;
  else if (check.valid)
    text = `Réponse conforme, mais pas la bonne cible, en ${check.ms} ms · modèle ${model}. Essayez un autre modèle.`;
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
