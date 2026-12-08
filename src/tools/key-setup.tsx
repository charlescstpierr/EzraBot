import { useState } from "react";
import { ExternalLink, KeyRound } from "lucide-react";
import { removeProviderKey, saveProviderKey } from "../api";
import { failureText } from "./link-flow";

const KEY_PAGE = "https://app.composio.dev/settings";

/**
 * The Composio key form. The key stays in this component's memory until the server answers:
 * it is never written to the browser storage, and the field is emptied once the key is active.
 */
export function KeySetup({
  replacing = false,
  persistent = false,
  onSaved,
}: {
  replacing?: boolean;
  persistent?: boolean;
  onSaved(): void;
}) {
  const [key, setKey] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function submit() {
    if (busy || !key.trim()) return;
    setBusy(true);
    setError("");
    try {
      await saveProviderKey(key.trim());
      setKey("");
      onSaved();
    } catch (reason) {
      setError(failureText(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="ez-key-setup"
      aria-label="Clé Composio"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {!replacing && (
        <p>
          {persistent
            ? "Collez votre clé API Composio. EzraBot la teste auprès de Composio, puis la chiffre dans le trousseau du système. Elle n’est jamais affichée de nouveau."
            : "Collez votre clé API Composio. EzraBot la teste auprès de Composio, puis la garde en mémoire pour cette session sans rien écrire en clair sur disque. Elle n’est jamais affichée de nouveau."}
        </p>
      )}
      <label>
        {replacing ? "Nouvelle clé API Composio" : "Clé API Composio"}
        <input
          type="password"
          name="composio-api-key"
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="off"
          disabled={busy}
          maxLength={256}
          value={key}
          onChange={(event) => setKey(event.target.value)}
        />
      </label>
      <div className="actions">
        <button className="black" disabled={busy || !key.trim()}>
          {busy ? "Vérification…" : "Tester et activer"}
          <KeyRound size={15} />
        </button>
        <a
          className="outline"
          href={KEY_PAGE}
          target="_blank"
          rel="noopener noreferrer"
        >
          Obtenir une clé sur Composio
          <ExternalLink size={15} />
        </a>
      </div>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** The key activated from this PC: replace it, or remove it after a confirmation. */
export function KeySaved({
  source,
  onChanged,
}: {
  source: "vault" | "session";
  onChanged(message: string): void;
}) {
  const [confirming, setConfirming] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function remove() {
    setBusy(true);
    setError("");
    try {
      await removeProviderKey();
      setConfirming(false);
      onChanged(
        "Clé Composio retirée. Les services connectés sont désactivés jusqu’à une nouvelle clé.",
      );
    } catch (reason) {
      setError(failureText(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="ez-key-saved">
      <summary>
        {source === "vault"
          ? "Clé Composio enregistrée"
          : "Clé Composio active (session)"}
      </summary>
      <p>
        {source === "vault"
          ? "La clé est chiffrée dans le trousseau du système sur ce PC. Elle n’est jamais affichée."
          : "La clé reste en mémoire sur ce serveur pour la session en cours, sans fichier en clair sur disque. Elle disparaît à l’arrêt du serveur."}
      </p>
      <KeySetup
        replacing
        persistent={source === "vault"}
        onSaved={() => onChanged("Nouvelle clé Composio activée.")}
      />
      {confirming ? (
        <div className="notice" role="group" aria-label="Retrait de la clé">
          <p>
            Les services connectés seront désactivés. Les comptes et les droits
            restent enregistrés pour une prochaine clé.
          </p>
          <div className="actions">
            <button
              type="button"
              className="black"
              disabled={busy}
              onClick={() => void remove()}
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
          onClick={() => setConfirming(true)}
        >
          Retirer la clé Composio
        </button>
      )}
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
    </details>
  );
}
