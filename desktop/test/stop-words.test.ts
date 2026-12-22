import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isStopOrder, withoutOrder } from '../src/stop-words';
import { STOP_PHRASES } from './stop-phrases';

/** The sentences as a person writes them. What the real engine hears of them is measured apart (docs/desktop.md). */
test('every order of the published set stops, and no other sentence does', () => {
  for (const { text, stop } of [...STOP_PHRASES.essai, ...STOP_PHRASES.controle, ...STOP_PHRASES.confirmation]) {
    let before = '';
    let stopped = false;
    for (const phrase of text.split('…')) {
      stopped ||= isStopOrder(phrase, before);
      before = phrase;
    }
    assert.equal(stopped, stop, text);
  }
});

test('in doubt on a short order, it stops: other spellings the engine writes, alone or with a word or two', () => {
  for (const text of ['Arrêt.', 'Arrêter', 'Arrêtez, Arrêtez.', 'Stoppe', 'arrete', 'STOP!', 'Et stop.', 'Nova, stop', 'Arrête le défilement']) assert.ok(isStopOrder(text), text);
  for (const text of ['', '…', 'Oui.', 'Arrive.', 'L’arrêt', 'Arrête pas !', 'Ça va s’arrêter']) assert.ok(!isStopOrder(text), text);
});

test('the sentences of the independent review: a sentence with a subject or about the word is no order, a longer « arrête de… » is one', () => {
  for (const text of ['ça arrête de fonctionner', 'non-stop', 'Le service est non-stop.', 'stop est un mot anglais', 'il ne faut pas arrêter', 'le bus s’arrête',
    'ça n’arrête pas de sonner', 'N’arrête surtout pas', 'ça s’arrête là', 'au prochain stop', 'il y a un panneau stop à gauche']) {
    assert.ok(!isStopOrder(text), text);
  }
  for (const text of ['arrête de cliquer sur le bouton', 'arrête ça', 'arrête là', 'stop stop stop', 'ok arrête', 'arrête tout de suite', 'arrête, ne clique surtout pas',
    'pas maintenant, arrête', 'stop, ne clique pas', 'arrête de faire ça, s’il te plaît', 'arrête d’écrire tout de suite', 'Non, non, stop !', 'Oté, arrête.']) {
    assert.ok(isStopOrder(text), text);
  }
});

test('a « please » belongs to the order beside it: it hides no order and leaves nothing in the draft', () => {
  for (const [text, rest] of [['Arrête, s’il vous plaît.', ''], ['S’il te plaît, arrête.', ''], ['Bonjour. Arrête, s’il te plaît.', 'Bonjour.'], ['Merci. Arrête.', 'Merci.']] as const) {
    assert.ok(isStopOrder(text), text);
    assert.equal(withoutOrder(text), rest, text);
  }
  assert.ok(!isStopOrder('S’il te plaît, continue.'));
});
