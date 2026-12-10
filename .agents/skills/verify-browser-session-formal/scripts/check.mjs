#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SYNC_COMMIT = '671fa3e4e0cf06a6378ba85710735fedacd90d13';
const COVERED_FILES = ['server/src/browser-session.ts', 'server/src/browser-session-tools.ts'];
const TLC_TOOL =
  'http:tla2tools[url=https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar,checksum=sha256:936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88]@1.7.4';
const JAVA_TOOL = 'java@temurin-25';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const skillDir = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(skillDir, '..', '..', '..');
const specDir = path.join(skillDir, 'spec');

function usage() {
  console.error('Usage: node .agents/skills/verify-browser-session-formal/scripts/check.mjs [--mode all|core]');
  process.exit(2);
}

let mode = 'all';
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === '--mode' && i + 1 < process.argv.length) {
    mode = process.argv[++i];
  } else if (arg === '--help' || arg === '-h') {
    usage();
  } else {
    console.error(`Option inconnue : ${arg}`);
    usage();
  }
}

if (mode !== 'all' && mode !== 'core') {
  console.error(`Mode invalide : ${mode} (attendu: all ou core)`);
  process.exit(2);
}

function checkCodeDrift() {
  const git = (args) => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  const hasSync = git(['cat-file', '-e', `${SYNC_COMMIT}^{commit}`]);
  if (hasSync.error || hasSync.status !== 0) {
    console.warn(`[drift] Impossible de verifier la derive git par rapport a ${SYNC_COMMIT.slice(0, 7)}.`);
    return;
  }

  const committed = git(['diff', '--name-only', `${SYNC_COMMIT}..HEAD`, '--', ...COVERED_FILES]);
  const working = git(['status', '--porcelain', '--', ...COVERED_FILES]);
  if (committed.error || committed.status !== 0 || working.error || working.status !== 0) {
    const detail = (committed.stderr || working.stderr || committed.error?.message || working.error?.message || '').trim();
    console.warn(`[drift] Echec du controle git de derive : ${detail || 'statut non nul'}`);
    return;
  }

  const committedFiles = (committed.stdout || '').trim().split('\n').filter(Boolean);
  const workingFiles = (working.stdout || '').trim().split('\n').filter(Boolean);

  if (committedFiles.length > 0 || workingFiles.length > 0) {
    console.log(`[drift] Code couvert modifie depuis le commit de sync ${SYNC_COMMIT.slice(0, 7)} :`);
    for (const file of committedFiles) console.log(`  - commit diff: ${file}`);
    for (const line of workingFiles) console.log(`  - working tree: ${line}`);
    console.log('[drift] Verifiez que spec/BrowserSession.tla decrit encore fidelement chaque pas modifie.\n');
  } else {
    console.log(`[sync] Code couvert identique au commit de sync ${SYNC_COMMIT.slice(0, 7)}.`);
  }
}

function resolveTlc() {
  if (process.env.TLA2TOOLS) {
    if (!existsSync(process.env.TLA2TOOLS)) {
      console.error(`TLA2TOOLS introuvable : ${process.env.TLA2TOOLS}`);
      process.exit(2);
    }
    return { jar: process.env.TLA2TOOLS, java: process.env.JAVA || 'java' };
  }
  const localBin = path.join(homedir(), '.local', 'bin');
  const env = { ...process.env, PATH: `${localBin}${path.delimiter}${process.env.PATH || ''}` };
  const mise = (args) => spawnSync('mise', args, { cwd: repoRoot, env, encoding: 'utf8' });

  let jarDir = mise(['where', TLC_TOOL]);
  let javaBin = mise(['which', 'java', '--tool', JAVA_TOOL]);
  if (jarDir.error || jarDir.status !== 0 || javaBin.error || javaBin.status !== 0) {
    const install = mise(['install', JAVA_TOOL, TLC_TOOL]);
    if (install.error || install.status !== 0) {
      console.error(
        'Impossible de trouver TLC. Installez `mise` (https://mise.jdx.dev) ou definissez TLA2TOOLS=/chemin/tla2tools.jar et JAVA=/chemin/java (Java 11+).\n' +
          (install.stderr || install.error?.message || ''),
      );
      process.exit(2);
    }
    jarDir = mise(['where', TLC_TOOL]);
    javaBin = mise(['which', 'java', '--tool', JAVA_TOOL]);
  }

  const jar = path.join(jarDir.stdout.trim(), 'tla2tools.jar');
  const java = process.env.JAVA || javaBin.stdout.trim();
  if (!existsSync(jar)) {
    console.error(`tla2tools.jar introuvable a ${jar}`);
    process.exit(2);
  }
  return { jar, java };
}

checkCodeDrift();

const cfgName = mode === 'core' ? 'BrowserSessionCore.cfg' : 'BrowserSession.cfg';
const specPath = path.join(specDir, 'BrowserSession.tla');
const cfgPath = path.join(specDir, cfgName);
const { jar, java } = resolveTlc();
const metaDir = mkdtempSync(path.join(tmpdir(), 'ezrabot-tlc-'));

console.log(`[tlc] Verification de ${cfgName} (tla2tools 1.7.4)...`);
let exitCode = 1;
try {
  const res = spawnSync(
    java,
    ['-cp', jar, 'tlc2.TLC', '-workers', '1', '-metadir', metaDir, '-config', cfgPath, specPath],
    { cwd: specDir, encoding: 'utf8' },
  );
  if (res.error) {
    console.error(`Impossible d'executer Java (${java}) : ${res.error.message}`);
    exitCode = 2;
  } else {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    exitCode = res.status ?? 1;
  }
} finally {
  rmSync(metaDir, { recursive: true, force: true });
}
process.exit(exitCode);
