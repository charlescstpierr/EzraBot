import { mkdtempSync } from './fixtures/temp.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadMascots } from '../src/domain.js';
import { DEFAULT_CONTEXT_SIZE, DEFAULT_REPLY_STYLE } from '../src/protocol.js';
import { openStore } from '../src/store.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const open = () => openStore({ path: join(mkdtempSync(join(tmpdir(), 'mino-create-')), 'mino.sqlite'), mascots });

test('bot.create enregistre atomiquement consignes, style et contexte et rejoue sans doublon', () => {
  const store = open();
  try {
    const requestId = randomUUID();
    const first = store.dispatch({
      type: 'bot.create',
      requestId,
      name: 'Veilleuse',
      title: 'Recherche sourcée',
      shape: 'turnip',
      color: '#2054f5',
      instructions: 'Vérifie toujours deux sources.',
      replyStyle: 'detailed',
      contextSize: 'long',
    });
    assert.equal(first.ok, true);
    if (!first.ok || first.result.kind !== 'bot') throw new Error('expected bot result');
    assert.equal(first.replayed, false);

    const firstBotId = first.result.botId;
    const bot = store.view().bots.find((b) => b.id === firstBotId);
    assert.ok(bot);
    assert.equal(bot.instructions, 'Vérifie toujours deux sources.');
    assert.equal(bot.replyStyle, 'detailed');
    assert.equal(bot.contextSize, 'long');

    const replay = store.dispatch({
      type: 'bot.create',
      requestId,
      name: 'Veilleuse',
      title: 'Recherche sourcée',
      shape: 'turnip',
      color: '#2054f5',
      instructions: 'Vérifie toujours deux sources.',
      replyStyle: 'detailed',
      contextSize: 'long',
    });
    assert.equal(replay.ok, true);
    if (!replay.ok || replay.result.kind !== 'bot') throw new Error('expected replay result');
    assert.equal(replay.replayed, true);
    assert.equal(replay.result.botId, firstBotId);
    assert.equal(store.view().bots.filter((b) => b.name === 'Veilleuse').length, 1);

    const plain = store.dispatch({
      type: 'bot.create',
      requestId: randomUUID(),
      name: 'Vierge',
      title: '',
      shape: 'sprout',
      color: '#8de343',
    });
    assert.equal(plain.ok, true);
    if (!plain.ok || plain.result.kind !== 'bot') throw new Error('expected plain bot result');
    const plainBotId = plain.result.botId;
    const plainBot = store.view().bots.find((b) => b.id === plainBotId);
    assert.ok(plainBot);
    assert.equal(plainBot.instructions, '');
    assert.equal(plainBot.replyStyle, DEFAULT_REPLY_STYLE);
    assert.equal(plainBot.contextSize, DEFAULT_CONTEXT_SIZE);
  } finally {
    store.close();
  }
});
