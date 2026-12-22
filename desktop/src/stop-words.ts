// docs/desktop.md#arrêter-le-bot-à-la-voix
/**
 * Whether what the engine heard is an order to stop: « arrête », « stop », « arrête-toi », « arrête tout », alone or in a
 * short order. A sentence about stopping is not one. In doubt on a short order, it is. Text only: the tests read it alone.
 */

const STOP = /^(?:arr[êe]te[srz]?|arrêtons|stopp?e?[srz]?)$/u;
/** « arrête » misheard as the noun or the participle: an order only when nothing else is said. */
const NOUN = /^(?:arrêts?|arrêtée?s?|stoppée?s?)$/u;
/** Words that ask for more: the stop word after one of them belongs to its sentence. « il ne faut pas arrêter », « le bus s’arrête ». */
const OPEN = new Set(('ne n pas jamais plus sans s se m me t j je il elle ils elles qui que faut va vais vas vont veut veux voulait peut peux doit dois '
  + 'de d à pour l le la les un une du au a ai as ont est était été sont soit fait').split(' '));
/** « arrête pas »: do not stop. */
const NEGATION = new Set(['pas', 'jamais', 'plus']);
/** Words that go with an order without making it a sentence. */
const FREE = new Set(('non oui ok okay bon ben allez attends attend hé hey eh oh ah euh mais merci maintenant tout là de suite '
  + 'immédiatement vite s il te plaît svp c est').split(' '));
/** Free after the stop word only. Before it they are its subject: « ça arrête de fonctionner ». */
const FREE_AFTER = new Set(['ça', 'toi', 'vous']);
/** After « stop », the verb of a sentence about the word: « stop est un mot anglais ». */
const ABOUT = new Set(['est', 'était', 'sera', 'veut', 'signifie']);
/** Other words an order may hold after the stop word, as in « arrête le défilement ». */
const REST_MAX = 3;
/** The same after « arrête de », which says what must stop: « arrête de cliquer sur le bouton ». */
const DEED_MAX = 6;

/** A word before a hyphen belongs to « stop »: « non-stop », « auto-stop ». The word after one does not: « arrête-toi ». */
const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+(?:-stop\p{L}*)?/gu) ?? [];
const others = (words: readonly string[]) => words.filter(word => !FREE.has(word) && !STOP.test(word)).length;

function isOrder(words: readonly string[], previous: string | undefined): boolean {
  const at = words.findIndex(word => STOP.test(word) || NOUN.test(word));
  const word = words[at];
  if (word === undefined || OPEN.has(words[at - 1] ?? previous ?? '')) return false;
  const rest = words.slice(at + 1);
  if (rest.some(next => NEGATION.has(next)) || (word.startsWith('stop') && ABOUT.has(rest[0] ?? ''))) return false;
  const lead = others(words.slice(0, at));
  const after = others(rest.filter(next => !FREE_AFTER.has(next)));
  // One word before may be the Bot's name, as in « Pixel, arrête ».
  if (!STOP.test(word)) return lead + after === 0;
  if (lead > 0) return lead === 1 && after === 0;
  return after <= (rest[0] === 'de' || rest[0] === 'd' ? DEED_MAX : REST_MAX);
}

/** « s'il te plaît » and its like, as a clause of their own: they go with the order. */
const PLEASE = /^(?:s il (?:te|vous) pla[îi]t|svp)$/u;

/** The clauses of a text, each with its punctuation, and what each one is. A « please » is not what opens or closes a phrase. */
function clausesOf(text: string, before: string): { said: string; order: boolean; please: boolean }[] {
  const clauses = (text.match(/[^.,;:!?…]+[.,;:!?…]*/gu) ?? []).map(said => ({ said, words: wordsOf(said) })).filter(({ words }) => words.length > 0);
  const please = clauses.map(({ words }) => PLEASE.test(words.join(' ')));
  const [first, last] = [please.indexOf(false), please.lastIndexOf(false)];
  return clauses.map(({ said, words }, i) => ({
    said, please: please[i] === true, order: (i === first || i === last) && isOrder(words, (clauses[i - 1]?.words ?? wordsOf(before)).at(-1)),
  }));
}

/**
 * `before`: what was said just before this phrase, when only a short pause separates them. The order opens or closes the
 * phrase: a « stop » in the middle of a sentence is told, not asked.
 */
export function isStopOrder(text: string, before = ''): boolean {
  return clausesOf(text, before).some(clause => clause.order);
}

/** The words around the order: « Bonjour. Arrête. » leaves « Bonjour. ». With no order of its own, the text is the end of one, and goes. */
export function withoutOrder(text: string, before = ''): string {
  const clauses = clausesOf(text, before);
  return clauses.some(clause => clause.order) ? clauses.filter(clause => !clause.order && !clause.please).map(clause => clause.said).join('').trim() : '';
}
