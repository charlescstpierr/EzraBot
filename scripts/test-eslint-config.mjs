// Checks that eslint.config.mjs types each file like tsc does in CI, so a typed rule cannot be silenced (issue #196).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const eslint = join(root, "node_modules/eslint/bin/eslint.js");

/** Runs ESLint on `target` in a throwaway copy of the config and the three tsconfig.json, plus `files`. */
function lint(t, files, target) {
  const dir = mkdtempSync(join(tmpdir(), "eslint-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ["eslint.config.mjs", "tsconfig.json", "server/tsconfig.json", "desktop/tsconfig.json"]) {
    cpSync(join(root, file), join(dir, file));
  }
  for (const modules of ["node_modules", "server/node_modules", "desktop/node_modules"]) symlinkSync(join(root, modules), join(dir, modules));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const args = [eslint, "--config", "eslint.config.mjs", "--max-warnings", "0", target];
  return spawnSync(process.execPath, args, { cwd: dir, encoding: "utf8", timeout: 60_000 });
}

const UNSAFE = "export const value: string = JSON.parse('\"hi\"');\n";

test("a tsconfig.json nested under src/ does not change how ESLint types a file → 1", (t) => {
  const run = lint(
    t,
    {
      "src/sub/unsafe.ts": UNSAFE,
      // A project without the standard library: JSON.parse returns a string, so no-unsafe-assignment would see nothing.
      "src/sub/lib.d.ts": "declare const JSON: { parse(text: string): string };\n",
      "src/sub/tsconfig.json": JSON.stringify({ compilerOptions: { noEmit: true, noLib: true, types: [] }, files: ["unsafe.ts", "lib.d.ts"] }),
    },
    "src/sub/unsafe.ts",
  );
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /@typescript-eslint\/no-unsafe-assignment/);
});

test("a server file imported from src/ is typed with server/tsconfig.json, not with a src/ global → 1", (t) => {
  const run = lint(
    t,
    {
      "server/src/shared.ts": UNSAFE,
      // Only the src/ project sees this overload: there, JSON.parse returns a string.
      "src/global.d.ts": "interface JSON { parse(text: '\"hi\"'): string }\n",
      "src/import.ts": 'export { value } from "../server/src/shared.js";\n',
    },
    "server/src/shared.ts",
  );
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /@typescript-eslint\/no-unsafe-assignment/);
});

test("a server file imported from src/ keeps the server types: Response.json() is unknown there → 0", (t) => {
  const run = lint(
    t,
    {
      "server/src/read.ts": "export async function read(response: Response) {\n  const data = await response.json();\n  return data;\n}\n",
      "src/import.ts": 'export { read } from "../server/src/read.js";\n',
    },
    "server/src/read.ts",
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("a desktop/src file is typed with desktop/tsconfig.json: the DOM types are there → 0", (t) => {
  const run = lint(t, { "desktop/src/title.ts": "export const title: string = document.title;\n" }, "desktop/src/title.ts");
  assert.equal(run.status, 0, run.stdout + run.stderr);
});
