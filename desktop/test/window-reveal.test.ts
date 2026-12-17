import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { revealOnFirstPage } from '../src/window';

function fakeWindow() {
  const window = Object.assign(new EventEmitter(), {
    shown: 0,
    webContents: new EventEmitter(),
    show() { this.shown++; },
  });
  return window;
}

test('a window that never paints while hidden, as under Wayland, still shows once its first page has loaded', () => {
  const window = fakeWindow();
  revealOnFirstPage(window);
  window.webContents.emit('did-finish-load');
  assert.equal(window.shown, 1);
  window.emit('ready-to-show');
  window.webContents.emit('did-finish-load');
  assert.equal(window.shown, 1, 'shown once: a window hidden since then stays hidden');
});

test('the first paint still shows the window before its page has finished loading', () => {
  const window = fakeWindow();
  revealOnFirstPage(window);
  window.emit('ready-to-show');
  assert.equal(window.shown, 1);
  window.webContents.emit('did-finish-load');
  assert.equal(window.shown, 1);
});
