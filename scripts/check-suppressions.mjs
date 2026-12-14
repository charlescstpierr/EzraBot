#!/usr/bin/env node
// Keeps eslint-suppressions.json from growing (issue #196). ESLint accepts any count written in the file,
// so this compares it with the base branch:
//   exit 1: a file/rule pair is new, or its count went up;
//   exit 2: a path no longer exists or lies outside the linted roots (ESLint's code for a stale suppression),
//           or the base cannot be read.
// The base is SUPPRESSIONS_BASE when set, else `git merge-base HEAD origin/main`.
// A renamed file (`git mv`) may keep the entries of its old path, never more than they were.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const FILE = "eslint-suppressions.json";
const ROOTS = ["src/", "server/src/", "desktop/src/"];
const root = join(import.meta.dirname, "..");

const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function fail(code, lines) {
  console.error([...lines, "", "Voir README, section « Lisibilité »."].join("\n"));
  process.exit(code);
}

function baseRef() {
  if (process.env.SUPPRESSIONS_BASE) return process.env.SUPPRESSIONS_BASE;
  try {
    return git("merge-base", "HEAD", "origin/main").trim();
  } catch {
    fail(2, [`${FILE} : base introuvable. Lancer \`git fetch origin main\` ou donner SUPPRESSIONS_BASE.`]);
  }
}

/** Counts by "path\0rule". */
function counts(suppressions) {
  const map = new Map();
  for (const [path, rules] of Object.entries(suppressions)) {
    for (const [rule, { count }] of Object.entries(rules)) map.set(`${path}\0${rule}`, count);
  }
  return map;
}

/** New path → old path, for the renames between the base and the working tree. */
function renames(base) {
  const map = new Map();
  for (const line of git("diff", "--find-renames", "--name-status", base, "--").split("\n")) {
    const [status, from, to] = line.split("\t");
    if (status?.startsWith("R")) map.set(to, from);
  }
  return map;
}

const current = JSON.parse(readFileSync(join(root, FILE), "utf8"));

const stale = Object.keys(current)
  .filter((path) => !ROOTS.some((r) => path.startsWith(r)) || !existsSync(join(root, path)))
  .map((path) => `  ${path}`);
if (stale.length > 0) {
  fail(2, [`${FILE} : chemin absent ou hors de src/, server/src/ et desktop/src/. Retirer son entrée :`, ...stale]);
}

const base = baseRef();
let previous;
try {
  previous = JSON.parse(git("show", `${base}:${FILE}`));
} catch {
  // The base predates the ratchet: this branch introduces the file.
  console.log(`${FILE} : absent de la base ${base.slice(0, 12)}, rien à comparer.`);
  process.exit(0);
}

const before = counts(previous);
const moved = renames(base);
const raised = [];
for (const [key, count] of counts(current)) {
  const [path, rule] = key.split("\0");
  const old = before.get(key) ?? before.get(`${moved.get(path)}\0${rule}`) ?? 0;
  if (count > old) raised.push(`  ${path}  ${rule}  ${old} → ${count}`);
}
if (raised.length > 0) {
  fail(1, [
    `${FILE} : suppression ajoutée ou augmentée par rapport à la base ${base.slice(0, 12)}.`,
    "Corriger la violation au lieu de la figer :",
    ...raised,
  ]);
}
console.log(`${FILE} : aucune suppression ajoutée par rapport à la base ${base.slice(0, 12)}.`);
