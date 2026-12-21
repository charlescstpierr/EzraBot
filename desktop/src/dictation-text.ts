// docs/desktop.md#dictée-locale-dans-le-widget
/** How the engine's texts of one dictation become the draft. Kept apart so the tests read it alone. */

/** Hesitations the engine writes as words. They never reach the draft. */
const FILLER = /^(?:euh+|heu+|hum+|hmm+|mmh+)$/iu;
const word = (token: string) => token.toLowerCase().replace(/[^\p{L}\p{N}'’-]/gu, '');

/** The text of one segment without its hesitations. */
export function withoutFillers(text: string): string {
  return text.split(/\s+/u).filter(token => token && !FILLER.test(word(token))).join(' ');
}

/** Words a cut inside speech can give twice: the end of one segment and the start of the next. */
const OVERLAP_MAX = 3;
/** Words French says twice in a row, as in « nous nous voyons » or « vous vous trompez »: alone at a cut, they were said twice. */
const SAID_TWICE = new Set(['nous', 'vous']);

/**
 * Adds the next segment's text after the dictation so far. After a cut inside speech (`forced`), the same words on
 * both sides of the cut are the same sound heard twice: they are kept once. After a pause, a repeated word was said twice.
 */
export function stitch(before: string, next: string, forced: boolean): string {
  const clean = withoutFillers(next);
  if (!clean) return before;
  if (!before) return clean;
  const tail = before.split(' ');
  const head = clean.split(' ');
  let skip = 0;
  if (forced) {
    for (let n = Math.min(OVERLAP_MAX, tail.length, head.length); n > 0 && !skip; n--) {
      const same = tail.slice(-n).every((token, i) => word(token) === word(head[i] ?? ''));
      if (same && !(n === 1 && SAID_TWICE.has(word(head[0] ?? '')))) skip = n;
    }
  }
  const rest = head.slice(skip).join(' ');
  return rest ? `${before} ${rest}` : before;
}
