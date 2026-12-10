import assert from 'node:assert/strict';
import { ok, openSpace, rid } from '../lib/server.mjs';

const category = 'routines';
const FIXED_TICK_START = '2026-01-01T00:00:00Z';
const ANSWERED = { kind: 'succeeded', reply: { reply: 'Point du matin fait.', deliverable: null }, used: { model: 'faux', effort: 'low', speed: 'standard' }, threadId: 'fil', turnId: 'tour' };
const DAILY = { botId: 'nova', text: 'Fais le point du matin.', time: '08:30', weekdays: [1, 2, 3, 4, 5, 6, 7], zone: 'America/Toronto', endsOn: '2026-12-31', cap: 30 };

function activeRoutine(s, fields = {}) {
  const { routineId } = ok(s.store.dispatch({ type: 'routine.create', requestId: rid(), ...DAILY, ...fields }));
  ok(s.store.dispatch({ type: 'routine.activate', requestId: rid(), routineId, expectedRevision: routineOf(s, routineId).revision }));
  return routineId;
}
const routineOf = (s, routineId) => s.store.view().routines.find(r => r.id === routineId);
const routineRequests = s => s.store.view().messages.filter(m => m.trigger?.kind === 'routine');
const tickAt = (s, at) => {
  s.set(at);
  return s.store.tickRoutines(FIXED_TICK_START);
};

export default [
  {
    id: 'routines.dst-civil-schedule', category,
    title: 'À Toronto, le 02:30 absent de mars n’est jamais déplacé et le 01:30 doublé de novembre ne part qu’une fois',
    run(context) {
      const spring = openSpace(context, { prefix: 'spring', at: '2026-03-07T12:00:00Z' });
      const gap = activeRoutine(spring, { time: '02:30', endsOn: '2026-03-31' });
      assert.deepEqual(routineOf(spring, gap).upcoming[0], { kind: 'missing', date: '2026-03-08' });
      const gapTicks = ['2026-03-08T07:00:00Z', '2026-03-08T07:30:00Z', '2026-03-08T08:30:00Z'].map(at => tickAt(spring, at));
      assert.deepEqual(gapTicks, [0, 0, 0], 'the missing 02:30 is not moved to 03:30');
      assert.equal(tickAt(spring, '2026-03-09T06:30:00Z'), 1, 'the next 02:30 is admitted at -04:00');
      assert.deepEqual(routineRequests(spring).map(m => m.trigger.date), ['2026-03-09']);

      const autumn = openSpace(context, { prefix: 'autumn', at: '2026-10-31T12:00:00Z' });
      const fold = activeRoutine(autumn, { time: '01:30', endsOn: '2026-11-30' });
      assert.deepEqual(routineOf(autumn, fold).upcoming[0], { kind: 'due', date: '2026-11-01', at: '2026-11-01T05:30:00.000Z', offsetMinutes: -240, repeated: true });
      const foldTicks = [tickAt(autumn, '2026-11-01T05:31:00Z'), tickAt(autumn, '2026-11-01T06:31:00Z')];
      assert.deepEqual(foldTicks, [1, 0], 'only the first 01:30 is a slot');
      assert.equal(routineRequests(autumn).length, 1);
      return { gapTicks, foldTicks };
    },
  },
  {
    id: 'routines.pause-keeps-admitted-work', category,
    title: 'La pause arrête les créneaux suivants sans annuler la demande déjà admise ; la reprise ne rattrape rien',
    run(context) {
      const s = openSpace(context, { at: '2026-11-16T12:00:00Z' });
      const routineId = activeRoutine(s);
      assert.equal(tickAt(s, '2026-11-16T13:30:00Z'), 1);
      const [admitted] = routineRequests(s);
      ok(s.store.dispatch({ type: 'routine.pause', requestId: rid(), routineId }));
      assert.equal(routineOf(s, routineId).state, 'paused');
      const claim = s.store.claimNext('chat');
      assert.equal(claim?.workId, s.store.view().works.find(w => w.requestMessageId === admitted.id)?.id, 'the request admitted before the pause still runs');
      assert.equal(s.store.depart(claim).ok, true);
      s.store.finishJob(claim, ANSWERED);
      const work = s.store.view().works.find(w => w.id === claim.workId);
      assert.equal(work.state, 'done');
      assert(s.store.view().messages.some(m => m.workId === claim.workId && m.role === 'assistant' && m.text === ANSWERED.reply.reply));
      assert.equal(tickAt(s, '2026-11-17T13:30:00Z'), 0, 'no admission while paused');
      s.set('2026-11-17T13:33:00Z');
      ok(s.store.dispatch({ type: 'routine.resume', requestId: rid(), routineId }));
      assert.equal(s.store.tickRoutines(FIXED_TICK_START), 0, 'the slot missed during the pause is not caught up');
      assert.equal(routineOf(s, routineId).upcoming[0]?.date, '2026-11-18');
      assert.equal(tickAt(s, '2026-11-18T13:30:00Z'), 1);
      const dates = routineRequests(s).map(m => m.trigger.date);
      assert.deepEqual(dates, ['2026-11-16', '2026-11-18']);
      return { admittedBeforePause: work.state, dates };
    },
  },
  {
    id: 'routines.minimum-interval', category,
    title: 'Une répétition à moins de soixante minutes réelles est refusée avant tout enregistrement, changement d’heure compris',
    run(context) {
      const s = openSpace(context);
      const attempt = (repeat, fields = {}) => s.store.dispatch({ type: 'routine.create', requestId: rid(), ...DAILY, ...fields, repeat });
      const refused = {
        cronEvery15: attempt({ kind: 'cron', expression: '*/15 * * * *' }),
        cronHalfHour: attempt({ kind: 'cron', expression: '0,30 9 * * *' }),
        interval59: attempt({ kind: 'interval', everyMinutes: 59 }),
        lordHoweClockChange: attempt({ kind: 'cron', expression: '45 1,2 * * *' }, { zone: 'Australia/Lord_Howe' }),
      };
      const codes = Object.fromEntries(Object.entries(refused).map(([name, outcome]) => [name, outcome.ok ? 'accepted' : outcome.code]));
      assert.deepEqual(new Set(Object.values(codes)), new Set(['invalid_command']), JSON.stringify(codes));
      assert.match(refused.lordHoweClockChange.message, /30 minutes d’écart/, 'the gap is measured in real minutes');
      assert.deepEqual(s.store.view().routines, [], 'nothing is stored');
      const accepted = [attempt({ kind: 'interval', everyMinutes: 60 }), attempt({ kind: 'cron', expression: '45 1,3 * * *' }, { zone: 'Australia/Lord_Howe' })];
      assert.deepEqual(accepted.map(outcome => outcome.ok), [true, true], 'sixty minutes is enough');
      assert.equal(s.store.view().routines.length, 2);
      return codes;
    },
  },
];
