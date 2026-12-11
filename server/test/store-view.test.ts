import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadMascots } from '../src/domain.js';
import { openStore } from '../src/store.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const tempPath = () => join(mkdtempSync(join(tmpdir(), 'mino-view-')), 'mino.sqlite');

test('the space id read at startup is the one of the view, and it stays the same after a restart', () => {
  const path = tempPath();
  let store = openStore({ path, mascots });
  const spaceId = store.spaceId;
  assert.equal(store.view().spaceId, spaceId);
  assert.equal(store.erasurePending(), false);
  assert.equal(store.view().erasure, 'complete');
  store.close();
  store = openStore({ path, mascots });
  const other = openStore({ path: ':memory:', mascots });
  try {
    assert.equal(store.spaceId, spaceId);
    assert.notEqual(other.spaceId, spaceId, 'another database has another space');
  } finally {
    store.close();
    other.close();
  }
});
