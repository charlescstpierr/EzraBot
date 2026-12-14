// Runs scripts/check-suppressions.mjs in throwaway git repositories (issue #196).
// Each test commits a base, changes the working tree, then checks the exit code.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const script = join(import.meta.dirname, "check-suppressions.mjs");
const FILE = "eslint-suppressions.json";
const SOURCE = "export const value = 1;\nexport function twice(n: number) {\n  return n * 2;\n}\n";

const suppressions = (entries) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(entries).map(([path, rules]) => [
        path,
        Object.fromEntries(Object.entries(rules).map(([rule, count]) => [rule, { count }])),
      ]),
    ),
    null,
    2,
  );

const BASE = { "src/a.ts": { "max-len": 2, complexity: 1 }, "server/src/c.ts": { "max-lines": 1 } };

function write(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** A repository whose first commit, tagged `base`, holds `files` (default: sources plus BASE suppressions). */
function repo(t, files = { [FILE]: suppressions(BASE) }) {
  const dir = mkdtempSync(join(tmpdir(), "check-suppressions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  cpSync(script, join(dir, "scripts/check-suppressions.mjs"));
  write(dir, { "src/a.ts": SOURCE, "src/b.ts": SOURCE.replace("1", "2"), "server/src/c.ts": SOURCE.replace("1", "3"), ...files });
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("tag", "base");
  return { dir, git, write: (more) => write(dir, more) };
}

function check({ dir }, base = "base") {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" };
  delete env.SUPPRESSIONS_BASE;
  if (base) env.SUPPRESSIONS_BASE = base;
  const run = spawnSync(process.execPath, [join(dir, "scripts/check-suppressions.mjs")], { cwd: dir, env, encoding: "utf8" });
  return { code: run.status, output: run.stdout + run.stderr };
}

const expectCode = (result, code) => assert.equal(result.code, code, result.output);

test("unchanged file → 0", (t) => expectCode(check(repo(t)), 0));

test("raised count → 1", (t) => {
  const r = repo(t);
  r.write({ [FILE]: suppressions({ ...BASE, "src/a.ts": { "max-len": 3, complexity: 1 } }) });
  const result = check(r);
  expectCode(result, 1);
  assert.match(result.output, /src\/a\.ts {2}max-len {2}2 → 3/);
});

test("new pair → 1", (t) => {
  const r = repo(t);
  r.write({ [FILE]: suppressions({ ...BASE, "src/b.ts": { "max-len": 1 } }) });
  expectCode(check(r), 1);
});

test("lowered count → 0", (t) => {
  const r = repo(t);
  r.write({ [FILE]: suppressions({ ...BASE, "src/a.ts": { "max-len": 1 } }) });
  expectCode(check(r), 0);
});

test("reordered JSON → 0", (t) => {
  const r = repo(t);
  r.write({ [FILE]: suppressions({ "server/src/c.ts": { "max-lines": 1 }, "src/a.ts": { complexity: 1, "max-len": 2 } }) });
  expectCode(check(r), 0);
});

test("default base is the merge-base with origin/main", (t) => {
  const r = repo(t);
  r.git("update-ref", "refs/remotes/origin/main", "base");
  r.write({ [FILE]: suppressions({ ...BASE, "src/a.ts": { "max-len": 9, complexity: 1 } }) });
  expectCode(check(r, null), 1);
});

for (const [name, change] of [
  ["deleted file with its key", (r) => r.git("rm", "-q", "server/src/c.ts")],
  ["key outside the roots", (r) => r.write({ "lib/x.ts": SOURCE, [FILE]: suppressions({ ...BASE, "lib/x.ts": { "max-len": 1 } }) })],
  ["non-normalized key", (r) => r.write({ [FILE]: suppressions({ ...BASE, "src/../src/b.ts": { "max-len": 1 } }) })],
  ["key naming a directory", (r) => r.write({ "src/dir.ts/x.ts": SOURCE, [FILE]: suppressions({ ...BASE, "src/dir.ts": { "max-len": 1 } }) })],
  [
    "key moved to a non-linted extension",
    (r) => {
      r.git("mv", "src/a.ts", "src/a.css");
      r.write({ [FILE]: suppressions({ "src/a.css": BASE["src/a.ts"], "server/src/c.ts": BASE["server/src/c.ts"] }) });
    },
  ],
  ["missing current file", (r) => r.git("rm", "-q", FILE)],
  ["invalid current JSON", (r) => r.write({ [FILE]: "{ broken" })],
  ["current file is an array", (r) => r.write({ [FILE]: "[]" })],
  ["count 1.5", (r) => r.write({ [FILE]: suppressions({ ...BASE, "src/a.ts": { "max-len": 1.5 } }) })],
  ["count 0", (r) => r.write({ [FILE]: suppressions({ ...BASE, "src/a.ts": { "max-len": 0 } }) })],
  ["count as text", (r) => r.write({ [FILE]: suppressions({ ...BASE, "src/a.ts": { "max-len": "2" } }) })],
]) {
  test(`${name} → 2`, (t) => {
    const r = repo(t);
    change(r);
    expectCode(check(r), 2);
  });
}

test("base that is not a commit → 2", (t) => {
  const r = repo(t);
  r.write({ [FILE]: suppressions({ ...BASE, "src/a.ts": { "max-len": 50, complexity: 1 } }) });
  expectCode(check(r, "nexistepas"), 2);
  expectCode(check(r, "originn/main"), 2);
});

test("corrupt base JSON → 2", (t) => {
  const r = repo(t, { [FILE]: "{ broken" });
  r.write({ [FILE]: suppressions({ "src/a.ts": { "max-len": 999 } }) });
  expectCode(check(r), 2);
});

test("base with an invalid count → 2", (t) => {
  const r = repo(t, { [FILE]: suppressions({ "src/a.ts": { "max-len": -1 } }) });
  expectCode(check(r), 2);
});

test("base without the suppressions file → 0", (t) => {
  const r = repo(t, {});
  r.write({ [FILE]: suppressions(BASE) });
  const result = check(r);
  expectCode(result, 0);
  assert.match(result.output, /absent de la base/);
});

for (const target of ["src/renamed.ts", "src/événements.ts"]) {
  test(`git mv to ${target} with its key renamed → 0`, (t) => {
    const r = repo(t);
    r.git("mv", "src/a.ts", target);
    r.write({ [FILE]: suppressions({ [target]: BASE["src/a.ts"], "server/src/c.ts": BASE["server/src/c.ts"] }) });
    expectCode(check(r), 0);
  });

  test(`git mv to ${target} with a raised count → 1`, (t) => {
    const r = repo(t);
    r.git("mv", "src/a.ts", target);
    r.write({ [FILE]: suppressions({ [target]: { "max-len": 3, complexity: 1 }, "server/src/c.ts": BASE["server/src/c.ts"] }) });
    expectCode(check(r), 1);
  });
}
