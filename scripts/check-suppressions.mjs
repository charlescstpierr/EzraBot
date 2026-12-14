#!/usr/bin/env node
// Keeps eslint-suppressions.json from growing (issue #196). ESLint accepts any count written in the file,
// so this compares it with the base branch:
//   exit 0: no pair is new or raised, or the base commit has no suppressions file (this branch introduces it);
//   exit 1: a file/rule pair is new, or its count went up;
//   exit 2: the file is missing, invalid, a symlink or not a regular file, a key is not a linted regular file under the three roots,
//           a tracked symlink or submodule sits in or above a root, or a tracked file sits under node_modules in a root
//           (ESLint skips linked folders and node_modules, CI does not fetch submodules; a linked file is refused too, so each file has one path), git cannot list or compare the files,
//           or the base is not a commit or holds an unreadable suppressions file.
// The base is SUPPRESSIONS_BASE when set, else `git merge-base HEAD refs/remotes/origin/main`.
// A renamed file (`git mv`) keeps the entries of its old path, never more than they were.
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const FILE = "eslint-suppressions.json";
const ROOTS = ["src/", "server/src/", "desktop/src/"];
const LINTED = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const root = join(import.meta.dirname, "..");

/** stdout and stderr of a git command; throws when git fails. */
function gitRun(args) {
  const run = spawnSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 });
  if (run.status !== 0) throw new Error(run.stderr || String(run.error));
  return run;
}
const git = (...args) => gitRun(args).stdout;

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
    if (!isMap(rules) || Object.keys(rules).length === 0 || path.includes("\0")) return null;
    for (const [rule, entry] of Object.entries(rules)) {
      const count = entry?.count;
      // "\0" separates path and rule in the map keys.
      if (!Number.isInteger(count) || count <= 0 || rule.includes("\0")) return null;
      map.set(`${path}\0${rule}`, count);
    }
  }
  return map;
}

function readCurrent() {
  // Check the kind of entry before reading it: reading a FIFO, or the target of a link, can block.
  const stat = lstatSync(join(root, FILE), { throwIfNoEntry: false });
  if (!stat) fail(2, [`${FILE} : fichier absent.`]);
  if (stat.isSymbolicLink()) fail(2, [`${FILE} : lien symbolique. Ce fichier doit être un fichier ordinaire.`]);
  if (!stat.isFile()) fail(2, [`${FILE} : ce n’est pas un fichier ordinaire.`]);
  let text;
  try {
    text = readFileSync(join(root, FILE), "utf8");
  } catch {
    fail(2, [`${FILE} : fichier illisible.`]);
  }
  const map = parseCounts(text);
  if (!map) fail(2, [`${FILE} : contenu invalide. Attendu : { chemin: { règle: { count: entier > 0 } } }, sans caractère nul.`]);
  return map;
}

const underNodeModules = (path) => path.split("/").includes("node_modules");

/** Why a key cannot name a linted file, or null when it can. */
function badPath(path) {
  if (!ROOTS.some((r) => path.startsWith(r))) return "hors de src/, server/src/ et desktop/src/";
  if (relative(root, resolve(root, path)) !== path) return "chemin non normalisé";
  if (underNodeModules(path)) return "sous node_modules, ignoré par ESLint";
  try {
    const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) return "lien symbolique";
    if (!stat?.isFile()) return "fichier absent";
    if (realpathSync(join(root, path)) !== join(realpathSync(root), path)) return "chemin qui passe par un lien symbolique";
  } catch (error) {
    return `chemin illisible : ${error.code ?? error.message}`;
  }
  if (!LINTED.test(path)) return "extension non vérifiée par ESLint";
  return null;
}

function baseRef() {
  if (process.env.SUPPRESSIONS_BASE) return process.env.SUPPRESSIONS_BASE;
  try {
    // The full ref: a tag named origin/main would win over the short name.
    return git("merge-base", "HEAD", "refs/remotes/origin/main").trim();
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
  // Presence comes from the tree alone: a listed file whose blob is missing must fail, not pass as absent.
  let listed;
  try {
    listed = git("ls-tree", "-z", base, "--", FILE);
  } catch {
    fail(2, [`${FILE} : l’arbre de la base ${base.slice(0, 12)} est illisible.`]);
  }
  if (listed === "") return null;
  let map = null;
  try {
    map = parseCounts(git("show", `${base}:${FILE}`));
  } catch {
    // git show failed: reported below.
  }
  if (!map) fail(2, [`${FILE} : le fichier de la base ${base.slice(0, 12)} est illisible ou invalide.`]);
  return map;
}

/** Tracked entries refused, as `git ls-files -s -z` lists them: symlinks and submodules in or above a root, files under node_modules. */
function trackedEscapes() {
  let listed;
  try {
    listed = git("ls-files", "-s", "-z");
  } catch {
    fail(2, [`${FILE} : git ne peut pas lister les fichiers suivis.`]);
  }
  const roots = ROOTS.map((r) => r.slice(0, -1));
  const escapes = [];
  for (const line of listed.split("\0").filter(Boolean)) {
    const path = line.slice(line.indexOf("\t") + 1);
    if (!roots.some((r) => path === r || r.startsWith(`${path}/`) || path.startsWith(`${r}/`))) continue;
    if (line.startsWith("120000 ")) escapes.push(`  ${path}  (lien symbolique)`);
    else if (line.startsWith("160000 ")) escapes.push(`  ${path}  (sous-module)`);
    else if (underNodeModules(path)) escapes.push(`  ${path}  (sous node_modules)`);
  }
  return escapes;
}

/** New path → old path for the renames between the base and the working tree, and git's warning if any. */
function renames(base) {
  // -B breaks a full rewrite, so `git rm b && git mv a b` reads as a rename of a, not as a change of b.
  // -l0 lifts diff.renameLimit: past it, git would skip the renames and every moved suppression would look new.
  const args = ["-c", "core.quotePath=false", "diff", "-z", "--no-color", "-B", "--find-renames", "-l0", "--name-status", base, "--"];
  let run;
  try {
    run = gitRun(args);
  } catch {
    fail(2, [`${FILE} : git ne peut pas comparer la base ${base.slice(0, 12)} à la copie de travail.`]);
  }
  const fields = run.stdout.split("\0");
  const moved = new Map();
  for (let i = 0; i < fields.length && fields[i]; ) {
    const status = fields[i];
    if (status.startsWith("R") || status.startsWith("C")) {
      if (status.startsWith("R")) moved.set(fields[i + 2], fields[i + 1]);
      i += 3;
    } else {
      i += 2;
    }
  }
  return { moved, warning: run.stderr.trim() };
}

const current = readCurrent();

const escapes = trackedEscapes();
if (escapes.length > 0) {
  fail(2, [
    "Entrée suivie refusée, dans ou au-dessus de src/, server/src/ ou desktop/src/ :",
    ...escapes,
    "ESLint ne suit pas un dossier lié et ignore node_modules. Le CI ne récupère pas le contenu d’un sous-module. Ces fichiers échapperaient au contrôle. Un lien vers un fichier est refusé aussi : chaque fichier garde un seul chemin.",
  ]);
}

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

const { moved, warning } = renames(base);
const sources = new Set(moved.values());
const raised = [];
for (const [key, count] of current) {
  const [path, rule] = key.split("\0");
  const from = moved.get(path);
  // A renamed file brings the counts of its source, even when its new path existed in the base.
  // A path whose file was renamed away gave its counts to the new path: a new file there starts at 0.
  const source = from ?? (sources.has(path) ? null : path);
  const old = source ? (before.get(`${source}\0${rule}`) ?? 0) : 0;
  if (count > old) raised.push(`  ${path}  ${rule}  ${old} → ${count}`);
}
if (raised.length > 0) {
  fail(1, [
    `${FILE} : suppression ajoutée ou augmentée par rapport à la base ${base.slice(0, 12)}.`,
    "Corriger la violation au lieu de la figer :",
    ...raised,
    ...(warning ? ["", "git a signalé, ce qui peut cacher un renommage :", warning] : []),
  ]);
}
console.log(`${FILE} : aucune suppression ajoutée par rapport à la base ${base.slice(0, 12)}.`);
