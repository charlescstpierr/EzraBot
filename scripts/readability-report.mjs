#!/usr/bin/env node
// Measures how readable the code of src/, server/src/ and desktop/src/ is (issue #193, tracking #192).
//
//   node scripts/readability-report.mjs [--runtime] [--json FILE] [--markdown FILE] [--baseline FILE]
//
// The static report (sizes, cognitive complexity, duplication, dead code, import cycles, hot spots) depends
// only on the source files and the git history at HEAD, never on build output such as server/dist: two runs on
// one commit give the same JSON, byte for byte. knip and dependency-cruiser also read untracked source files,
// so measure a clean checkout.
// --runtime also builds and measures server test coverage, the test count, bundle sizes and server startup.
// Startup time is noisy: it is reported as the median, minimum and maximum of several runs, never as one number.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import tsParser from "@typescript-eslint/parser";
import { ESLint } from "eslint";
import sonarjs from "eslint-plugin-sonarjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ROOTS = ["src", "server/src", "desktop/src"];
const SOURCE = /\.tsx?$/;
const TOOLS = ["eslint", "eslint-plugin-sonarjs", "@typescript-eslint/parser", "jscpd", "knip", "dependency-cruiser", "c8"];
const LIMITS = { fileLines: [300, 500, 800], functionLines: [50, 100], cognitive: [10, 15, 25] };
const JSCPD = { minTokens: 50, minLines: 5 };
const STARTUP_RUNS = 7;
const TOP = 15;

const args = parseArgs(process.argv.slice(2));
const rel = (path) => relative(ROOT, path).split("\\").join("/");
const run = (cmd, argv, options = {}) =>
  execFileSync(cmd, argv, { cwd: ROOT, encoding: "utf8", maxBuffer: 256 << 20, stdio: ["ignore", "pipe", "pipe"], ...options });
const bin = (name) => join(ROOT, "node_modules/.bin", name);
const inRoots = (path) => ROOTS.some((root) => path.startsWith(`${root}/`));
const round = (n, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;
const byKey = (key) => (a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);

function parseArgs(argv) {
  const out = { runtime: false, json: "readability-report.json", markdown: "readability-report.md", baseline: "readability-baseline.json" };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--runtime") out.runtime = true;
    else if (["--json", "--markdown", "--baseline"].includes(flag) && argv[i + 1]) out[flag.slice(2)] = argv[++i];
    else throw new Error(`Unknown argument: ${flag}`);
  }
  return out;
}

function sourceFiles() {
  return run("git", ["ls-files", "--", ...ROOTS]).split("\n").filter((path) => SOURCE.test(path)).sort();
}

function toolVersions() {
  return Object.fromEntries(TOOLS.map((name) => [name, JSON.parse(readFileSync(join(ROOT, "node_modules", name, "package.json"), "utf8")).version]));
}

// ---- Sizes and cognitive complexity ------------------------------------------------------------------------

/** The name a reader would search for: `Class.method`, `const name = () =>`, `useEffect callback`, or `<anonymous>`. */
function functionName(node, code) {
  const text = (n) => code.getText(n).replace(/\s+/g, " ").slice(0, 60);
  if (node.id) return node.id.name;
  const parent = node.parent;
  if (parent.type === "VariableDeclarator") return text(parent.id);
  if (parent.type === "MethodDefinition" || parent.type === "PropertyDefinition") {
    const owner = parent.parent.parent;
    return `${owner.id ? owner.id.name : "<class>"}.${text(parent.key)}`;
  }
  if (parent.type === "Property") return text(parent.key);
  if (parent.type === "AssignmentExpression") return text(parent.left);
  if (parent.type === "CallExpression" || parent.type === "NewExpression") return `${text(parent.callee)} callback`;
  return "<anonymous>";
}

/** The key of a method belongs to its function: sonarjs reports a method's complexity on that key. */
function reportRange(node) {
  const parent = node.parent;
  const owned = ["MethodDefinition", "Property", "PropertyDefinition"].includes(parent.type) && parent.value === node;
  return [owned ? parent.range[0] : node.range[0], node.range[1]];
}

/** Collected by an inline ESLint rule that runs in the same pass as sonarjs. */
const parsed = new Map();
const collector = {
  meta: { type: "suggestion", schema: [] },
  create(context) {
    const code = context.sourceCode;
    const functions = [];
    const record = (node) =>
      functions.push({ name: functionName(node, code), line: node.loc.start.line, lines: node.loc.end.line - node.loc.start.line + 1, range: reportRange(node) });
    return {
      FunctionDeclaration: record,
      FunctionExpression: record,
      ArrowFunctionExpression: record,
      "Program:exit"() {
        const codeLines = new Set(code.ast.tokens.flatMap((t) => Array.from({ length: t.loc.end.line - t.loc.start.line + 1 }, (_, i) => t.loc.start.line + i)));
        const lineStarts = [0];
        for (const line of code.lines) lineStarts.push(lineStarts.at(-1) + line.length + 1);
        parsed.set(context.filename, { functions, codeLines: codeLines.size, lineStarts });
      },
    };
  },
};

async function measureFunctions(files) {
  const plugins = { sonarjs, readability: { rules: { collect: collector } } };
  const rules = { "sonarjs/cognitive-complexity": ["error", 0], "readability/collect": "error" };
  const eslint = new ESLint({
    cwd: ROOT,
    overrideConfigFile: true,
    overrideConfig: [
      { files: ["**/*.ts"], languageOptions: { parser: tsParser }, plugins, rules },
      { files: ["**/*.tsx"], languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } }, plugins, rules },
    ],
  });
  const results = await eslint.lintFiles(files);
  const fileRows = [];
  const functionRows = [];
  for (const result of results.sort(byKey((r) => r.filePath))) {
    const path = rel(result.filePath);
    const fatal = result.messages.find((m) => m.fatal);
    if (fatal) throw new Error(`${path}: ${fatal.message}`);
    const { functions, codeLines, lineStarts } = parsed.get(result.filePath);
    const cognitive = new Map();
    for (const message of result.messages) {
      const score = /from (\d+) to the 0 allowed/.exec(message.message);
      if (message.ruleId !== "sonarjs/cognitive-complexity" || !score) continue;
      const at = lineStarts[message.line - 1] + message.column - 1;
      const owner = functions.filter((f) => f.range[0] <= at && at < f.range[1]).sort((a, b) => b.range[0] - a.range[0])[0];
      if (!owner) throw new Error(`${path}:${message.line}: no function owns this complexity report`);
      cognitive.set(owner, (cognitive.get(owner) ?? 0) + Number(score[1]));
    }
    const rows = functions.map((f) => ({ file: path, line: f.line, name: f.name, lines: f.lines, cognitive: cognitive.get(f) ?? 0 }));
    functionRows.push(...rows.sort(byKey((f) => f.line)));
    const text = readFileSync(result.filePath, "utf8");
    fileRows.push({
      path,
      lines: text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0),
      codeLines,
      functions: rows.length,
      cognitive: rows.reduce((sum, f) => sum + f.cognitive, 0),
      maxCognitive: Math.max(0, ...rows.map((f) => f.cognitive)),
      maxFunctionLines: Math.max(0, ...rows.map((f) => f.lines)),
    });
  }
  return { files: fileRows, functions: functionRows };
}

// ---- Duplication, dead code, import cycles -----------------------------------------------------------------

/** Only the tracked files are scanned: an untracked file in a root never counts. */
function measureDuplication(tmp, files) {
  const out = join(tmp, "jscpd");
  run(bin("jscpd"), ["--silent", "--absolute", "--reporters", "json", "--output", out, "--format", "typescript,tsx",
    "--min-tokens", String(JSCPD.minTokens), "--min-lines", String(JSCPD.minLines), ...files]);
  const report = JSON.parse(readFileSync(join(out, "jscpd-report.json"), "utf8"));
  const where = (f) => `${rel(f.name)}:${f.start}-${f.end}`;
  const clones = report.duplicates
    .map((d) => [where(d.firstFile), where(d.secondFile)].sort())
    .map(([a, b], i) => ({ a, b, lines: report.duplicates[i].lines, tokens: report.duplicates[i].tokens }))
    .sort(byKey((c) => `${c.a} ${c.b}`));
  const total = report.statistics.total;
  return { settings: JSCPD, clones: clones.length, duplicatedLines: total.duplicatedLines, percentage: round(total.percentage), list: clones };
}

/**
 * Entry points of every consumer of the three roots, so code used only by tests or tools is not counted as dead.
 * server/mobile is a workspace only to see its use of the contract files it copies (see mobileCopies).
 */
const KNIP_CONFIG = {
  workspaces: {
    ".": { entry: ["src/main.tsx", "src/theme/boot.ts", "tests/**/*.ts"], project: ["src/**/*.{ts,tsx}"] },
    server: { entry: ["src/main.ts", "test/**/*.ts", "web/*.ts", "tools/*.mjs"], project: ["src/**/*.ts"] },
    "server/mobile": { entry: ["index.ts", "App.tsx", "tests/**/*.ts"], project: ["src/**/*.{ts,tsx}"], expo: false, metro: false },
    desktop: { entry: ["src/main.ts", "src/preload.ts", "src/server-guard.ts", "test/**/*.ts"], project: ["src/**/*.ts"] },
  },
};

/**
 * server/tools imports the server's tsc output: `import { x } from "../dist/src/engine.js"`. knip maps a dist file back
 * to its source only when the file exists, so these exports would be dead on a clean clone and alive after a build.
 * A knip `paths` entry per import prefix sends `<prefix>dist/src/x.js` to server/src/x.ts whether server/dist exists or not.
 */
function serverDistPaths() {
  const paths = {};
  for (const file of run("git", ["ls-files", "server/tools"]).split("\n").filter((path) => /\.m?js$/.test(path))) {
    for (const [, prefix] of readFileSync(join(ROOT, file), "utf8").matchAll(/\bfrom\s+["']((?:\.\.\/)+)dist\/src\//g)) {
      if (resolve(ROOT, file, "..", prefix, "dist/src") !== join(ROOT, "server/dist/src")) throw new Error(`${file}: ${prefix}dist/src is not server/dist/src`);
      paths[`${prefix}dist/src/*`] = ["src/*"];
    }
  }
  return paths;
}

const KNIP_KINDS = ["files", "exports", "nsExports", "types", "nsTypes", "enumMembers", "duplicates"];

/**
 * Imports knip cannot follow: a computed path to a source file, or to its tsc output in dist/.
 * `via` must appear in the consumer, and `names` captures the export names the consumer reads.
 */
const DYNAMIC_IMPORTS = [
  { target: "src/protocol-lite.ts", consumer: "server/test/protocol-lite.test.ts", via: "src/protocol-lite.ts", names: /\blite\.(\w+)/g },
  {
    target: "server/src/agent-engine.ts",
    consumer: "server/tools/verify-coordination-real.mjs",
    via: "dist/src/agent-engine.js",
    names: /\{([^}]+)\} = await import\(join\(build, 'dist\/src\/agent-engine\.js'\)\)/g,
  },
];

/** server/mobile/scripts/sync-contract.mjs copies these server/src files byte for byte into server/mobile/src/generated/. */
function mobileCopies() {
  const script = readFileSync(join(ROOT, "server/mobile/scripts/sync-contract.mjs"), "utf8");
  const list = /const files = \[([^\]]+)\]/.exec(script);
  if (!list) throw new Error("server/mobile/scripts/sync-contract.mjs: the list of copied files is not found");
  const copies = new Map();
  for (const name of [...list[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])) {
    const [source, copy] = [`server/src/${name}`, `server/mobile/src/generated/${name}`];
    if (!readFileSync(join(ROOT, source)).equals(readFileSync(join(ROOT, copy)))) throw new Error(`${copy} differs from ${source}`);
    copies.set(source, copy);
  }
  return copies;
}

/** target file -> export name -> the consumer that reads it. */
function dynamicImportNames() {
  const byTarget = new Map();
  for (const { target, consumer, via, names } of DYNAMIC_IMPORTS) {
    const code = readFileSync(join(ROOT, consumer), "utf8");
    const found = [...code.matchAll(names)].flatMap((m) => m[1].split(/[\s,]+/)).filter(Boolean);
    if (!code.includes(via) || found.length === 0) throw new Error(`${consumer}: the dynamic import of ${target} is not found`);
    const used = byTarget.get(target) ?? new Map();
    for (const name of found) used.set(name, consumer);
    byTarget.set(target, used);
  }
  return byTarget;
}

/**
 * Exports knip calls unused, minus two kinds it cannot see: use by the mobile copy of a contract file, and use through
 * a dynamic import. Those are listed apart, never dropped. Findings inside server/mobile itself are out of scope.
 */
function measureDeadCode(tmp) {
  const config = join(tmp, "knip.json");
  const { server, ...workspaces } = KNIP_CONFIG.workspaces;
  writeFileSync(config, JSON.stringify({ workspaces: { ...workspaces, server: { ...server, paths: serverDistPaths() } } }));
  let stdout;
  try {
    stdout = run(bin("knip"), ["--config", config, "--reporter", "json", "--no-progress", "--include", KNIP_KINDS.join(",")]);
  } catch (error) {
    // knip exits 1 when it finds something: its report is still on stdout.
    if (error.status !== 1 || !error.stdout) throw error;
    stdout = error.stdout;
  }
  const findings = JSON.parse(stdout).issues.flatMap((issue) =>
    KNIP_KINDS.flatMap((kind) =>
      issue[kind].map((item) => {
        const name = Array.isArray(item) ? item.map((i) => i.name).join(" = ") : item.name;
        return { kind, file: issue.file, name, at: kind === "files" ? "" : `:${item.line ?? (item[0]?.line ?? 0)} ${name}` };
      })));
  const copies = mobileCopies();
  const deadInCopy = new Set(findings.map((f) => `${f.kind} ${f.file}${f.at}`));
  const dynamic = dynamicImportNames();
  const items = Object.fromEntries(KNIP_KINDS.map((kind) => [kind, []]));
  const usedOutsideImportGraph = { mobileCopy: [], dynamicImport: [] };
  for (const { kind, file, name, at } of findings) {
    if (!inRoots(file)) continue;
    const copy = copies.get(file);
    const consumer = dynamic.get(file)?.get(name);
    if (copy && !deadInCopy.has(`${kind} ${copy}${at}`)) usedOutsideImportGraph.mobileCopy.push(`${file}${at} (used by server/mobile through ${copy})`);
    else if (consumer) usedOutsideImportGraph.dynamicImport.push(`${file}${at} (read by ${consumer})`);
    else items[kind].push(`${file}${at}`);
  }
  for (const list of [...Object.values(items), ...Object.values(usedOutsideImportGraph)]) list.sort();
  const count = (lists) => Object.fromEntries(Object.entries(lists).map(([key, list]) => [key, list.length]));
  return { counts: count(items), list: items, usedOutsideImportGraph: { counts: count(usedOutsideImportGraph), list: usedOutsideImportGraph } };
}

const CRUISES = [
  { root: "src", tsConfig: "tsconfig.json" },
  { root: "server/src", tsConfig: "server/tsconfig.json" },
  { root: "desktop/src", tsConfig: "desktop/tsconfig.json" },
];

/** Strongly connected components of the import graph (Tarjan). Each component of two or more files is a cycle. */
function cyclesOf(edges) {
  const graph = new Map();
  for (const [from, to] of edges) {
    if (!graph.has(from)) graph.set(from, []);
    if (!graph.has(to)) graph.set(to, []);
    graph.get(from).push(to);
  }
  const index = new Map(), low = new Map(), stack = [], onStack = new Set(), components = [];
  const visit = (node) => {
    index.set(node, index.size);
    low.set(node, index.get(node));
    stack.push(node);
    onStack.add(node);
    for (const next of graph.get(node)) {
      if (!index.has(next)) {
        visit(next);
        low.set(node, Math.min(low.get(node), low.get(next)));
      } else if (onStack.has(next)) low.set(node, Math.min(low.get(node), index.get(next)));
    }
    if (low.get(node) !== index.get(node)) return;
    const component = [];
    let member;
    do {
      member = stack.pop();
      onStack.delete(member);
      component.push(member);
    } while (member !== node);
    if (component.length > 1 || graph.get(node).includes(node)) components.push(component.sort());
  };
  for (const node of [...graph.keys()].sort()) if (!index.has(node)) visit(node);
  return components.sort(byKey((c) => c[0]));
}

/**
 * Import edges [from, to] between source files. With `types`, dependency-cruiser reads the TypeScript source and
 * also sees `import type` and `typeof import("…")`. Without it, it reads the JavaScript that TypeScript emits, so
 * only imports that run are left. A file that has both `typeof import("x")` and `import("x")` keeps its runtime edge.
 */
function importEdges({ types }) {
  const inScope = (path) => inRoots(path) && SOURCE.test(path);
  const edges = new Set();
  for (const { root, tsConfig } of CRUISES) {
    const report = JSON.parse(run(bin("depcruise"), ["--no-config", ...(types ? ["--ts-pre-compilation-deps"] : []), "--output-type", "json",
      "--ts-config", tsConfig, "--do-not-follow", "node_modules", "--exclude", "node_modules", root]));
    for (const module of report.modules) {
      if (!inScope(module.source)) continue;
      for (const dep of module.dependencies) if (inScope(dep.resolved)) edges.add(`${module.source}\0${dep.resolved}`);
    }
  }
  return [...edges].sort().map((key) => key.split("\0"));
}

function measureCycles() {
  const all = importEdges({ types: true });
  const runtime = importEdges({ types: false });
  const withTypes = cyclesOf(all);
  const atRuntime = cyclesOf(runtime);
  return {
    modules: new Set(all.flat()).size,
    imports: all.length,
    runtimeImports: runtime.length,
    runtime: atRuntime.length,
    withTypeImports: withTypes.length,
    list: { runtime: atRuntime, withTypeImports: withTypes },
  };
}

// ---- Hot spots ---------------------------------------------------------------------------------------------

const FIX = /^fix(\([^)]*\))?!?:/;

function measureHotspots(fileRows) {
  const log = run("git", ["log", "--no-merges", "--no-renames", "--numstat", "--format=%x00%s", "HEAD", "--", ...ROOTS]);
  const current = new Map(fileRows.map((f) => [f.path, f]));
  const churn = new Map(), fixes = new Map();
  for (const commit of log.split("\0").slice(1)) {
    const [subject, ...stats] = commit.split("\n");
    for (const line of stats) {
      const [added, deleted, path] = line.split("\t");
      if (!path || !current.has(path)) continue;
      churn.set(path, (churn.get(path) ?? 0) + (Number(added) || 0) + (Number(deleted) || 0));
      if (FIX.test(subject)) fixes.set(path, (fixes.get(path) ?? 0) + 1);
    }
  }
  for (const file of fileRows) {
    file.churn = churn.get(file.path) ?? 0;
    file.fixCommits = fixes.get(file.path) ?? 0;
    file.hotspot = file.churn * file.cognitive;
  }
  const top = (score) => fileRows.filter((f) => score(f) > 0).sort((a, b) => score(b) - score(a) || byKey((f) => f.path)(a, b)).slice(0, TOP);
  return {
    method: "churn = lines added + deleted per file in `git log --no-merges --no-renames --numstat HEAD`; score = churn × the file's total sonarjs cognitive complexity; fix commits = subjects matching ^fix(scope)?:",
    commits: log.split("\0").length - 1,
    fixCommits: log.split("\0").slice(1).filter((c) => FIX.test(c)).length,
    byScore: top((f) => f.hotspot).map(({ path, churn: c, cognitive, hotspot }) => ({ path, churn: c, cognitive, score: hotspot })),
    byFixCommits: top((f) => f.fixCommits).map(({ path, fixCommits, cognitive }) => ({ path, fixCommits, cognitive })),
  };
}

// ---- Runtime: coverage, tests, bundles, startup ------------------------------------------------------------

function filesUnder(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

/** Bytes of these files, raw and gzip. Hashed chunk names lose their hash so two builds compare. */
function bundleSize(dir, paths) {
  const files = {};
  for (const path of paths) {
    const name = relative(dir, path).split("\\").join("/").replace(/-[A-Z0-9]{8}(\.\w+)$/, "-[hash]$1");
    const bytes = readFileSync(path);
    const row = (files[name] ??= { count: 0, bytes: 0, gzip: 0 });
    row.count += 1;
    row.bytes += bytes.length;
    row.gzip += gzipSync(bytes, { level: 9 }).length;
  }
  const rows = Object.values(files);
  return { bytes: rows.reduce((s, r) => s + r.bytes, 0), gzip: rows.reduce((s, r) => s + r.gzip, 0), files };
}

/**
 * server/dist/web holds three things that change for different reasons, so each is measured alone: the React app
 * (scripts/build.mjs), the older server/web scripts (the esbuild step of the server build) and the vendor copies that
 * scripts/build.mjs copies whole. The server tsc step also emits there the server/web modules that server/test
 * imports: they never ship, so they are listed apart. A file no part claims stops the report.
 */
function webBundles() {
  const dir = join(ROOT, "server/dist/web");
  const build = JSON.parse(readFileSync(join(ROOT, "server/package.json"), "utf8")).scripts.build;
  const entries = /esbuild ((?:web\/[\w-]+\.ts )+)/.exec(build);
  if (!entries) throw new Error("server/package.json: the esbuild entries of the build script are not found");
  const legacyEntries = new Set(entries[1].trim().split(/\s+/).map((path) => `${basename(path, ".ts")}.js`));
  const partOf = (name) => {
    if (name.startsWith("vendor/")) return "vendor";
    if (/^(react-app\.|chunks\/)/.test(name) || name === "theme-init.js" || name === "react.html") return "react";
    if (legacyEntries.has(name)) return "legacy";
    if (/^[\w-]+\.js$/.test(name) && existsSync(join(ROOT, "server/web", name.replace(/\.js$/, ".ts")))) return "testArtifacts";
    throw new Error(`server/dist/web/${name}: no bundle part claims this file`);
  };
  const paths = { react: [], legacy: [], vendor: [], testArtifacts: [] };
  for (const path of filesUnder(dir).filter((p) => !p.endsWith(".map"))) paths[partOf(relative(dir, path).split("\\").join("/"))].push(path);
  const size = Object.fromEntries(Object.entries(paths).map(([part, list]) => [part, bundleSize(dir, list)]));
  return {
    scope: "server/dist/web after removing it and running `npm run build --prefix server`, *.map excluded",
    react: { scope: "react-app.*, chunks/*, theme-init.js, react.html (scripts/build.mjs)", ...size.react },
    legacy: { scope: `${[...legacyEntries].sort().join(", ")} (esbuild entries of server/web in the server build)`, ...size.legacy },
    vendor: { scope: "vendor/* (copied whole by scripts/build.mjs, never bundled)", ...size.vendor },
    total: { bytes: size.react.bytes + size.legacy.bytes + size.vendor.bytes, gzip: size.react.gzip + size.legacy.gzip + size.vendor.gzip },
    excluded: { testArtifacts: { scope: "server/web modules emitted by the server tsc step because server/test imports them", ...size.testArtifacts } },
  };
}

function measureCoverage(tmp) {
  const reportDir = join(tmp, "coverage");
  const tap = join(tmp, "tests.tap");
  const result = (() => {
    try {
      run(bin("c8"), ["--reporter=json-summary", `--report-dir=${reportDir}`, `--temp-directory=${join(tmp, "c8")}`, "--all", "--include=dist/src/**",
        process.execPath, "--test", "--test-concurrency=1", "--test-global-setup=dist/test/global-setup.js",
        "--test-reporter=tap", `--test-reporter-destination=${tap}`, "dist/test/*.test.js"], { cwd: join(ROOT, "server") });
      return "pass";
    } catch {
      return "fail";
    }
  })();
  const summary = readFileSync(tap, "utf8");
  const count = (key) => Number(new RegExp(`^# ${key} (\\d+)$`, "m").exec(summary)?.[1] ?? NaN);
  const { total, ...byFile } = JSON.parse(readFileSync(join(reportDir, "coverage-summary.json"), "utf8"));
  const pct = (row) => ({ covered: row.covered, total: row.total, pct: round(row.pct) });
  // Keyed by the source file, so a later step can compare the modules it touches with this baseline.
  const files = Object.entries(byFile)
    .map(([path, row]) => [rel(path).replace(/^server\/dist\/src\/(.*)\.js$/, "server/src/$1.ts"), { lines: pct(row.lines), branches: pct(row.branches) }])
    .sort(byKey(([path]) => path));
  return {
    tests: { result, tests: count("tests"), suites: count("suites"), pass: count("pass"), fail: count("fail"), skipped: count("skipped"), todo: count("todo"), cancelled: count("cancelled") },
    coverage: {
      scope: "server/dist/src/**/*.js (tsc output; server/tsconfig.json emits no source maps), all files included",
      command: "c8 --all node --test --test-concurrency=1 --test-global-setup=dist/test/global-setup.js dist/test/*.test.js (in server/)",
      lines: pct(total.lines), statements: pct(total.statements), functions: pct(total.functions), branches: pct(total.branches),
      files: Object.fromEntries(files),
    },
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

/** Milliseconds from spawn to the server's `{"event":"ready"}` log line, with an empty data directory and no engine. */
async function startOnce(tmp, i) {
  const home = join(tmp, `startup-${i}`);
  const env = { PATH: process.env.PATH, HOME: home, MINO_PORT: String(await freePort()), MINO_DATA_DIR: join(home, "data"), MINO_CODEX_BIN: "/bin/false", MINO_DEVICE_URL: "" };
  const started = process.hrtime.bigint();
  const child = spawn(process.execPath, [join(ROOT, "server/dist/src/main.js")], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server not ready after 30 s:\n${output}`)), 30_000);
      child.on("exit", (code) => reject(new Error(`server exited with ${code}:\n${output}`)));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (!/"event":"ready"/.test(output)) return;
        clearTimeout(timer);
        resolve(Number(process.hrtime.bigint() - started) / 1e6);
      });
    });
  } finally {
    child.removeAllListeners("exit");
    child.kill("SIGTERM");
    await new Promise((resolve) => (child.exitCode !== null ? resolve() : child.once("exit", resolve)));
  }
}

async function measureStartup(tmp) {
  await startOnce(tmp, "warmup");
  const samples = [];
  for (let i = 0; i < STARTUP_RUNS; i++) samples.push(round(await startOnce(tmp, i), 0));
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    probe: `node server/dist/src/main.js, empty MINO_DATA_DIR, MINO_CODEX_BIN=/bin/false; time from spawn to the {"event":"ready"} log line; 1 warm-up run then ${STARTUP_RUNS} measured runs, one after another`,
    unit: "ms",
    median: sorted[Math.floor(sorted.length / 2)],
    min: sorted[0],
    max: sorted.at(-1),
    samples,
  };
}

async function measureRuntime(tmp) {
  // A clean output: files left by an earlier build would count as shipped.
  rmSync(join(ROOT, "server/dist/web"), { recursive: true, force: true });
  run("npm", ["run", "build", "--prefix", "server"], { stdio: ["ignore", "pipe", "inherit"] });
  run("npm", ["run", "build", "--prefix", "desktop"], { stdio: ["ignore", "pipe", "inherit"] });
  return {
    environment: { node: process.version, platform: `${process.platform}-${process.arch}` },
    bundles: {
      web: webBundles(),
      desktop: {
        scope: "desktop/dist/src after `npm run build --prefix desktop` (tsc, no bundler), *.map excluded",
        ...bundleSize(join(ROOT, "desktop/dist/src"), filesUnder(join(ROOT, "desktop/dist/src")).filter((p) => !p.endsWith(".map"))),
      },
    },
    ...measureCoverage(tmp),
    startup: await measureStartup(tmp),
  };
}

// ---- Report ------------------------------------------------------------------------------------------------

function summarize({ files, functions }, duplication, deadCode, cycles) {
  const over = (rows, key, limits) => Object.fromEntries(limits.map((n) => [`>${n}`, rows.filter((r) => r[key] > n).length]));
  return {
    files: files.length,
    lines: files.reduce((s, f) => s + f.lines, 0),
    codeLines: files.reduce((s, f) => s + f.codeLines, 0),
    functions: functions.length,
    filesByLines: over(files, "lines", LIMITS.fileLines),
    functionsByLines: over(functions, "lines", LIMITS.functionLines),
    cognitive: { total: functions.reduce((s, f) => s + f.cognitive, 0), max: Math.max(0, ...functions.map((f) => f.cognitive)), functionsOver: over(functions, "cognitive", LIMITS.cognitive) },
    duplication: { clones: duplication.clones, duplicatedLines: duplication.duplicatedLines, percentage: duplication.percentage },
    deadCode: { ...deadCode.counts, usedOutsideImportGraph: deadCode.usedOutsideImportGraph.counts },
    cycles: { runtime: cycles.runtime, withTypeImports: cycles.withTypeImports },
  };
}

function flatten(object, prefix = "") {
  return Object.entries(object).flatMap(([key, value]) =>
    value && typeof value === "object" && !Array.isArray(value) ? flatten(value, `${prefix}${key}.`) : [[`${prefix}${key}`, value]]);
}

function headline(report) {
  const rows = { ...report.summary };
  const r = report.runtime;
  if (r) {
    rows.runtime = {
      testsResult: r.tests.result, tests: r.tests.tests, testsFailed: r.tests.fail, testsSkipped: r.tests.skipped,
      coverageLinesPct: r.coverage.lines.pct, coverageBranchesPct: r.coverage.branches.pct, coverageFunctionsPct: r.coverage.functions.pct,
      webReactBytes: r.bundles.web.react.bytes, webReactGzip: r.bundles.web.react.gzip,
      webLegacyBytes: r.bundles.web.legacy.bytes, webLegacyGzip: r.bundles.web.legacy.gzip,
      webVendorBytes: r.bundles.web.vendor.bytes, webVendorGzip: r.bundles.web.vendor.gzip,
      desktopBundleBytes: r.bundles.desktop.bytes,
      startupMedianMs: r.startup.median,
    };
  }
  return Object.fromEntries(flatten(rows));
}

function markdown(report, baseline) {
  const now = headline(report);
  // A baseline of another schema has other keys and shapes: no delta is computed against it.
  const comparable = baseline?.schema === report.schema;
  const before = comparable ? headline(baseline) : {};
  const delta = (key) => {
    if (!(key in before) || typeof now[key] !== "number") return "";
    const d = round(now[key] - before[key]);
    return d === 0 ? "=" : d > 0 ? `+${d}` : String(d);
  };
  const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => " --- ").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
  const out = ["# Rapport de lisibilité", "", `Racines : ${ROOTS.map((r) => `\`${r}/\``).join(", ")}. Aucun seuil n'est appliqué (étape 0 du ticket #192).`, ""];
  if (baseline && !comparable) out.push(`Référence au schéma ${baseline.schema}, rapport au schéma ${report.schema} : aucun écart calculé.`, "");
  out.push(table(["Mesure", "Valeur", comparable ? "Écart / référence" : "—"], Object.keys(now).map((k) => [k, String(now[k]), delta(k)])), "");
  out.push(`## Fichiers les plus longs`, "", table(["Fichier", "Lignes", "Fonctions", "Complexité"],
    [...report.files].sort((a, b) => b.lines - a.lines || byKey((f) => f.path)(a, b)).slice(0, TOP).map((f) => [`\`${f.path}\``, f.lines, f.functions, f.cognitive])), "");
  out.push(`## Fonctions les plus complexes (cognitive, sonarjs)`, "", table(["Fonction", "Emplacement", "Complexité", "Lignes"],
    [...report.largeFunctions].sort((a, b) => b.cognitive - a.cognitive || byKey((f) => `${f.file}:${f.line}`)(a, b)).slice(0, TOP).map((f) => [`\`${f.name}\``, `\`${f.file}:${f.line}\``, f.cognitive, f.lines])), "");
  out.push(`## Points chauds (churn × complexité)`, "", table(["Fichier", "Churn", "Complexité", "Score"],
    report.hotspots.byScore.map((h) => [`\`${h.path}\``, h.churn, h.cognitive, h.score])), "");
  out.push(`Fichiers touchés par des commits \`fix\` : ${report.hotspots.byFixCommits.map((h) => `\`${h.path}\` (${h.fixCommits})`).join(", ") || "aucun"}.`, "");
  const outside = report.deadCode.usedOutsideImportGraph.counts;
  out.push(`## Code mort`, "", `Exports et types que knip croit inutilisés mais qui ont un vrai consommateur hors de son graphe : ${outside.mobileCopy} par la copie mobile des contrats, ${outside.dynamicImport} par un import dynamique. Ils ne comptent pas comme morts ; la liste est dans \`deadCode.usedOutsideImportGraph\`.`, "");
  out.push(`## Cycles d'imports`, "", `${report.cycles.runtime} à l'exécution, ${report.cycles.withTypeImports} en comptant les imports de type.`, "");
  for (const cycle of report.cycles.list.withTypeImports) out.push(`- ${cycle.map((f) => `\`${f}\``).join(" ↔ ")}`);
  if (report.runtime) {
    const s = report.runtime.startup;
    out.push("", `## Démarrage du serveur`, "", `Médiane ${s.median} ms, min ${s.min} ms, max ${s.max} ms sur ${s.samples.length} essais (${s.samples.join(", ")}).`, "", `Sonde : ${s.probe}.`);
  } else out.push("", "Mesures d'exécution (couverture, tests, bundles, démarrage) absentes : relancer avec `--runtime`.");
  return out.join("\n") + "\n";
}

const tmp = mkdtempSync(join(tmpdir(), "readability-"));
try {
  const files = sourceFiles();
  const measured = await measureFunctions(files);
  const duplication = measureDuplication(tmp, files);
  const deadCode = measureDeadCode(tmp);
  const cycles = measureCycles();
  const hotspots = measureHotspots(measured.files);
  const report = {
    schema: 2,
    roots: ROOTS,
    tools: toolVersions(),
    limits: LIMITS,
    summary: summarize(measured, duplication, deadCode, cycles),
    ...(args.runtime ? { runtime: await measureRuntime(tmp) } : {}),
    hotspots,
    cycles,
    duplication,
    deadCode,
    files: measured.files,
    // Every function counts in the summary. Only those over the lowest limits are listed, to keep the baseline reviewable.
    largeFunctions: measured.functions.filter((f) => f.lines > LIMITS.functionLines[0] || f.cognitive > LIMITS.cognitive[0]),
  };
  const baselinePath = resolve(args.baseline);
  const baseline = baselinePath !== resolve(args.json) && statSync(baselinePath, { throwIfNoEntry: false }) ? JSON.parse(readFileSync(baselinePath, "utf8")) : null;
  writeFileSync(resolve(args.json), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(resolve(args.markdown), markdown(report, baseline));
  process.stdout.write(`${args.json} and ${args.markdown} written (${files.length} files, ${measured.functions.length} functions)\n`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
