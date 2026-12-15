// ESLint for src/, server/src/ and desktop/src/ (issue #196, tracking #192).
// Existing violations are frozen in eslint-suppressions.json, which may only shrink: see README, « Lisibilité ».
// Suppressions only cover rules at "error", so every rule here is "error" or "off".
// scripts/check-suppressions.mjs refuses any suppression the base branch does not already have.
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript";
import { importX } from "eslint-plugin-import-x";
import reactHooks from "eslint-plugin-react-hooks";
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";

const root = import.meta.dirname;
// Each root is typed with the project the CI type-checks it with (tsc). A tsconfig.json added under a root,
// or a file of another root that imports it, does not change how ESLint types a file.
const projects = { src: "tsconfig.json", "server/src": "server/tsconfig.json", "desktop/src": "desktop/tsconfig.json" };

// Every script extension: a file outside a tsconfig then fails with a parsing error instead of escaping the lint.
const sources = "{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
const filesOf = (dir) => [`${dir}/**/*.${sources}`];

export default defineConfig(
  {
    // An `eslint-disable` comment would bypass the ratchet: inline configuration is ignored and reported.
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "error", reportUnusedInlineConfigs: "error" },
  },
  {
    files: Object.keys(projects).flatMap(filesOf),
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked, sonarjs.configs.recommended],
    languageOptions: { parserOptions: { tsconfigRootDir: root } },
    plugins: { "import-x": importX },
    settings: {
      // Without import-x/parsers, import-x/no-cycle parses no TypeScript file and reports nothing.
      ...importX.flatConfigs.typescript.settings,
      "import-x/resolver-next": [
        createTypeScriptImportResolver({
          project: Object.values(projects).map((project) => `${root}/${project}`),
          noWarnOnMultipleProjects: true,
        }),
      ],
    },
    rules: {
      // Thresholds come from the distribution measured in readability-baseline.json (issue #196).
      "sonarjs/cognitive-complexity": ["error", 15],
      "max-lines-per-function": ["error", { max: 80 }],
      "max-lines": ["error", { max: 500 }],
      "max-len": ["error", { code: 160, ignoreUrls: true }],
      // includeTypes: a cycle made only of `import type` is a cycle too. The existing edges are frozen in the suppressions.
      "import-x/no-cycle": ["error", { ignoreExternal: true, includeTypes: true }],

      "@typescript-eslint/no-unused-vars": ["error", { ignoreRestSiblings: true }],
      // Same findings as @typescript-eslint/no-unused-vars.
      "sonarjs/no-unused-vars": "off",
      "sonarjs/unused-import": "off",
      // Same findings as the core no-control-regex, which stays on.
      "sonarjs/no-control-regex": "off",
      // No component mutates its props; the rule asks for Readonly<> on all 124 of them.
      "sonarjs/prefer-read-only-props": "off",
    },
  },
  ...Object.entries(projects).map(([dir, project]) => ({
    files: filesOf(dir),
    languageOptions: { parserOptions: { project: `${root}/${project}` } },
  })),
  {
    files: filesOf("src"),
    extends: [reactHooks.configs.flat["recommended-latest"]],
    // The preset sets these to "warn", which a suppressions file does not cover.
    rules: {
      "react-hooks/exhaustive-deps": "error",
      "react-hooks/incompatible-library": "error",
      "react-hooks/unsupported-syntax": "error",
    },
  },
);
