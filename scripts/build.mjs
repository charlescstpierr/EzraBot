import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const absWorkingDir = fileURLToPath(new URL("..", import.meta.url));
const fromRoot = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
/** Standalone browser builds that the inline visuals route inlines into its sandboxed frame. Never bundled into the app. */
const VENDOR = {
  "mermaid.min.js": "node_modules/mermaid/dist/mermaid.min.js",
  "chart.umd.min.js": "node_modules/chart.js/dist/chart.umd.min.js",
};
/**
 * `import { z } from "zod"` re-exports every locale (`z.locales`), and the app never reads one.
 * Zod's schemas import `locales/en.js` themselves, so English messages stay.
 */
const noZodLocales = {
  name: "no-zod-locales",
  setup(build) {
    build.onResolve({ filter: /^\.\.\/locales\/index\.js$/ }, ({ importer }) =>
      /[\\/]zod[\\/]v4[\\/](classic|core)[\\/]/.test(importer) ? { path: "zod-locales", namespace: "no-zod-locales" } : undefined,
    );
    build.onLoad({ filter: /.*/, namespace: "no-zod-locales" }, () => ({ contents: "export {};", loader: "js" }));
  },
};
await mkdir(fromRoot("server/dist/web/vendor"), { recursive: true });
await Promise.all([
  build({
    absWorkingDir,
    entryPoints: ["src/main.tsx"],
    bundle: true,
    format: "esm",
    target: "es2022",
    outdir: "server/dist/web",
    entryNames: "react-app",
    minify: true,
    sourcemap: true,
    // The app and server/ each install markdown-it. One copy, the same version as the server's, is enough.
    alias: { "markdown-it": "./node_modules/markdown-it" },
    plugins: [noZodLocales],
  }),
  build({
    absWorkingDir,
    entryPoints: ["src/theme/boot.ts"],
    bundle: true,
    format: "iife",
    target: "es2022",
    outdir: "server/dist/web",
    entryNames: "theme-init",
    minify: true,
  }),
  ...Object.entries(VENDOR).map(([name, source]) => copyFile(fromRoot(source), fromRoot(`server/dist/web/vendor/${name}`))),
]);
