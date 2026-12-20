import type { MobileSnapshot } from './generated/mobile-protocol';
import type { Command } from './generated/protocol';
import { DEFAULT_CONTEXT_SIZE, DEFAULT_REPLY_STYLE } from './generated/constants';
import type { CharacterTemplate } from './generated/bot-templates';

/** How many publications of this Bot wait for a decision: the badge of « Approbations » on its card. */
export function phonePendingApprovals(snapshot: Pick<MobileSnapshot, 'works'>, botId: string): number {
  return snapshot.works
    .filter(work => work.botId === botId)
    .reduce((count, work) => count + work.proposals.filter(proposal => proposal.state === 'open').length, 0);
}

/** The values of a new Bot before the person changes them: a template, or a blank Bot as on the PC. */
export type BotDraft = Pick<CharacterTemplate, 'name' | 'title' | 'shape' | 'color' | 'instructions' | 'replyStyle' | 'contextSize'>;
export const BLANK_DRAFT: BotDraft = {
  name: '', title: '', shape: 'sprout', color: '#8de343', instructions: '', replyStyle: DEFAULT_REPLY_STYLE, contextSize: DEFAULT_CONTEXT_SIZE,
};

/** `bot.create` for a draft, as the PC sends it: the optional fields only when they differ from the defaults. */
export function createCommand(draft: BotDraft): Omit<Extract<Command, { type: 'bot.create' }>, 'requestId'> {
  return {
    type: 'bot.create',
    name: draft.name.trim(),
    title: draft.title.trim(),
    shape: draft.shape,
    color: draft.color,
    ...(draft.instructions.trim() ? { instructions: draft.instructions } : {}),
    ...(draft.replyStyle !== DEFAULT_REPLY_STYLE ? { replyStyle: draft.replyStyle } : {}),
    ...(draft.contextSize !== DEFAULT_CONTEXT_SIZE ? { contextSize: draft.contextSize } : {}),
  };
}
