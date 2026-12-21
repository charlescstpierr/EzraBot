import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { autostartPath, DEFAULT_SETTINGS, execArg, parseSettingsPatch, readSettings, settingsPath, syncAutostart, writeSettings } from '../src/desktop-settings';
import { tempDir } from './support';

test('missing, corrupt, oversized, linked or misshapen settings fall back to the defaults', t => {
  const root = tempDir(t);
  assert.deepEqual(DEFAULT_SETTINGS, { keepInBackground: true, notifications: true, startAtLogin: false, localDictation: false });
  assert.deepEqual(readSettings(root), DEFAULT_SETTINGS);
  for (const content of [
    '{ broken',
    JSON.stringify({ keepInBackground: false, notifications: true }),
    JSON.stringify({ keepInBackground: false, notifications: true, startAtLogin: 'yes' }),
    JSON.stringify({ keepInBackground: false, notifications: true, startAtLogin: true, extra: 1 }),
    JSON.stringify([true, true, true]),
    JSON.stringify({ keepInBackground: false, notifications: true, startAtLogin: true, pad: 'x'.repeat(5000) }),
  ]) {
    writeFileSync(settingsPath(root), content);
    assert.deepEqual(readSettings(root), DEFAULT_SETTINGS, content.slice(0, 60));
  }
  const elsewhere = join(root, 'elsewhere.json');
  writeFileSync(elsewhere, JSON.stringify({ keepInBackground: false, notifications: false, startAtLogin: true }));
  const linkedRoot = join(root, 'linked');
  mkdirSync(linkedRoot);
  symlinkSync(elsewhere, settingsPath(linkedRoot));
  assert.deepEqual(readSettings(linkedRoot), DEFAULT_SETTINGS, 'a link is never followed');
});

test('saved settings round-trip through a private file and leave no temporary file', t => {
  const root = tempDir(t);
  const saved = { keepInBackground: false, notifications: true, startAtLogin: true, localDictation: true };
  writeSettings(root, saved);
  assert.deepEqual(readSettings(root), saved);
  assert.equal(statSync(settingsPath(root)).mode & 0o777, 0o600);
  writeSettings(root, { ...saved, notifications: false });
  assert.deepEqual(readSettings(root), { ...saved, notifications: false });
  assert.deepEqual(readdirSync(root), ['desktop-settings.json']);
});

test('a file saved before the dictation keeps its settings, with the dictation off until the person turns it on', t => {
  const root = tempDir(t);
  writeFileSync(settingsPath(root), JSON.stringify({ keepInBackground: false, notifications: false, startAtLogin: true }));
  assert.deepEqual(readSettings(root), { keepInBackground: false, notifications: false, startAtLogin: true, localDictation: false });
  writeFileSync(settingsPath(root), JSON.stringify({ keepInBackground: false, notifications: false, startAtLogin: true, localDictation: 'oui' }));
  assert.deepEqual(readSettings(root), DEFAULT_SETTINGS, 'a consent that is not a boolean is no consent');
  assert.deepEqual(parseSettingsPatch({ localDictation: true }), { ok: true, patch: { localDictation: true } });
});

test('a patch keeps known boolean settings, drops undefined values and refuses anything else', () => {
  assert.deepEqual(parseSettingsPatch({ notifications: false, startAtLogin: undefined }), { ok: true, patch: { notifications: false } });
  assert.deepEqual(parseSettingsPatch({}), { ok: true, patch: {} });
  for (const bad of [null, 'x', [true], { notifications: 'false' }, { keepInBackground: 1 }, { theme: true }]) {
    const parsed = parseSettingsPatch(bad);
    assert.equal(parsed.ok, false, JSON.stringify(bad));
  }
});

test('the autostart entry is written once, private, launches hidden, and is removed when turned off', t => {
  const configHome = join(tempDir(t), 'config');
  const path = autostartPath(configHome);
  syncAutostart(true, configHome, '/opt/ezrabot/ezrabot');
  const entry = readFileSync(path, 'utf8');
  assert.match(entry, /^\[Desktop Entry\]\n/);
  assert.match(entry, /\nExec=\/opt\/ezrabot\/ezrabot --hidden\n/);
  assert.match(entry, /\nX-GNOME-Autostart-enabled=true\n/);
  assert.match(entry, /\nStartupNotify=false\n/);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(configHome, 'autostart')).mode & 0o777, 0o700);

  const before = statSync(path).ino;
  syncAutostart(true, configHome, '/opt/ezrabot/ezrabot');
  assert.equal(statSync(path).ino, before, 'the same entry is not rewritten');
  syncAutostart(false, configHome, '/opt/ezrabot/ezrabot');
  assert.deepEqual(readdirSync(join(configHome, 'autostart')), []);
  syncAutostart(false, configHome, '/opt/ezrabot/ezrabot');
});

test('Exec arguments are quoted only when needed, following the desktop entry rules', () => {
  assert.equal(execArg('/opt/ezrabot/ezrabot'), '/opt/ezrabot/ezrabot');
  assert.equal(execArg('/home/ana/Mes Apps/ezrabot'), '"/home/ana/Mes Apps/ezrabot"');
  assert.equal(execArg('/home/ana/100%'), '/home/ana/100%%');
  assert.equal(execArg('/a/$x"y'), '"/a/\\\\$x\\\\"y"');
  assert.throws(() => execArg('/a\nb'), RangeError);
});
