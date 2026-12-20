import { build } from "esbuild";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
/**
 * The app never converts a schema to or from JSON Schema, nor compiles one (`toJSONSchema`, `fromJSONSchema`, `compile`).
 * Each of these Zod modules becomes stubs with its export names, read from the real module, that throw when called.
 * Schemas reach them only from methods called later (`toJSONSchema()`, `~standard.jsonSchema`), so building and
 * parsing a schema never does. `aggregateChecks` serves the `minLength`-style getters of schemas: it keeps its code.
 */
const UNUSED_ZOD = /[\\/]zod[\\/]v4[\\/](core[\\/](compile|to-json-schema|json-schema-processors)|classic[\\/]from-json-schema)\.js$/;
const KEPT_ZOD = new Set(["aggregateChecks"]);
const noZodJsonSchema = {
  name: "no-zod-json-schema",
  setup(build) {
    build.onResolve({ filter: /(compile|to-json-schema|json-schema-processors|from-json-schema)\.js$/ }, async (args) => {
      // The lookup below, and the stub's import of the real module by its absolute path.
      if (args.pluginData === "real") return isAbsolute(args.path) ? { path: args.path } : undefined;
      const { path } = await build.resolve(args.path, { kind: args.kind, importer: args.importer, resolveDir: args.resolveDir, pluginData: "real" });
      return UNUSED_ZOD.test(path) ? { path, namespace: "no-zod-json-schema" } : undefined;
    });
    build.onLoad({ filter: /.*/, namespace: "no-zod-json-schema" }, async ({ path }) => {
      const lines = ['function unused() { throw new Error("zod : JSON Schema et compilation absents de l’app web"); }'];
      for (const name of Object.keys(await import(pathToFileURL(path).href))) {
        if (KEPT_ZOD.has(name)) lines.push(`export { ${name} } from ${JSON.stringify(path)};`);
        // A schema calls `createToJSONSchemaMethod(schema)` when the method is read, and only the returned method throws.
        else if (/^create\w*Method$/.test(name)) lines.push(`export const ${name} = () => unused;`);
        else lines.push(`export { unused as ${name} };`);
      }
      return { contents: lines.join("\n"), loader: "js", pluginData: "real" };
    });
  },
};
const chunks = fromRoot("server/dist/web/chunks");
// Chunk names carry a hash: without this, each build would leave the previous ones behind.
await rm(chunks, { recursive: true, force: true });
await mkdir(fromRoot("server/dist/web/vendor"), { recursive: true });
const [appBuild] = await Promise.all([
  build({
    absWorkingDir,
    entryPoints: ["src/main.tsx"],
    bundle: true,
    format: "esm",
    target: "es2022",
    outdir: "server/dist/web",
    entryNames: "react-app",
    // The pages outside the chat load on their first visit, from `/chunks/`.
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    minify: true,
    sourcemap: true,
    metafile: true,
    // The app and server/ each install markdown-it. One copy, the same version as the server's, is enough.
    alias: { "markdown-it": "./node_modules/markdown-it" },
    // The server serves server/assets at `/assets/`: the fonts named in the CSS stay URLs, not bundled files.
    external: ["/assets/*"],
    plugins: [noZodLocales, noZodJsonSchema],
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
// Preload static startup chunks from HTML so the browser fetches them in parallel with `/react-app.js`.
const outputs = appBuild.metafile.outputs;
const entryKey = Object.keys(outputs).find((key) => key === "server/dist/web/react-app.js" || key.endsWith("/server/dist/web/react-app.js"));
const startupChunks = [];
if (entryKey) {
  const seen = new Set();
  const walk = (key) => {
    if (seen.has(key)) return;
    seen.add(key);
    const meta = outputs[key];
    if (!meta) return;
    for (const imp of meta.imports) {
      if (imp.kind === "import-statement") walk(imp.path);
    }
  };
  walk(entryKey);
  seen.delete(entryKey);
  for (const key of seen) {
    const rel = relative("server/dist/web", key).replaceAll("\\", "/");
    if (rel.startsWith("chunks/") && rel.endsWith(".js")) startupChunks.push(`/${rel}`);
  }
}
const htmlTemplate = await readFile(fromRoot("server/web/react.html"), "utf8");
const preloads = startupChunks.map((href) => `<link rel="modulepreload" href="${href}">`).join("");
const builtHtml = htmlTemplate.replace("</head>", `${preloads}</head>`);
await writeFile(fromRoot("server/dist/web/react.html"), builtHtml, "utf8");
// react-app.css holds the stylesheets of every page, lazy ones included. esbuild also writes copies beside some chunks:
// the page never loads them.
for (const name of await readdir(chunks)) if (/\.css(\.map)?$/.test(name)) await rm(join(chunks, name));
