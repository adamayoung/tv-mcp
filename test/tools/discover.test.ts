import { describe, expect, it } from 'vitest';
import { JUSTWATCH_ATTRIBUTION } from '../../src/tmdb/urls.js';
import { fixture } from '../fixtures/index.js';
import { audits, connect, expectNoSecrets, textOf } from './harness.js';

interface Paged {
  results: Record<string, unknown>[];
  page: number;
  totalPages: number;
  [key: string]: unknown;
}

/** The path and decoded query of a recorded request. */
function parsed(request: string | undefined): { path: string; query: Record<string, string> } {
  const url = new URL(`https://api.themoviedb.org${(request ?? '').replace(/^GET /, '')}`);
  return { path: url.pathname, query: Object.fromEntries(url.searchParams) };
}

async function discoverHarness() {
  const harness = await connect();
  const { tmdb } = harness;
  tmdb.state.fixtures.set('GET /3/watch/providers/movie', fixture('tmdb/watch-providers-movie-gb'));
  tmdb.state.fixtures.set('GET /3/watch/providers/tv', fixture('tmdb/watch-providers-tv-gb'));
  tmdb.state.fixtures.set('GET /3/genre/movie/list', fixture('tmdb/genre-movie-list'));
  tmdb.state.fixtures.set('GET /3/genre/tv/list', fixture('tmdb/genre-tv-list'));
  tmdb.state.fixtures.set('GET /3/discover/movie', fixture('tmdb/discover-movie'));
  tmdb.state.fixtures.set('GET /3/discover/tv', fixture('tmdb/discover-tv'));
  return harness;
}

describe('browse_provider', () => {
  it("answers what's on a service with subscription, free and ad-funded titles", async () => {
    const { call, tmdb, lines } = await discoverHarness();
    const result = await call('browse_provider', { providers: ['Prime'], type: 'movie' });
    expect(result.isError).toBeFalsy();
    expect(tmdb.state.requests).toHaveLength(2);
    expect(parsed(tmdb.state.requests[0])).toEqual({
      path: '/3/watch/providers/movie',
      query: { watch_region: 'GB' },
    });
    expect(parsed(tmdb.state.requests[1])).toEqual({
      path: '/3/discover/movie',
      query: {
        include_adult: 'false',
        language: 'en-GB',
        page: '1',
        sort_by: 'popularity.desc',
        watch_region: 'GB',
        with_watch_monetization_types: 'flatrate|free|ads',
        with_watch_providers: '9|2100',
      },
    });
    const data = result.structuredContent as Paged;
    expect(data).toMatchObject({
      providers: ['Amazon Prime Video'],
      type: 'movie',
      region: 'GB',
      page: 1,
      totalPages: 38020,
      attribution: JUSTWATCH_ATTRIBUTION,
    });
    expect(data.results[0]).toMatchObject({
      id: 640146,
      type: 'movie',
      title: 'Ant-Man and the Wasp: Quantumania',
      year: 2023,
    });
    expect(JSON.stringify(data).length).toBeLessThan(10_000);
    expect(audits(lines)[0]?.details).toEqual({ count: 5, tmdbCalls: 2 });
    expectNoSecrets([...lines, JSON.stringify(result)]);
  });

  it("counts a named service's other tiers, but keeps an id exact", async () => {
    const { call, tmdb } = await discoverHarness();
    const named = await call('browse_provider', { providers: ['Paramount+'], type: 'tv' });
    await call('browse_provider', { providers: [531], type: 'tv' });
    const [byName, byId] = tmdb.state.requests.filter((r) => r.includes('/discover/'));
    expect(parsed(byName).query.with_watch_providers).toBe('531|2303|2304');
    expect(parsed(byId).query.with_watch_providers).toBe('531');
    expect((named.structuredContent as Paged).providers).toEqual(['Paramount Plus']);
  });

  it('serves a repeat from cache', async () => {
    const { call, tmdb } = await discoverHarness();
    await call('browse_provider', { providers: ['Netflix'], type: 'movie' });
    await call('browse_provider', { providers: ['netflix'], type: 'movie' });
    expect(tmdb.state.calls).toBe(2);
  });

  it('applies genres, years, rating, paid options and several services', async () => {
    const { call, tmdb } = await discoverHarness();
    const result = await call('browse_provider', {
      providers: ['Disney+', 8],
      type: 'tv',
      region: 'gb',
      genres: ['Science Fiction', 'comedy'],
      year_from: 1990,
      year_to: 1999,
      min_rating: 7,
      sort_by: 'rating',
      include_paid: true,
      page: 3,
    });
    expect(result.isError).toBeFalsy();
    const discover = tmdb.state.requests.find((r) => r.includes('/discover/'));
    expect(parsed(discover).query).toEqual({
      include_adult: 'false',
      language: 'en-GB',
      page: '3',
      sort_by: 'vote_average.desc',
      watch_region: 'GB',
      with_watch_monetization_types: 'flatrate|free|ads|rent|buy',
      with_watch_providers: '337|8',
      with_genres: '10765,35',
      'first_air_date.gte': '1990-01-01',
      'first_air_date.lte': '1999-12-31',
      'vote_average.gte': '7',
      'vote_count.gte': '100',
    });
    const data = result.structuredContent as Paged;
    expect(data.providers).toEqual(['Disney Plus', 'Netflix']);
    expect(data.genres).toEqual(['Sci-Fi & Fantasy', 'Comedy']);
    expect(data.results[0]).toMatchObject({ id: 202250, type: 'tv', title: 'Dirty Linen' });
  });

  it('sorts newest without unreleased titles, and by title', async () => {
    const { call, tmdb } = await discoverHarness();
    await call('browse_provider', { providers: ['Netflix'], type: 'movie', sort_by: 'newest' });
    await call('browse_provider', { providers: ['Netflix'], type: 'tv', sort_by: 'title' });
    const [movie, tv] = tmdb.state.requests.filter((r) => r.includes('/discover/'));
    expect(parsed(movie).query).toMatchObject({
      sort_by: 'primary_release_date.desc',
      'primary_release_date.lte': '2026-12-09',
    });
    expect(parsed(tv).query).toMatchObject({ sort_by: 'name.asc' });
    expect(parsed(tv).query['vote_count.gte']).toBeUndefined();
  });

  it('rejects an unknown service with close matches, without calling discover', async () => {
    const { call, tmdb } = await discoverHarness();
    const result = await call('browse_provider', { providers: ['Disny'], type: 'movie' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/No streaming service called "Disny" in GB.*Disney Plus/s);
    expect(tmdb.state.requests.some((r) => r.includes('/discover/'))).toBe(false);
  });

  it('rejects a year range that runs backwards', async () => {
    const { call, tmdb } = await discoverHarness();
    const result = await call('browse_provider', {
      providers: ['Netflix'],
      type: 'movie',
      year_from: 2000,
      year_to: 1990,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/year_from/);
    expect(tmdb.state.calls).toBe(0);
  });
});

describe('trending', () => {
  it('lists trending movies and series today, skipping people', async () => {
    const { call, tmdb, lines } = await connect();
    const trending = fixture('tmdb/trending-all-day') as { results: unknown[] };
    const person = (fixture('tmdb/search-person') as { results: Record<string, unknown>[] })
      .results[0];
    tmdb.state.fixtures.set('GET /3/trending/all/day', {
      ...trending,
      results: [...trending.results, { ...person, media_type: 'person' }],
    });
    const result = await call('trending', {});
    expect(tmdb.state.requests).toEqual(['GET /3/trending/all/day?language=en-GB&page=1']);
    const data = result.structuredContent as Paged;
    expect(data).toMatchObject({ type: 'all', window: 'day', page: 1, totalPages: 1000 });
    expect(data.results.map((r) => [r.id, r.type])).toEqual([
      [934433, 'movie'],
      [868759, 'movie'],
      [502356, 'movie'],
      [103768, 'tv'],
      [640146, 'movie'],
      [124800, 'tv'],
    ]);
    await call('trending', {});
    expect(tmdb.state.calls).toBe(1);
    expectNoSecrets([...lines, JSON.stringify(result)]);
  });

  it('lists one type for the week, on a later page', async () => {
    const { call, tmdb } = await connect();
    tmdb.state.fixtures.set('GET /3/trending/tv/week', fixture('tmdb/tv-recommendations'));
    const result = await call('trending', { type: 'tv', window: 'week', page: 2 });
    expect(tmdb.state.requests).toEqual(['GET /3/trending/tv/week?language=en-GB&page=2']);
    expect((result.structuredContent as Paged).results[0]).toMatchObject({
      id: 1396,
      type: 'tv',
    });
  });
});

/** /similar for movie 11: one title also recommended, one well-voted, one with few votes. */
const SIMILAR = {
  page: 1,
  total_pages: 1,
  results: [
    { id: 424242, title: 'Obscure Space Thing', vote_average: 9.5, vote_count: 4 },
    {
      id: 1891,
      title: 'The Empire Strikes Back',
      release_date: '1980-05-20',
      vote_average: 8.4,
      vote_count: 17000,
    },
    { id: 315162, title: 'Puss in Boots: The Last Wish', vote_average: 8.3, vote_count: 5326 },
  ],
};

describe('recommendations', () => {
  it('recommends titles like a movie, naming the one it is based on', async () => {
    const { call, tmdb, lines } = await connect();
    tmdb.state.fixtures.set('GET /3/movie/11', fixture('tmdb/movie-11'));
    tmdb.state.fixtures.set(
      'GET /3/movie/11/recommendations',
      fixture('tmdb/movie-recommendations'),
    );
    tmdb.state.fixtures.set('GET /3/movie/11/similar', SIMILAR);
    const result = await call('recommendations', { id: 11, type: 'movie' });
    expect(result.isError).toBeFalsy();
    expect([...tmdb.state.requests].sort()).toEqual([
      'GET /3/movie/11/recommendations?language=en-GB&page=1',
      'GET /3/movie/11/similar?language=en-GB&page=1',
      'GET /3/movie/11?language=en-GB',
    ]);
    const data = result.structuredContent as Paged;
    expect(data.basedOn).toEqual({ id: 11, type: 'movie', title: 'Star Wars', year: 1977 });
    expect(data.results.map((r) => r.title)).toContain('John Wick: Chapter 4');
    expect(data).toMatchObject({ page: 1, totalPages: 2 });
    // In both lists first; then by a vote-weighted rating; a title with few votes dropped.
    const ids = data.results.map((r) => r.id);
    expect(ids[0]).toBe(315162);
    expect(ids).toContain(1891);
    expect(ids).not.toContain(424242);
    expect(ids.indexOf(1891)).toBeLessThan(ids.indexOf(713704));
    await call('recommendations', { id: 11, type: 'movie' });
    expect(tmdb.state.calls).toBe(3);
    expect(audits(lines).map((a) => a.details)).toEqual([
      { count: 6, tmdbCalls: 3 },
      { count: 6, tmdbCalls: 0 },
    ]);
    expectNoSecrets([...lines, JSON.stringify(result)]);
  });

  it('recommends series and leaves out the series itself', async () => {
    const { call, tmdb } = await connect();
    tmdb.state.fixtures.set('GET /3/tv/1396', {
      ...(fixture('tmdb/tv-1399') as object),
      id: 1396,
      name: 'Breaking Bad',
      first_air_date: '2008-01-20',
    });
    tmdb.state.fixtures.set('GET /3/tv/1396/recommendations', fixture('tmdb/tv-recommendations'));
    tmdb.state.fixtures.set('GET /3/tv/1396/similar', { page: 1, results: [], total_pages: 1 });
    const result = await call('recommendations', { id: 1396, type: 'tv' });
    const data = result.structuredContent as Paged;
    expect(data.basedOn).toMatchObject({ id: 1396, title: 'Breaking Bad' });
    expect(data.results.map((r) => r.id)).toEqual([66732, 94997, 1402, 44217]);
  });

  it('says when TMDb has no such title', async () => {
    const { call } = await connect();
    const result = await call('recommendations', { id: 999, type: 'movie' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/no title or person with that id/);
  });
});
