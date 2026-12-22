// Checks the built .deb: metadata, contents, then runs the real window check on its unpacked payload,
// started from the Exec line of its .desktop file, with PATH=/usr/bin:/bin (no node, no npm).
//
//   xvfb-run -a node scripts/verify-deb.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { smoke } from './smoke-electron.mjs';

const desktop = dirname(dirname(fileURLToPath(import.meta.url)));
const { version } = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
const deb = join(desktop, 'dist-pkg', `ezrabot_${version}_amd64.deb`);
const PATH = '/usr/bin:/bin';

function check(condition, message) {
  if (!condition) throw new Error(`ÉCHEC : ${message}`);
  console.log(`ok - ${message}`);
}

check(existsSync(deb), `paquet présent ${deb}`);
const info = execFileSync('dpkg-deb', ['-I', deb], { encoding: 'utf8' });
console.log(info.trimEnd().split('\n').map(line => `# ${line}`).join('\n'));
check(/^ Package: ezrabot$/m.test(info) && /^ Architecture: amd64$/m.test(info) && new RegExp(`^ Version: ${version}$`, 'm').test(info), 'dpkg-deb -I : ezrabot amd64');
check(/^ Depends: .*libnss3/m.test(info), 'dépendances système déclarées');
const depends = execFileSync('dpkg-deb', ['--field', deb, 'Depends'], { encoding: 'utf8' }).split(/[,|]/).map(name => name.trim());
for (const name of ['python3-gi', 'python3-pil', 'gir1.2-gstreamer-1.0', 'gstreamer1.0-pipewire', 'gstreamer1.0-plugins-base', 'libpipewire-0.3-0t64']) {
  check(depends.includes(name), `partage et pilote du bureau : dépendance ${name}`);
}

const listing = execFileSync('dpkg-deb', ['-c', deb], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const entries = listing.split('\n').filter(Boolean);
const has = path => entries.some(line => line.endsWith(` ${path}`) || line.includes(` ${path} -> `));
for (const path of [
  './opt/ezrabot/ezrabot', './opt/ezrabot/chrome-sandbox', './opt/ezrabot/resources/app/dist/src/main.js',
  './opt/ezrabot/resources/app/dist/src/preload.js', './opt/ezrabot/resources/app/dist/src/server-guard.js',
  './opt/ezrabot/resources/app/dist/src/share-preview-preload.js', './opt/ezrabot/resources/app/helper/window-share.py',
  './opt/ezrabot/resources/app/helper/desktop-pilot.py', './opt/ezrabot/resources/app/dist/src/pilot-indicator-preload.js',
  './opt/ezrabot/resources/app/helper/dictation-capture.py', './opt/ezrabot/resources/app/assets/attention.s16',
  './opt/ezrabot/resources/app/dist/src/widget-preload.js', './opt/ezrabot/resources/server/assets/symbols.svg',
  './opt/ezrabot/resources/server/dist/src/main.js', './opt/ezrabot/resources/server/dist/web/react-app.js',
  './opt/ezrabot/resources/server/dist/web/react-app.css',
  './opt/ezrabot/resources/server/web/login.html', './opt/ezrabot/resources/server/dist/web/login.js',
  './opt/ezrabot/resources/server/dist/web/vendor/mermaid.min.js', './opt/ezrabot/resources/server/dist/web/vendor/chart.umd.min.js',
  './opt/ezrabot/resources/server/web/react.html', './opt/ezrabot/resources/server/assets/mascots.json',
  './opt/ezrabot/resources/server/assets/fonts/InterVariable.woff2', './opt/ezrabot/resources/server/assets/fonts/InterVariable-Italic.woff2',
  './opt/ezrabot/resources/server/assets/fonts/OFL.txt',
  './opt/ezrabot/resources/server/node_modules/zod/package.json', './usr/share/applications/ezrabot.desktop',
  './usr/share/icons/hicolor/256x256/apps/ezrabot.png', './usr/share/icons/hicolor/scalable/apps/ezrabot.svg',
]) check(has(path), `dpkg-deb -c contient ${path}`);
check(entries.some(line => line.includes('./usr/bin/ezrabot -> /opt/ezrabot/ezrabot')), 'lanceur /usr/bin/ezrabot -> /opt/ezrabot/ezrabot');
check(entries.every(line => line.includes(' root/root ')), 'tous les fichiers appartiennent à root');
const own = entries.filter(line => !line.includes('/node_modules/'));
const leaked = own.filter(line => /\.(sqlite|db)(-wal|-shm)?$|\/dist\/test\/|\/resources\/server\/data\/|\.map$|\/\.env$/.test(line))
  .concat(entries.filter(line => /\.(sqlite)(-wal|-shm)?$/.test(line)));
check(leaked.length === 0, `aucune base, donnée, test ni carte source dans le paquet${leaked.length ? `\n${leaked.join('\n')}` : ''}`);
check(!entries.some(line => /node_modules\/(typescript|esbuild|jsqr|@types\/node|@types\/markdown-it)\//.test(line)), 'aucune dépendance de développement');
check(!entries.some(line => / \.\/opt\/ezrabot\/resources\/default_app\.asar$/.test(line)), 'pas d’application Electron par défaut');

const root = mkdtempSync(join(tmpdir(), 'ezrabot-deb-root-'));
execFileSync('dpkg-deb', ['-x', deb, root]);
const copyright = readFileSync(join(root, 'usr/share/doc/ezrabot/copyright'), 'utf8');
check(copyright.includes('MIT License') && /SIWIS[\s\S]*CC BY 4\.0/.test(copyright), 'copyright : licence d’EzraBot et crédit de la voix SIWIS');
const control = mkdtempSync(join(tmpdir(), 'ezrabot-deb-control-'));
execFileSync('dpkg-deb', ['-e', deb, control]);
const postinst = readFileSync(join(control, 'postinst'), 'utf8');
check(postinst.includes('chmod 4755 /opt/ezrabot/chrome-sandbox') && postinst.includes('chown root:root /opt/ezrabot/chrome-sandbox'), 'postinst : chrome-sandbox root 4755');

// The packaged pilot loads Python's GLib and libpipewire, then refuses outside GNOME Wayland before it reaches any bus.
const pilot = execFileSync('/usr/bin/python3', ['-I', '-B', join(root, 'opt/ezrabot/resources/app/helper/desktop-pilot.py')],
  { env: { PATH: '/usr/bin:/bin' }, input: '', maxBuffer: 1024 * 1024 });
check(pilot.subarray(5).toString() === '{"event": "ended", "reason": "not-gnome-wayland"}' && pilot[4] === 0x4a,
  'pilote du bureau : dépendances chargées, refus hors de GNOME Wayland');

// The packaged dictation helper loads GStreamer and finds pipewiresrc, waits with the microphone closed, and ends with its input.
const capture = execFileSync('/usr/bin/python3', ['-I', '-B', join(root, 'opt/ezrabot/resources/app/helper/dictation-capture.py')],
  { env: { PATH: '/usr/bin:/bin', HOME: root }, input: '', maxBuffer: 1024 * 1024 }).toString('latin1');
check(capture.includes('J{"event": "idle"}') && capture.endsWith('J{"event": "ended", "reason": "stopped"}'),
  'dictée du widget : GStreamer et PipeWire chargés, micro jamais ouvert sans « Dicter »');

const entry = readFileSync(join(root, 'usr/share/applications/ezrabot.desktop'), 'utf8');
try {
  execFileSync('desktop-file-validate', [join(root, 'usr/share/applications/ezrabot.desktop')], { stdio: 'inherit' });
  console.log('ok - desktop-file-validate');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  console.log('# desktop-file-validate absent : validation de l’entrée sautée');
}
const exec = /^Exec=(\S+)/m.exec(entry)?.[1];
check(exec === '/opt/ezrabot/ezrabot' && /^Icon=ezrabot$/m.test(entry) && /^Type=Application$/m.test(entry), `entrée de menu : Exec=${exec}`);

for (const dir of PATH.split(':')) check(!existsSync(join(dir, 'node')) && !existsSync(join(dir, 'npm')), `ni node ni npm dans ${dir}`);
const executable = join(root, exec);
check(readdirSync(dirname(executable)).includes('ezrabot'), `binaire extrait ${executable}`);
await smoke({ executable, appArgs: [], path: PATH });
console.log('# verify-deb OK');
