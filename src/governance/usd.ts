/** Dollar ceilings in whole micro-dollars, parsed and printed with integers only: no float ever rounds a ceiling. */

const MICROS = 1_000_000n;

/** « 2.50 » or « 2,50 » dollars, as whole micro-dollars. Blank: no ceiling. */
export function usdMicros(raw: string): number | null {
  const text = raw.trim();
  if (!text) return null;
  const [, whole = "", fraction = ""] =
    /^(\d*)(?:[.,](\d{0,6}))?$/.exec(text) ?? [];
  if (!/\d/.test(whole + fraction))
    throw Error(
      "Le plafond en dollars doit être un nombre positif, avec au plus 6 décimales, par exemple 5.00.",
    );
  const micros =
    BigInt(whole || "0") * MICROS + BigInt(fraction.padEnd(6, "0"));
  if (micros > BigInt(Number.MAX_SAFE_INTEGER))
    throw Error("Le plafond en dollars est trop grand.");
  return Number(micros);
}

/** Whole micro-dollars as dollars, without trailing zeros: `usdMicros(usdText(n)) === n`. */
export function usdText(micros: number): string {
  const value = BigInt(micros);
  const fraction = (value % MICROS)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  return fraction ? `${value / MICROS}.${fraction}` : String(value / MICROS);
}
