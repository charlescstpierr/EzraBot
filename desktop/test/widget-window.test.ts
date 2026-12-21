// The real widget window under Electron (Ozone headless, no display): readiness, sender checks, trusted keys,
// failures, and what the person and a screen reader get with reduced motion, more contrast and zoom.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { runtime } from './support';

type Page = {
  view: string; name: string; status: string; reply: string; live: string; buttons: string[]; unnamed: string[];
  stopInside: boolean; details: string[]; focused: string | null;
};
type Seen = { ready: number; failed: number; closed: number; commands: string[]; pressed: (number | null)[]; windows: number; page: unknown; strangerHeard: number };

async function widget(scenario: string): Promise<Seen> {
  const child = spawn(runtime, [join(__dirname, 'widget-host.js'), '--no-sandbox', '--ozone-platform=headless', scenario], {
    env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  await new Promise(resolve => child.once('exit', resolve));
  const line = out.split('\n').find(l => l.startsWith('{"ready"'));
  assert.ok(line, `no result from the widget host: ${out}`);
  return JSON.parse(line) as Seen;
}

test('the widget shows the Bot, the thread, what it does, and a named stop; a screen reader hears the activity', async () => {
  const seen = await widget('draw');
  const page = seen.page as Page;
  assert.equal(seen.ready, 1);
  assert.deepEqual([page.view, page.name, page.status], ['bar', 'Mino', 'Escapade à Québec · Réfléchit…']);
  assert.deepEqual(page.buttons, ['face', 'interrupt', 'more', 'stop'], 'the panel is folded; the Bot thinks, so its turn can be cut; no share is running, so no share stop');
  assert.deepEqual(page.unnamed, [], 'every visible button has a name');
  assert.equal(page.live, 'Mino : Réfléchit…');
  assert.equal(page.stopInside, true);
  assert.deepEqual(page.details, [
    'Observer : Fermé', 'Guider : Fermé', 'Agir : Fermé', 'Fenêtre : Aucune fenêtre partagée', 'Micro : Coupé',
    'Envois : Vos messages écrits vont à Mino. Aucune image ni aucun son ne part.',
  ]);
});

test('reduced to an icon while a window is shared, the widget keeps both stops in view', async () => {
  const page = (await widget('icon-sharing')).page as Page;
  assert.deepEqual([page.view, page.buttons], ['icon', ['face', 'share-stop', 'stop']]);
  assert.equal(page.stopInside, true);
});

test('keyboard: Tab reaches the Bot, Entrée opens the panel at once, Échap closes the panel, then stops the mode', async () => {
  const seen = await widget('keys');
  const { first, afterEnter, afterEscape } = seen.page as { first: string; afterEnter: Page; afterEscape: Page };
  assert.equal(first, 'face');
  assert.equal(afterEnter.view, 'panel', 'the panel opens before main answers');
  assert.ok(afterEnter.buttons.includes('open-thread'));
  assert.equal(afterEscape.view, 'bar', 'a first Échap folds the panel and keeps the mode');
  assert.deepEqual(seen.commands, ['view:panel', 'view:bar', 'stop']);
});

test('a long thread title is cut, never the activity: « Réfléchit… » stays whole', async () => {
  const page = (await widget('long-title')).page as { status: string; activityWhole: boolean };
  assert.equal(page.status, 'Préparer la réunion de lundi avec toute l’équipe · Réfléchit…');
  assert.equal(page.activityWhole, true);
});

test('the application menu’s shortcuts do nothing in the widget', async () => {
  assert.deepEqual((await widget('menu')).page, { clicks: [] });
});

test('« Afficher le widget » before its page listens shows nothing: no stop on screen that cannot stop', async () => {
  assert.deepEqual((await widget('reveal-early')).page, { visibleBeforeReady: false });
});

test('only real input from the widget’s own page is heard', async () => {
  assert.deepEqual((await widget('untrusted')).commands, [], 'a script click or key in the page sends nothing');
  const stranger = await widget('stranger');
  assert.equal(stranger.strangerHeard, 0, 'another window cannot stop, show or resize the widget');
  assert.ok((stranger.page as { width: number }).width < 900);
});

test('a renderer crash fails the widget; the person closing it is reported; closing from main reports nothing', async () => {
  const crash = await widget('crash');
  assert.equal(crash.failed, 1);
  assert.deepEqual([(await widget('person-closes')).closed, (await widget('person-closes-loading')).closed], [1, 1]);
  const closed = await widget('main-closes');
  assert.deepEqual([closed.closed, closed.failed, closed.windows], [0, 0, 0]);
});

test('reduced motion stops the activity pulse; more contrast darkens the secondary text', async () => {
  assert.deepEqual((await widget('motion')).page, { moving: 'ez-pulse', reduced: 'none' });
  assert.deepEqual((await widget('contrast')).page, { normalDiffers: true, moreSame: true });
});

test('Ctrl+= zooms the widget and its window grows: the stop stays whole', async () => {
  const page = (await widget('zoom')).page as Page & { zoom: number; grew: boolean };
  assert.equal(page.zoom, 1.5);
  assert.equal(page.grew, true);
  assert.equal(page.stopInside, true);
});

test('while the Bot replies, « Interrompre la réponse » shows; a real click on the stop says « Arrêt demandé » at once, before main answers', async () => {
  const seen = await widget('stopping');
  const { before, after } = seen.page as { before: Page; after: Page & { stopping: string } };
  assert.deepEqual(before.buttons, ['face', 'interrupt', 'more', 'stop']);
  assert.deepEqual(before.unnamed, []);
  assert.deepEqual(seen.commands, ['stop']);
  assert.equal(typeof seen.pressed[0], 'number', 'main gets the time of the press');
  assert.equal(after.stopping, 'true');
  assert.equal(after.status, 'Escapade à Québec · Arrêt demandé');
  assert.ok(!after.buttons.includes('interrupt'), 'no second stop to press while the first is under way');
});

test('when the person holds the PC, the panel says so and offers to give it back, not to take it again', async () => {
  const page = (await widget('held')).page as Page;
  assert.equal(page.view, 'panel');
  assert.ok(page.buttons.includes('restore'));
  assert.ok(!page.buttons.includes('takeover'));
  assert.ok(page.details.includes('Agir : Fermé : vous avez la main'), page.details.join(' | '));
  assert.deepEqual(page.unnamed, []);
});
