import { describe, expect, it } from 'vitest';
import { londonMidnight, nextDate, parseDay, parseWhen } from '../../src/epg/clock.js';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const SUMMER = Date.parse('2026-06-10T12:00:00Z');

describe('parseWhen', () => {
  it.each([
    ['now', NOW],
    ['', NOW],
    ['21:00', Date.parse('2026-12-09T21:00:00Z')],
    ['9pm', Date.parse('2026-12-09T21:00:00Z')],
    ['9:30 pm', Date.parse('2026-12-09T21:30:00Z')],
    ['12am', Date.parse('2026-12-09T00:00:00Z')],
    ['2026-12-10T20:00', Date.parse('2026-12-10T20:00:00Z')],
    ['2026-12-10', Date.parse('2026-12-10T00:00:00Z')],
    ['2026-12-10T20:00:00Z', Date.parse('2026-12-10T20:00:00Z')],
    ['2026-12-10T20:00:00+01:00', Date.parse('2026-12-10T19:00:00Z')],
  ])('%s', (text, expected) => {
    expect(parseWhen(text, NOW)).toBe(expected);
  });

  it('reads clock times as London summer time', () => {
    expect(parseWhen('21:00', SUMMER)).toBe(Date.parse('2026-06-10T20:00:00Z'));
  });

  it.each(['9', '25:00', '13pm', 'soon', '21:60', 'friday soon', 'next week 9pm'])(
    'rejects %s',
    (text) => {
      expect(parseWhen(text, NOW)).toBeUndefined();
    },
  );

  it.each([
    ['tomorrow 9pm', '2026-12-10T21:00:00Z'],
    ['Tomorrow at 21:30', '2026-12-10T21:30:00Z'],
    ['friday 20:00', '2026-12-11T20:00:00Z'],
    ['Friday, 8pm', '2026-12-11T20:00:00Z'],
    ['friday', '2026-12-11T00:00:00Z'],
    ['tonight', '2026-12-09T18:00:00Z'],
    ['tonight 10pm', '2026-12-09T22:00:00Z'],
    ['today 9am', '2026-12-09T09:00:00Z'],
    ['2026-12-12 9pm', '2026-12-12T21:00:00Z'],
  ])('reads a day with a time: %s', (text, iso) => {
    expect(parseWhen(text, NOW)).toBe(Date.parse(iso));
  });

  it.each([
    ['midnight', '2026-12-09T00:00:00Z'],
    ['noon', '2026-12-09T12:00:00Z'],
    ['midday', '2026-12-09T12:00:00Z'],
    ['tomorrow midnight', '2026-12-10T00:00:00Z'],
    ['friday noon', '2026-12-11T12:00:00Z'],
    ['this morning', '2026-12-09T06:00:00Z'],
    ['this afternoon', '2026-12-09T12:00:00Z'],
    ['this evening', '2026-12-09T18:00:00Z'],
    ['tomorrow morning', '2026-12-10T06:00:00Z'],
    ['tomorrow afternoon', '2026-12-10T12:00:00Z'],
    ['tomorrow evening', '2026-12-10T18:00:00Z'],
    ['tomorrow night', '2026-12-10T18:00:00Z'],
    ['Friday night', '2026-12-11T18:00:00Z'],
    ['saturday evening', '2026-12-12T18:00:00Z'],
    ['12 december', '2026-12-12T00:00:00Z'],
    ['12th December 9pm', '2026-12-12T21:00:00Z'],
    ['12 Dec 20:00', '2026-12-12T20:00:00Z'],
    ['December 12', '2026-12-12T00:00:00Z'],
    ['Dec 12th at 9pm', '2026-12-12T21:00:00Z'],
    ['12 december 2026 9pm', '2026-12-12T21:00:00Z'],
    ['friday 12 december 9pm', '2026-12-12T21:00:00Z'],
    ['christmas eve', '2026-12-24T00:00:00Z'],
    ['Christmas Day 3pm', '2026-12-25T15:00:00Z'],
    ['christmas day evening', '2026-12-25T18:00:00Z'],
    ['boxing day 8pm', '2026-12-26T20:00:00Z'],
    ["New Year's Eve 11pm", '2026-12-31T23:00:00Z'],
    ['new years day', '2027-01-01T00:00:00Z'],
    ['2 january', '2027-01-02T00:00:00Z'],
  ])('reads an everyday phrase: %s', (text, iso) => {
    expect(parseWhen(text, NOW)).toBe(Date.parse(iso));
  });

  it('keeps a date just gone in this year, so the guide can say it is past', () => {
    expect(parseWhen('8 december', NOW)).toBe(Date.parse('2026-12-08T00:00:00Z'));
    expect(parseWhen('new years day', Date.parse('2027-01-01T12:00:00Z'))).toBe(
      Date.parse('2027-01-01T00:00:00Z'),
    );
  });

  it('reads "this evening" and "this morning" as now once they have started', () => {
    const late = Date.parse('2026-12-09T21:30:00Z');
    expect(parseWhen('this evening', late)).toBe(late);
    // Another day's evening always starts at 18:00.
    expect(parseWhen('tomorrow evening', late)).toBe(Date.parse('2026-12-10T18:00:00Z'));
    // This morning is over by the afternoon: its start, not now.
    expect(parseWhen('this morning', late)).toBe(Date.parse('2026-12-09T06:00:00Z'));
  });

  it.each(['31 february', 'december', '12 december soon', 'boxing', 'evening 9pm', '32 dec'])(
    'still rejects %s',
    (text) => {
      expect(parseWhen(text, NOW)).toBeUndefined();
    },
  );

  it('reads a bare "tonight" as now once the evening has started', () => {
    const late = Date.parse('2026-12-09T21:30:00Z');
    expect(parseWhen('tonight', late)).toBe(late);
    expect(parseWhen('tonight', Date.parse('2026-12-09T17:59:00Z'))).toBe(
      Date.parse('2026-12-09T18:00:00Z'),
    );
    // A time given with it is still that time, even when it has passed.
    expect(parseWhen('tonight 8pm', late)).toBe(Date.parse('2026-12-09T20:00:00Z'));
    // 18:30 in London in summer is 17:30 UTC.
    const summer = Date.parse('2026-06-10T17:30:00Z');
    expect(parseWhen('tonight', summer)).toBe(summer);
  });
});

describe('parseDay', () => {
  it.each([
    ['today', '20261209'],
    ['tonight', '20261209'],
    ['tomorrow', '20261210'],
    ['Wednesday', '20261209'],
    ['friday', '20261211'],
    ['2026-12-12', '20261212'],
    ['boxing day', '20261226'],
    ['Christmas Day', '20261225'],
    ['25th December', '20261225'],
    ['tomorrow evening', '20261210'],
    ['this evening', '20261209'],
    ['midnight', '20261209'],
  ])('%s', (text, expected) => {
    expect(parseDay(text, NOW)).toBe(expected);
  });

  it('takes the day of a day with a time', () => {
    expect(parseDay('friday 20:00', NOW)).toBe('20261211');
    expect(parseDay('tomorrow 9pm', NOW)).toBe('20261210');
  });

  it('rejects other text', () => {
    expect(parseDay('next week', NOW)).toBeUndefined();
  });
});

describe('London days', () => {
  it('finds midnight across DST changes', () => {
    expect(londonMidnight('20260329')).toBe(Date.parse('2026-03-29T00:00:00Z'));
    expect(londonMidnight('20260330')).toBe(Date.parse('2026-03-29T23:00:00Z'));
    expect(londonMidnight('20261025')).toBe(Date.parse('2026-10-24T23:00:00Z'));
    expect(londonMidnight('20261026')).toBe(Date.parse('2026-10-26T00:00:00Z'));
    expect(nextDate('20261231')).toBe('20270101');
  });
});
