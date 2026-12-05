import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadMascots, type EngineOutcome } from '../src/domain.js';
import type { CommandOf, DispatchOutcome, RoutineView } from '../src/protocol.js';
import {
  cronMinimumGap, nextSlot, parseClockTime, parseCron, parseLocalDate, parseZone, upcoming,
  type Cron, type Schedule, type Weekday,
} from '../src/routine-calendar.js';
import { openStore, type Store } from '../src/store.js';
import { mkdtempSync } from './fixtures/temp.js';

const mascots = loadMascots(new URL('../../assets/mascots.json', import.meta.url));
const rid = () => randomUUID();
const ALL_DAYS: Weekday[] = [1, 2, 3, 4, 5, 6, 7];
const iso = (at: number) => new Date(at).toISOString();

function cron(raw: string): Cron {
  const parsed = parseCron(raw);
  assert(parsed.ok, `${raw} accepted`);
  return parsed.cron;
}
function schedule(raw: { zone: string; time?: string; endsOn: string; weekdays?: Weekday[]; repeat?: Schedule['repeat'] }): Schedule {
  const zone = parseZone(raw.zone);
  const time = parseClockTime(raw.time ?? '00:00');
  const endsOn = parseLocalDate(raw.endsOn);
  assert(zone && time && endsOn);
  return { zone, time, endsOn, weekdays: raw.weekdays ?? ALL_DAYS, ...(raw.repeat ? { repeat: raw.repeat } : {}) };
}
const dueAt = (s: Schedule, after: string, count: number) =>
  upcoming(s, Date.parse(after), count).map(slot => (slot.kind === 'due' ? iso(slot.at) : `missing ${slot.date}`));

test('a five-field cron reads lists, ranges, steps and both Sundays; malformed fields are refused with their name', () => {
  assert.deepEqual(cron('0 9 * * 1-5').minutes, [0]);
  assert.deepEqual(cron('0 8,12,18 * * *').hours, [8, 12, 18]);
  assert.deepEqual(cron('0 */6 * * *').hours, [0, 6, 12, 18]);
  assert.deepEqual(cron('0 1-10/3 * * *').hours, [1, 4, 7, 10]);
  assert.deepEqual(cron('0 20/2 * * *').hours, [20, 22]);
  assert.deepEqual([...(cron('0 7 * * 0,7').weekDays ?? [])], [0], 'Sunday is 0 or 7');
  assert.equal(cron('0 9 */2 * *').monthDays, null, 'a day field starting with * is unrestricted');
  for (const [raw, field] of [
    ['0 9 * *', null], ['0 9 * * * *', null], ['60 * * * *', 'minute'], ['0 24 * * *', 'heure'], ['0 0 0 * *', 'jour du mois'],
    ['0 0 * 13 *', 'mois'], ['0 0 * * 8', 'jour de la semaine'], ['5-1 * * * *', 'minute'], ['*/0 * * * *', 'minute'], ['a * * * *', 'minute'],
    ['0 9 * JAN *', 'mois'], ['0,,5 9 * * *', 'minute'],
  ] as const) {
    const parsed = parseCron(raw);
    assert.equal(parsed.ok, false, raw);
    if (!parsed.ok && field) assert.match(parsed.message, new RegExp(`champ ${field}`), raw);
  }
});

test('the shortest gap between two cron times is measured on the wall clock, the midnight gap included', () => {
  assert.equal(cronMinimumGap(cron('*/15 * * * *')), 15);
  assert.equal(cronMinimumGap(cron('0,30 * * * *')), 30);
  assert.equal(cronMinimumGap(cron('0 * * * *')), 60);
  assert.equal(cronMinimumGap(cron('0 8,9 * * *')), 60);
  assert.equal(cronMinimumGap(cron('30 23,0 * * *')), 60, 'from 23:30 to 00:30 the next day');
  assert.equal(cronMinimumGap(cron('0 9 * * 1-5')), 24 * 60);
});

test('a cron runs on weekdays in its zone, ORs restricted day fields, and keys each slot by local time and offset', () => {
  const weekdays = schedule({ zone: 'America/Toronto', endsOn: '2026-12-31', repeat: { kind: 'cron', cron: cron('0 9 * * 1-5') } });
  assert.deepEqual(dueAt(weekdays, '2026-11-20T15:00:00Z', 3), ['2026-11-23T14:00:00.000Z', '2026-11-24T14:00:00.000Z', '2026-11-25T14:00:00.000Z'], 'Friday after 9:00, then Monday');
  const slot = nextSlot(weekdays, Date.parse('2026-11-20T15:00:00Z'));
  assert.equal(slot?.date, '2026-11-23T09:00-05:00');

  const firstOrMonday = schedule({ zone: 'UTC', endsOn: '2026-12-31', repeat: { kind: 'cron', cron: cron('0 12 1 * 1') } });
  assert.deepEqual(dueAt(firstOrMonday, '2026-11-28T00:00:00Z', 3), ['2026-11-30T12:00:00.000Z', '2026-12-01T12:00:00.000Z', '2026-12-07T12:00:00.000Z']);

  const onlyWednesdays = schedule({ zone: 'UTC', endsOn: '2026-12-31', weekdays: [3], repeat: { kind: 'cron', cron: cron('0 12 * * *') } });
  assert.deepEqual(dueAt(onlyWednesdays, '2026-11-28T00:00:00Z', 2), ['2026-12-02T12:00:00.000Z', '2026-12-09T12:00:00.000Z'], 'the chosen weekdays still apply');
  assert.equal(nextSlot(schedule({ zone: 'UTC', endsOn: '2026-12-31', repeat: { kind: 'cron', cron: cron('0 0 30 2 *') } }), Date.parse('2026-11-28T00:00:00Z')), null, 'February 30 never comes');
});

test('a cron in Toronto: the missing spring hour is skipped, the repeated autumn hour runs once at its first instant', () => {
  const spring = schedule({ zone: 'America/Toronto', endsOn: '2026-03-31', repeat: { kind: 'cron', cron: cron('30 2 * * *') } });
  assert.deepEqual(dueAt(spring, '2026-03-07T08:00:00Z', 2), ['missing 2026-03-08T02:30', '2026-03-09T06:30:00.000Z']);
  const autumn = schedule({ zone: 'America/Toronto', endsOn: '2026-11-30', repeat: { kind: 'cron', cron: cron('30 1 * * *') } });
  const [fold] = upcoming(autumn, Date.parse('2026-10-31T12:00:00Z'), 1);
  assert.deepEqual(fold, { kind: 'due', date: '2026-11-01T01:30-04:00', at: Date.parse('2026-11-01T05:30:00Z'), offsetMinutes: -240, repeated: true });
  const hourly = schedule({ zone: 'America/Toronto', endsOn: '2026-11-30', repeat: { kind: 'cron', cron: cron('0 * * * *') } });
  assert.deepEqual(dueAt(hourly, '2026-11-01T04:30:00Z', 3), ['2026-11-01T05:00:00.000Z', '2026-11-01T07:00:00.000Z', '2026-11-01T08:00:00.000Z'],
    'the second 01:00 is not a slot: two hours of real time between 01:00 EDT and 02:00 EST');
});

test('an interval counts real minutes from its start time, keeps the weekdays, and names each instant of a repeated hour apart', () => {
  const origin = Date.parse('2026-11-16T05:00:00Z');
  const every90 = schedule({ zone: 'America/Toronto', time: '08:00', endsOn: '2026-12-31', repeat: { kind: 'interval', everyMinutes: 90, origin } });
  assert.deepEqual(dueAt(every90, '2026-11-16T05:00:00Z', 3), ['2026-11-16T13:00:00.000Z', '2026-11-16T14:30:00.000Z', '2026-11-16T16:00:00.000Z']);
  assert.deepEqual(dueAt(every90, '2026-11-16T14:30:00Z', 1), ['2026-11-16T16:00:00.000Z'], 'a slot at the instant itself is past');

  const weekend = schedule({ zone: 'UTC', time: '00:00', endsOn: '2026-12-31', weekdays: [6, 7], repeat: { kind: 'interval', everyMinutes: 24 * 60, origin: Date.parse('2026-11-16T00:00:00Z') } });
  assert.deepEqual(dueAt(weekend, '2026-11-16T00:00:00Z', 3), ['2026-11-21T00:00:00.000Z', '2026-11-22T00:00:00.000Z', '2026-11-28T00:00:00.000Z']);

  const hourly = schedule({ zone: 'America/Toronto', time: '00:00', endsOn: '2026-11-30', repeat: { kind: 'interval', everyMinutes: 60, origin: Date.parse('2026-11-01T04:00:00Z') } });
  const fold = upcoming(hourly, Date.parse('2026-11-01T04:30:00Z'), 3).map(slot => slot.date);
  assert.deepEqual(fold, ['2026-11-01T01:00-04:00', '2026-11-01T01:00-05:00', '2026-11-01T02:00-05:00'], 'real hours: 01:00 comes twice, under two keys');
});

type Fields = Omit<CommandOf<'routine.create'>, 'type' | 'requestId'>;
const BASE: Fields = { botId: 'nova', text: 'Fais le point.', time: '08:00', weekdays: ALL_DAYS, zone: 'America/Toronto', endsOn: '2026-12-31', cap: 300 };
const { botId: _botId, ...SCHEDULE } = BASE;

function space(at = '2026-11-16T12:00:00Z') {
  const path = join(mkdtempSync(join(tmpdir(), 'mino-routines-cron-')), 'mino.sqlite');
  const clock = { at: Date.parse(at) };
  const store = openStore({ path, mascots, now: () => new Date(clock.at).toISOString() });
  return { path, store, clock, set: (iso: string) => { clock.at = Date.parse(iso); } };
}
function ok(outcome: DispatchOutcome) {
  assert.equal(outcome.ok, true, outcome.ok ? '' : `${outcome.code}: ${outcome.message}`);
  if (!outcome.ok) throw new Error('refused');
  return outcome.result;
}
function create(store: Store, fields: Partial<Fields>): string {
  const result = ok(store.dispatch({ type: 'routine.create', requestId: rid(), ...BASE, ...fields }));
  return result.kind === 'routine' ? result.routineId : '';
}
const routineOf = (store: Store, routineId: string): RoutineView => {
  const found = store.view().routines.find(routine => routine.id === routineId);
  assert(found);
  return found;
};
const activate = (store: Store, routineId: string) =>
  ok(store.dispatch({ type: 'routine.activate', requestId: rid(), routineId, expectedRevision: routineOf(store, routineId).revision }));
const answered: EngineOutcome = { kind: 'succeeded', reply: { reply: 'Fait.', deliverable: null }, used: { model: 'fake', effort: 'low', speed: 'standard' }, threadId: 'thread', turnId: 'turn' };
/** Answers every admitted request, so the next slot is never held back by an open one. */
function answerAll(store: Store): void {
  for (let claim = store.claimNext('chat'); claim; claim = store.claimNext('chat')) {
    assert.equal(store.depart(claim).ok, true);
    store.finishJob(claim, answered);
  }
}
const requests = (store: Store) => store.view().messages.filter(message => message.trigger?.kind === 'routine');
/** Every decision of the space, read once the store is closed. */
const decisions = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare('SELECT local_date, outcome, reason FROM routine_occurrences ORDER BY decided_at, rowid').all().map(row => [row.local_date, row.outcome, row.reason]);
  } finally { db.close(); }
};

test('the server refuses a cron or an interval closer than sixty minutes, and a malformed cron, before anything is stored', () => {
  const s = space();
  try {
    for (const [repeat, pattern] of [
      [{ kind: 'cron', expression: '*/15 * * * *' }, /15 minutes d’écart/],
      [{ kind: 'cron', expression: '0,30 9 * * *' }, /30 minutes d’écart/],
      [{ kind: 'cron', expression: '0 9 * * * *' }, /cinq champs/],
      [{ kind: 'interval', everyMinutes: 59 }, /invalide/],
      [{ kind: 'interval', everyMinutes: 30 }, /invalide/],
    ] as const) {
      const outcome = s.store.dispatch({ type: 'routine.create', requestId: rid(), ...BASE, repeat });
      assert.equal(outcome.ok, false, JSON.stringify(repeat));
      if (!outcome.ok) {
        assert.equal(outcome.code, 'invalid_command');
        assert.match(outcome.message, pattern);
      }
    }
    assert.deepEqual(s.store.view().routines, []);
    const routineId = create(s.store, {});
    const update = s.store.dispatch({ type: 'routine.update', requestId: rid(), routineId, expectedRevision: 1, ...SCHEDULE, repeat: { kind: 'cron', expression: '*/15 * * * *' } });
    assert.deepEqual(update.ok ? null : [update.code, /15 minutes/.test(update.message)], ['invalid_command', true]);
    assert.equal(routineOf(s.store, routineId).revision, 1, 'a refused update keeps the revision');
  } finally { s.store.close(); }
});

test('create, read and update accept interval and cron; a routine without repeat keeps its daily view', () => {
  const s = space();
  try {
    const daily = create(s.store, {});
    assert.equal('repeat' in routineOf(s.store, daily), false);
    assert.equal(routineOf(s.store, daily).upcoming[0]?.date, '2026-11-16');
    assert.equal(routineOf(s.store, daily).upcoming[0]?.key, undefined);

    const hourly = create(s.store, { repeat: { kind: 'cron', expression: '0 * * * *' } });
    const view = routineOf(s.store, hourly);
    assert.deepEqual(view.repeat, { kind: 'cron', expression: '0 * * * *' });
    assert.deepEqual(view.upcoming.slice(0, 2).map(slot => [slot.key, slot.date]), [['2026-11-16T08:00-05:00', '2026-11-16'], ['2026-11-16T09:00-05:00', '2026-11-16']]);

    const interval = create(s.store, { time: '07:30', repeat: { kind: 'interval', everyMinutes: 120 } });
    assert.deepEqual(routineOf(s.store, interval).upcoming.slice(0, 2).map(slot => slot.kind === 'due' && slot.at), ['2026-11-16T12:30:00.000Z', '2026-11-16T14:30:00.000Z']);

    ok(s.store.dispatch({ type: 'routine.update', requestId: rid(), routineId: daily, expectedRevision: 1, ...SCHEDULE, repeat: { kind: 'interval', everyMinutes: 60 } }));
    assert.deepEqual(routineOf(s.store, daily).repeat, { kind: 'interval', everyMinutes: 60 });
    ok(s.store.dispatch({ type: 'routine.update', requestId: rid(), routineId: daily, expectedRevision: 2, ...SCHEDULE }));
    assert.equal('repeat' in routineOf(s.store, daily), false, 'an update without repeat goes back to once a day');
  } finally { s.store.close(); }
});

test('an hourly routine admits each slot once, even when a tick comes late', () => {
  const s = space('2026-11-16T12:00:00Z');
  try {
    const routineId = create(s.store, { repeat: { kind: 'interval', everyMinutes: 60 } });
    activate(s.store, routineId);
    const since = '2026-11-16T11:00:00Z';
    s.set('2026-11-16T13:04:00Z');
    assert.equal(s.store.tickRoutines(since), 1, 'four minutes late is still on time');
    assert.equal(s.store.tickRoutines(since), 0, 'one decision per slot');
    answerAll(s.store);
    s.set('2026-11-16T14:00:10Z');
    assert.equal(s.store.tickRoutines(since), 1, 'fifty-six minutes after the last admission, but sixty after its slot');
    s.set('2026-11-16T14:30:00Z');
    assert.equal(s.store.tickRoutines(since), 0);
    assert.deepEqual(requests(s.store).map(message => message.trigger?.kind === 'routine' && message.trigger.date), ['2026-11-16T08:00-05:00', '2026-11-16T09:00-05:00']);
    assert.equal(routineOf(s.store, routineId).last?.key, '2026-11-16T09:00-05:00');
    assert.equal(routineOf(s.store, routineId).last?.date, '2026-11-16');
  } finally { s.store.close(); }
});

test('after a 24-hour sleep, an hourly cron and an interval each decide one skipped slot and admit nothing in a burst', () => {
  for (const repeat of [{ kind: 'cron', expression: '0 * * * *' }, { kind: 'interval', everyMinutes: 60 }] as const) {
    const s = space('2026-11-16T12:00:00Z');
    try {
      const routineId = create(s.store, { repeat });
      activate(s.store, routineId);
      const since = '2026-11-16T11:00:00Z';
      s.set('2026-11-16T13:00:05Z');
      assert.equal(s.store.tickRoutines(since), 1);
      answerAll(s.store);
      s.set('2026-11-17T13:20:00Z');
      for (let i = 0; i < 30; i += 1) assert.equal(s.store.tickRoutines(since), 0, `${repeat.kind}: no catch-up`);
      assert.equal(requests(s.store).length, 1, repeat.kind);
      const last = routineOf(s.store, routineId).last;
      assert.deepEqual(last && last.outcome === 'skipped' && [last.key, last.reason], ['2026-11-16T09:00-05:00', 'late'], repeat.kind);
      s.set('2026-11-17T14:00:05Z');
      assert.equal(s.store.tickRoutines(since), 1, `${repeat.kind}: the next future slot runs once`);
      assert.equal(requests(s.store).length, 2);
    } finally { s.store.close(); }
    assert.deepEqual(decisions(s.path).map(([, outcome, reason]) => [outcome, reason]), [['admitted', 'admitted'], ['skipped', 'late'], ['admitted', 'admitted']],
      `${repeat.kind}: one skipped slot for 24 missed hours`);
  }
});

test('after a restart, missed cron slots leave one offline decision and the next slot is the first one after the restart', () => {
  const s = space('2026-11-16T12:00:00Z');
  try {
    const routineId = create(s.store, { repeat: { kind: 'cron', expression: '15 */2 * * *' } });
    activate(s.store, routineId);
    s.set('2026-11-18T12:00:00Z');
    const restarted = '2026-11-18T12:00:00Z';
    for (let i = 0; i < 5; i += 1) s.store.tickRoutines(restarted);
    const last = routineOf(s.store, routineId).last;
    assert.deepEqual(last && last.outcome === 'skipped' && [last.key, last.reason], ['2026-11-16T08:15-05:00', 'offline']);
    assert.equal(routineOf(s.store, routineId).upcoming[0]?.key, '2026-11-18T08:15-05:00');
    s.set('2026-11-18T13:15:30Z');
    assert.equal(s.store.tickRoutines(restarted), 1);
    assert.equal(requests(s.store).length, 1);
  } finally { s.store.close(); }
  assert.deepEqual(decisions(s.path).map(([key, outcome]) => [key, outcome]), [['2026-11-16T08:15-05:00', 'skipped'], ['2026-11-18T08:15-05:00', 'admitted']], 'two days missed: one decision');
});
