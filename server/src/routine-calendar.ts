/**
 * The civil calendar of a routine, in a named IANA zone, until an end date: one wall-clock time on chosen weekdays,
 * a fixed interval of real minutes, or a five-field cron expression. Pure: every instant comes from the caller.
 * A wall time that does not exist that day is skipped; a wall time that happens twice is taken at its first instant
 * only. Days are walked on the calendar, never by adding 24 hours.
 */

export type Zone = string & { readonly __brand: 'Zone' };
/** `YYYY-MM-DD`, a real Gregorian date. */
export type LocalDate = string & { readonly __brand: 'LocalDate' };
/** `HH:MM`, 00:00 to 23:59. */
export type ClockTime = string & { readonly __brand: 'ClockTime' };
/** ISO weekday: 1 is Monday, 7 is Sunday. */
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/**
 * How often slots come. Absent: once a day at `time`. An interval counts real minutes from `time` on the local date
 * of `origin`; a cron reads its own fields and ignores `time`. Both still keep only the chosen weekdays.
 */
export type Repeat =
  | { kind: 'interval'; everyMinutes: number; origin: number }
  | { kind: 'cron'; cron: Cron };

export type Schedule = {
  zone: Zone;
  time: ClockTime;
  weekdays: readonly Weekday[];
  /** The last local date that can have a slot. */
  endsOn: LocalDate;
  repeat?: Repeat;
};

/**
 * One scheduled slot and what its wall time resolves to in its zone. `date` is the slot's key: the local date for a
 * daily time, `YYYY-MM-DDTHH:MM±HH:MM` (local wall time and offset) for an interval or a cron. Its first ten
 * characters are always the local date.
 */
export type Slot =
  | { kind: 'due'; date: LocalDate; at: number; offsetMinutes: number; repeated: boolean }
  | { kind: 'missing'; date: LocalDate };

const HOUR = 3_600_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let found = formatters.get(zone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(zone, found);
  }
  return found;
}

type Wall = { year: number; month: number; day: number; hour: number; minute: number; second: number };

/** What the formatter writes: read from its text, three times cheaper than building its parts. */
const WALL_TEXT = /^(\d{2})\/(\d{2})\/(\d+), (\d{2}):(\d{2}):(\d{2})$/;

function wall(at: number, zone: Zone): Wall {
  const read = WALL_TEXT.exec(formatter(zone).format(at));
  if (read) return { year: Number(read[3]), month: Number(read[1]), day: Number(read[2]), hour: Number(read[4]), minute: Number(read[5]), second: Number(read[6]) };
  const parts: Record<string, number> = {};
  for (const part of formatter(zone).formatToParts(at)) if (part.type !== 'literal') parts[part.type] = Number(part.value);
  return { year: parts.year ?? NaN, month: parts.month ?? NaN, day: parts.day ?? NaN, hour: parts.hour ?? NaN, minute: parts.minute ?? NaN, second: parts.second ?? NaN };
}

const pad = (value: number, size = 2) => String(value).padStart(size, '0');
const dateOf = (year: number, month: number, day: number) => `${pad(year, 4)}-${pad(month)}-${pad(day)}` as LocalDate;

const supportedZones = new Set(Intl.supportedValuesOf('timeZone'));
/** Only canonical names are kept, so the cache never grows past the zones the formatter knows. */
const canonicalZones = new Map<string, Zone>();

/** A named zone the formatter knows, or UTC. Fixed offsets, `Etc/GMT±N` included, are refused: they ignore civil time. */
export function parseZone(raw: string): Zone | null {
  const known = canonicalZones.get(raw);
  if (known) return known;
  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat('en-US', { timeZone: raw }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  if (resolved !== 'UTC' && !supportedZones.has(resolved)) return null;
  if (resolved === raw) canonicalZones.set(raw, resolved as Zone);
  return resolved as Zone;
}

export function parseLocalDate(raw: string): LocalDate | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? dateOf(year, month, day) : null;
}

export function parseClockTime(raw: string): ClockTime | null {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(raw) ? raw as ClockTime : null;
}

const civil = (date: LocalDate) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)));

export function addDays(date: LocalDate, days: number): LocalDate {
  const next = new Date(civil(date) + days * 24 * HOUR);
  return dateOf(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
}

export function weekdayOf(date: LocalDate): Weekday {
  const day = new Date(civil(date)).getUTCDay();
  return (day === 0 ? 7 : day) as Weekday;
}

export function localDateAt(at: number, zone: Zone): LocalDate {
  const { year, month, day } = wall(at, zone);
  return dateOf(year, month, day);
}

const offsetOf = (at: number, seen: Wall) =>
  Math.round((Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute, seen.second) - (at - (at % 1000))) / 60_000);

/** Minutes east of UTC at this instant. */
export function offsetAt(at: number, zone: Zone): number {
  return offsetOf(at, wall(at, zone));
}

const wallInstant = (date: LocalDate, time: ClockTime) => civil(date) + Number(time.slice(0, 2)) * HOUR + Number(time.slice(3, 5)) * 60_000;
/** The offset of an instant `instantsOf` found: its wall clock is known to read `date` at `time`. */
const foundOffset = (date: LocalDate, time: ClockTime, at: number) => (wallInstant(date, time) - at) / 60_000;

/**
 * Every instant whose wall clock in `zone` reads `date` at `time`, earliest first: none in a gap, two in a fold.
 * Offsets stay within ±15 hours and a zone changes its offset at most once in 30 hours, so the offsets at both ends
 * of ±15 hours are every offset an answer can have.
 */
const resolved = new Map<string, readonly number[]>();
const RESOLVED_LIMIT = 20_000;

export function instantsOf(date: LocalDate, time: ClockTime, zone: Zone): readonly number[] {
  const key = `${zone} ${date} ${time}`;
  const known = resolved.get(key);
  if (known) return known;
  if (resolved.size >= RESOLVED_LIMIT) resolved.clear();
  const found = Object.freeze(resolve(date, time, zone));
  resolved.set(key, found);
  return found;
}

function resolve(date: LocalDate, time: ClockTime, zone: Zone): number[] {
  const guess = wallInstant(date, time);
  const offsets = new Set([offsetAt(guess - 15 * HOUR, zone), offsetAt(guess + 15 * HOUR, zone)]);
  const reads = (at: number) => {
    const seen = wall(at, zone);
    return dateOf(seen.year, seen.month, seen.day) === date && pad(seen.hour) + ':' + pad(seen.minute) === time && seen.second === 0;
  };
  return [...new Set([...offsets].map(offset => guess - offset * 60_000))].filter(reads).sort((a, b) => a - b);
}

export function slotOn(date: LocalDate, schedule: Pick<Schedule, 'zone' | 'time'>): Slot {
  const [first, ...later] = instantsOf(date, schedule.time, schedule.zone);
  if (first === undefined) return { kind: 'missing', date };
  return { kind: 'due', date, at: first, offsetMinutes: foundOffset(date, schedule.time, first), repeated: later.length > 0 };
}

const missingAt = (date: LocalDate, time: ClockTime, zone: Zone) => wallInstant(date, time) - offsetAt(wallInstant(date, time) - 15 * HOUR, zone) * 60_000;

const slotKey = (date: LocalDate, time: string, offset: number) =>
  `${date}T${time}${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}` as LocalDate;

function* intervalSlotsAfter(schedule: Schedule, repeat: Extract<Repeat, { kind: 'interval' }>, after: number): Generator<Slot> {
  const step = repeat.everyMinutes * 60_000;
  const day = localDateAt(repeat.origin, schedule.zone);
  const origin = instantsOf(day, schedule.time, schedule.zone)[0] ?? missingAt(day, schedule.time, schedule.zone);
  for (let k = after < origin ? 0 : Math.floor((after - origin) / step) + 1; ; k++) {
    const at = origin + k * step;
    const seen = wall(at, schedule.zone);
    const date = dateOf(seen.year, seen.month, seen.day);
    if (date > schedule.endsOn) return;
    if (at > after && schedule.weekdays.includes(weekdayOf(date))) {
      const offset = offsetOf(at, seen);
      yield { kind: 'due', date: slotKey(date, `${pad(seen.hour)}:${pad(seen.minute)}`, offset), at, offsetMinutes: offset, repeated: false };
    }
  }
}

function* cronSlotsAfter(schedule: Schedule, cron: Cron, after: number): Generator<Slot> {
  for (let date = localDateAt(after, schedule.zone); date <= schedule.endsOn; date = addDays(date, 1)) {
    if (!schedule.weekdays.includes(weekdayOf(date)) || !cronDay(cron, date)) continue;
    for (const hour of cron.hours) {
      for (const minute of cron.minutes) {
        const time = `${pad(hour)}:${pad(minute)}` as ClockTime;
        const [first, ...later] = instantsOf(date, time, schedule.zone);
        if (first === undefined) {
          if (missingAt(date, time, schedule.zone) > after) yield { kind: 'missing', date: `${date}T${time}` as LocalDate };
        } else if (first > after) {
          const offset = foundOffset(date, time, first);
          yield { kind: 'due', date: slotKey(date, time, offset), at: first, offsetMinutes: offset, repeated: later.length > 0 };
        }
      }
    }
  }
}

function* slotsAfter(schedule: Schedule, after: number): Generator<Slot> {
  if (schedule.repeat?.kind === 'interval') return yield* intervalSlotsAfter(schedule, schedule.repeat, after);
  if (schedule.repeat?.kind === 'cron') return yield* cronSlotsAfter(schedule, schedule.repeat.cron, after);
  for (let date = localDateAt(after, schedule.zone); date <= schedule.endsOn; date = addDays(date, 1)) {
    if (!schedule.weekdays.includes(weekdayOf(date))) continue;
    const slot = slotOn(date, schedule);
    const at = slot.kind === 'due' ? slot.at : missingAt(date, schedule.time, schedule.zone);
    if (at > after) yield slot;
  }
}

/** The scheduled dates after `after`, in order, up to `count`. A missing wall time is listed, never moved to another hour. */
export function upcoming(schedule: Schedule, after: number, count: number): Slot[] {
  const found: Slot[] = [];
  for (const slot of slotsAfter(schedule, after)) {
    if (found.length === count) break;
    found.push(slot);
  }
  return found;
}

/** The first slot that exists after `after`, or null when the schedule has none left. */
export function nextSlot(schedule: Schedule, after: number): Extract<Slot, { kind: 'due' }> | null {
  for (const slot of slotsAfter(schedule, after)) if (slot.kind === 'due') return slot;
  return null;
}

/**
 * A standard five-field cron: minute, hour, day of month, month, day of week (0 or 7 is Sunday). Each field takes
 * `*`, numbers, `a-b` ranges, `,` lists and `/n` steps. As in Vixie cron, a day matching either day field is kept only
 * when neither field starts with `*`; otherwise a day must match both, `*\/n` steps included.
 */
export type Cron = {
  minutes: readonly number[];
  hours: readonly number[];
  monthDays: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekDays: ReadonlySet<number>;
  /** Neither day field starts with `*`: a day matching either one is kept. */
  eitherDay: boolean;
};

const CRON_FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'heure', min: 0, max: 23 },
  { name: 'jour du mois', min: 1, max: 31 },
  { name: 'mois', min: 1, max: 12 },
  { name: 'jour de la semaine', min: 0, max: 7 },
] as const;

function cronField(raw: string, min: number, max: number): number[] | null {
  const found = new Set<number>();
  for (const part of raw.split(',')) {
    const match = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!match) return null;
    const [, , first, last, every] = match;
    const from = first === undefined ? min : Number(first);
    const to = last !== undefined ? Number(last) : first !== undefined && every === undefined ? from : max;
    const step = every === undefined ? 1 : Number(every);
    if (from < min || to > max || from > to || step < 1) return null;
    for (let value = from; value <= to; value += step) found.add(value);
  }
  return [...found].sort((a, b) => a - b);
}

export function parseCron(raw: string): { ok: true; cron: Cron } | { ok: false; message: string } {
  const fields = raw.trim().split(/\s+/);
  if (fields.length !== CRON_FIELDS.length) return { ok: false, message: 'Une expression cron a cinq champs : minute, heure, jour du mois, mois, jour de la semaine.' };
  const values: number[][] = [];
  for (const [i, spec] of CRON_FIELDS.entries()) {
    const parsed = cronField(fields[i] ?? '', spec.min, spec.max);
    if (!parsed) return { ok: false, message: `Le champ ${spec.name} « ${fields[i]} » n’est pas valide : de ${spec.min} à ${spec.max}, avec *, -, , ou /.` };
    values.push(parsed);
  }
  const [minutes = [], hours = [], monthDays = [], months = [], weekDays = []] = values;
  const starred = (i: number) => (fields[i] ?? '').startsWith('*');
  return {
    ok: true,
    cron: {
      minutes, hours, months: new Set(months), monthDays: new Set(monthDays), weekDays: new Set(weekDays.map(day => day % 7)),
      eitherDay: !starred(2) && !starred(4),
    },
  };
}

function cronDay(cron: Cron, date: LocalDate): boolean {
  if (!cron.months.has(Number(date.slice(5, 7)))) return false;
  const byMonth = cron.monthDays.has(Number(date.slice(8, 10)));
  const byWeek = cron.weekDays.has(weekdayOf(date) % 7);
  return cron.eitherDay ? byMonth || byWeek : byMonth && byWeek;
}

/**
 * The shortest wall-clock gap, in minutes, between two times of the cron, the gap across midnight included. Days are
 * assumed adjacent, so the result never overstates the real spacing.
 */
export function cronMinimumGap(cron: Cron): number {
  const times = cron.hours.flatMap(hour => cron.minutes.map(minute => hour * 60 + minute));
  const first = times[0];
  const last = times.at(-1);
  if (first === undefined || last === undefined) return 24 * 60;
  let gap = 24 * 60 - last + first;
  for (let i = 1; i < times.length; i++) gap = Math.min(gap, (times[i] ?? 0) - (times[i - 1] ?? 0));
  return gap;
}

const DAY = 24 * HOUR;

/**
 * Offset changes in `zone` during `days` days after `start`, found by daily samples then bisection to the minute. The
 * samples sit on whole minutes, as every change does, so `at` is the change's exact first instant.
 */
function offsetChanges(zone: Zone, start: number, days: number): { at: number; before: number; after: number }[] {
  const found: { at: number; before: number; after: number }[] = [];
  const from = start - (start % 60_000);
  let previous = offsetAt(from, zone);
  for (let day = 1; day <= days; day++) {
    const sample = offsetAt(from + day * DAY, zone);
    if (sample === previous) continue;
    let [low, high] = [from + (day - 1) * DAY, from + day * DAY];
    while (high - low > 60_000) {
      const middle = low + Math.floor((high - low) / 120_000) * 60_000;
      if (offsetAt(middle, zone) === previous) low = middle;
      else high = middle;
    }
    found.push({ at: high, before: previous, after: sample });
    previous = sample;
  }
  return found;
}

/**
 * The shortest real gap, in minutes, between two slots of the cron in `zone` during `days` days after `from`. Days
 * are assumed adjacent, as in `cronMinimumGap`. Only a clock moved forward brings two slots closer than their wall
 * times: around each one, the three local days are laid out in real instants, a missing wall time skipped.
 */
export function cronRealGap(cron: Cron, zone: Zone, from: number, days: number): number {
  let gap = cronMinimumGap(cron);
  const times = cron.hours.flatMap(hour => cron.minutes.map(minute => (hour * 60 + minute) * 60_000));
  for (const change of offsetChanges(zone, from, days)) {
    if (change.after <= change.before) continue;
    const day = localDateAt(change.at - 1, zone);
    const instants: number[] = [];
    for (const date of [addDays(day, -1), day, addDays(day, 1)]) {
      if (!cronDay(cron, date)) continue;
      for (const time of times) {
        const wallAt = civil(date) + time;
        const early = wallAt - change.before * 60_000;
        const late = wallAt - change.after * 60_000;
        if (early < change.at) instants.push(early);
        else if (late >= change.at) instants.push(late);
      }
    }
    instants.sort((a, b) => a - b);
    for (let i = 1; i < instants.length; i++) gap = Math.min(gap, ((instants[i] ?? 0) - (instants[i - 1] ?? 0)) / 60_000);
  }
  return gap;
}
