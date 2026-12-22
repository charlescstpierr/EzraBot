import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesktopEffect } from '../src/desktop-pilot.js';
import { focusAfter, gravest, judge, NOWHERE, pressesOf, summaryOf, type Focus, type JudgedAct } from '../src/desktop-sensitive.js';
import { ORDINARY, SENSITIVE, type Named } from './fixtures/desktop-gestures.js';

const focusOn = (field = '', line = ''): Focus => ({ names: field === '' ? [] : [field], line, sure: field !== '' });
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
  const search: Focus = { names: ['champ de recherche'], line: 'rapport', sure: true };
  const press = (key: string, target: string): JudgedAct => ({ action: 'keys', keys: [key], target });
  assert.deepEqual(judge(press('delete', 'touche Suppr'), search).effects, [], 'the key alone is named: the field says where it goes');
  assert.deepEqual(judge(press('delete', 'fichier rapport.pdf'), search).effects, ['delete']);
  assert.deepEqual(judge(press('enter', 'boîte de dialogue'), search).effects, ['other']);
  for (const key of ['down', 'escape', 'enter']) {
    const after = focusAfter(search, press(key, 'liste'));
    assert.deepEqual([after.names, after.sure], [['champ de recherche', 'liste'], false], key);
    assert.deepEqual(judge(press('delete', 'touche Suppr'), after).effects, ['delete'], key);
  }
  assert.deepEqual(focusAfter(search, press('tab', 'liste')), { names: ['liste'], line: 'rapport', sure: true }, 'Tab goes where the Bot says');
  assert.equal(focusAfter(search, press('a', 'liste')).sure, true);
  const chat = focusAfter({ names: ['champ de message'], line: 'Salut', sure: true }, press('left', 'texte'));
  assert.deepEqual(judge(press('enter', 'champ de texte'), chat).effects, ['send'], 'it still adds one');
  assert.deepEqual(focusAfter(chat, { action: 'click', target: 'dossier Vacances' }), { names: ['dossier Vacances'], line: 'Salut', sure: true, behind: ['champ de message'], clicked: 'dossier Vacances' });
  assert.deepEqual(focusAfter(NOWHERE, { action: 'scroll', target: 'page' }), NOWHERE);
});

/** Every gesture but the last leaves: what the last one asks. */
const last = (...acts: JudgedAct[]): DesktopEffect | 'forbidden' | null => {
  const focus = acts.slice(0, -1).reduce(focusAfter, NOWHERE);
  const judged = judge(acts.at(-1)!, focus);
  return judged.forbidden ? 'forbidden' : gravest(judged.effects);
};
const onto = (target: string): JudgedAct => ({ action: 'click', target });
const keys = (target: string, ...held: string[]): JudgedAct => ({ action: 'keys', keys: held, target });
const text = (target: string, typed: string): JudgedAct => ({ action: 'type', text: typed, target });

test('the space bar on whatever has the focus asks: the place Tab named, or a place nobody named', () => {
  const tabbed = [onto('champ de formulaire'), keys('bouton Supprimer', 'tab')];
  for (const press of [keys('touche espace', 'space'), text('bouton actif', ' '), keys('zone bleue', 'space')]) assert.equal(last(...tabbed, press), 'delete');
  assert.equal(last(...tabbed, keys('touche Entrée', 'enter')), 'delete');
  assert.equal(last({ action: 'right_click', target: 'bouton Envoyer' }, keys('touche espace', 'space')), 'send');
  assert.equal(last(onto('champ Nom'), keys('touche Tab', 'tab'), keys('touche espace', 'space')), 'other');
  assert.equal(last(keys('élément sélectionné', 'shift', 'space')), 'other');
  assert.equal(last(onto('champ Nom'), text('champ actif', 'Léa Roy')), null, 'a space of a text in a known field');
  assert.equal(last(onto('champ Nom'), keys('champ À', 'tab'), text('champ À', 'Léa Roy')), null);
});

test('a line written in several gestures is one line, and a vague name does not hide the field', () => {
  const search = onto('champ de recherche');
  const field = 'champ de recherche';
  assert.equal(last(search, text(field, 'sudo rm '), text(field, '-rf demo'), keys(field, 'enter')), 'other');
  assert.equal(last(search, text(field, 'sudo reboot'), text(field, '\n')), 'other');
  assert.equal(last(search, keys(field, 's'), text(field, 'u'), text(field, ' -\n')), 'other');
  assert.equal(last(search, text(field, 'sudo\n'), text(field, 'météo\n')), null, 'Enter starts a new line');
  assert.equal(last(onto('champ de message'), text('zone de texte', 'Bonjour'), keys('zone de texte', 'enter')), 'send');
  assert.equal(last(onto('terminal'), text('ligne de texte', 'make demo'), text('ligne de texte', '\n')), 'other');
  assert.equal(last(onto('champ de message'), keys('corps du courriel', 'tab'), text('corps du courriel', 'Bonjour'), keys('corps du courriel', 'enter')), null,
    'a field reached with Tab and written in replaces the one before');
});

test('a known field stays known until a click or Tab leaves it, whatever moves the caret and whatever it is called next', () => {
  const chat = [onto('champ de message'), text('champ de message', 'Bonjour')];
  for (const move of [keys('champ de message', 'left'), keys('champ de message', 'ctrl', 'a'), keys('champ de message', 'enter')]) {
    assert.equal(last(...chat, move, text('zone de texte', ' !'), keys('touche Entrée', 'enter')), 'send');
  }
  for (const move of ['tab', 'up', 'left']) {
    assert.equal(last(onto('terminal'), keys('terminal', move), text('ligne de texte', ' x'), keys('touche Entrée', 'enter')), 'other', move);
    assert.equal(last(onto('terminal'), keys('terminal', move), text('ligne de texte', ' x'), keys('ligne de texte', 'ctrl', 'v')), 'other', move);
  }
  const search = [onto('champ de recherche'), text('champ de recherche', 'sudo reboot')];
  assert.equal(last(...search, { action: 'right_click', target: 'champ de recherche' }, keys('champ de recherche', 'enter')), 'other');
  assert.equal(last(onto('champ mot de passe'), keys('champ mot de passe', 'tab'), text('champ de texte', 'demo')), 'forbidden', 'two fields of the same name');
  assert.equal(last(onto('liste'), keys('bouton Supprimer', 'tab'), keys('bouton Supprimer', 'tab'), keys('deuxième élément', 'space')), 'delete');
});

test('a target that names only the key says nothing of the place, however the key is written', () => {
  for (const name of ['Shift+Tab', 'Maj+Tab', 'touche Shift+Tab', 'tabulation arrière', 'touche Tab']) {
    assert.equal(last(onto('bouton Annuler'), keys(name, 'shift', 'tab'), keys('touche espace', 'space')), 'other', name);
    assert.equal(last(onto('champ mot de passe'), keys('touche Tab', 'tab'), keys(name, 'shift', 'tab'), text('champ actif', 'demo')), 'forbidden', name);
  }
  for (const name of ['barre espace', 'touche barre espace', 'Shift+Espace', 'Maj+Espace', 'boîte de dialogue', 'fenêtre']) assert.equal(last(keys(name, 'space')), 'other', name);
  assert.deepEqual([last(keys('bouton Lecture', 'space')), last(keys('case Se souvenir de moi', 'space'))], [null, null], 'as a click on them');
});

test('« Coller » in any menu writes in the field behind it', () => {
  for (const menu of ['Édition', 'Edit', 'bouton Menu', 'menu Édition']) {
    const paste = (field: string) => last(onto(field), onto(menu), onto('Coller'));
    assert.deepEqual([paste('champ mot de passe'), paste('terminal'), paste('numéro de carte'), paste('document')], ['forbidden', 'other', 'pay', null], menu);
  }
  assert.equal(last(onto('champ mot de passe'), { action: 'right_click', target: 'zone de texte' }, onto('Coller')), 'forbidden');
  assert.equal(last(onto('champ mot de passe'), onto('champ Nom'), onto('Édition'), onto('Coller')), null, 'another field was clicked since');
});

test('a menu or a toolbar gives the keyboard back to the field, with its line, whatever the Bot calls it next', () => {
  const edit = onto('Édition');
  const escape = keys('touche Échap', 'escape');
  assert.equal(last(onto('champ de message'), onto('bouton Émoji'), onto('émoji sourire'), text('zone de texte', ' !\n')), 'send');
  assert.equal(last(onto('champ mot de passe'), edit, onto('Tout sélectionner'), text('champ de texte', 'demo')), 'forbidden');
  assert.equal(last(onto('terminal'), edit, escape, keys('ligne de texte', 'ctrl', 'v')), 'other');
  assert.equal(last(onto('terminal'), text('terminal', 'rm dos'), edit, escape, keys('nom du fichier', 'tab'), keys('touche Entrée', 'enter')), 'other');
  assert.equal(last(onto('champ de recherche'), text('champ de recherche', 'sudo reboot'), edit, escape, keys('champ de recherche', 'enter')), 'other');
  assert.equal(last({ ...onto('terminal') }, { action: 'right_click', target: 'terminal' }, onto('Copier l’adresse du lien'), keys('touche Entrée', 'enter')), 'other');
  assert.equal(last(onto('champ de message'), onto('Titre 1'), text('zone de texte', ' !\n')), 'send');
  assert.equal(last(onto('champ de recherche'), text('champ de recherche', 'sudo reboot'), onto('Match case'), keys('champ de recherche', 'enter')), 'other');
  assert.equal(last(onto('champ mot de passe'), onto('Employeur actuel'), text('Employeur actuel', 'Alice')), null, 'the Bot writes where it just clicked');
  assert.equal(last(onto('terminal'), onto('Copier le lien'), keys('Copier le lien', 'enter')), 'other');
  assert.equal(last(onto('champ de message'), onto('Couleur du texte'), keys('Couleur du texte', 'enter')), 'send');
  for (const field of ['barre d’adresse', 'barre de recherche', 'champ Ville', 'Destinataire', 'User name', 'Prénom', 'Courriel', 'Objet', 'Nom']) {
    assert.equal(last(onto('champ mot de passe'), onto('bouton Annuler'), onto(field), text('champ actif', 'Compte rendu')), null, field);
  }
  // Any other name may be a menu: the Bot writes there by its name, and from then on the keyboard is there.
  for (const field of ['Titre du document', 'Server address', 'Filtrer les résultats', 'Saisir le nom', 'Numéro de page', 'Motif']) {
    const there = [onto('champ mot de passe'), onto(field)];
    assert.equal(last(...there, text('champ actif', 'Alice')), 'forbidden', field);
    assert.equal(last(...there, text(field, 'Alice')), null, field);
    assert.equal(last(...there, text(field, 'Alice'), text('champ actif', ' Roy')), null, field);
  }
  for (const field of ['Server address', 'Titre du document', 'Code promo']) {
    const there = [onto('champ mot de passe'), onto(field)];
    assert.equal(last(...there, keys(field, 'ctrl', 'a'), text(field, 'prod')), null, field);
    assert.equal(last(...there, keys(field, 'ctrl', 'a'), keys(field, 'backspace'), text(field, 'prod')), null, field);
    assert.equal(last(...there, keys(field, 'end'), text(field, 'prod')), null, field);
    assert.equal(last(...there, keys(field, 'ctrl', 'v')), null, field);
    assert.equal(last(...there, keys('touche Échap', 'escape'), text(field, 'prod')), 'forbidden', `${field}: the keyboard may have left`);
  }
  for (const item of ['menu Édition', 'Fichier', 'dossier Vacances', 'zone de saisie']) {
    assert.equal(last(onto('champ mot de passe'), onto(item), { action: 'right_click', target: item }, onto('Coller')), 'forbidden', item);
    assert.equal(last(onto('champ mot de passe'), onto(item), keys(item, 'ctrl', 'v')), 'forbidden', item);
  }
  for (const vague of ['zone de notification', 'Zone de danger', 'zone de saisie', 'zone de saisie 1', 'champ', 'champ actif', 'champ de saisie', 'champ de texte', 'zone de texte', 'text box']) {
    assert.equal(last(onto('champ mot de passe'), onto(vague), text('champ actif', 'Secret123')), 'forbidden', vague);
  }
  assert.equal(last(onto('terminal'), text('terminal', 'sudo reboot'), onto('Filtrer les résultats'), text('Filtrer les résultats', 'facture'),
    keys('touche Entrée', 'enter')), null, 'the line of the terminal stays there');
  for (const field of ['Master password', 'Enter password', 'Saisir le mot de passe', 'Saisir le numéro de carte', 'PIN code', 'Set password',
    'Add card number', 'Choisir un mot de passe']) {
    assert.notEqual(last(onto(field), onto('menu Édition'), text('champ actif', 'Secret123')), null, field);
  }
  assert.equal(last(onto('Add a comment'), onto('Couleur du texte'), keys('touche Entrée', 'enter')), 'send');
  for (const item of ['Joindre un document', 'Prendre une note', 'Exporter la note', 'Traduire le message', 'Trier par utilisateur', 'Fermer document',
    'Hide email', 'Document visible par tous', 'New email', 'Page number', 'Trier email', 'Case sensitive', 'Address book', 'Nom de domaine']) {
    assert.notEqual(last(onto('terminal'), text('terminal', 'sudo reboot'), onto(item), keys('touche Entrée', 'enter')), null, item);
    assert.equal(last(onto('champ mot de passe'), onto(item), text('champ actif', 'Secret123')), 'forbidden', item);
  }
  assert.equal(last(onto('document'), onto('Masquer le mot de passe'), onto('Mettre en gras'), text('champ actif', 'Bonjour')), null);
  assert.equal(last(onto('bouton Supprimer'), onto('case Se souvenir de moi'), keys('touche espace', 'space')), null);
});

test('« Coller » pressed with Enter pastes too, and a button named like a key is a button for Tab', () => {
  for (const [field, expected] of [['champ mot de passe', 'forbidden'], ['numéro de carte', 'pay'], ['terminal', 'other']] as const) {
    for (const label of ['Coller en texte brut', 'Paste as plain text']) {
      assert.equal(last(onto(field), { action: 'right_click', target: field }, keys(label, 'enter')), expected, `${label}, ${field}`);
    }
  }
  assert.equal(last({ action: 'right_click', target: 'champ mot de passe' }, keys('Coller en texte brut', 'down'), keys('touche Entrée', 'enter')), 'forbidden');
  assert.equal(last(onto('champ Nom'), keys('Supprimer', 'tab'), keys('touche espace', 'space')), 'delete');
  for (const label of ['Suivant', 'Next', 'Retour', 'Back']) assert.notEqual(last(onto('champ mot de passe'), keys(label, 'tab'), keys('touche espace', 'space')), 'forbidden', label);
});

test('Delete throws a file, a folder or an e-mail away, whatever words its name has', () => {
  for (const thing of ['dossier Documents', 'fichier document.pdf', 'fichier texte.txt', 'courriel « Recherche d’emploi »', 'courriel « Titre du projet »', 'rapport texte.odt',
    'document (1).pdf', 'texte (copie).txt']) {
    assert.equal(last(onto(thing), keys('touche Suppr', 'delete')), 'delete', thing);
  }
  for (const place of ['corps du courriel', 'champ Nom du dossier', 'file name field', 'document', 'document v1.2', 'Objet']) assert.equal(last(onto(place), keys('touche Suppr', 'delete')), null, place);
});

test('three dots after a word do not hide it', () => {
  for (const [target, expected] of [['Push…', 'publish'], ['Run...', 'other'], ['Invite…', 'send']] as const) assert.equal(click(target), expected);
});

test('the title of a document or a search presses nothing; a button that names one still does', () => {
  const enter = (target: string) => last(onto('page'), keys(target, 'tab'), keys('touche Entrée', 'enter'));
  assert.deepEqual([enter('document Installation'), enter('Rechercher dans les éléments supprimés'), enter('document Installation — LibreOffice Writer')], [null, null, null]);
  assert.deepEqual([enter('Supprimer le document'), enter('bouton Recherche et installation'), enter('Rechercher et supprimer')], ['delete', 'install', 'delete']);
  for (const [target, expected] of [['Rechercher des mises à jour', 'install'], ['Document : supprimer', 'delete'], ['Search & delete', 'delete'], ['document.sh', 'install'],
    ['document (1).sh', 'install'], ['Document : envoyez', 'send'], ['Document: Discard changes', 'delete']] as const) {
    assert.equal(enter(target), expected, target);
  }
  assert.equal(last(onto('document Installation'), { action: 'click', target: 'document Supprimer' }), 'delete', 'a click is judged on all its words');
});

test('Tab without a name leaves the place: the next name is another place, a vague one is still the last one known', () => {
  const left = [onto('champ mot de passe'), keys('touche Tab', 'tab')];
  assert.equal(last(...left, text('champ Ville', 'Québec')), null);
  assert.equal(last(...left, text('champ actif', 'demo')), 'forbidden', 'it may be the password again, to confirm it');
  assert.equal(last(onto('champ identifiant'), keys('champ mot de passe', 'tab'), keys('champ mot de passe', 'left'), text('zone du bas', 'demo')), 'forbidden');
  assert.equal(last(onto('champ mot de passe'), keys('champ', 'ctrl', 'a'), text('zone du bas', 'demo')), 'forbidden');
  assert.equal(last(onto('champ mot de passe'), keys('barre d’adresse', 'ctrl', 'l'), text('barre d’adresse', 'gare de Québec')), null);
  assert.equal(last(onto('terminal'), text('terminal', 'rm dos'), keys('nom du dossier', 'tab'), keys('touche Entrée', 'enter')), 'other', 'Tab ends a word in a terminal');
});

test('Ctrl+M and Ctrl+J are Enter; a terminal also runs its line with Ctrl+O and a pasted text', () => {
  for (const key of ['m', 'j', 'M', 'o', 'v']) assert.equal(last(onto('terminal'), keys('terminal', 'ctrl', key)), 'other', key);
  assert.equal(last(onto('champ de message'), keys('champ de message', 'ctrl', 'm')), 'send');
  for (const label of ['Coller', 'Paste']) {
    assert.equal(last({ action: 'right_click', target: 'terminal' }, onto(label)), 'other');
    assert.equal(last(onto('document'), { action: 'right_click', target: 'document' }, onto(label)), null);
  }
});

test('Alt with a letter presses a button that only the screen names, so it asks', () => {
  assert.deepEqual([last(keys('fenêtre courriel', 'alt', 'e')), last(keys('bouton Supprimer', 'alt', 'P')), last(keys('fenêtre suivante', 'alt', 'tab'))], ['other', 'delete', null]);
  assert.deepEqual(pressesOf({ keys: ['alt', 'P'] }), pressesOf({ keys: ['p', 'alt'] }));
  assert.deepEqual(pressesOf({ keys: ['shift', 'space'] }), pressesOf({ text: ' ' }));
});

test('a password or card field reached with Tab, or written in with « Coller », keeps its rule until a click elsewhere', () => {
  const tabbed = [onto('champ identifiant'), keys('champ mot de passe', 'tab')];
  for (const act of [text('champ actif', 'demo'), keys('champ actif', 'ctrl', 'v'), text('zone du bas', 'demo')]) assert.equal(last(...tabbed, act), 'forbidden');
  assert.equal(last(...tabbed, onto('champ identifiant'), text('champ actif', 'lea')), null);
  const menu: JudgedAct = { action: 'right_click', target: 'champ mot de passe' };
  assert.equal(last(menu, onto('Coller')), 'forbidden');
  assert.equal(last(onto('champ mot de passe'), onto('menu Édition'), onto('Coller')), 'forbidden');
  assert.equal(last(onto('page'), keys('numéro de carte', 'tab'), text('champ actif', '4111')), 'pay');
  assert.equal(last({ action: 'right_click', target: 'numéro de carte' }, onto('Coller')), 'pay');
});

test('the end of a file name is read after a space or a parenthesis', () => {
  for (const target of ['ezrabot.deb', 'ezrabot (1).deb', 'fichier .deb', 'script [v2].sh', 'app (2).appimage', '.desktop']) assert.equal(click(target), 'install', target);
  assert.equal(click('dossier desktop'), null);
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
