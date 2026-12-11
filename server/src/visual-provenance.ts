/** Where a message came from, as the store recorded it. */
export type VisualProvenance = {
  role: 'user' | 'assistant';
  lane: string | null;
  taskId: string | null;
  toolExecutionId: string | null;
  originKind: string | null;
  channelKind: string | null;
};

export type VisualProvenanceVerdict =
  | { allowed: true }
  | { allowed: false; reason: 'not_assistant' | 'not_chat' | 'receipt' | 'event' | 'external_channel' | 'unknown_origin' };

const RENDERED_ORIGINS: readonly string[] = ['human', 'voice', 'routine', 'checkin'];

/** Only a chat reply to a request of the person, their voice, a routine or a check-in, read on EzraBot itself, renders its visuals. */
export function canRenderInlineVisuals(p: VisualProvenance): VisualProvenanceVerdict {
  if (p.role !== 'assistant') return { allowed: false, reason: 'not_assistant' };
  if (p.lane !== 'chat' || p.taskId !== null) return { allowed: false, reason: 'not_chat' };
  if (p.toolExecutionId !== null) return { allowed: false, reason: 'receipt' };
  if (p.channelKind !== null) return { allowed: false, reason: 'external_channel' };
  if (p.originKind === 'event') return { allowed: false, reason: 'event' };
  if (p.originKind === null || !RENDERED_ORIGINS.includes(p.originKind)) return { allowed: false, reason: 'unknown_origin' };
  return { allowed: true };
}
