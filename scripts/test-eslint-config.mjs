// Checks eslint.config.mjs against bypasses of the typed rules (issue #196).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");

test("a tsconfig.json nested under src/ does not change how ESLint types a file → 1", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "eslint-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ["eslint.config.mjs", "tsconfig.json", "server/tsconfig.json", "desktop/tsconfig.json"]) {
    cpSync(join(root, file), join(dir, file));
  }
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  mkdirSync(join(dir, "src/sub"), { recursive: true });
  // Without the typed rules, this file has no error.
  writeFileSync(join(dir, "src/sub/unsafe.ts"), "export const value: string = JSON.parse('\"hi\"');\n");
  // A project without the standard library: JSON.parse returns a string, so no-unsafe-assignment would see nothing.
  writeFileSync(join(dir, "src/sub/lib.d.ts"), "declare const JSON: { parse(text: string): string };\n");
  const options = { noEmit: true, noLib: true, types: [] };
  writeFileSync(join(dir, "src/sub/tsconfig.json"), JSON.stringify({ compilerOptions: options, files: ["unsafe.ts", "lib.d.ts"] }));
  const eslint = join(root, "node_modules/eslint/bin/eslint.js");
  const run = spawnSync(process.execPath, [eslint, "--config", "eslint.config.mjs", "--max-warnings", "0", "src/sub/unsafe.ts"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /@typescript-eslint\/no-unsafe-assignment/);
});
