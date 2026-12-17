import type { FrozenSend } from "./send-book";
import type { Staged } from "./files";

/**
 * The send that waits for its confirmation, apart from the draft: « Réessayer » sends this frozen command, never the draft.
 * Its exact text and each of its files can be read here.
 */
function pendingSummary(
  heldIsDesktop: boolean,
  desktopMode: boolean,
  draftIsFrozen: boolean,
): string {
  if (heldIsDesktop && !desktopMode) {
    return "Un envoi du mode bureau attend sa confirmation. Rouvrez le mode bureau pour le réessayer.";
  }
  if (!heldIsDesktop && desktopMode) {
    return "Un envoi du chat normal attend sa confirmation. Quittez le mode bureau pour le réessayer.";
  }
  if (draftIsFrozen) {
    return "Un envoi attend sa confirmation. « Réessayer » renvoie le message en attente tel quel.";
  }
  return "Un envoi attend sa confirmation. « Réessayer » renvoie le message en attente, pas votre brouillon, qui reste ici.";
}

export function FrozenSendNote({
  held,
  staged,
  draftIsFrozen,
  desktopMode = false,
}: {
  held: FrozenSend;
  staged: readonly Staged[];
  draftIsFrozen: boolean;
  desktopMode?: boolean;
}) {
  const { command } = held;
  const heldIsDesktop =
    command.type === "message.say" && command.desktopMode === true;
  const names = new Map(
    staged.flatMap((s) => (s.file ? [[s.file.id, s.name] as const] : [])),
  );
  const pieces = [
    ...command.attachments.map((file) => `${file.name} · texte`),
    ...(command.files ?? []).map(
      (id) => `${names.get(id) ?? "Fichier"} · temporaire`,
    ),
  ];
  return (
    <div className="ez-pending" role="status">
      <p>
        {pendingSummary(heldIsDesktop, desktopMode, draftIsFrozen)}
        {command.type === "message.send" &&
          command.source &&
          " Il cite la version de document choisie."}
      </p>
      <details>
        <summary>
          Voir le message en attente
          {pieces.length > 0 &&
            ` · ${pieces.length} ${pieces.length > 1 ? "pièces" : "pièce"}`}
        </summary>
        <div className="ez-pending-body">
          <blockquote>{command.text}</blockquote>
          {pieces.length > 0 && (
            <ul aria-label="Pièces du message en attente">
              {pieces.map((piece, i) => (
                <li key={i}>{piece}</li>
              ))}
            </ul>
          )}
        </div>
      </details>
    </div>
  );
}
