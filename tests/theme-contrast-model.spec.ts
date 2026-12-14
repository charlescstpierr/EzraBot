import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { contrastRatio } from "../src/theme/contrast";
import {
  CONTRAST_PAIRS,
  THEME_PALETTES,
  type ThemeMode,
} from "../src/theme/scheme";
import { resolveTheme } from "../src/theme";

const MODES: ThemeMode[] = ["light", "dark"];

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

test("the palette stays neutral gray with an indigo accent", () => {
  const { light, dark } = THEME_PALETTES;
  expect(light.background).toBe("#ffffff");
  expect(light.sidebar).toBe("#fafafa");
  expect(light.foreground).toBe("#18181b");
  expect(light.primary).toBe("#18181b");
  expect(light["surface-active"]).toBe("#ececee");
  expect(light["accent-surface"]).toBe("#ececee");
  expect(light.ring).toBe("#5e6ad2");
  expect(dark.background).toBe("#0b0b0c");
  expect(dark["accent-surface"]).toBe("#26262a");
  expect(dark.ring).toBe("#8b93f0");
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

test("resolveTheme follows the choice, or the system for « Système »", () => {
  expect(resolveTheme("light", true)).toBe("light");
  expect(resolveTheme("dark", false)).toBe("dark");
  expect(resolveTheme("system", true)).toBe("dark");
  expect(resolveTheme("system", false)).toBe("light");
});
