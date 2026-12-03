import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ReplyPartial } from '../src/live-protocol.js';
import type { AttemptView } from '../src/protocol.js';
import { mergeReply, pruneReplies, stillWriting, type LiveReplies } from '../web/live-replies.js';

const partial = (n: number, seq: number, extra: Partial<ReplyPartial> = {}): ReplyPartial =>
  ({ attemptId: `a${n}`, workId: 'w1', n, botId: 'nova', threadBotId: 'nova', seq, reply: `essai ${n}.${seq}`, final: false, ...extra });
const work = (n: number, state: AttemptView['state']) => ({ id: 'w1', attempt: { n, state } as AttemptView });

test('a late event of an older attempt never replaces the reply of the newer one', () => {
  let live: LiveReplies = new Map();
  live = mergeReply(live, partial(2, 0));
  assert.equal(mergeReply(live, partial(1, 7, { final: true })), live, 'the final of the stopped attempt is ignored');
  assert.equal(mergeReply(live, partial(2, 0)), live, 'a repeated event changes nothing');
  assert.equal(mergeReply(live, partial(2, 1)).get('w1')?.reply, 'essai 2.1');
});

test('a bubble stays only while the view has not seen its attempt end', () => {
  assert.equal(stillWriting(partial(1, 0), [work(1, 'running')]), true);
  assert.equal(stillWriting(partial(2, 0), [work(1, 'succeeded')]), true, 'a view older than the attempt keeps it');
  assert.equal(stillWriting(partial(1, 3, { final: true }), [work(1, 'running')]), true, 'final waits for the saved message');
  assert.equal(stillWriting(partial(1, 0), [work(1, 'succeeded')]), false, 'the saved reply is on screen: no second bubble, final or not');
  assert.equal(stillWriting(partial(1, 0), [work(1, 'cancelled')]), false, 'a stream cut before final still clears');
  assert.equal(stillWriting(partial(1, 0), [work(2, 'running')]), false, 'a retry replaced it');
  assert.equal(stillWriting(partial(1, 0, { final: true }), []), false, 'an ended reply of a deleted work goes');
  const live: LiveReplies = new Map([['w1', partial(1, 0)]]);
  assert.equal(pruneReplies(live, [work(1, 'running')]), live);
  assert.equal(pruneReplies(live, [work(1, 'succeeded')]).size, 0);
});
