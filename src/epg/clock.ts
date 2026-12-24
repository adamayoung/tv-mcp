import { londonDate, londonIso } from '../time.js';

/** By `Date.getUTCDay()`. */
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** London's UTC offset at an instant, in ms (0 in winter, 3,600,000 in summer). */
function offsetAt(ms: number): number {
  const match = /([+-])(\d{2}):(\d{2})$/.exec(londonIso(ms));
  if (match === null) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return (match[1] === '-' ? -1 : 1) * minutes * 60_000;
}

/** A London wall-clock time as ms since epoch (DST-safe: re-checks the offset at the answer). */
export function londonTime(year: number, month: number, day: number, hour = 0, minute = 0): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const first = wall - offsetAt(wall);
  return wall - offsetAt(first);
}

/** `yyyyMMdd` -> [year, month, day]. */
function dateParts(date: string): [number, number, number] {
  return [Number(date.slice(0, 4)), Number(date.slice(4, 6)), Number(date.slice(6, 8))];
}

/** London midnight at the start of a `yyyyMMdd` day, in ms. */
export function londonMidnight(date: string): number {
  return londonTime(...dateParts(date));
}

/** The `yyyyMMdd` London day after `date`. */
export function nextDate(date: string): string {
  return londonDate(londonMidnight(date) + 36 * 3_600_000);
}

/** `yyyyMMdd` -> `yyyy-MM-dd`. */
export function isoDate(date: string): string {
  return `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
}

/**
 * A time the model asked for: "now", a London clock time today ("21:00", "9pm", "9:30 pm",
 * "midnight", "noon"), a day ("tomorrow", "friday", "boxing day", "25 december", yyyy-MM-dd) with
 * or without a clock time or part of the day ("tomorrow 9pm", "friday at 20:00", "saturday
 * evening"), "tonight" or "this evening" (18:00, or now once that has passed), or an ISO 8601
 * date-time (London time when it has no offset). Returns ms since epoch, or undefined when the
 * text isn't a time.
 */
export function parseWhen(text: string, now: number): number | undefined {
  const value = text.trim().toLowerCase();
  if (value === '' || value === 'now') return now;
  const clock = parseClock(value);
  if (clock !== undefined) return londonTime(...dateParts(londonDate(now)), ...clock);
  const local = /^(\d{4})-(\d{2})-(\d{2})[t ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(value);
  if (local !== null) {
    const [, y, mo, d, h, mi] = local;
    return londonTime(Number(y), Number(mo), Number(d), Number(h), Number(mi));
  }
  if (/^\d{4}-\d{2}-\d{2}t\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:\d{2})$/.test(value)) {
    const ms = Date.parse(value.toUpperCase());
    return Number.isNaN(ms) ? undefined : ms;
  }
  // A day, then optionally a clock time or part of the day: "tomorrow 9pm", "friday, at 20:00",
  // "2026-12-12 9pm", "boxing day evening".
  const day = leadingDay(value, now);
  if (day === undefined) return undefined;
  const { date } = day;
  const rest = day.rest.replace(/^,?\s*(?:at\s+)?/, '');
  const part = rest === '' && day.word === 'tonight' ? 'night' : rest;
  const hours = DAY_PARTS[part];
  if (hours !== undefined) {
    const start = londonTime(...dateParts(date), hours[0]);
    const end = londonTime(...dateParts(date), hours[1]);
    // Part of today that has begun means from now: nobody asks for what has finished.
    return now > start && now < end ? now : start;
  }
  if (rest === '') return londonMidnight(date);
  const time = parseClock(rest);
  return time === undefined ? undefined : londonTime(...dateParts(date), ...time);
}

/** Parts of a day as London hours [from, to). "night" is the evening, as in "tonight". */
const DAY_PARTS: Record<string, [number, number] | undefined> = {
  morning: [6, 12],
  afternoon: [12, 18],
  evening: [18, 24],
  night: [18, 24],
};

/** Whether `text` is a bare clock time ("23:00", "11pm"), with no day. */
export function isClockTime(text: string): boolean {
  return parseClock(text.trim().toLowerCase()) !== undefined;
}

/** Whether `text` names a weekday, with or without a time ("friday", "Friday, 8pm"). */
export function startsWithWeekday(text: string): boolean {
  return WEEKDAYS.includes(/^[a-z]+/.exec(text.trim().toLowerCase())?.[0] ?? '');
}

/**
 * "21:00", "9pm", "9:30 pm", "midnight", "noon" -> [hour, minute], or undefined. A bare "9" is
 * not a time.
 */
function parseClock(text: string): [number, number] | undefined {
  const named = text.trim();
  if (named === 'midnight') return [0, 0];
  if (named === 'noon' || named === 'midday') return [12, 0];
  const clock = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(text.trim());
  if (clock === null) return undefined;
  let hour = Number(clock[1]);
  const minute = Number(clock[2] ?? '0');
  const half = clock[3];
  if (clock[2] === undefined && half === undefined) return undefined;
  if (half !== undefined) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (half === 'pm' ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return undefined;
  return [hour, minute];
}

/**
 * A day the model asked for: "today", "tomorrow", a weekday name (the next one, today included),
 * a named day ("boxing day"), a date ("25 december") or `yyyy-MM-dd`, optionally with a time
 * ("friday 20:00", whose day is used). Returns `yyyyMMdd`, or undefined.
 */
export function parseDay(text: string, now: number): string | undefined {
  const value = text.trim().toLowerCase();
  const when = parseWhen(value, now);
  if (when === undefined || value === 'now') return undefined;
  // "tonight" late in the evening is now, which is still today.
  return leadingDay(value, now)?.date ?? londonDate(when);
}

/** Days people name, as [month, day]. */
const NAMED_DAYS: [pattern: RegExp, month: number, day: number][] = [
  [/^(?:christmas|xmas) eve\b/, 12, 24],
  [/^(?:christmas|xmas)(?: day)?\b/, 12, 25],
  [/^boxing day\b/, 12, 26],
  [/^(?:new year'?s eve|nye)\b/, 12, 31],
  [/^new year'?s day\b/, 1, 1],
];

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = String.raw`(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*`;
const ORDINAL = String.raw`(\d{1,2})(?:st|nd|rd|th)?`;
const YEAR = String.raw`(?:,?\s+(\d{4})(?![\d:]))?`;
/** "25 december", "friday 25th of dec 2026": the weekday is only decoration. */
const DAY_MONTH = new RegExp(
  String.raw`^(?:[a-z]+day,?\s+)?${ORDINAL}\s+(?:of\s+)?${MONTH}${YEAR}`,
);
/** "december 25", "Dec 25th, 2026". */
const MONTH_DAY = new RegExp(String.raw`^(?:[a-z]+day,?\s+)?${MONTH}\s+${ORDINAL}${YEAR}`);

/** A day this long gone is meant for next year ("2 january" asked in December). */
const LONG_GONE_MS = 30 * 86_400_000;

/**
 * The day that starts `value` and what follows it: "boxing day 8pm" -> 26 December, "8pm".
 * `word` is the day when it was a single word ("tonight").
 */
function leadingDay(
  value: string,
  now: number,
): { date: string; rest: string; word?: string } | undefined {
  for (const [pattern, month, day] of NAMED_DAYS) {
    const match = pattern.exec(value);
    if (match === null) continue;
    const date = monthDay(month, day, undefined, now);
    return date === undefined ? undefined : { date, rest: value.slice(match[0].length).trim() };
  }
  const dayFirst = DAY_MONTH.exec(value);
  const monthFirst = dayFirst === null ? MONTH_DAY.exec(value) : null;
  const dated = dayFirst ?? monthFirst;
  if (dated !== null) {
    const [day, month] = dayFirst !== null ? [dated[1], dated[2]] : [dated[2], dated[1]];
    const date = monthDay(
      MONTHS.indexOf(month ?? '') + 1,
      Number(day),
      dated[3] === undefined ? undefined : Number(dated[3]),
      now,
    );
    return date === undefined ? undefined : { date, rest: value.slice(dated[0].length).trim() };
  }
  // "this evening" is this day's evening.
  const split = /^(\S+?)(?:,|\s|$)(.*)$/.exec(value);
  const word = split?.[1] ?? '';
  const date = word === 'this' ? londonDate(now) : dayOf(word, now);
  if (date === undefined || split === null) return undefined;
  const rest = (split[2] ?? '').trim();
  // "this" needs its part of the day: "this 9pm" is not a time.
  if (word === 'this' && DAY_PARTS[rest] === undefined) return undefined;
  return { date, rest, word };
}

/** A real month and day as `yyyyMMdd`: in `year`, else this year, or next once it is long gone. */
function monthDay(
  month: number,
  day: number,
  year: number | undefined,
  now: number,
): string | undefined {
  const build = (y: number) => {
    const at = new Date(Date.UTC(y, month - 1, day));
    if (month < 1 || at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return undefined;
    return `${y}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
  };
  if (year !== undefined) return build(year);
  const thisYear = Number(londonDate(now).slice(0, 4));
  const date = build(thisYear);
  if (date === undefined) return undefined;
  return now - londonMidnight(date) > LONG_GONE_MS ? build(thisYear + 1) : date;
}

/** One day word or date -> `yyyyMMdd`. */
function dayOf(value: string, now: number): string | undefined {
  const today = londonDate(now);
  if (value === 'today' || value === 'tonight') return today;
  if (value === 'tomorrow') return nextDate(today);
  const wanted = WEEKDAYS.indexOf(value);
  if (wanted >= 0) {
    let date = today;
    for (let i = 0; i < 7; i += 1) {
      if (new Date(londonMidnight(date) + 12 * 3_600_000).getUTCDay() === wanted) return date;
      date = nextDate(date);
    }
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return iso === null ? undefined : `${iso[1]}${iso[2]}${iso[3]}`;
}
