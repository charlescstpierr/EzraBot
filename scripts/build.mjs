import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const absWorkingDir = fileURLToPath(new URL("..", import.meta.url));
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
]);
