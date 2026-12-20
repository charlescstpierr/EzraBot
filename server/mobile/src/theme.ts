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
