import type { BrowserSessionReceipt } from "../../server/src/browser-session-protocol";

const ACTION_WORDS: Record<BrowserSessionReceipt["action"], string> = {
  click: "Dernier clic du Bot",
  type: "Dernière saisie du Bot",
  scroll: "Dernier défilement du Bot",
};

/** What the receipt knows, never more: a visible change proves nothing outside the page. */
const STATE_WORDS: Record<BrowserSessionReceipt["state"], string> = {
  sent: "envoyé, réponse en attente.",
  refused: "refusé par le contrôle de la page. Rien n’a été fait.",
  unverified: "transmis, aucun effet constaté sur la page : à vérifier.",
  observed:
    "transmis, la page a changé. Ce changement ne prouve pas que l’action a réussi hors de la page.",
  unknown: "sans réponse fiable : il a peut-être agi.",
};

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString("fr-CA", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

/**
 * The last gesture receipt of the session shown. A gesture with no reliable answer locks the gestures of its work there:
 * the person checks the page, then unlocks them here.
 */
export function GestureReceipt({
  receipt,
  pending,
  onUnlock,
}: {
  receipt: BrowserSessionReceipt;
  pending: boolean;
  onUnlock: (receiptId: string) => void;
}) {
  const lockedUnknown = receipt.locked && receipt.state === "unknown";
  return (
    <div
      className={`ez-bss-receipt${lockedUnknown ? " ez-tint ez-tint-warn" : ""}`}
      role="status"
      aria-label="Reçu du dernier geste du Bot"
    >
      <p>
        <b>{ACTION_WORDS[receipt.action]}</b> ({time(receipt.sentAt)}) :{" "}
        {STATE_WORDS[receipt.state]}
      </p>
      {lockedUnknown && (
        <>
          <small>
            Vérifiez la page. Les gestes suivants de cette demande restent
            bloqués dans cette session jusqu’à votre accord.
          </small>
          <div className="ez-buttons">
            <button
              type="button"
              className="outline"
              disabled={pending}
              onClick={() => onUnlock(receipt.id)}
            >
              J’ai vérifié la page : débloquer
            </button>
          </div>
        </>
      )}
    </div>
  );
}
