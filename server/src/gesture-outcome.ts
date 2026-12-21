import type { BuiltinRun } from './builtin-reads.js';
import type { Acted, GestureRequest, SessionResult } from './browser-session.js';
import type { ReceiptEnd } from './gesture-receipts.js';

/** The gesture the person approved on the PC: the session instance it acts on and the approval that lets it go. */
export type GestureBinding = { sessionId: string; instance: string; approvalId: string; action: GestureRequest['action'] };
/** How a gesture that left ended, as its receipt keeps it. `reason` is a bounded code, never a text of the page. */
export type GestureEffect = { state: ReceiptEnd; reason: string };
/** `effect`: set once the desk's guard let the gesture leave. Without it, nothing reached the page. */
export type SessionRun = BuiltinRun & { effect?: GestureEffect };

/** A gesture never claims more than the page shows: no effect seen is « à vérifier », and a seen one proves nothing outside the page. */
export const UNVERIFIED = 'Aucun effet constaté sur la page : à vérifier. Ne refais pas ce geste sans l’accord de la personne.';
export const OBSERVED = 'Effet constaté : la page a changé après le geste. Ce changement visible ne prouve pas que l’action a réussi hors de la page.';
const NOTHING_DONE = 'Rien n’a été fait.';

type Failure = Extract<SessionResult, { ok: false }>;

/** Why a step of the session gave no result, in the Bot's words. */
export function failureWords(result: Failure): string {
  if (result.code === 'timeout') return 'la page n’a pas répondu à temps.';
  if (result.code === 'failed') return 'la session de navigateur a échoué.';
  return result.message;
}

/**
 * A gesture that ended without a result. Before the guard let it leave, nothing reached the page and its right to act is free again.
 * After, a refusal of the page check keeps the debit, and no answer, or one that does not read, stays unknown.
 */
export function notActed(result: Failure, what: string, left: boolean): SessionRun {
  if (!left) {
    const why = failureWords(result);
    const text = why.endsWith(NOTHING_DONE) ? `Refus (${what}) : ${why}` : `Refus (${what}) : ${why} ${NOTHING_DONE}`;
    return { kind: 'answered', reply: { success: false, text } };
  }
  if (result.code === 'stale_target') {
    const text = `Refus (${what}) : ${result.message} Le permis du geste est consommé.`;
    return { kind: 'answered', reply: { success: false, text }, effect: { state: 'refused', reason: 'page_refused' } };
  }
  const timeout = result.code === 'timeout';
  const why = timeout ? 'la page n’a pas répondu à temps' : 'la session de navigateur a échoué après l’envoi';
  return {
    kind: 'unknown',
    reply: { success: false, text: `Sans réponse fiable (${what}) : ${why}. Ne relance pas toi-même.` },
    effect: { state: 'unknown', reason: timeout ? 'timeout' : 'failed' },
  };
}

/**
 * What the page shows of a click or typing that left: a change the page itself saw, or a new address. `url`: the address read
 * after the gesture, null when that read failed. Null: nothing seen, the gesture stays « à vérifier ».
 */
export function seen(acted: Acted, url: string | null): GestureEffect | null {
  if (acted.changed) return { state: 'observed', reason: 'page_changed' };
  if (url !== null && acted.href !== null && url !== acted.href) return { state: 'observed', reason: 'address_changed' };
  return null;
}
