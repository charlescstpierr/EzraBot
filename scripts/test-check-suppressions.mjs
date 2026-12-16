// Runs scripts/check-suppressions.mjs in throwaway git repositories (issue #196).
// Each test commits a base, changes the working tree, then checks the exit code.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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

// No GIT_* variable, global or system config reaches git: a gpg-signed tag, a failing hook or GIT_DIR would break every test.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_") && name !== "SUPPRESSIONS_BASE"));
Object.assign(ENV, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });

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
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: ENV, stdio: "pipe", encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  cpSync(script, join(dir, "scripts/check-suppressions.mjs"));
  write(dir, { "src/a.ts": SOURCE, "src/b.ts": SOURCE.replace("1", "2"), "server/src/c.ts": SOURCE.replace("1", "3"), ...files });
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("tag", "base");
  return { dir, git, write: (more) => write(dir, more) };
}

function check({ dir }, base = "base") {
  const env = base ? { ...ENV, SUPPRESSIONS_BASE: base } : ENV;
  // The timeout turns a blocked read into a failed test instead of a hung run.
  const run = spawnSync(process.execPath, [join(dir, "scripts/check-suppressions.mjs")], { cwd: dir, env, encoding: "utf8", timeout: 20_000 });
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
  ["empty rules object outside the roots", (r) => r.write({ [FILE]: JSON.stringify({ ...JSON.parse(suppressions(BASE)), "outside/evil.txt": {} }) })],
  [
    "tracked symlinked directory in a root",
    (r) => {
      r.write({ "shared-ui/x.ts": SOURCE });
      symlinkSync("../shared-ui", join(r.dir, "src/ui"));
      r.git("add", "-A");
    },
  ],
  [
    "tracked symlinked root",
    (r) => {
      r.git("mv", "server/src", "server/real");
      symlinkSync("real", join(r.dir, "server/src"));
      r.git("add", "-A");
    },
  ],
  [
    "key that is a symlink",
    (r) => {
      symlinkSync("/etc/hosts", join(r.dir, "src/sym-etc.ts"));
      r.write({ [FILE]: suppressions({ ...BASE, "src/sym-etc.ts": { "max-len": 1 } }) });
    },
  ],
  [
    "key behind an untracked symlinked directory",
    (r) => {
      r.write({ "lib/x.ts": SOURCE, [FILE]: suppressions({ ...BASE, "src/lib/x.ts": { "max-len": 1 } }) });
      symlinkSync("../lib", join(r.dir, "src/lib"));
    },
  ],
  [
    "tracked file under node_modules in a root",
    (r) => {
      r.git("rm", "-q", "src/b.ts");
      r.write({ "src/node_modules/pages/index.ts": `${SOURCE}export const long = "${"x".repeat(220)}";\n` });
      r.git("add", "-A");
    },
  ],
  ["key under node_modules", (r) => r.write({ "src/node_modules/x.ts": SOURCE, [FILE]: suppressions({ ...BASE, "src/node_modules/x.ts": { "max-len": 1 } }) })],
  ["tracked submodule in a root", (r) => r.git("update-index", "--add", "--cacheinfo", `160000,${r.git("rev-parse", "HEAD").trim()},src/sub`)],
  [
    "tracked submodule in place of a root",
    (r) => {
      r.git("rm", "-q", "-r", "--cached", "server/src");
      r.git("update-index", "--add", "--cacheinfo", `160000,${r.git("rev-parse", "HEAD").trim()},server/src`);
    },
  ],
  [
    "tracked submodule above a root",
    (r) => {
      r.git("rm", "-q", "-r", "--cached", "server");
      r.git("update-index", "--add", "--cacheinfo", `160000,${r.git("rev-parse", "HEAD").trim()},server`);
    },
  ],
  ["key with a NUL character", (r) => r.write({ [FILE]: JSON.stringify({ ...JSON.parse(suppressions(BASE)), "src/a.ts\0x": { "max-len": { count: 1 } } }) })],
  ["rule with a NUL character", (r) => r.write({ [FILE]: JSON.stringify({ ...JSON.parse(suppressions(BASE)), "src/b.ts": { "max-len\0x": { count: 1 } } }) })],
  ["key below a file (ENOTDIR)", (r) => r.write({ [FILE]: suppressions({ ...BASE, "src/a.ts/foo.ts": { "max-len": 1 } }) })],
  [
    "suppressions file that is a symlink",
    (r) => {
      renameSync(join(r.dir, FILE), join(r.dir, "real.json"));
      symlinkSync("real.json", join(r.dir, FILE));
    },
  ],
  [
    "suppressions file linked to a FIFO with no writer",
    (r) => {
      unlinkSync(join(r.dir, FILE));
      execFileSync("mkfifo", [join(r.dir, "pipe")]);
      symlinkSync("pipe", join(r.dir, FILE));
    },
  ],
  [
    "suppressions file that is a FIFO",
    (r) => {
      unlinkSync(join(r.dir, FILE));
      execFileSync("mkfifo", [join(r.dir, FILE)]);
    },
  ],
  ["unreadable git index", (r) => writeFileSync(join(r.dir, ".git/index"), "not an index")],
]) {
  test(`${name} → 2`, (t) => {
    const r = repo(t);
    change(r);
    expectCode(check(r), 2);
  });
}

// root bypasses file modes, so the case only means something for another user.
test("key in an unreadable directory → 2", { skip: process.getuid?.() === 0 }, (t) => {
  const r = repo(t);
  r.write({ "src/locked/x.ts": SOURCE, [FILE]: suppressions({ ...BASE, "src/locked/x.ts": { "max-len": 1 } }) });
  // Restore the mode before the repository's own cleanup runs, or rmSync cannot delete it.
  chmodSync(join(r.dir, "src/locked"), 0o000);
  let result;
  try {
    result = check(r);
  } finally {
    chmodSync(join(r.dir, "src/locked"), 0o755);
  }
  expectCode(result, 2);
  assert.match(result.output, /chemin illisible : EACCES/);
});

test("default base ignores a tag named origin/main", (t) => {
  const r = repo(t, {});
  r.write({ [FILE]: suppressions(BASE) });
  r.git("add", "-A");
  r.git("commit", "-q", "-m", "adopt");
  r.git("update-ref", "refs/remotes/origin/main", "HEAD");
  r.git("tag", "origin/main", "base");
  r.write({ [FILE]: suppressions({ ...BASE, "src/a.ts": { "max-len": 9, complexity: 1 } }) });
  expectCode(check(r, null), 1);
});

test("base whose suppressions blob is missing → 2", (t) => {
  const r = repo(t);
  const blob = r.git("rev-parse", `base:${FILE}`).trim();
  unlinkSync(join(r.dir, ".git/objects", blob.slice(0, 2), blob.slice(2)));
  r.write({ [FILE]: suppressions({ ...BASE, "src/a.ts": { "max-len": 50, complexity: 1 } }) });
  const result = check(r);
  expectCode(result, 2);
  assert.match(result.output, /illisible/);
});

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

/** Lines unlike SOURCE, long enough for git -B to see a full rewrite. */
const OTHER = Array.from({ length: 30 }, (_, i) => `import { b${i} } from "./mod${i}";\nconsole.info(b${i});\n`).join("");
const LONG = Array.from({ length: 30 }, (_, i) => `export const a${i} = ${i} * 2; // line ${i}\n`).join("");

for (const [counts, code] of [
  [BASE["src/a.ts"], 0],
  [{ "max-len": 3, complexity: 1 }, 1],
]) {
  test(`git mv onto an existing file, counts ${JSON.stringify(counts)} → ${code}`, (t) => {
    const r = repo(t, { "src/a.ts": LONG, "src/b.ts": OTHER, [FILE]: suppressions({ ...BASE, "src/b.ts": { "max-len": 1 } }) });
    r.git("rm", "-q", "src/b.ts");
    r.git("mv", "src/a.ts", "src/b.ts");
    r.write({ [FILE]: suppressions({ "src/b.ts": counts, "server/src/c.ts": BASE["server/src/c.ts"] }) });
    expectCode(check(r), code);
  });
}

/** Lines unlike LONG and OTHER, so git pairs them with nothing. */
const FRESH = Array.from({ length: 30 }, (_, i) => `export function f${i}(x: string) {\n  return x.repeat(${i + 2});\n}\n`).join("");

// git mv a moved, then src/a.ts rebuilt from another file: git reads a rename of a and a copy of b.
// The counts of a go to moved only, so the total cannot double.
test("git mv, then a copy of another file at the old path with the same counts → 1", (t) => {
  const r = repo(t, { "src/a.ts": LONG, "src/b.ts": OTHER, [FILE]: suppressions(BASE) });
  r.git("mv", "src/a.ts", "src/moved.ts");
  r.write({ "src/a.ts": `${OTHER}export const extra = 1;\n`, "src/b.ts": FRESH });
  r.write({ [FILE]: suppressions({ ...BASE, "src/moved.ts": BASE["src/a.ts"] }) });
  r.git("add", "-A");
  expectCode(check(r), 1);
});

test("1,100 modified renames, past git's default rename limit → 0", (t) => {
  const many = Object.fromEntries(
    Array.from({ length: 1100 }, (_, n) => [`src/m/f${n}.ts`, Array.from({ length: 8 }, (_, i) => `export const v${n}_${i} = ${n * 8 + i};\n`).join("")]),
  );
  const r = repo(t, { ...many, [FILE]: suppressions({ ...BASE, "src/m/f7.ts": { "max-len": 1 } }) });
  // New basenames: git pairs same-name files before it applies the limit.
  r.git("rm", "-q", "-r", "src/m");
  r.write(Object.fromEntries(Object.entries(many).map(([path, text]) => [path.replace("src/m/f", "src/n/g"), `${text}export const added = 1;\n`])));
  r.write({ [FILE]: suppressions({ ...BASE, "src/n/g7.ts": { "max-len": 1 } }) });
  r.git("add", "-A");
  expectCode(check(r), 0);
});
