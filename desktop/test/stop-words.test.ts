import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isStopOrder } from '../src/stop-words';
import { STOP_PHRASES } from './stop-phrases';

/** The sentences as a person writes them. What the real engine hears of them is measured apart (docs/desktop.md). */
test('every order of the published set stops, and no other sentence does', () => {
  for (const { text, stop } of Object.values(STOP_PHRASES).flat()) {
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
