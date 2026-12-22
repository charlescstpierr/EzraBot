// The real widget window under Electron (Ozone headless, no display): readiness, sender checks, trusted keys,
// failures, and what the person and a screen reader get with reduced motion, more contrast and zoom.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { runtime } from './support';
import type { PilotKind } from '../src/desktop-pilot';
import type { DictationView } from '../src/dictation';
import { widgetDetails } from '../src/widget-drawing';

type Page = {
  view: string; name: string; status: string; reply: string; live: string; buttons: string[]; unnamed: string[];
  stopInside: boolean; details: string[]; focused: string | null;
};
type Seen = {
  ready: number; failed: number; closed: number; drafts: string[]; commands: string[]; idlePeriods: (number | null)[]; pressed: (number | null)[]; shown: (string | null)[]; windows: number;
  page: unknown; strangerHeard: number; questions: string[]; hidden: string[]; decisions: [string, boolean][];
};

async function widget(scenario: string, screen = '1280,800'): Promise<Seen> {
  const flags = ['--no-sandbox', '--ozone-platform=headless', `--ozone-override-screen-size=${screen}`];
  const child = spawn(runtime, [join(__dirname, 'widget-host.js'), ...flags, scenario], {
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
  assert.deepEqual(page.buttons, ['face', 'interrupt', 'dictate', 'more', 'stop'],
    'the panel is folded; the Bot thinks, so its turn can be cut; the microphone is closed, so « Dicter »; no share is running, so no share stop');
  assert.deepEqual(page.unnamed, [], 'every visible button has a name');
  assert.equal(page.live, 'Mino : Réfléchit…');
  assert.equal(page.stopInside, true);
  assert.deepEqual(page.details, [
    'Observer : Fermé', 'Guider : Fermé', 'Agir : Fermé', 'Fenêtre : Aucune fenêtre partagée', 'Micro : Coupé',
    'Envois : Vos messages vont à Mino quand vous les envoyez. Aucune image ni aucun son ne part.',
  ]);
});

test('while the pilot runs, the panel says that the screen goes to the model; without it, that no image leaves', () => {
  const sent = (pilot: PilotKind) => widgetDetails({
    botName: 'Mino', share: 'idle', held: false, pilot, dictation: { listening: false, closing: false } as DictationView,
  }).find(line => line.label === 'Envois')?.value ?? '';
  assert.match(sent('idle'), /Aucune image ni aucun son ne part\./);
  assert.match(sent('stopping'), /Aucune image ni aucun son ne part\./);
  assert.match(sent('consenting'), /Si vous acceptez dans GNOME, Mino enverra des images de votre écran à son modèle/);
  assert.match(sent('acting'), /Pour vous répondre, Mino envoie des images de votre écran à son modèle\. Aucun son ne part\./);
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
  const script = await widget('untrusted');
  assert.deepEqual([script.commands, script.decisions], [[], []], 'a script click or key in the page sends nothing');
  const stranger = await widget('stranger');
  assert.equal(stranger.strangerHeard, 0, 'another window cannot stop, show or resize the widget, nor confirm a gesture');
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
  assert.deepEqual(before.buttons, ['face', 'interrupt', 'dictate', 'more', 'stop']);
  assert.deepEqual(before.unnamed, []);
  assert.deepEqual(seen.commands, ['stop']);
  assert.equal(typeof seen.pressed[0], 'number', 'main gets the time of the press');
  assert.equal(after.stopping, 'true');
  assert.equal(after.status, 'Escapade à Québec · Arrêt demandé');
  assert.ok(!after.buttons.includes('interrupt'), 'no second stop to press while the first is under way');
});

test('while the Bot acts on the desktop, every view shows « Arrêter le Bot »; a real click sends it and hides it at once', async () => {
  const seen = await widget('pilot');
  const { icon, panel, after } = seen.page as { icon: Page; panel: Page; after: Page };
  assert.deepEqual(icon.buttons, ['face', 'stop-pilot', 'stop'], 'reduced to an icon, both stops stay in view');
  assert.equal(panel.status, 'Escapade à Québec · Agit…');
  assert.equal(panel.live, 'Mino : Agit…');
  assert.ok(panel.details.includes('Agir : Le Bot agit sur le bureau'), panel.details.join(' | '));
  assert.deepEqual([panel.unnamed, panel.buttons.slice(0, 2)], [[], ['face', 'stop-pilot']]);
  assert.deepEqual(seen.commands, ['stop-pilot']);
  assert.ok(!after.buttons.includes('stop-pilot'), 'no second press while main stops the session');
  assert.ok(after.buttons.includes('stop'), 'the mode’s own stop stays');
});

test('a real click on the red square while the Bot acts hides « Arrêter le Bot » at once, before main answers', async () => {
  const seen = await widget('pilot-quit');
  const { before, after } = seen.page as { before: Page; after: Page };
  assert.ok(before.buttons.includes('stop-pilot'));
  assert.deepEqual(seen.commands, ['stop']);
  assert.equal(after.status, 'Escapade à Québec · Arrêt demandé');
  assert.ok(!after.buttons.includes('stop-pilot'), 'the quit stops the pilot too: no second stop to press while the first is under way');
});

test('when the person holds the PC, the panel says so and offers to give it back, not to take it again', async () => {
  const page = (await widget('held')).page as Page;
  assert.equal(page.view, 'panel');
  assert.ok(page.buttons.includes('restore'));
  assert.ok(!page.buttons.includes('takeover'));
  assert.ok(page.details.includes('Agir : Fermé : vous avez la main'), page.details.join(' | '));
  assert.deepEqual(page.unnamed, []);
});

test('« Dicter » says in which idle period of the pilot it was pressed, and says none for a press made before the page knew it', async () => {
  const seen = await widget('dicter');
  assert.deepEqual([seen.commands, seen.idlePeriods], [Array(5).fill('dictate'), [null, 0, null, null, 2]]);
});

test('while the microphone listens, the widget says « Écoute… », « Terminer » replaces « Dicter », and a final draft can be sent but not edited', async () => {
  const seen = await widget('listening');
  const page = seen.page as Page & { readOnly: boolean; value: string; sendDisabled: boolean; finish: string };
  assert.equal(page.status, 'Escapade à Québec · Écoute…');
  assert.equal(page.live, 'Mino : Écoute…');
  assert.ok(page.buttons.includes('mute') && !page.buttons.includes('dictate'), '« Terminer » replaces « Dicter »');
  assert.equal(page.finish, 'Terminer la dictée');
  assert.deepEqual([page.readOnly, page.value, page.sendDisabled], [true, 'Bonjour Mino', false], 'no speech pending: « Envoyer » is ready, the field waits');
  assert.ok(page.details.includes('Micro : Ouvert : la dictée écoute'));
  assert.deepEqual([seen.commands, seen.shown], [['send-draft'], ['Bonjour Mino']], '« Envoyer » carries the draft the person sees');
});

test('while the microphone listens for a stop, every view says it is open and offers « Couper le micro »; a failure is said in words', async () => {
  type Muted = Page & { mute: string; icons: boolean[]; notice: string; overlaps: string[] };
  const seen = await widget('stop-words');
  const { icon, panel, failed, asked } = seen.page as { icon: Muted; panel: Muted; failed: Muted; asked: Page & { hint: string; whole: boolean } };
  assert.deepEqual([icon.buttons, icon.mute, icon.icons], [['face', 'stop-pilot', 'mute', 'stop'], 'Couper le micro', [false, true]]);
  assert.equal(panel.status, 'Escapade à Québec · Agit… · Micro ouvert');
  assert.equal(panel.live, 'Mino : Agit… · Micro ouvert');
  assert.ok(panel.buttons.includes('dictate'), '« Dicter » stays');
  assert.ok(panel.details.includes('Micro : Ouvert : écoute seulement « arrête » et « stop »'), panel.details.join(' | '));
  assert.deepEqual([icon.overlaps, panel.overlaps, failed.overlaps], [[], [], []], 'every button keeps its size, and none covers the status');
  assert.deepEqual(seen.commands, ['mute']);
  assert.deepEqual([failed.status, failed.notice, failed.buttons.includes('mute')], ['Escapade à Québec · Agit… · Voix en panne',
    'Le micro ne marche plus. Pour l’arrêter : bougez la souris, pressez Ctrl+Alt+B ou cliquez sur « Arrêter le Bot ».', false]);
  assert.ok(failed.buttons.includes('stop-pilot') && failed.stopInside, 'the other stops stay');
  assert.match(asked.hint, /^Le micro ne marche plus\. Pour l’arrêter : cliquez sur « Arrêter le Bot »\. /u, 'a question hides the draft and its notice');
  assert.ok(asked.live.includes(asked.hint) && asked.whole && asked.buttons.includes('stop-pilot'), 'a screen reader hears it, and the question stays whole');
});

test('the draft is the keyboard: real keys edit it and reach main, main’s echo leaves the caret alone, Échap leaves the field, Ctrl+Entrée sends', async () => {
  const seen = await widget('draft');
  const { clicked, typed, afterEcho, afterEscape } = seen.page as { clicked: boolean[]; typed: string; afterEcho: string; afterEscape: Page };
  assert.deepEqual(clicked, [true, true], 'each real click gave the draft the keyboard before the keys that follow it');
  assert.equal(typed, 'Bonjour Zoé', 'Ctrl+Fin and Retour arrière edit the field: the widget lets the editing keys through');
  assert.equal(seen.drafts.at(-1), 'Bonjour Zoé');
  assert.equal(afterEcho, 'Bonjour Zoé', 'a late echo of main does not undo what the person is typing');
  assert.equal(afterEscape.focused, 'face', 'Échap in the field leaves it');
  assert.deepEqual(seen.commands, ['send-draft'], 'Échap in the field never stops the mode; Ctrl+Entrée is « Envoyer »');
  assert.deepEqual(seen.shown, ['Bonjour Zoé'], 'with the text the person typed and sees');
});

test('the pilot’s question says what the Bot wants, with « Refuser » and « Confirmer »; a press before they open, or begun before, confirms nothing', async () => {
  const seen = await widget('question');
  const { card, pressed, early, focused, refuseEvents, closed, contrast, after } = seen.page as {
    card: Page & { text: string; role: string; label: string; disabled: boolean[]; animation: string; muted: boolean };
    pressed: boolean; early: number; focused: string; refuseEvents: string[]; closed: Page; contrast: boolean; after: Page;
  };
  assert.deepEqual(seen.questions, ['q1'], 'the page tells main once that the person can see the question');
  assert.deepEqual([card.role, card.label], ['group', 'Le Bot demande votre accord : Envoyer']);
  assert.match(card.text, /Envoyer le courriel « Souper de samedi » à Léa\s+Clic gauche\s+Ctrl\+Alt\+O confirme aussi\. Sans réponse, le geste est refusé\.\s+Refuser\s+Confirmer/);
  assert.ok(card.live.startsWith('Le Bot demande votre accord : Envoyer. Envoyer le courriel « Souper de samedi » à Léa.'), card.live);
  assert.equal(card.status, 'Escapade à Québec · Attend votre accord');
  assert.ok(card.buttons.includes('stop') && card.buttons.includes('stop-pilot') && card.stopInside, 'both stops stay in view');
  assert.ok(!card.buttons.includes('open-thread'), 'the panel makes room for the question');
  assert.deepEqual([card.unnamed, card.disabled, card.animation, card.muted], [[], [true, true], 'none', true]);
  assert.equal(pressed, true);
  assert.equal(early, 0, 'a click while they are closed, and one that began then, decide nothing');
  assert.notEqual(focused, 'confirm');
  assert.deepEqual(refuseEvents, ['pointerdown', 'pointerup'], 'the last click reached « Refuser » before the question closed');
  assert.deepEqual(seen.decisions, [['q1', true]], 'one answer, however many clicks');
  assert.ok(!closed.buttons.includes('confirm') && !closed.buttons.includes('refuse'));
  assert.equal(closed.live, 'Confirmé. Lâchez la souris : le Bot continue quand elle est immobile.');
  assert.equal(contrast, true, 'more contrast darkens the small text');
  assert.ok(after.buttons.includes('open-thread'), 'the panel comes back');
  assert.deepEqual(seen.commands, []);
});

test('keyboard: a question leaves the focus where it was, « Refuser » comes before « Confirmer », and Échap refuses without stopping the mode', async () => {
  const seen = await widget('question-keys');
  const { kept, page, order } = seen.page as { kept: string; page: Page; order: string[] };
  assert.equal(kept, 'face');
  assert.ok(page.buttons.includes('refuse') && page.buttons.includes('confirm'), 'the question shows even when the widget is an icon');
  assert.deepEqual(order.slice(-2), ['refuse', 'confirm']);
  assert.deepEqual([seen.decisions, seen.commands], [[['q1', false]], []]);
});

test('only a press begun on « Confirmer » while this question is open confirms: a key, a finger, another question or a lost window lends it nothing', async () => {
  const seen = await widget('question-presses');
  const heard = seen.page as Record<string, [string, boolean][]>;
  const answers = Object.fromEntries(Object.entries(heard).map(([name, decisions]) => [name, decisions.map(([, confirm]) => confirm)]));
  assert.deepEqual(answers, {
    'mouse held since before, then a key': [],
    'mouse held since the question before': [],
    'Enter held since before, then a key': [],
    'finger held since before, then a key': [],
    'finger the system took away': [],
    'mouse held while the window lost the keyboard': [],
    Return: [true], Space: [true], finger: [true], mouse: [true],
    'Escape, still held once the question is closed': [false],
  });
  assert.deepEqual(seen.commands, [], 'the Échap that refused does not go on to stop the mode');
});

test('while a question waits, « Reprendre la main » stays in view, even from the icon, and a real click sends it', async () => {
  const seen = await widget('question-takeover');
  const { page, whole, after } = seen.page as { page: Page; whole: boolean; after: Page };
  assert.deepEqual(page.buttons, ['face', 'stop-pilot', 'stop', 'refuse', 'confirm', 'takeover'],
    'the rest of the panel makes room for the question');
  assert.equal(whole, true);
  assert.deepEqual([seen.commands, seen.decisions], [['takeover'], []]);
  assert.ok(!after.buttons.includes('takeover'), 'it hides at once, before main answers');
});

test('on a small screen a long summary scrolls and the buttons stay in view; a question that does not fit is never said to be shown', async () => {
  type Try = { zoom: number; shown: boolean; inScreen: boolean; whole: boolean; summary: { seen: number; all: number } };
  const small = (await widget('question-room', '800,480')).page as Try[];
  assert.deepEqual(small.map(({ zoom, shown }) => [zoom, shown]), [[1, true], [1.25, true], [1.5, false], [2, false]]);
  const wider = (await widget('question-room', '1024,540')).page as Try[];
  assert.deepEqual(wider.map(({ zoom, shown }) => [zoom, shown]), [[1, true], [1.25, true], [1.5, true], [2, false]]);
  for (const { zoom, shown, inScreen, whole, summary } of [...small, ...wider]) {
    assert.ok(inScreen, `the window at ${zoom} fits the screen`);
    if (!shown) continue;
    assert.ok(whole, `every part and button is in view at ${zoom}`);
    assert.ok(summary.seen >= 38, `at least two lines of the summary show at ${zoom}`);
  }
  assert.ok(wider[2]!.summary.seen < wider[2]!.summary.all, 'the summary scrolls');
});

test('a zoom that pushes an open question out of view tells main, and so does its return', async () => {
  const { before, zoomed, after } = (await widget('question-zoomed', '800,480')).page as {
    before: { shown: number; hidden: number }; zoomed: { shown: number; hidden: number }; after: { lastShown: boolean; zoom: number };
  };
  assert.deepEqual(before, { shown: 1, hidden: 0 });
  assert.ok(zoomed.hidden > zoomed.shown - 1 && zoomed.hidden > 0, `out of view last: ${JSON.stringify(zoomed)}`);
  assert.deepEqual(after, { lastShown: true, zoom: 1 });
});

test('« Le Bot agit » says that the mouse stops the Bot, except while a question waits', async () => {
  const [acting, asking, after] = (await widget('indicator')).page as string[];
  assert.match(acting!, /Bougez la souris pour reprendre la main/);
  assert.match(asking!, /votre souris n’arrête pas le Bot/);
  assert.doesNotMatch(asking!, /Bougez la souris/);
  assert.match(asking!, /Ctrl\+Alt\+B arrête aussi le Bot/, 'the stops that still work stay on screen');
  assert.equal(after, acting);
});
