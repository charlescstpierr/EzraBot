// Builds dist-pkg/ezrabot_<version>_amd64.deb: the Electron runtime, this application, the compiled
// server with its production modules and the React client, all under /opt/ezrabot. No node or npm is
// needed to run it. Run `npm run build` at the repository root first.
import { execFileSync } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = dirname(dirname(fileURLToPath(import.meta.url)));
const server = join(desktop, '../server');
const { version, description } = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
const electronDist = join(desktop, 'node_modules/electron/dist');
// Electron 45 downloads its binary on the first require, not at npm ci.
try {
  createRequire(import.meta.url)('electron');
} catch {
  // Reported below as a missing file.
}
const out = join(desktop, 'dist-pkg');
const stage = join(out, 'stage');
const opt = join(stage, 'opt/ezrabot');
const deb = join(out, `ezrabot_${version}_amd64.deb`);

for (const [file, hint] of [
  [join(electronDist, 'electron'), 'npm ci --prefix desktop'],
  [join(desktop, 'dist/src/main.js'), 'npm run build --prefix desktop'],
  [join(desktop, 'dist/assets/ezrabot.png'), 'npm run build --prefix desktop'],
  [join(server, 'dist/src/main.js'), 'npm run build (racine du dépôt)'],
  [join(server, 'dist/web/react-app.js'), 'npm run build (racine du dépôt)'],
]) {
  if (!existsSync(file)) throw new Error(`Fichier manquant : ${file}. Lancez d’abord : ${hint}`);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

// Electron runtime, renamed so the process and the window class read "ezrabot".
cpSync(electronDist, opt, { recursive: true, verbatimSymlinks: true });
renameSync(join(opt, 'electron'), join(opt, 'ezrabot'));
rmSync(join(opt, 'resources/default_app.asar'), { force: true });

const app = join(opt, 'resources/app');
mkdirSync(join(app, 'dist/src'), { recursive: true });
for (const file of readdirSync(join(desktop, 'dist/src'))) copyFileSync(join(desktop, 'dist/src', file), join(app, 'dist/src', file));
cpSync(join(desktop, 'dist/assets'), join(app, 'dist/assets'), { recursive: true });
// Window sharing, the desktop pilot and the widget's dictation: GNOME portal and PipeWire helpers, run by the system Python (docs/desktop.md).
mkdirSync(join(app, 'helper'));
for (const helper of ['window-share.py', 'desktop-pilot.py', 'dictation-capture.py']) copyFileSync(join(desktop, 'helper', helper), join(app, 'helper', helper));
mkdirSync(join(app, 'assets'));
copyFileSync(join(desktop, 'assets/attention.s16'), join(app, 'assets/attention.s16'));
// The update button trusts only packages signed by this key (docs/release.md). Without it, the button stays off.
const updateKey = process.env.EZRABOT_UPDATE_PUBLIC_KEY_FILE;
if (updateKey) {
  const pem = readFileSync(updateKey, 'utf8');
  if (/PRIVATE KEY/.test(pem) || createPublicKey(pem).asymmetricKeyType !== 'ed25519') throw new Error(`${updateKey} : clé publique Ed25519 attendue (PEM SPKI).`);
  writeFileSync(join(app, 'update-public-key.pem'), pem);
} else {
  console.warn('EZRABOT_UPDATE_PUBLIC_KEY_FILE absent : le paquet n’aura pas de bouton de mise à jour.');
}
writeFileSync(join(app, 'package.json'), JSON.stringify({
  name: 'ezrabot', productName: 'EzraBot', version, description, license: 'MIT', type: 'commonjs',
  main: 'dist/src/main.js', desktopName: 'ezrabot.desktop',
}, null, 2) + '\n');

// The server tree that server/src/main.ts reads from its root: dist, web pages, assets, package.json.
const res = join(opt, 'resources/server');
mkdirSync(join(res, 'web'), { recursive: true });
cpSync(join(server, 'dist/src'), join(res, 'dist/src'), { recursive: true });
cpSync(join(server, 'dist/web'), join(res, 'dist/web'), { recursive: true, filter: source => !source.endsWith('.map') });
for (const file of readdirSync(join(server, 'web')).filter(name => /\.(html|css)$/.test(name))) copyFileSync(join(server, 'web', file), join(res, 'web', file));
cpSync(join(server, 'assets'), join(res, 'assets'), { recursive: true });
for (const file of ['package.json', 'package-lock.json']) copyFileSync(join(server, file), join(res, file));
execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: res, stdio: 'inherit' });

const share = join(stage, 'usr/share');
mkdirSync(join(stage, 'usr/bin'), { recursive: true });
symlinkSync('/opt/ezrabot/ezrabot', join(stage, 'usr/bin/ezrabot'));
mkdirSync(join(share, 'applications'), { recursive: true });
writeFileSync(join(share, 'applications/ezrabot.desktop'), `[Desktop Entry]
Type=Application
Name=EzraBot
GenericName=Assistant local
Comment=${description}
Exec=/opt/ezrabot/ezrabot %U
Icon=ezrabot
Terminal=false
Categories=Utility;
StartupWMClass=ezrabot
StartupNotify=true
`);
mkdirSync(join(share, 'icons/hicolor/256x256/apps'), { recursive: true });
mkdirSync(join(share, 'icons/hicolor/scalable/apps'), { recursive: true });
copyFileSync(join(desktop, 'dist/assets/ezrabot.png'), join(share, 'icons/hicolor/256x256/apps/ezrabot.png'));
copyFileSync(join(desktop, 'assets/ezrabot.svg'), join(share, 'icons/hicolor/scalable/apps/ezrabot.svg'));
mkdirSync(join(share, 'doc/ezrabot'), { recursive: true });
writeFileSync(join(share, 'doc/ezrabot/copyright'),
  [join(desktop, '../LICENSE'), join(desktop, 'assets/attention.txt')].map(file => readFileSync(file, 'utf8')).join('\n'));

const control = join(stage, 'DEBIAN');
mkdirSync(control);
const installedKb = Math.ceil(Number(execFileSync('du', ['-sk', '--exclude=DEBIAN', stage], { encoding: 'utf8' }).split('\t')[0]));
writeFileSync(join(control, 'control'), `Package: ezrabot
Version: ${version}
Section: utils
Priority: optional
Architecture: amd64
Installed-Size: ${installedKb}
Maintainer: EzraBot <noreply@ezrabot.invalid>
Depends: libgtk-3-0t64 | libgtk-3-0, libnss3, libasound2t64 | libasound2, libgbm1, libxss1, libxkbcommon0, libatk-bridge2.0-0t64 | libatk-bridge2.0-0, libdrm2, libxcomposite1, libxdamage1, libxrandr2, libcups2t64 | libcups2, libsecret-1-0, xdg-utils,
 python3, python3-gi, python3-pil, gir1.2-glib-2.0, gir1.2-gstreamer-1.0, gstreamer1.0-pipewire, gstreamer1.0-plugins-base, libpipewire-0.3-0t64 | libpipewire-0.3-0
Description: ${description}
 Application de bureau EzraBot : le serveur local et son interface dans
 une fenêtre, avec son propre runtime. Pour que les bots répondent,
 installer séparément Codex ou Claude, ou configurer une clé d'API
 directe (OpenAI, Anthropic ou Gemini).
`);
// Chromium needs its sandbox helper setuid root when user namespaces are restricted (Ubuntu 24.04+).
writeFileSync(join(control, 'postinst'), `#!/bin/sh
set -e
if [ "$1" = "configure" ]; then
  chown root:root /opt/ezrabot/chrome-sandbox
  chmod 4755 /opt/ezrabot/chrome-sandbox
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications || true
  command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi
exit 0
`);
writeFileSync(join(control, 'postrm'), `#!/bin/sh
set -e
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications || true
exit 0
`);
chmodSync(join(control, 'postinst'), 0o755);
chmodSync(join(control, 'postrm'), 0o755);

execFileSync('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', stage, deb], { stdio: 'inherit' });
rmSync(stage, { recursive: true, force: true });
console.log(`${deb} (${(statSync(deb).size / 1048576).toFixed(1)} Mo)`);
