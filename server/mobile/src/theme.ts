/**
 * The light Muse tokens the native app draws with, a copy of `src/theme/scheme.ts` on the PC:
 * `tests/theme-contrast-model.spec.ts` fails when they drift. The app has no dark mode yet.
 */
export const C = {
  background: "#fbfbfc",
  foreground: "#111113",
  surface: "#ffffff",
  "surface-active": "#ececef",
  "muted-foreground": "#57575e",
  border: "#e8e8ec",
  primary: "#111113",
  "primary-foreground": "#ffffff",
  danger: "#ad241c",
  float: "#ffffff",
  "float-shadow": "0 4px 22px #00000014",
  scrim: "#00000055",
} as const;

/**
 * The Muse type scale: the iOS text styles, the same as the `--ez-text-*` tokens of `src/style.css` on the PC, but with a
 * 17 body as on iOS (the PC reads at arm's length and uses 15). Three weights only: 400, 600 and 700. The system font
 * draws them: SF on iPhone.
 */
export const T = {
  largeTitle: { fontSize: 34, lineHeight: 41, fontWeight: "700", letterSpacing: -0.7 },
  title1: { fontSize: 28, lineHeight: 34, fontWeight: "700", letterSpacing: -0.5 },
  title2: { fontSize: 22, lineHeight: 28, fontWeight: "700", letterSpacing: -0.2 },
  title3: { fontSize: 20, lineHeight: 25, fontWeight: "600", letterSpacing: -0.2 },
  headline: { fontSize: 17, lineHeight: 22, fontWeight: "600" },
  body: { fontSize: 17, lineHeight: 24 },
  /** Long text read line after line: the messages of the thread. */
  reading: { fontSize: 17, lineHeight: 26 },
  subhead: { fontSize: 15, lineHeight: 21 },
  footnote: { fontSize: 13, lineHeight: 18 },
  caption: { fontSize: 12, lineHeight: 16 },
} as const;

const rgb = (hex: string) =>
  /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i
    .exec(hex)
    ?.slice(1)
    .map((h) => parseInt(h, 16));

/** The person's bubble: 34 % of the active Bot's color over the soft bubble gray, as `botTint(color, "light")` on the PC. */
export function botTint(color: string): string | undefined {
  const bot = rgb(color);
  const base = rgb(C["surface-active"])!;
  if (!bot) return undefined;
  return (
    "#" +
    bot
      .map((c, i) =>
        Math.round(c * 0.34 + base[i] * (1 - 0.34))
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
