// ESLint for src/, server/src/ and desktop/src/ (issue #196, tracking #192).
// Existing violations are frozen in eslint-suppressions.json, which may only shrink: see README, « Lisibilité ».
// Suppressions only cover rules at "error", so every rule here is "error" or "off".
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript";
import { importX } from "eslint-plugin-import-x";
import reactHooks from "eslint-plugin-react-hooks";
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";

const root = import.meta.dirname;

export default defineConfig(
  {
    files: ["src/**/*.{ts,tsx}", "server/src/**/*.ts", "desktop/src/**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked, sonarjs.configs.recommended],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: root } },
    plugins: { "import-x": importX },
    settings: {
      // Without import-x/parsers, import-x/no-cycle parses no TypeScript file and reports nothing.
      ...importX.flatConfigs.typescript.settings,
      "import-x/resolver-next": [
        createTypeScriptImportResolver({
          project: ["tsconfig.json", "server/tsconfig.json", "desktop/tsconfig.json"].map((p) => `${root}/${p}`),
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
      "import-x/no-cycle": ["error", { ignoreExternal: true }],

      "@typescript-eslint/no-unused-vars": ["error", { ignoreRestSiblings: true }],
      // Same findings as @typescript-eslint/no-unused-vars.
      "sonarjs/no-unused-vars": "off",
      "sonarjs/unused-import": "off",
      // Every hit is a deliberate filter of control characters in untrusted text.
      "no-control-regex": "off",
      "sonarjs/no-control-regex": "off",
      // No component mutates its props; the rule asks for Readonly<> on all 124 of them.
      "sonarjs/prefer-read-only-props": "off",
      // The flagged "methods" are closures that never read `this`.
      "@typescript-eslint/unbound-method": "off",
      // The only hits are the private-address blocklist of the browser sandbox.
      "sonarjs/no-hardcoded-ip": "off",
    },
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    extends: [reactHooks.configs.flat["recommended-latest"]],
    // The preset sets these to "warn", which a suppressions file does not cover.
    rules: {
      "react-hooks/exhaustive-deps": "error",
      "react-hooks/incompatible-library": "error",
      "react-hooks/unsupported-syntax": "error",
    },
  },
);
