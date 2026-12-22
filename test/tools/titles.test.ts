import { describe, expect, it } from 'vitest';
import { type Airing, EpgError, type EpgSource } from '../../src/epg/types.js';
import { JUSTWATCH_ATTRIBUTION } from '../../src/tmdb/urls.js';
import { fixture } from '../fixtures/index.js';
import { connect, expectNoSecrets, textOf } from './harness.js';

const MOVIE = 'GET /3/movie/550';
const TV = 'GET /3/tv/1399';

const AIRING: Airing = {
  channel: 'Film4',
  channelNumber: '313',
  start: '2026-12-10T21:00:00+00:00',
  end: '2026-12-10T23:35:00+00:00',
  title: 'Fight Club',
  tmdb: { id: 550, type: 'movie' },
  certification: '18',
};

/** An EPG that records what it was asked and answers with `airings`. */
function fakeEpg(airings: Airing[] = [AIRING]) {
  const asked: unknown[] = [];
  const epg: EpgSource = {
    airingsFor: (tmdb, options) => {
      asked.push({ tmdb, options });
      return Promise.resolve({ airings, asOf: '2026-12-09T09:46:07Z' });
    },
  };
  return { epg, asked };
}

describe('title_details', () => {
  it('shapes a movie with cast, director, GB certification, providers and airings', async () => {
    const { epg, asked } = fakeEpg();
    const { call, tmdb, lines } = await connect({ epg });
    tmdb.state.fixtures.set(MOVIE, fixture('tmdb/movie-550-details'));
    const result = await call('title_details', { id: 550, type: 'movie' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      id: 550,
      type: 'movie',
      title: 'Fight Club',
      year: 1999,
      genres: ['Drama'],
      runtimeMinutes: 139,
      certification: '18',
      directors: ['David Fincher'],
      region: 'GB',
      streamingOn: ['Netflix', 'Amazon Prime Video', 'Amazon Prime Video with Ads'],
      nextAirings: [AIRING],
      attribution: JUSTWATCH_ATTRIBUTION,
      tmdbUrl: 'https://www.themoviedb.org/movie/550',
    });
    const content = result.structuredContent as {
      cast: { id: number; name: string; profilePath: string | null; profileUrl: string | null }[];
    };
    expect(content.cast.map((c) => c.name)).toContain('Brad Pitt');
    // Cast carry their id (for the person tool) and profile photo; the fixture has no poster or
    // backdrop, so those are null.
    expect(content.cast[0]).toEqual({
      id: expect.any(Number) as unknown,
      name: 'Edward Norton',
      character: expect.any(String) as unknown,
      profilePath: '/5XBzD5WuTyVQZeS4nbcA3Yoimg.jpg',
      profileUrl: 'https://image.tmdb.org/t/p/w185/5XBzD5WuTyVQZeS4nbcA3Yoimg.jpg',
    });
    expect(content.cast.find((c) => c.name === 'Brad Pitt')).toMatchObject({
      profilePath: null,
      profileUrl: null,
    });
    expect(result.structuredContent).toMatchObject({
      posterPath: null,
      backdropPath: null,
      posterUrl: null,
      images: { base: 'https://image.tmdb.org/t/p/' },
    });
    expect(tmdb.state.requests).toEqual([
      'GET /3/movie/550?language=en-GB&append_to_response=credits%2Crelease_dates%2Cwatch%2Fproviders',
    ]);
    expect(asked).toEqual([
      {
        tmdb: { id: 550, type: 'movie' },
        options: { tvRegion: 'East Midlands HD', days: 7, limit: 3 },
      },
    ]);
    expect(JSON.stringify(result.structuredContent).length).toBeLessThan(4000);
    expectNoSecrets([...lines, JSON.stringify(result)]);
  });

  it('shapes a series with seasons, creators and its rating', async () => {
    const { call, tmdb } = await connect({ epg: fakeEpg([]).epg });
    tmdb.state.fixtures.set(TV, fixture('tmdb/tv-1399-details'));
    const result = await call('title_details', { id: 1399, type: 'tv' });
    expect(result.structuredContent).toMatchObject({
      type: 'tv',
      title: 'Game of Thrones',
      year: 2011,
      seasons: 7,
      creators: ['David Benioff'],
      certification: '18',
      streamingOn: ['Sky Go', 'Now TV'],
      nextAirings: [],
      liveTvNote: 'Not on Sky in the next 7 days.',
    });
  });

  it('still answers when live TV is unavailable', async () => {
    const { call, tmdb } = await connect();
    tmdb.state.fixtures.set(MOVIE, fixture('tmdb/movie-550-details'));
    const result = await call('title_details', { id: 550, type: 'movie' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      nextAirings: [],
      liveTvNote: 'Live TV data is unavailable right now.',
    });
  });

  it('still answers when the default TV region is missing from the guide', async () => {
    const epg: EpgSource = {
      airingsFor: () => Promise.reject(new EpgError('invalid', 'Unknown TV region "Narnia"')),
    };
    const { call, tmdb } = await connect({ epg });
    tmdb.state.fixtures.set(MOVIE, fixture('tmdb/movie-550-details'));
    const result = await call('title_details', { id: 550, type: 'movie' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      nextAirings: [],
      liveTvNote: 'Live TV data is unavailable right now.',
    });
    const asked = await call('title_details', { id: 550, type: 'movie', tv_region: 'Narnia' });
    expect(asked.isError).toBe(true);
    expect(textOf(asked)).toMatch(/Unknown TV region/);
  });

  it('says how to recover from an unknown id', async () => {
    const { call } = await connect();
    const result = await call('title_details', { id: 999999, type: 'movie' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/Use search/);
  });
});

describe('where_to_watch', () => {
  it('groups GB providers, links the watch page and adds airings', async () => {
    const { call, tmdb } = await connect({ epg: fakeEpg().epg });
    tmdb.state.fixtures.set(MOVIE, fixture('tmdb/movie-550-details'));
    const result = await call('where_to_watch', { id: 550, type: 'movie' });
    expect(result.structuredContent).toEqual({
      title: { id: 550, type: 'movie', title: 'Fight Club', year: 1999 },
      region: 'GB',
      stream: ['Netflix', 'Amazon Prime Video'],
      free: [],
      ads: ['Amazon Prime Video with Ads'],
      rent: ['Apple TV'],
      buy: ['Apple TV'],
      watchPageUrl: 'https://www.themoviedb.org/movie/550-fight-club/watch?locale=GB',
      airings: [AIRING],
      attribution: JUSTWATCH_ATTRIBUTION,
      asOf: expect.any(String) as unknown,
    });
  });

  it('shares the cached details call with title_details', async () => {
    const { call, tmdb } = await connect({ epg: fakeEpg().epg });
    tmdb.state.fixtures.set(MOVIE, fixture('tmdb/movie-550-details'));
    await call('title_details', { id: 550, type: 'movie' });
    await call('where_to_watch', { id: 550, type: 'movie' });
    expect(tmdb.state.calls).toBe(1);
  });

  it('answers for another country without UK live TV', async () => {
    const { epg, asked } = fakeEpg();
    const { call, tmdb } = await connect({ epg });
    tmdb.state.fixtures.set(MOVIE, fixture('tmdb/movie-550-details'));
    const result = await call('where_to_watch', { id: 550, type: 'movie', region: 'fr' });
    expect(result.structuredContent).toMatchObject({
      region: 'FR',
      stream: [],
      streamingNote: 'No streaming, rental or purchase in FR.',
      airings: [],
      liveTvNote: 'Live TV listings cover the UK (GB) only.',
    });
    expect(asked).toEqual([]);
  });

  it('lists streaming services by country with all_regions', async () => {
    const { call, tmdb } = await connect();
    tmdb.state.fixtures.set(MOVIE, fixture('tmdb/movie-550-details'));
    const result = await call('where_to_watch', { id: 550, type: 'movie', all_regions: true });
    const content = result.structuredContent as { byRegion: Record<string, string[]> };
    expect(content.byRegion.GB).toEqual([
      'Netflix',
      'Amazon Prime Video',
      'Amazon Prime Video with Ads',
    ]);
    expect(result.structuredContent).toMatchObject({ attribution: JUSTWATCH_ATTRIBUTION });
  });

  it('counts free and ad-funded services with all_regions, but not rent or buy', async () => {
    const { call, tmdb } = await connect();
    const iplayer = { provider_id: 38, provider_name: 'BBC iPlayer' };
    const itvx = { provider_id: 41, provider_name: 'ITVX' };
    tmdb.state.fixtures.set(MOVIE, {
      ...(fixture('tmdb/movie-550-details') as object),
      'watch/providers': {
        results: { GB: { free: [iplayer, itvx], ads: [itvx] }, FR: { rent: [itvx] } },
      },
    });
    const result = await call('where_to_watch', { id: 550, type: 'movie', all_regions: true });
    expect(result.structuredContent).toMatchObject({ regions: 1 });
    expect((result.structuredContent as { byRegion: unknown }).byRegion).toEqual({
      GB: ['BBC iPlayer', 'ITVX'],
    });
    // The same service free and with ads is listed once here too.
    const details = await call('title_details', { id: 550, type: 'movie' });
    expect(details.structuredContent).toMatchObject({ streamingOn: ['BBC iPlayer', 'ITVX'] });
  });

  it('takes UK to mean GB', async () => {
    const { call, tmdb } = await connect({ epg: fakeEpg().epg });
    tmdb.state.fixtures.set(MOVIE, fixture('tmdb/movie-550-details'));
    const result = await call('where_to_watch', { id: 550, type: 'movie', region: 'uk' });
    expect(result.structuredContent).toMatchObject({
      region: 'GB',
      stream: ['Netflix', 'Amazon Prime Video'],
      airings: [AIRING],
    });
  });

  it('reports an EPG input error but not an outage', async () => {
    const epg: EpgSource = {
      airingsFor: () => Promise.reject(new EpgError('invalid', 'No Sky region called "Mars".')),
    };
    const { call, tmdb } = await connect({ epg });
    tmdb.state.fixtures.set(MOVIE, fixture('tmdb/movie-550-details'));
    const result = await call('where_to_watch', { id: 550, type: 'movie', tv_region: 'Mars' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/Mars/);
  });
});
