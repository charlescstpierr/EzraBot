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
