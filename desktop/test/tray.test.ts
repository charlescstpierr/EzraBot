import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesktopSettings } from '../src/desktop-settings';
import type { PilotKind } from '../src/desktop-pilot';
import { settingItems } from '../src/tray';

const SETTINGS: DesktopSettings = { keepInBackground: true, notifications: true, startAtLogin: false, localDictation: false };

/** The tray's checkboxes on a pilot in `kind`, clicked as Electron does: the item is already flipped when `click` runs. */
function click(kind: PilotKind, label: string) {
  const toggled: [keyof DesktopSettings, boolean][] = [];
  let rebuilt = 0;
  const items = settingItems(SETTINGS, { onToggle: (key, value) => toggled.push([key, value]), pilot: { kind: () => kind, start() {}, stop() {} } }, () => { rebuilt++; });
  const item = items.find(entry => entry.label === label)!;
  item.click!({ checked: !item.checked } as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);
  return { toggled, rebuilt };
}

// #443: these are the settings `/api/desktop/settings` refuses while the pilot may click. A click there may be the Bot's.
test('while the desktop pilot may click, a tray setting does not change and its checkbox shows the saved value again', () => {
  for (const kind of ['consenting', 'acting', 'stopping'] as const) {
    for (const label of ['Rester en arrière-plan à la fermeture', 'Notifications système', 'Démarrer à la connexion']) {
      assert.deepEqual(click(kind, label), { toggled: [], rebuilt: 1 }, `${kind} ${label}`);
    }
  }
});

test('once the pilot is idle, a tray setting changes as clicked', () => {
  assert.deepEqual(click('idle', 'Démarrer à la connexion'), { toggled: [['startAtLogin', true]], rebuilt: 0 });
  assert.deepEqual(click('idle', 'Notifications système'), { toggled: [['notifications', false]], rebuilt: 0 });
});
