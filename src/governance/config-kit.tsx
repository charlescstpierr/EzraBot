import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ShieldCheck, Trash2 } from "lucide-react";
import type {
  IntegrationConfigSource,
  IntegrationRemoveInput,
  IntegrationSaveInput,
  IntegrationsConfigView,
} from "../../server/src/integrations-config-protocol";
import {
  removeIntegrationConfig,
  saveIntegrationConfig,
} from "./integrations-api";

/** Loads again whenever `key` changes. A failed reload keeps the last data next to its error. */
export function useRemote<T>(
  load: (signal: AbortSignal) => Promise<T>,
  key: unknown,
) {
  const [state, setState] = useState<{ data: T | null; error: string }>({
    data: null,
    error: "",
  });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).then(
      (data) => setState({ data, error: "" }),
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setState((previous) => ({
          data: previous.data,
          error:
            error instanceof Error ? error.message : "Service indisponible.",
        }));
      },
    );
    return () => controller.abort();
  }, [key, nonce]);
  return {
    ...state,
    reload: () => setNonce((n) => n + 1),
    /** Takes a fresh copy a save returned, without reading the server again. */
    set: (data: T) => setState({ data, error: "" }),
  };
}

export const SOURCE_LABELS: Record<IntegrationConfigSource, string> = {
  vault: "Trousseau chiffré",
  session: "Session",
  env: "Environnement",
  settings: "Réglages locaux",
};

export function SourceBadge({
  source,
}: {
  source: IntegrationConfigSource | null;
}) {
  return source ? <span className="badge">{SOURCE_LABELS[source]}</span> : null;
}

export const ENV_LOCK =
  "Réglé par une variable d’environnement du serveur. Changez-la à cet endroit, puis redémarrez EzraBot.";

/** Where the keys and tokens typed on this PC are kept. */
export function VaultNotice({ persistent }: { persistent: boolean }) {
  return (
    <p
      className="notice ez-gov-storage"
      role="note"
      aria-label="Stockage des clés"
    >
      <ShieldCheck size={16} aria-hidden="true" />
      {persistent ? (
        <span>
          <strong>Trousseau chiffré du système.</strong> Les clés et les jetons
          sont chiffrés par le trousseau de ce PC et reviennent au prochain
          démarrage. Aucun secret n’est écrit en clair sur disque.
        </span>
      ) : (
        <span>
          <strong>
            Mémoire de session uniquement, rien en clair sur disque.
          </strong>{" "}
          Le trousseau chiffré du système n’est pas disponible : les clés et les
          jetons restent en mémoire jusqu’à l’arrêt d’EzraBot.
        </span>
      )}
    </p>
  );
}

export const field = (form: HTMLFormElement, name: string) =>
  (form.elements.namedItem(name) as HTMLInputElement | null)?.value.trim() ??
  "";

/** Reads a secret field and empties it at once, before any request: a secret never stays in the page. */
export function takeSecret(form: HTMLFormElement, name: string): string {
  const input = form.elements.namedItem(name) as HTMLInputElement | null;
  const value = input?.value.trim() ?? "";
  if (input) input.value = "";
  return value;
}

/** An optional whole number of milliseconds, or nothing. The field's own bounds already hold. */
export function timeoutOf(form: HTMLFormElement): { timeoutMs?: number } {
  const raw = field(form, "timeoutMs");
  return raw ? { timeoutMs: Number(raw) } : {};
}

export type Removal = {
  input: IntegrationRemoveInput;
  label: string;
  done: string;
  /** Shown before the removal, which then needs a second click. Null: removes at once. */
  warning: string | null;
};

/**
 * One integration's form: save, then optionally remove. `build` reads the form and empties its secret fields; it may
 * throw an `Error` whose message is shown. Each reply is the whole new view, handed to `onView`.
 */
export function ConfigForm({
  label,
  locked,
  submit,
  done,
  removal,
  build,
  onView,
  children,
}: {
  label: string;
  /** Set when the environment owns this setting: the form is replaced by this text. */
  locked: string | null;
  submit: string;
  done: string;
  removal: Removal | null;
  build(form: HTMLFormElement): IntegrationSaveInput;
  onView(view: IntegrationsConfigView): void;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [confirming, setConfirming] = useState(false);
  async function act(work: () => Promise<IntegrationsConfigView>, ok: string) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      onView(await work());
      setMessage(ok);
      setConfirming(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Échec.");
    } finally {
      setBusy(false);
    }
  }
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    let input: IntegrationSaveInput;
    try {
      input = build(event.currentTarget);
    } catch (failure) {
      setMessage("");
      setError(failure instanceof Error ? failure.message : "Échec.");
      return;
    }
    void act(() => saveIntegrationConfig(input), done);
  }
  if (locked) return <p className="ez-gov-hint">{locked}</p>;
  return (
    <>
      <form className="ez-gov-config" aria-label={label} onSubmit={onSubmit}>
        <fieldset disabled={busy}>
          {children}
          <button className="black">{busy ? "Enregistrement…" : submit}</button>
        </fieldset>
      </form>
      {removal &&
        (confirming && removal.warning ? (
          <div className="notice" role="group" aria-label={removal.label}>
            <p>{removal.warning}</p>
            <div className="actions">
              <button
                type="button"
                className="black"
                disabled={busy}
                onClick={() =>
                  void act(
                    () => removeIntegrationConfig(removal.input),
                    removal.done,
                  )
                }
              >
                Confirmer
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
            onClick={() =>
              removal.warning
                ? setConfirming(true)
                : void act(
                    () => removeIntegrationConfig(removal.input),
                    removal.done,
                  )
            }
          >
            <Trash2 size={14} aria-hidden="true" /> {removal.label}
          </button>
        ))}
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {message && (
        <p className="ez-gov-hint" role="status">
          {message}
        </p>
      )}
    </>
  );
}
