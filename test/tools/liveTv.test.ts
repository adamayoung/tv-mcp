import { afterEach, describe, expect, it, vi } from 'vitest';
import { EpgStore } from '../../src/epg/store.js';
import { createLogger } from '../../src/util/logger.js';
import { fakeEpg, GENERATED_AT } from '../fakeEpg.js';
import { tooManyRequests } from '../fakeTmdb.js';
import { audits, connect, expectNoSecrets, NOW, textOf } from './harness.js';

type Json = Record<string, unknown>;
type Row = Json & { title: string; channel: string; channelNumber: string; start: string };

/** A client over a real EpgStore reading the fake EPG, sharing the harness clock. */
async function setup(now = NOW) {
  const epg = fakeEpg();
  const clock = { now };
  const store = new EpgStore({
    fetch: epg.fetch,
    logger: createLogger({ level: 'silent' }),
    defaultTvRegion: 'East Midlands HD',
    now: () => clock.now,
  });
  const client = await connect({ epg: store, now });
  const call = async (name: string, args: Json = {}) => {
    client.clock.now = clock.now;
    const result = await client.call(name, args);
    return { result, data: (result.structuredContent ?? {}) as Json, text: textOf(result) };
  };
  return { ...client, call, epg, clock };
}

const rows = (data: Json) => data.airings as Row[];

describe('whats_on', () => {
  it("shows what's on now on each TV channel, with what's next, by channel number", async () => {
    const { call, lines, epg } = await setup();
    const { result, data } = await call('whats_on');
    expect(result.isError).toBeFalsy();
    expect(data).toMatchObject({
      at: '2026-12-09T12:00:00+00:00',
      region: 'East Midlands HD',
      page: 1,
      totalPages: 1,
      asOf: GENERATED_AT,
    });
    const airings = rows(data);
    // BBC One Lon HD (951) shows the same programme as BBC One EMidHD (101): listed once.
    expect(airings.map((a) => a.channelNumber)).toEqual(['101', '102', '103', '313']);
    expect(airings[0]).toMatchObject({
      channel: 'BBC One EMidHD',
      title: 'Homes Under the Hammer',
      start: '2026-12-09T11:15:00+00:00',
      end: '2026-12-09T12:15:00+00:00',
      tmdb: { id: 8106, type: 'tv' },
      season: 26,
      episode: 33,
      next: { title: 'Bargain Hunt', start: '2026-12-09T12:15:00+00:00' },
    });
    expect(airings.every((a) => a.channelNumber !== '0101')).toBe(true);
    expect(audits(lines)[0]).toMatchObject({ tool: 'whats_on', outcome: 'ok' });
    expectNoSecrets([...lines, JSON.stringify(result)]);
    expect(epg.state.requests).toHaveLength(5);
  });

  it('reads "21:00" as today, UK time, and serves a repeat from memory', async () => {
    const { call, epg } = await setup();
    const { data } = await call('whats_on', { at: '21:00', channels: ['BBC One', 'Film4'] });
    expect(data.at).toBe('2026-12-09T21:00:00+00:00');
    expect(rows(data).map((a) => a.title)).toEqual(['MasterChef: The Professionals', 'Stillwater']);
    await call('whats_on', { at: '9pm' });
    expect(epg.state.requests).toHaveLength(5);
  });

  it('lists films starting in a window, soonest first', async () => {
    const { call } = await setup();
    const { data } = await call('whats_on', { at: '18:00', until: '23:59', kind: 'film' });
    expect(data.until).toBe('2026-12-09T23:59:00+00:00');
    const titles = rows(data).map((a) => `${a.start.slice(11, 16)} ${a.title}`);
    expect(titles).toContain('19:05 Taxi');
    expect(titles).toContain('21:00 Stillwater');
    expect(titles).toContain('23:40 Premium Rush');
    const starts = rows(data).map((a) => a.start);
    expect(starts).toEqual([...starts].sort());
    expect(rows(data).every((a) => (a.tmdb as Json).type === 'movie')).toBe(true);
  });

  it('lists a film once when Sky has the channel in SD and HD', async () => {
    const { call } = await setup();
    const { data } = await call('whats_on', { at: '18:00', until: '23:59', kind: 'film' });
    const stillwater = rows(data).filter((a) => a.title === 'Stillwater');
    expect(stillwater.map((a) => `${a.channel} ${a.channelNumber}`)).toEqual(['Film4 HD 313']);
    const now = await call('whats_on', { at: '21:30', channels: ['855'] });
    expect(rows(now.data).map((a) => a.channel)).toEqual(['Film4 HD']);
  });

  it("lists a showing once when other regions' variants carry it", async () => {
    const { call } = await setup();
    const { data } = await call('whats_on', { at: '06:00', until: '23:59', limit: 100 });
    const keys = rows(data).map((a) => `${a.start} ${a.title}`);
    expect(keys).toEqual([...new Set(keys)]);
    // Asked for by name, a regional variant still answers.
    const london = await call('whats_on', { at: '12:00', channels: ['BBC One Lon'] });
    expect(rows(london.data).map((a) => a.channelNumber)).toEqual(['951']);
  });

  it('wraps a window past midnight and filters by genre name or id', async () => {
    const { call } = await setup();
    const { data } = await call('whats_on', {
      at: '22:00',
      until: '02:00',
      genres: ['Thriller'],
      channels: ['313'],
    });
    expect(data.until).toBe('2026-12-10T02:00:00+00:00');
    expect(rows(data).map((a) => a.title)).toContain('Premium Rush');
    const byId = await call('whats_on', {
      at: '22:00',
      until: '02:00',
      genres: [53],
      channels: ['313'],
    });
    expect(rows(byId.data)).toEqual(rows(data));
  });

  it('reads a day word in `until` from now, like `at`', async () => {
    const { call } = await setup();
    const { result, data } = await call('whats_on', {
      at: 'tomorrow 18:00',
      until: 'tomorrow 23:00',
    });
    expect(result.isError).toBeFalsy();
    expect(data.at).toBe('2026-12-10T18:00:00+00:00');
    expect(data.until).toBe('2026-12-10T23:00:00+00:00');
  });

  it('shows what is on now for "tonight" once the evening has started', async () => {
    const { call } = await setup(Date.parse('2026-12-09T21:30:00Z'));
    const { data } = await call('whats_on', { at: 'tonight', channels: ['Film4'] });
    expect(data.at).toBe('2026-12-09T21:30:00+00:00');
    expect(rows(data).map((a) => a.title)).toEqual(['Stillwater']);
  });

  it('reads a weekday in `until` as the one after `at`', async () => {
    // Asked on a Thursday: `at` is next Wednesday, so "thursday" is the day after, not today.
    const { call } = await setup(Date.parse('2026-12-03T12:00:00Z'));
    const { result, data } = await call('whats_on', {
      at: 'wednesday 20:00',
      until: 'thursday 01:00',
    });
    expect(result.isError).toBeFalsy();
    expect(data.at).toBe('2026-12-09T20:00:00+00:00');
    expect(data.until).toBe('2026-12-10T01:00:00+00:00');
    const same = await call('whats_on', { at: 'wednesday 20:00', until: 'wednesday 23:00' });
    expect(same.data.until).toBe('2026-12-09T23:00:00+00:00');
    const before = await call('whats_on', { at: 'wednesday 20:00', until: 'wednesday 19:00' });
    expect(before.text).toMatch(/must be a time after `at`/);
  });

  it('treats empty channels and genres as no filter', async () => {
    const { call } = await setup();
    const args = { at: '18:00', until: '23:59' };
    const plain = await call('whats_on', args);
    expect(plain.data.total).toBeGreaterThan(0);
    const empty = await call('whats_on', { ...args, channels: [], genres: [] });
    expect(empty.data).toEqual(plain.data);
  });

  it('pages results', async () => {
    const { call } = await setup();
    const { data } = await call('whats_on', { at: '06:00', until: '23:59', limit: 10, page: 2 });
    expect(rows(data)).toHaveLength(10);
    expect(data).toMatchObject({ page: 2 });
    expect(data.totalPages).toBe(Math.ceil((data.total as number) / 10));
  });

  it('switches region and type', async () => {
    const { call } = await setup();
    const london = await call('whats_on', { tv_region: 'London', channels: ['101'] });
    expect(rows(london.data)[0]?.channel).toBe('BBC One Lon HD');
    const radio = await call('whats_on', { type: 'radio' });
    expect(rows(radio.data).map((a) => a.channelNumber)).toEqual(['0101']);
  });

  it('rejects bad times, windows, channels, genres and regions with a useful message', async () => {
    const { call } = await setup();
    const cases: [Json, RegExp][] = [
      [{ at: 'soonish' }, /`at` must be/],
      [{ at: '2026-12-20T20:00' }, /covers 2026-12-09 to 2026-12-10/],
      [{ at: '18:00', until: '2026-12-10T19:00' }, /at most 24 hours/],
      [{ channels: ['BBC Too'] }, /Closest: BBC Two HD \(102\)/],
      [{ genres: ['Sportsball'] }, /Unknown genre/],
      [{ tv_region: 'Narnia' }, /Unknown TV region/],
    ];
    for (const [args, message] of cases) {
      const { result, text } = await call('whats_on', args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(text).toMatch(message);
    }
  });

  it('says live TV is unavailable when the EPG is down', async () => {
    const { call, epg, lines } = await setup();
    epg.state.down = 'network';
    const { result, text } = await call('whats_on');
    expect(result.isError).toBe(true);
    expect(text).toMatch(/Live TV data is unavailable/);
    expectNoSecrets([...lines, text]);
  });

  it('says live TV is unavailable without a store', async () => {
    const { call, text } = await (async () => {
      const client = await connect();
      const result = await client.call('whats_on');
      return { call: client.call, text: textOf(result) };
    })();
    expect(call).toBeDefined();
    expect(text).toMatch(/Live TV data is unavailable/);
  });

  it('marks stale data', async () => {
    const { call, epg, clock } = await setup();
    await call('whats_on');
    epg.state.down = 500;
    clock.now += 6 * 60 * 60_000;
    const { result, data } = await call('whats_on');
    expect(result.isError).toBeFalsy();
    expect(data).toMatchObject({ stale: true, asOf: GENERATED_AT });
  });

  it('keeps a default page, with images, under 10 KB', async () => {
    const { call, tmdb } = await setup();
    const args = { at: '06:00', until: '23:59' };
    const first = await call('whats_on', args);
    // Give every matched title a poster and backdrop, then ask again (failures aren't cached).
    for (const row of rows(first.data)) {
      const match = row.tmdb as { id: number; type: string } | undefined;
      if (match === undefined) continue;
      tmdb.state.fixtures.set(`GET /3/${match.type}/${match.id}`, {
        id: match.id,
        poster_path: '/9xjZS2rlVxm8SFx8kPC3aIGCOYQ.jpg',
        backdrop_path: '/vL5LR6WdxWPjLPFRLe133jXWsh5.jpg',
      });
    }
    const { result, data } = await call('whats_on', args);
    expect(rows(data)).toHaveLength(15);
    expect(rows(data).filter((r) => r.posterUrl !== undefined).length).toBeGreaterThan(6);
    expect(JSON.stringify(result.structuredContent).length).toBeLessThan(10_000);
  });

  it('adds TMDb images to airings matched to TMDb, once per title', async () => {
    const { call, tmdb, lines } = await setup();
    tmdb.state.fixtures.set('GET /3/tv/8106', {
      id: 8106,
      name: 'Homes Under the Hammer',
      poster_path: '/hUtH.jpg',
      backdrop_path: null,
    });
    const { result, data } = await call('whats_on');
    expect(result.isError).toBeFalsy();
    const airings = rows(data);
    expect(airings[0]).toMatchObject({
      tmdb: { id: 8106, type: 'tv' },
      posterPath: '/hUtH.jpg',
      backdropPath: null,
      posterUrl: 'https://image.tmdb.org/t/p/w342/hUtH.jpg',
    });
    // TMDb couldn't answer for the others (404 here): no image fields, and still an answer.
    for (const airing of airings.slice(1)) expect(airing).not.toHaveProperty('posterPath');
    expect(data.images).toEqual({
      base: 'https://image.tmdb.org/t/p/',
      posterSizes: ['w92', 'w154', 'w185', 'w342', 'w500', 'w780', 'original'],
      backdropSizes: ['w300', 'w780', 'w1280', 'original'],
      profileSizes: ['w45', 'w185', 'h632', 'original'],
    });
    const lookups = tmdb.state.requests.length;
    expect(tmdb.state.requests).toContain('GET /3/tv/8106?language=en-GB');
    expect(new Set(tmdb.state.requests).size).toBe(lookups);
    expect(audits(lines)[0]?.details).toMatchObject({ tmdbCalls: lookups });

    // A repeat is served from cache for the title that answered.
    await call('whats_on');
    expect(tmdb.state.requests.filter((r) => r.startsWith('GET /3/tv/8106'))).toHaveLength(1);
    expectNoSecrets([...lines, JSON.stringify(result)]);
  });

  it('adds images in channel_schedule and find_on_tv too', async () => {
    const { call, tmdb } = await setup();
    tmdb.state.fixtures.set('GET /3/movie/616651', {
      id: 616651,
      title: 'Stillwater',
      poster_path: '/still.jpg',
      backdrop_path: '/water.jpg',
    });
    const found = await call('find_on_tv', { tmdb_id: 616651, type: 'movie' });
    expect(rows(found.data)[0]).toMatchObject({
      posterPath: '/still.jpg',
      backdropPath: '/water.jpg',
      posterUrl: 'https://image.tmdb.org/t/p/w342/still.jpg',
    });
    expect(found.data.images).toMatchObject({ base: 'https://image.tmdb.org/t/p/' });
    const schedule = await call('channel_schedule', { channel: 'Film4' });
    expect(rows(schedule.data).find((r) => r.title === 'Stillwater')).toMatchObject({
      posterPath: '/still.jpg',
    });
    expect(schedule.data.images).toMatchObject({ base: 'https://image.tmdb.org/t/p/' });
    expect(tmdb.state.requests.filter((r) => r.startsWith('GET /3/movie/616651'))).toHaveLength(1);
  });

  it('adds descriptions only when asked', async () => {
    const { call } = await setup();
    const plain = await call('whats_on', { channels: ['101'] });
    expect(rows(plain.data)[0]).not.toHaveProperty('description');
    const detailed = await call('whats_on', { channels: ['101'], details: true });
    expect(rows(detailed.data)[0]?.description).toMatch(/^33\/80\. Martin and Martel/);
  });
});

describe('images when TMDb is failing', () => {
  afterEach(() => vi.useRealTimers());

  /** Every matched title in the busy window, answering with `body()`. */
  async function failing(body: () => unknown) {
    const client = await setup();
    const args = { at: '06:00', until: '23:59', limit: 100 };
    const first = await client.call('whats_on', args);
    const titles = new Set(
      rows(first.data).flatMap((r) => {
        const match = r.tmdb as { id: number; type: string } | undefined;
        return match === undefined ? [] : [`GET /3/${match.type}/${match.id}`];
      }),
    );
    expect(titles.size).toBeGreaterThan(12);
    for (const key of titles) client.tmdb.state.fixtures.set(key, body);
    client.tmdb.state.requests.length = 0;
    client.lines.length = 0;
    return { ...client, args, total: first.data.total };
  }

  it.each([
    ['an upstream failure', () => new Response('{}', { status: 503 }), 6],
    ['a refused token', () => new Response('{}', { status: 401 }), 6],
    ['a rate limit (each retried once)', tooManyRequests, 12],
  ])('stops looking titles up after %s', async (_name, body, most) => {
    const { call, args, total, tmdb, lines } = await failing(body);
    const { result, data } = await call('whats_on', args);
    expect(result.isError).toBeFalsy();
    expect(data.total).toBe(total);
    expect(tmdb.state.requests.length).toBeLessThanOrEqual(most);
    expectNoSecrets([...lines, JSON.stringify(result)]);
  });

  it('answers without images when TMDb hangs', async () => {
    const hang = () => new Response(new ReadableStream({}));
    const { call, args, total, tmdb, lines } = await failing(hang);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const answer = call('whats_on', args);
    await vi.advanceTimersByTimeAsync(5_000);
    const { result, data } = await answer;
    expect(result.isError).toBeFalsy();
    expect(data.total).toBe(total);
    expect(data.images).toMatchObject({ base: 'https://image.tmdb.org/t/p/' });
    expect(tmdb.state.requests).toHaveLength(6);
    expect(audits(lines)[0]?.details).toMatchObject({ tmdbCalls: 6 });
  });
});

describe('channel_schedule', () => {
  it("lists a channel's day, UK time", async () => {
    const { call, lines } = await setup();
    const { result, data } = await call('channel_schedule', { channel: 'BBC One' });
    expect(result.isError).toBeFalsy();
    expect(data).toMatchObject({
      channel: 'BBC One EMidHD',
      channelNumber: '101',
      region: 'East Midlands HD',
      date: '2026-12-09',
      asOf: GENERATED_AT,
    });
    const airings = rows(data);
    // The programme running over midnight is included; the day ends at the next midnight.
    expect(airings[0]?.start).toBe('2026-12-08T23:30:00+00:00');
    // A day comes in pages of 15 airings.
    expect(airings).toHaveLength(15);
    expect(data).toMatchObject({ page: 1, totalPages: 2, total: 25 });
    const rest = await call('channel_schedule', { channel: 'BBC One', page: 2 });
    expect(rows(rest.data)).toHaveLength(10);
    expect(rows(rest.data).at(-1)?.title).toBe('MOTD: UEFA Champions League');
    expect([...airings, ...rows(rest.data)].map((a) => a.title)).toContain('EastEnders');
    expect(airings[0]).not.toHaveProperty('description');
    expect(JSON.stringify(data).length).toBeLessThan(10_000);
    expectNoSecrets([...lines, JSON.stringify(result)]);
  });

  it('starts the list at a time given with the day, so an evening is page 1', async () => {
    const { call } = await setup();
    const evening = await call('channel_schedule', { channel: 'BBC One', date: 'tonight' });
    const airings = rows(evening.data);
    // What is on at 18:00 leads; nothing that ended before it is listed.
    const text = (value: unknown) => String(value);
    expect(airings.every((a) => text(a.end) > '2026-12-09T18:00')).toBe(true);
    expect(text(airings[0]?.start) <= '2026-12-09T18:00:00+00:00').toBe(true);
    expect(airings.at(-1)?.title).toBe('MOTD: UEFA Champions League');
    expect(evening.data).toMatchObject({ date: '2026-12-09', page: 1, totalPages: 1 });
    const timed = await call('channel_schedule', { channel: 'BBC One', date: 'tomorrow 20:00' });
    expect(text(rows(timed.data)[0]?.end) > '2026-12-10T20:00').toBe(true);
    expect(timed.data.date).toBe('2026-12-10');
    const small = await call('channel_schedule', { channel: 'BBC One', limit: 5, page: 2 });
    expect(rows(small.data)).toHaveLength(5);
    expect(small.data).toMatchObject({ page: 2, totalPages: 5, total: 25 });
  });

  it('takes tomorrow, weekdays and numbers', async () => {
    const { call } = await setup();
    const { data } = await call('channel_schedule', { channel: '313', date: 'tomorrow' });
    expect(data).toMatchObject({ channel: 'Film4 HD', date: '2026-12-10' });
    expect(rows(data).length).toBeGreaterThan(5);
    const thursday = await call('channel_schedule', { channel: '313', date: 'Thursday' });
    expect(thursday.data.date).toBe('2026-12-10');
  });

  it('rejects days outside the guide and unknown channels', async () => {
    const { call } = await setup();
    const late = await call('channel_schedule', { channel: '101', date: '2026-12-25' });
    expect(late.result.isError).toBe(true);
    expect(late.text).toMatch(/covers 2026-12-09 to 2026-12-10/);
    const unknown = await call('channel_schedule', { channel: '999' });
    expect(unknown.text).toMatch(/No channel is numbered 999/);
  });
});

describe('find_on_tv', () => {
  it('finds a film by TMDb id in the region', async () => {
    const { call, lines } = await setup();
    const { result, data } = await call('find_on_tv', { tmdb_id: 616651, type: 'movie' });
    expect(result.isError).toBeFalsy();
    expect(data).toMatchObject({ matchedBy: 'tmdb_id', region: 'East Midlands HD', total: 1 });
    expect(rows(data)[0]).toMatchObject({
      channel: 'Film4 HD',
      channelNumber: '313',
      start: '2026-12-09T21:00:00+00:00',
      title: 'Stillwater',
    });
    expectNoSecrets([...lines, JSON.stringify(result)]);
    expect(JSON.stringify(audits(lines))).not.toContain('616651');
  });

  it('finds a series by id, soonest first, within the days asked', async () => {
    const { call } = await setup();
    const all = await call('find_on_tv', { tmdb_id: 1871, type: 'tv' });
    const titles = rows(all.data).map((a) => a.title);
    expect(titles.length).toBeGreaterThan(0);
    expect(new Set(titles)).toEqual(new Set(['EastEnders']));
    const starts = rows(all.data).map((a) => a.start);
    expect(starts).toEqual([...starts].sort());
  });

  it('matches titles, including ones Sky cut short', async () => {
    const { call } = await setup();
    const { data } = await call('find_on_tv', { query: 'masterchef the professionals' });
    expect(data.matchedBy).toBe('title');
    expect(rows(data)[0]?.title).toBe('MasterChef: The Professionals');
    const prefix = await call('find_on_tv', { query: 'MasterChef' });
    expect(rows(prefix.data).length).toBeGreaterThan(0);
    const none = await call('find_on_tv', { query: 'Master' });
    expect(rows(none.data)).toEqual([]);
  });

  it('leaves out what has finished', async () => {
    const { call } = await setup(Date.parse('2026-12-09T23:50:00Z'));
    const { data } = await call('find_on_tv', { tmdb_id: 616651, type: 'movie' });
    expect(data.total).toBe(0);
  });

  it('looks from a later time in the same formats as whats_on', async () => {
    const { call } = await setup();
    const later = await call('find_on_tv', { tmdb_id: 616651, type: 'movie', from: 'tomorrow' });
    expect(later.data.total).toBe(0);
    const tonight = await call('find_on_tv', {
      tmdb_id: 616651,
      type: 'movie',
      from: 'today 8pm',
    });
    expect(tonight.data.total).toBe(1);
    const bad = await call('find_on_tv', { tmdb_id: 616651, type: 'movie', from: 'soonish' });
    expect(bad.result.isError).toBe(true);
  });

  it('takes "tomorrow 9pm" in whats_on and "friday 20:00" in channel_schedule', async () => {
    const { call } = await setup();
    const on = await call('whats_on', { at: 'tomorrow 9pm' });
    expect(on.result.isError).toBeFalsy();
    expect(on.data.at).toBe('2026-12-10T21:00:00+00:00');
    const schedule = await call('channel_schedule', { channel: 'BBC One', date: 'tomorrow 20:00' });
    expect(schedule.result.isError).toBeFalsy();
  });

  it('takes everyday phrases for times and days', async () => {
    const { call } = await setup();
    const evening = await call('whats_on', { at: 'tomorrow evening' });
    expect(evening.data.at).toBe('2026-12-10T18:00:00+00:00');
    const late = await call('whats_on', { at: 'tonight', until: 'midnight' });
    expect(late.result.isError).toBeFalsy();
    expect(late.data).toMatchObject({
      at: '2026-12-09T18:00:00+00:00',
      until: '2026-12-10T00:00:00+00:00',
    });
    const dated = await call('channel_schedule', { channel: 'BBC One', date: '10th December' });
    expect(dated.data.date).toBe('2026-12-10');
    // A named day outside the guide's week says what the guide covers, not "bad format".
    const boxing = await call('whats_on', { at: 'boxing day 8pm' });
    expect(boxing.result.isError).toBe(true);
    expect(boxing.text).toContain('The TV guide covers');
  });

  it('finds a radio station by its everyday name, without the TMDb match the guide gave it', async () => {
    const { call, tmdb } = await setup();
    const { data } = await call('channel_schedule', { channel: 'Radio 1', date: 'tomorrow' });
    expect(data).toMatchObject({ channel: 'BBC R1', channelNumber: '0101' });
    // The guide links "Benji B" on Radio 1 to a film of that name.
    const show = rows(data).find((a) => a.title === 'Benji B');
    expect(show).toBeDefined();
    expect(show).not.toHaveProperty('tmdb');
    expect(show).not.toHaveProperty('posterUrl');
    expect(tmdb.state.requests.filter((r) => r.includes('495193'))).toEqual([]);
  });

  it('keeps to free-to-air channels when asked', async () => {
    const { call } = await setup();
    const on = await call('whats_on', { free_to_air: true });
    expect(rows(on.data).map((a) => a.channelNumber)).toEqual(['101', '102', '103', '313']);
    const film = await call('find_on_tv', { tmdb_id: 616651, type: 'movie', free_to_air: true });
    expect(film.data.total).toBe(1);
  });

  it('needs an id or a query', async () => {
    const { call } = await setup();
    const { result, text } = await call('find_on_tv', {});
    expect(result.isError).toBe(true);
    expect(text).toMatch(/tmdb_id \(with type\) or query/);
  });

  it('needs a type with an id, since movie and TV ids overlap', async () => {
    const { call } = await setup();
    const { result, text } = await call('find_on_tv', { tmdb_id: 1871 });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/`type` is required with tmdb_id/);
  });
});

describe('list_channels', () => {
  it('lists TV channels and numbers in the default region', async () => {
    const { call, lines } = await setup();
    const { result, data } = await call('list_channels');
    expect(result.isError).toBeFalsy();
    expect(data).toMatchObject({ region: 'East Midlands HD', total: 5, asOf: GENERATED_AT });
    expect((data.channels as Json[])[0]).toEqual({
      number: '101',
      name: 'BBC One EMidHD',
      hd: true,
    });
    expectNoSecrets([...lines, JSON.stringify(result)]);
  });

  it('shows one variant of a channel, HD over SD, but keeps +1 channels', async () => {
    const { call } = await setup();
    const em = await call('list_channels', { query: 'film4' });
    expect(em.data.channels).toEqual([{ number: '313', name: 'Film4 HD', hd: true }]);
    const london = await call('list_channels', { query: 'film4', tv_region: 'London' });
    expect((london.data.channels as Json[]).map((c) => c.name)).toEqual(['Film4 HD', 'Film4+1']);
  });

  it('filters by name and type', async () => {
    const { call } = await setup();
    const bbc = await call('list_channels', { query: 'bbc one' });
    expect((bbc.data.channels as Json[]).map((c) => c.name)).toEqual([
      'BBC One EMidHD',
      'BBC One Lon HD',
    ]);
    const radio = await call('list_channels', { type: 'radio' });
    expect(radio.data.channels).toEqual([{ number: '0101', name: 'BBC R1' }]);
  });

  it('lists the regions', async () => {
    const { call } = await setup();
    const { data } = await call('list_channels', { regions: true });
    const regions = data.regions as Json[];
    expect(regions).toContainEqual({ name: 'East Midlands HD', id: '4101:20', nation: 'England' });
    expect(regions).toContainEqual({ name: '4109:2', id: '4109:2' });
    expect(data.note).toMatch(/Scotland, Wales and Northern Ireland/);
  });

  it('takes a bouquet:subBouquet region', async () => {
    const { call } = await setup();
    const { data } = await call('list_channels', { tv_region: '4109:2' });
    expect(data).toMatchObject({ region: '4109:2' });
    expect((data.channels as Json[]).map((c) => c.name)).toContain('BBC One NI HD');
  });
});
