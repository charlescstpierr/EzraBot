import { LIMITS } from "../../server/src/constants";

/**
 * Finds an explicit, lasting preference about the replies in a request the person typed, in French. No provider is asked
 * and nothing is reworded: the proposal keeps the person's own sentences, only without a leading « Non, ». Anything doubtful
 * gives null, so an ordinary request, a question, quoted text, a one-time instruction or a matter of rights proposes nothing.
 */
export function preferenceIn(text: string): string | null {
  if (text.length > LIMITS.memoryChars || /^\s*\//.test(text)) return null;
  const own = withoutQuotes(text);
  if (RIGHTS.test(own)) return null;
  const kept = own
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter(lasting);
  if (!kept.length) return null;
  const joined = kept.join(" ").replace(INTERJECTION, "");
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

/** A whole-word pattern. Both apostrophes, ' and ’, match. */
const word = (source: string) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}_'’])(?:${source.replace(/'/g, "['’]")})(?![\\p{L}\\p{N}_])`,
    "iu",
  );

/** Imperative verbs that set how a reply is made. */
const ASK =
  "réponds|répondez|présente|présentez|utilise|utilisez|fais|faites|donne|donnez|mets|mettez|écris|écrivez|privilégie|privilégiez|ajoute|ajoutez|garde|gardez|sois|soyez|parle|parlez|tutoie|tutoyez|vouvoie|vouvoyez|commence|commencez|termine|terminez|structure|structurez|résume|résumez|cite|citez|limite|limitez|propose|proposez|évite|évitez";

/** Words that make a sentence lasting: a stated preference, a rule for a kind of reply, or a stop. */
const MARKERS = [
  word(
    "je (?:préfère|préférerais|veux plutôt|voudrais plutôt|veux toujours|aime mieux|aimerais mieux|aimerais plutôt)",
  ),
  word("j'(?:aime mieux|aimerais mieux|aimerais plutôt)"),
  word(
    "dorénavant|désormais|à l'avenir|à partir de maintenant|la prochaine fois|à chaque fois|chaque fois",
  ),
  word(`(?:${ASK})(?:-moi|-nous)?\\s+toujours`),
  word("arrête|arrêtez|cesse|cessez|évite|évitez"),
  word(`(?:ne |n')(?:me |m')?(?:${ASK})\\s+(?:plus|jamais)`),
  new RegExp(`^pour les [\\p{L}'’ -]{1,40},\\s*(?:${ASK})(?![\\p{L}])`, "iu"),
  new RegExp(
    `^(?:quand|lorsque|chaque fois que|à chaque fois que) tu [^,]{1,60},\\s*(?:${ASK})(?![\\p{L}])`,
    "iu",
  ),
];

/** What a reply looks like: its length, form, tone or language. */
const STYLE = word(
  "réponses?|répond\\p{L}*|tableaux?|tableau|listes?|puces?|résumés?|courte?s?|longue?s?|longs?|brefs?|brèves?|brève|concise?s?|détaillée?s?|titres?|intertitres?|exemples?|[eé]mojis?|tutoi\\p{L}*|vouvoi\\p{L}*|français|anglais|jargon|phrases?|paragraphes?|format\\p{L}*|markdown|étapes?|formel\\p{L}*|familier\\p{L}*|explications?",
);

/** A sentence about this request only: a pointer to something present, a date or a time of today. */
const ONCE = word(
  "cet|cette|ces|ce (?!soit|sera|que|qui|qu'|n')\\p{L}+|ici|celui-ci|celle-ci|aujourd'hui|demain|hier|tu auras|tu seras|janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre",
);

/** Rights, accounts and outgoing actions are never a preference: an approval never becomes a memory. */
const RIGHTS = word(
  "autoris\\p{L}*|permission\\p{L}*|accès|droits?|approuv\\p{L}*|mot de passe|clés?|jetons?|token\\p{L}*|envoi\\p{L}*|envoy\\p{L}*|publi\\p{L}*|supprim\\p{L}*|effac\\p{L}*|paie\\p{L}*|paye\\p{L}*|paiements?|achat\\p{L}*|achet\\p{L}*|connect\\p{L}*|courriels?|e-mails?|compte\\p{L}*",
);

const INTERJECTION =
  /^(?:mais non|non merci|non|pas comme ça)\s*[,.!:;–—-]+\s*/iu;

function lasting(sentence: string): boolean {
  if (!sentence || /\?\s*$/.test(sentence) || /^est-ce que/i.test(sentence))
    return false;
  const plain = sentence.replace(INTERJECTION, "");
  return (
    MARKERS.some((marker) => marker.test(plain)) &&
    STYLE.test(plain) &&
    !ONCE.test(plain)
  );
}

/** The person's own words only: code, quoted lines and text between quotation marks are someone else's or an example. */
function withoutQuotes(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`[^`]*`/g, " ")
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n")
    .replace(/«[^»]*»?|“[^”]*”?|"[^"]*"?/g, " ");
}
