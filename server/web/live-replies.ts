import type { ReplyPartial } from '../src/live-protocol.js';
import type { WorkView } from '../src/protocol.js';

/** The replies being written, by work: the newest attempt of each. */
export type LiveReplies = ReadonlyMap<string, ReplyPartial>;

type Works = readonly Pick<WorkView, 'id' | 'attempt'>[];

/** Keeps the newer event: a later attempt, or a later sequence of the same attempt. A late event never wins. */
export function mergeReply(live: LiveReplies, partial: ReplyPartial): LiveReplies {
  const known = live.get(partial.workId);
  if (known && (known.n > partial.n || (known.n === partial.n && known.seq >= partial.seq))) return live;
  return new Map(live).set(partial.workId, partial);
}

/**
 * True while the view has not seen this attempt end. Once it has, the saved message is on screen, or the attempt
 * stopped without one: the bubble must go, whether or not the stream sent `final`.
 */
export function stillWriting(partial: ReplyPartial, works: Works): boolean {
  const work = works.find(candidate => candidate.id === partial.workId);
  if (!work) return !partial.final;
  const attempt = work.attempt;
  if (!attempt || attempt.n < partial.n) return true;
  return attempt.n === partial.n && attempt.state === 'running';
}

export function pruneReplies(live: LiveReplies, works: Works): LiveReplies {
  const kept = [...live.values()].filter(partial => stillWriting(partial, works));
  return kept.length === live.size ? live : new Map(kept.map(partial => [partial.workId, partial]));
}
