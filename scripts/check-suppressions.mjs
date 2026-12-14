#!/usr/bin/env node
// Keeps eslint-suppressions.json from growing (issue #196). ESLint accepts any count written in the file,
// so this compares it with the base branch:
//   exit 0: no pair is new or raised, or the base commit has no suppressions file (this branch introduces it);
//   exit 1: a file/rule pair is new, or its count went up;
//   exit 2: the file is missing or invalid, a key is not a linted file under the three roots,
//           or the base is not a commit or holds an unreadable suppressions file.
// The base is SUPPRESSIONS_BASE when set, else `git merge-base HEAD origin/main`.
// A renamed file (`git mv`) may keep the entries of its old path, never more than they were.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const FILE = "eslint-suppressions.json";
const ROOTS = ["src/", "server/src/", "desktop/src/"];
const LINTED = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const root = join(import.meta.dirname, "..");

const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function fail(code, lines) {
  console.error([...lines, "", "Voir README, section « Lisibilité »."].join("\n"));
  process.exit(code);
}

/** Counts by "path\0rule", or null when the text is not a suppressions file. */
function parseCounts(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const isMap = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isMap(data)) return null;
  const map = new Map();
  for (const [path, rules] of Object.entries(data)) {
    if (!isMap(rules)) return null;
    for (const [rule, entry] of Object.entries(rules)) {
      const count = entry?.count;
      if (!Number.isInteger(count) || count <= 0) return null;
      map.set(`${path}\0${rule}`, count);
    }
  }
  return map;
}

function readCurrent() {
  let text;
  try {
    text = readFileSync(join(root, FILE), "utf8");
  } catch {
    fail(2, [`${FILE} : fichier absent ou illisible.`]);
  }
  const map = parseCounts(text);
  if (!map) fail(2, [`${FILE} : contenu invalide. Attendu : { chemin: { règle: { count: entier > 0 } } }.`]);
  return map;
}

/** Why a key cannot name a linted file, or null when it can. */
function badPath(path) {
  if (!ROOTS.some((r) => path.startsWith(r))) return "hors de src/, server/src/ et desktop/src/";
  if (relative(root, resolve(root, path)) !== path) return "chemin non normalisé";
  if (!statSync(join(root, path), { throwIfNoEntry: false })?.isFile()) return "fichier absent";
  if (!LINTED.test(path)) return "extension non vérifiée par ESLint";
  return null;
}

function baseRef() {
  if (process.env.SUPPRESSIONS_BASE) return process.env.SUPPRESSIONS_BASE;
  try {
    return git("merge-base", "HEAD", "origin/main").trim();
  } catch {
    fail(2, [`${FILE} : base introuvable. Lancer \`git fetch origin main\` ou donner SUPPRESSIONS_BASE.`]);
  }
}

/** Counts of the base, or null when the base commit has no suppressions file. */
function readBase(base) {
  try {
    git("rev-parse", "--verify", "--quiet", `${base}^{commit}`);
  } catch {
    fail(2, [`${FILE} : la base « ${base} » n’est pas un commit.`]);
  }
  try {
    git("cat-file", "-e", `${base}:${FILE}`);
  } catch {
    return null;
  }
  let map = null;
  try {
    map = parseCounts(git("show", `${base}:${FILE}`));
  } catch {
    // git show failed: reported below.
  }
  if (!map) fail(2, [`${FILE} : le fichier de la base ${base.slice(0, 12)} est illisible ou invalide.`]);
  return map;
}

/** New path → old path, for the renames between the base and the working tree. */
function renames(base) {
  const fields = git("-c", "core.quotePath=false", "diff", "-z", "--find-renames", "--name-status", base, "--").split("\0");
  const map = new Map();
  for (let i = 0; i < fields.length && fields[i]; ) {
    const status = fields[i];
    if (status.startsWith("R") || status.startsWith("C")) {
      if (status.startsWith("R")) map.set(fields[i + 2], fields[i + 1]);
      i += 3;
    } else {
      i += 2;
    }
  }
  return map;
}

const current = readCurrent();

const paths = new Set([...current.keys()].map((key) => key.split("\0")[0]));
const stale = [...paths].flatMap((path) => {
  const why = badPath(path);
  return why ? [`  ${path}  (${why})`] : [];
});
if (stale.length > 0) fail(2, [`${FILE} : entrée qui ne désigne aucun fichier vérifié. Retirer ou renommer sa clé :`, ...stale]);

const base = baseRef();
const before = readBase(base);
if (!before) {
  console.log(`${FILE} : absent de la base ${base.slice(0, 12)}, rien à comparer.`);
  process.exit(0);
}

const moved = renames(base);
const raised = [];
for (const [key, count] of current) {
  const [path, rule] = key.split("\0");
  const from = moved.get(path);
  const old = before.get(key) ?? (from ? before.get(`${from}\0${rule}`) : undefined) ?? 0;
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
