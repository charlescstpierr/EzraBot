import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { contrastRatio } from "../src/theme/contrast";
import {
  botTint,
  CONTRAST_PAIRS,
  THEME_PALETTES,
  type ThemeMode,
} from "../src/theme/scheme";
import { VISUAL_THEME_ALIASES } from "../server/src/inline-visuals";
import { VISUAL_THEME_TOKENS } from "../server/src/visual-renderer";
import {
  botTint as mobileBotTint,
  C as MOBILE_TOKENS,
} from "../server/mobile/src/theme";
import { resolveTheme } from "../src/theme";

const MODES: ThemeMode[] = ["light", "dark"];
const mascots = JSON.parse(
  readFileSync("server/assets/mascots.json", "utf8"),
) as { shapes: { defaultColor: string }[]; colors: string[] };

test("contrastRatio follows the WCAG 2.1 formula", () => {
  expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
  expect(contrastRatio("#ffffff", "#000000")).toBeCloseTo(21, 5);
  expect(contrastRatio("#20211f", "#20211f")).toBe(1);
  // Reference values from the WebAIM contrast checker.
  expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  expect(contrastRatio("#767676", "#ffffff")).toBeCloseTo(4.54, 2);
  expect(() => contrastRatio("#fff", "#000000")).toThrow();
});

test("every light and dark pair meets its WCAG AA minimum", () => {
  const failures = MODES.flatMap((mode) =>
    CONTRAST_PAIRS.flatMap(([fg, bg, min]) => {
      const ratio = contrastRatio(
        THEME_PALETTES[mode][fg],
        THEME_PALETTES[mode][bg],
      );
      return ratio >= min
        ? []
        : [`${mode} ${fg} on ${bg}: ${ratio.toFixed(2)} < ${min}`];
    }),
  );
  expect(failures).toEqual([]);
});

test("the pairs cover text, focus ring and status marks", () => {
  const covered = (fg: string, bg: string, min: number) =>
    CONTRAST_PAIRS.some((p) => p[0] === fg && p[1] === bg && p[2] === min);
  expect(covered("foreground", "background", 4.5)).toBe(true);
  expect(covered("muted-foreground", "sidebar", 4.5)).toBe(true);
  expect(covered("subtle-foreground", "sidebar", 4.5)).toBe(true);
  expect(covered("subtle-foreground", "surface-hover", 4.5)).toBe(true);
  expect(covered("subtle-foreground", "surface-active", 4.5)).toBe(true);
  expect(covered("primary-foreground", "primary", 4.5)).toBe(true);
  expect(covered("primary", "surface-subtle", 3)).toBe(true);
  expect(covered("danger", "surface", 4.5)).toBe(true);
  expect(covered("ring", "background", 3)).toBe(true);
  expect(covered("ring", "sidebar", 3)).toBe(true);
  expect(covered("ring", "surface-subtle", 3)).toBe(true);
  expect(covered("ring", "surface-active", 3)).toBe(true);
  expect(covered("border-strong", "surface", 3)).toBe(true);
});

test("the palette follows Muse: near-white or black canvas, gray surfaces, ink accent", () => {
  const { light, dark } = THEME_PALETTES;
  expect(light.background).toBe("#fbfbfc");
  expect(light.foreground).toBe("#111113");
  expect(light.surface).toBe("#ffffff");
  expect(light["surface-active"]).toBe("#ececef");
  expect(light.accent).toBe(light.foreground);
  expect(light.float).toBe("#ffffff");
  expect(light["float-shadow"]).toBe("0 4px 22px #00000014");
  expect(dark.background).toBe("#000000");
  expect(dark.accent).toBe(dark.foreground);
  expect(dark.float).toBe("#1c1c1f");
  expect(dark["float-shadow"]).toBe("none");
});

test("the person's bubble takes the active Bot's color and keeps its text readable", () => {
  // Every mascot color, plus the extremes: black and white give the weakest contrast in each mode.
  const colors = [
    ...mascots.shapes.map((shape) => shape.defaultColor),
    "#000000",
    "#ffffff",
    "#ff0000",
    "#00ff00",
    "#ffff00",
  ];
  const failures = MODES.flatMap((mode) =>
    colors.flatMap((color) => {
      const tint = botTint(color, mode)!;
      const ratio = contrastRatio(THEME_PALETTES[mode].foreground, tint);
      return ratio >= 4.5
        ? []
        : [`${mode} ${color} -> ${tint}: ${ratio.toFixed(2)}`];
    }),
  );
  expect(failures).toEqual([]);
  // The bubble's shape must still show on the page for every color a Bot can have, even a pale one such as cream.
  const botColors = [
    ...mascots.shapes.map((shape) => shape.defaultColor),
    ...mascots.colors,
  ];
  const hidden = MODES.flatMap((mode) =>
    botColors.flatMap((color) => {
      const tint = botTint(color, mode)!;
      const ratio = contrastRatio(tint, THEME_PALETTES[mode].background);
      return ratio >= 1.1
        ? []
        : [`${mode} ${color} -> ${tint} on page: ${ratio.toFixed(3)}`];
    }),
  );
  expect(hidden).toEqual([]);
  // 34 % of the Bot's color over the soft bubble gray, as CSS color-mix in sRGB.
  expect(botTint("#8de343", "light")).toBe("#cce9b5");
  expect(botTint("#8de343", "dark")).toBe("#42602b");
  expect(botTint("#ff2b76", "light")).not.toBe(botTint("#8de343", "light"));
  expect(botTint("vert", "light")).toBeUndefined();
});

/** Reads the `--ez-*` declarations of the first CSS block whose selector is exactly `selector`. */
function cssTokens(css: string, selector: string) {
  const start = css.indexOf(`${selector} {`);
  expect(start, `${selector} is missing from src/style.css`).toBeGreaterThan(
    -1,
  );
  const body = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries(
    [...body.matchAll(/--ez-([a-z-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]]),
  );
}

test("the CSS fallbacks in src/style.css match THEME_PALETTES", () => {
  const css = readFileSync("src/style.css", "utf8");
  expect(cssTokens(css, ":root")).toEqual(THEME_PALETTES.light);
  expect(cssTokens(css, ':root[data-theme="dark"]')).toEqual(
    THEME_PALETTES.dark,
  );
});

test("inline visuals on the server copy the same tokens", () => {
  for (const mode of MODES)
    for (const [visual, token] of Object.entries(VISUAL_THEME_ALIASES))
      expect(
        VISUAL_THEME_TOKENS[mode][visual as keyof typeof VISUAL_THEME_ALIASES],
        `${mode} ${visual}`,
      ).toBe(THEME_PALETTES[mode][token]);
});

test("the native app copies the light tokens and the Bot tint", () => {
  for (const [token, value] of Object.entries(MOBILE_TOKENS))
    expect(value, token).toBe(
      THEME_PALETTES.light[token as keyof typeof MOBILE_TOKENS],
    );
  for (const { defaultColor } of mascots.shapes)
    expect(mobileBotTint(defaultColor)).toBe(botTint(defaultColor, "light"));
  expect(mobileBotTint("vert")).toBeUndefined();
});

test("resolveTheme follows the choice, or the system for « Système »", () => {
  expect(resolveTheme("light", true)).toBe("light");
  expect(resolveTheme("dark", false)).toBe("dark");
  expect(resolveTheme("system", true)).toBe("dark");
  expect(resolveTheme("system", false)).toBe("light");
});
