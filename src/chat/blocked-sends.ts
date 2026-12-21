import type { SendAttempt } from "./send-book";

export type BlockedReason = Extract<SendAttempt, { kind: "blocked" }>["reason"];

/** Why a send never left, in the words of the keyboard composer and of the desktop widget. */
export const BLOCKED: Record<BlockedReason, string> = {
  invalid:
    "Cet envoi en attente est illisible. Écrivez à nouveau votre message.",
  conflict:
    "Un autre onglet a gardé une version différente de cet envoi. Rechargez la page avant de réessayer.",
  purged: "Ce Bot a été supprimé. Le message n’est pas parti.",
  "desktop-mode":
    "Cet envoi ne correspond pas au mode actuel. Revenez au mode d’origine avant de réessayer.",
  durable: "Le message n’est pas parti. Réessayez.",
  unavailable:
    "Le stockage local est indisponible : le message n’est pas parti. Réessayez.",
  "storage-error":
    "Le stockage local est plein ou en erreur : le message n’est pas parti. Libérez de l’espace puis réessayez.",
  saturated:
    "Trop d’envois attendent encore leur confirmation. Le message n’est pas parti : réessayez plus tard.",
};

/**
 * The send book keeps a frozen copy of these sends, or they fit another mode: the retry takes the same requestId.
 * After any other block, a retry is a new request.
 */
export const keepsRequestId = (reason: BlockedReason): boolean =>
  reason === "storage-error" ||
  reason === "unavailable" ||
  reason === "desktop-mode";
