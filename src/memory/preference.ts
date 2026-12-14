import { LIMITS } from "../../server/src/constants";

export function preferenceIn(text: string): string | null {
  if (text.length > LIMITS.memoryChars || /^\s*\//.test(text)) return null;
  if (
    /[`«»‹›„“”"]|^\s*>/m.test(text) ||
    REPORTED_SPEECH.test(text) ||
    ONE_TIME.test(text) ||
    RIGHTS_OR_ACTIONS.test(text)
  )
    return null;
  const candidate = text
    .trim()
    .replace(/^merci[.!…]\s+/iu, "")
    .replace(INTERJECTION, "");
  if (!candidate.split(/(?<=[.!?…])\s+|\n+/).every(lasting)) return null;
  return candidate.charAt(0).toUpperCase() + candidate.slice(1);
}

const word = (source: string) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:${source.replace(/'/g, "['’]")})(?![\\p{L}\\p{N}_])`,
    "iu",
  );

const REPLY_VERBS =
  "réponds|répondez|présente|présentez|utilise|utilisez|fais|faites|donne|donnez|mets|mettez|écris|écrivez|privilégie|privilégiez|ajoute|ajoutez|garde|gardez|sois|soyez|parle|parlez|tutoie|tutoyez|vouvoie|vouvoyez|commence|commencez|termine|terminez|structure|structurez|résume|résumez|cite|citez|limite|limitez|propose|proposez|évite|évitez";

const LASTING_MARKERS = [
  word(
    "je (?:préfère|préférerais|veux plutôt|voudrais plutôt|veux toujours|aime mieux|aimerais mieux|aimerais plutôt)",
  ),
  word("j'(?:aime mieux|aimerais mieux|aimerais plutôt)"),
  word(
    "dorénavant|désormais|à l'avenir|à partir de maintenant|la prochaine fois|à chaque fois|chaque fois",
  ),
  word(`(?:${REPLY_VERBS})(?:-moi|-nous)?\\s+toujours`),
  word("arrête|arrêtez|cesse|cessez|évite|évitez"),
  word(`(?:ne |n')(?:me |m')?(?:${REPLY_VERBS})\\s+(?:plus|jamais)`),
  new RegExp(
    `^pour les [\\p{L}'’ -]{1,40},\\s*(?:${REPLY_VERBS})(?![\\p{L}])`,
    "iu",
  ),
  new RegExp(
    `^(?:quand|lorsque|chaque fois que|à chaque fois que) tu [^,]{1,60},\\s*(?:${REPLY_VERBS})(?![\\p{L}])`,
    "iu",
  ),
];

const REPLY_STYLE = word(
  "réponses?|répond\\p{L}*|tableaux?|tableau|listes?|puces?|résumés?|courte?s?|longue?s?|longs?|brefs?|brèves?|brève|concise?s?|détaillée?s?|titres?|intertitres?|exemples?|[eé]mojis?|tutoi\\p{L}*|vouvoi\\p{L}*|français|anglais|jargon|phrases?|paragraphes?|format\\p{L}*|markdown|étapes?|formel\\p{L}*|familier\\p{L}*|explications?",
);

const REPORTED_SPEECH = word(
  "dit|écrit|disait|écrivait|d'après|(?:répond|précise)(?:\\s+que|(?=\\s*:))",
);

const ONE_TIME = word(
  "pour l'instant|pour le moment|là|(?<!à partir de )maintenant|cet|cette|ces|ce (?!soit|sera|que|qui|qu'|n')\\p{L}+|ici|celui-ci|celle-ci|aujourd'hui|demain|hier|tu auras|tu seras|janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre",
);

const RIGHTS_OR_ACTIONS = word(
  "autoris\\p{L}*|permission\\p{L}*|accès|droits?|approbations?|approuv\\p{L}*|mot de passe|clés?|jetons?|token\\p{L}*|envoi\\p{L}*|envoy\\p{L}*|publi\\p{L}*|supprim\\p{L}*|effac\\p{L}*|paie\\p{L}*|paye\\p{L}*|paiements?|achat\\p{L}*|achet\\p{L}*|connect\\p{L}*|courriels?|e-mails?|compte\\p{L}*",
);

const INTERJECTION =
  /^(?:mais non|non merci|non|pas comme ça)\s*[,.!:;–—-]+\s*/iu;

function lasting(sentence: string): boolean {
  if (!sentence || /\?\s*$/.test(sentence) || /^est-ce que/i.test(sentence))
    return false;
  const plain = sentence.replace(INTERJECTION, "");
  return (
    LASTING_MARKERS.some((marker) => marker.test(plain)) &&
    REPLY_STYLE.test(plain)
  );
}
