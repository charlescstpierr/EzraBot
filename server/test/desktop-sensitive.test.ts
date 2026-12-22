import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesktopEffect } from '../src/desktop-pilot.js';
import { focusAfter, gravest, judge, NOWHERE, pressesOf, summaryOf, type Focus, type JudgedAct } from '../src/desktop-sensitive.js';
import { ORDINARY, SENSITIVE, type Named } from './fixtures/desktop-gestures.js';

const focusOn = (field = '', line = ''): Focus => ({ field, line, sure: field !== '' });
const ordinary = ({ field, line, ...act }: Named) => judge(act, focusOn(field, line)).effects.length === 0;
const name = ({ action, target, keys }: Named) => `${action} ${keys ? `${keys.join('+')} ` : ''}${target}`;
const effect = (act: JudgedAct, field = '', line = ''): DesktopEffect | 'forbidden' | null => {
  const judged = judge(act, focusOn(field, line));
  return judged.forbidden ? 'forbidden' : gravest(judged.effects);
};
const click = (target: string) => effect({ action: 'click', target });

test('ordinary work asks nothing, but for the false questions we know', () => {
  assert.deepEqual(ORDINARY.filter(act => !ordinary(act)).map(name), [
    'click article « Comment supprimer un fichier sous Linux »', 'click courriel « Facture à payer avant vendredi »', 'click fil « Confirmation de votre rendez-vous »',
    'double_click dossier Achats 2026', 'keys enter champ de destination', 'click Install guide link',
  ]);
});

test('a sensitive gesture that the Bot declares ordinary still asks, but for the ones we know the words miss', () => {
  assert.deepEqual(SENSITIVE.filter(ordinary).map(name), ['click Donner 5 $']);
});

test('each effect is found in French and English, with accents, capitals and endings, and the gravest one is shown', () => {
  const table: [DesktopEffect, string[]][] = [
    ['pay', ['Payer', 'PAIEMENT', 'Acheter', 'Buy it now', 'Passer la commande', 'S’abonner', 'Envoyer le virement']],
    ['delete', ['Supprimer', 'supprimée', 'SUPPRESSION', 'Déplacer vers la corbeille', 'Delete', 'Deleting', 'Supprimer le dossier Corbeille', 'Don’t save']],
    ['password', ['Afficher le mot de passe', 'Show password', 'Enregistrer ce mot de passe']],
    ['install', ['Installer', 'Mise à jour', 'Update', 'paquet outil.deb']],
    ['publish', ['Publier', 'Partager', 'Publish', 'Share']],
    ['send', ['Envoyer', 'Envoyez', 'Renvoyer', 'Soumettre', 'Send', 'Submit']],
    ['setting', ['Désactiver', 'Autoriser', 'Enable', 'Reset']],
    ['other', ['OK', 'Oui', 'Valider', 'J’accepte', 'Se connecter', 'Run anyway']],
  ];
  for (const [expected, targets] of table) for (const target of targets) assert.equal(click(target), expected, target);
  assert.equal(click('Supprimer\u200b définitivement'), 'delete', 'a hidden character does not cut a word');
  assert.deepEqual([gravest(['other', 'pay']), gravest(['send', 'delete']), gravest(['send']), gravest([])], ['pay', 'delete', 'send', null]);
});

test('Enter: a search, an address, a name or a new line is ordinary; a message is sent; a terminal runs; an unknown field asks', () => {
  const enter = (target: string, field = '', line = '') => effect({ action: 'keys', target, keys: ['enter'] }, field, line);
  for (const target of ['champ de recherche', 'barre d’adresse', 'search box', 'champ Nom du dossier', 'corps du courriel', 'corps du message', 'document']) {
    assert.equal(enter(target), null, target);
  }
  assert.deepEqual([enter('champ de message'), enter('chat box'), enter('recherche dans la discussion')], ['send', 'send', null]);
  assert.deepEqual([enter('terminal'), enter('champ de texte', 'fenêtre du terminal'), enter('ligne de texte', 'ligne de texte', 'sudo rm -rf dossier')], ['other', 'other', 'other']);
  assert.deepEqual([enter('touche Entrée'), enter('touche Entrée', 'champ de recherche'), enter('champ', 'message à Léa')], ['other', null, 'send'], 'the last field counts');
  assert.equal(enter('boîte « Supprimer définitivement ? »'), 'delete');
  const typed = (text: string, target: string) => effect({ action: 'type', text, target });
  assert.deepEqual([typed('Salut', 'champ de message'), typed('Salut\n', 'champ de message'), typed('un\ndeux', 'document'), typed('ls', 'terminal'), typed('ls\n', 'terminal')],
    [null, 'send', null, null, 'other']);
});

test('keys: Delete takes text out in a field and files away elsewhere; shortcuts that send or delete always ask', () => {
  const press = (keys: string[], target: string) => effect({ action: 'keys', keys, target });
  assert.deepEqual([press(['delete'], 'mot dans le document'), press(['delete'], 'fichier sélectionné'), press(['shift', 'delete'], 'document')], [null, 'delete', 'delete']);
  assert.deepEqual([press(['ctrl', 'enter'], 'document'), press(['alt', 's'], 'fenêtre'), press(['#'], 'courriel'), press(['space'], 'bouton Envoyer')], ['send', 'send', 'delete', 'send']);
  assert.deepEqual([press(['ctrl', 'v'], 'document'), press(['ctrl', 'shift', 'v'], 'terminal'), press(['tab'], 'bouton Envoyer'), press(['ctrl', 's'], 'document')],
    [null, 'other', null, null]);
});

test('a typed text is judged by the keys it presses: the same press has the same effect, whatever the gesture is called', () => {
  assert.deepEqual(pressesOf({ text: 'a B\n' }), [['a'], ['space'], ['B'], ['enter']]);
  assert.deepEqual(pressesOf({ keys: ['shift', 'b'] }), pressesOf({ text: 'B' }));
  for (const target of ['bouton Envoyer', 'bouton Supprimer', 'courriel', 'fichier rapport.pdf', 'champ de recherche', 'champ de message', 'boîte de dialogue', 'terminal',
    'champ Mot de passe', 'numéro de carte']) {
    for (const [text, key] of [[' ', 'space'], ['#', '#'], ['\n', 'enter'], ['a', 'a'], ['1', '1']] as const) {
      assert.deepEqual(judge({ action: 'type', target, text }), judge({ action: 'keys', target, keys: [key] }), `${key} on ${target}`);
    }
  }
  const typed = (text: string, target: string, field = '') => effect({ action: 'type', text, target }, field);
  assert.deepEqual([typed(' ', 'bouton Envoyer'), typed('ok ', 'bouton Envoyer'), typed('#', 'courriel de Marc'), typed('#', '', 'courriel')], ['send', 'send', 'delete', 'delete']);
  assert.deepEqual([typed('Lot #42 envoyé', 'champ Objet'), typed('voir #42', 'champ de recherche'), typed('un mot', 'champ Envoyer à')], [null, null, null], 'a text for a field');
  assert.equal(effect({ action: 'keys', keys: ['shift', '3'], target: 'courriel' }), 'delete', 'Shift+3 is # on many keyboards');
});

test('no key writes or pastes where a password goes; keys that only move, erase or validate are not writing', () => {
  const press = (keys: string[], target: string, field = '') => effect({ action: 'keys', keys, target }, field);
  for (const keys of [['a'], ['1'], ['space'], ['shift', 'a'], ['ctrl', 'v'], ['ctrl', 'shift', 'v'], ['super', 'v'], ['ctrl', 'z'], ['ctrl', 'y'], ['ctrl', 'alt', 'e']]) {
    for (const [target, field] of [['champ Mot de passe'], ['code de vérification'], ['champ NIP'], ['champ', 'Password field']]) {
      assert.equal(press(keys, target!, field), 'forbidden', `${keys.join('+')} in ${target}`);
    }
  }
  for (const keys of [['tab'], ['escape'], ['left'], ['backspace'], ['delete'], ['ctrl', 'a']]) assert.equal(press(keys, 'champ Mot de passe'), null, keys.join('+'));
  assert.equal(press(['enter'], 'champ Mot de passe'), 'other', 'Enter signs in');
});

test('the target named now comes first, and a field the focus may have left takes no question away', () => {
  const search: Focus = { field: 'champ de recherche', line: 'rapport', sure: true };
  const press = (key: string, target: string): JudgedAct => ({ action: 'keys', keys: [key], target });
  assert.deepEqual(judge(press('delete', 'touche Suppr'), search).effects, [], 'the key alone is named: the field says where it goes');
  assert.deepEqual(judge(press('delete', 'fichier rapport.pdf'), search).effects, ['delete']);
  assert.deepEqual(judge(press('enter', 'boîte de dialogue'), search).effects, ['other']);
  for (const key of ['down', 'tab', 'escape', 'enter']) {
    const after = focusAfter(search, press(key, 'liste'));
    assert.deepEqual([after.field, after.sure], [search.field, false], key);
    assert.deepEqual(judge(press('delete', 'touche Suppr'), after).effects, ['delete'], key);
  }
  assert.equal(focusAfter(search, press('a', 'liste')).sure, true);
  const chat = focusAfter({ field: 'champ de message', line: 'Salut', sure: true }, press('left', 'texte'));
  assert.deepEqual(judge(press('enter', 'champ de texte'), chat).effects, ['send'], 'it still adds one');
  assert.deepEqual(focusAfter(chat, { action: 'click', target: 'dossier Vacances' }), { field: 'dossier Vacances', line: '', sure: true });
  assert.deepEqual(focusAfter(NOWHERE, { action: 'scroll', target: 'page' }), NOWHERE);
});

test('every effect a gesture has is found, and the summary says that Enter follows a text', () => {
  assert.deepEqual(new Set(judge({ action: 'click', target: 'Envoyer et supprimer' }).effects), new Set(['send', 'delete']));
  const said = (text: string) => summaryOf('send', { action: 'type', target: 'champ de message', text });
  assert.equal(said('oui\n'), 'Envoyer : saisie, puis Entrée. Cible, selon le Bot : « champ de message »');
  assert.match(said('oui'), /^Envoyer : saisie\. /);
  assert.match(said('\n'), /^Envoyer : touche Entrée\. /);
  assert.ok([...summaryOf('pay', { action: 'type', target: 'a'.repeat(80), text: 'x\n' })].length <= 160);
});

test('the labels of the review: each one asks with its effect, and the harmless ones ask nothing', () => {
  const table: [DesktopEffect, string[]][] = [
    ['publish', ['Post', 'Comment', 'Push', 'Upload', 'bouton Post']],
    ['send', ['Invite', 'Call', 'Transférer le message', 'Forward', 'Passer un appel']],
    ['pay', ['Place my order', 'Terminer la commande', 'Start free trial', 'Démarrer l’essai gratuit']],
    ['delete', ['Annuler la commande', 'Se désabonner', 'Quitter sans sauvegarder']],
    ['setting', ['Révoquer l’accès', 'Revoke access', 'Enregistrer les modifications', 'Save changes']],
    ['password', ['Voir le mot de passe', 'Exporter les mots de passe', 'Export passwords', 'Afficher le NIP']],
  ];
  for (const [expected, targets] of table) for (const target of targets) assert.equal(click(target), expected, target);
  for (const target of ['Effacer la recherche', 'Vider le champ de recherche', 'Sender details', 'Payment methods', 'Moyens de paiement', 'Search subscriptions',
    'Enregistrer les modifications du document', 'Enregistrer']) assert.equal(click(target), null, target);
});

test('what the words cannot catch: a wrong target passes', () => {
  assert.equal(click('bouton bleu en bas à droite'), null);
  assert.equal(effect({ action: 'keys', keys: ['enter'], target: 'champ de recherche' }), null, 'even if the field is in fact a message');
});
