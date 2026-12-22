import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesktopEffect } from '../src/desktop-pilot.js';
import { gravest, judge, type JudgedAct } from '../src/desktop-sensitive.js';
import { ORDINARY, SENSITIVE, type Named } from './fixtures/desktop-gestures.js';

const kind = ({ field, line, ...act }: Named) => judge(act, field, line).kind;
const name = ({ action, target, keys }: Named) => `${action} ${keys ? `${keys.join('+')} ` : ''}${target}`;
const effect = (act: JudgedAct, field = '', line = ''): DesktopEffect | null => {
  const judged = judge(act, field, line);
  return judged.kind === 'sensitive' ? judged.effect : null;
};
const click = (target: string) => effect({ action: 'click', target });

test('ordinary work asks nothing, but for the false questions we know', () => {
  assert.deepEqual(ORDINARY.filter(act => kind(act) !== 'ordinary').map(name), [
    'click article « Comment supprimer un fichier sous Linux »', 'click courriel « Facture à payer avant vendredi »', 'click fil « Confirmation de votre rendez-vous »',
    'double_click dossier Achats 2026', 'keys enter champ de destination', 'click Install guide link',
  ]);
});

test('a sensitive gesture that the Bot declares ordinary still asks, but for the ones we know the words miss', () => {
  assert.deepEqual(SENSITIVE.filter(act => kind(act) === 'ordinary').map(name), ['click Donner 5 $']);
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
  assert.deepEqual([gravest('other', 'pay'), gravest('delete', 'send'), gravest('send', 'send')], ['pay', 'delete', 'send']);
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

test('what the words cannot catch: a wrong target passes', () => {
  assert.equal(click('bouton bleu en bas à droite'), null);
  assert.equal(effect({ action: 'keys', keys: ['enter'], target: 'champ de recherche' }), null, 'even if the field is in fact a message');
});
