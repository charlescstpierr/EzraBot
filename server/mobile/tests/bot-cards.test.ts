import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CommandSchema } from '../src/generated/protocol';
import { CHARACTER_TEMPLATES } from '../src/generated/bot-templates';
import { BLANK_DRAFT, createCommand, draftChanged, phonePendingApprovals } from '../src/bot-cards';

const proposal = (id: string, state: string) => ({ id, state });
const works = [
  { botId: 'mino', proposals: [proposal('p1', 'open'), proposal('p2', 'approved')] },
  { botId: 'mino', proposals: [proposal('p3', 'open')] },
  { botId: 'pixel', proposals: [proposal('p4', 'stale')] },
] as never;

test('the card of a Bot counts its publications that wait for a decision', () => {
  assert.equal(phonePendingApprovals({ works }, 'mino'), 2);
  assert.equal(phonePendingApprovals({ works }, 'pixel'), 0);
  assert.equal(phonePendingApprovals({ works }, 'atlas'), 0);
});

test('a template chosen on the phone sends the same bot.create as the PC form, name as typed', () => {
  const veilleuse = CHARACTER_TEMPLATES.find(template => template.id === 'recherche')!;
  const command = createCommand({ ...veilleuse, name: ' Veilleuse QA ' });
  assert.deepEqual(command, {
    type: 'bot.create',
    name: ' Veilleuse QA ',
    title: veilleuse.title,
    shape: 'turnip',
    color: '#2054f5',
    instructions: veilleuse.instructions,
    replyStyle: 'detailed',
    contextSize: 'long',
  });
  assert.equal(CommandSchema.safeParse({ ...command, requestId: 'requete-1' }).success, true);
});

test('a blank Bot sends only its name, role, shape and colour', () => {
  assert.deepEqual(createCommand({ ...BLANK_DRAFT, name: 'Vierge' }), {
    type: 'bot.create', name: 'Vierge', title: '', shape: 'sprout', color: '#8de343',
  });
});

test('every template of the phone is a valid bot.create', () => {
  assert.equal(CHARACTER_TEMPLATES.length, 5);
  for (const template of CHARACTER_TEMPLATES)
    assert.equal(CommandSchema.safeParse({ ...createCommand(template), requestId: 'requete-2' }).success, true, template.id);
});

test('a draft counts as changed only once the person edits what the template filled', () => {
  const veilleuse = CHARACTER_TEMPLATES.find(template => template.id === 'recherche')!;
  assert.equal(draftChanged(veilleuse, { ...veilleuse }), false);
  assert.equal(draftChanged(veilleuse, { ...veilleuse, name: 'Veilleuse 2' }), true);
  assert.equal(draftChanged(veilleuse, { ...veilleuse, shape: 'sprout' }), true);
  assert.equal(draftChanged(BLANK_DRAFT, { ...BLANK_DRAFT }), false);
  assert.equal(draftChanged(BLANK_DRAFT, { ...BLANK_DRAFT, instructions: 'Court.' }), true);
});
