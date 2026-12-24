import { describe, expect, it } from 'vitest';
import { fixture } from '../fixtures/index.js';
import { audits, connect, expectNoSecrets, textOf } from './harness.js';

interface Paged {
  results: Record<string, unknown>[];
  page: number;
  totalPages: number;
  note?: string;
}

/** search/multi's recorded Star Wars page plus a person, as multi mixes them. */
function multiWithPerson() {
  const multi = fixture('tmdb/search-multi') as { results: unknown[] };
  const people = fixture('tmdb/search-person') as { results: Record<string, unknown>[] };
  return {
    ...multi,
    results: [...multi.results, { ...people.results[0], media_type: 'person' }],
  };
}

describe('search', () => {
  it('searches everything with search/multi and shapes titles and people', async () => {
    const { call, tmdb, lines } = await connect();
    tmdb.state.fixtures.set('GET /3/search/multi', multiWithPerson());
    const result = await call('search', { query: 'star wars' });
    expect(result.isError).toBeFalsy();
    const data = result.structuredContent as Paged;
    expect(tmdb.state.requests).toEqual([
      'GET /3/search/multi?query=star+wars&include_adult=false&language=en-GB&page=1',
    ]);
    expect(data.page).toBe(1);
    expect(data.totalPages).toBe(11);
    expect(data.results[0]).toEqual({
      id: 11,
      type: 'movie',
      title: 'Star Wars',
      year: 1977,
      overview: expect.stringMatching(/^Princess Leia/) as unknown,
      rating: 8.2,
      votes: 18528,
      posterPath: '/6FfCtAuVAW8XJjZ7eWeLibRLWTw.jpg',
      backdropPath: '/aDYSnJAK0BTVeE8osOy22Kz3SXY.jpg',
      posterUrl: 'https://image.tmdb.org/t/p/w342/6FfCtAuVAW8XJjZ7eWeLibRLWTw.jpg',
      tmdbUrl: 'https://www.themoviedb.org/movie/11',
    });
    expect(data.results[2]).toMatchObject({ id: 83867, type: 'tv', title: 'Star Wars: Andor' });
    expect(data.results.at(-1)).toEqual({
      id: 31,
      type: 'person',
      name: 'Tom Hanks',
      knownForDepartment: 'Acting',
      knownFor: ['Forrest Gump', 'Toy Story', 'The Green Mile'],
      profilePath: '/xndWFsBlClOJFRdhSt4NBwiPq2o.jpg',
      profileUrl: 'https://image.tmdb.org/t/p/w185/xndWFsBlClOJFRdhSt4NBwiPq2o.jpg',
      tmdbUrl: 'https://www.themoviedb.org/person/31',
    });
    expect((data as unknown as { images: unknown }).images).toMatchObject({
      base: 'https://image.tmdb.org/t/p/',
      posterSizes: ['w92', 'w154', 'w185', 'w342', 'w500', 'w780', 'original'],
    });
    expect(JSON.stringify(data).length).toBeLessThan(10_000);
    expect(audits(lines)[0]?.details).toEqual({ count: 9, tmdbCalls: 1 });
    expectNoSecrets([...lines, JSON.stringify(result)]);
  });

  it('serves a repeat from cache', async () => {
    const { call, tmdb } = await connect();
    tmdb.state.fixtures.set('GET /3/search/multi', fixture('tmdb/search-multi'));
    await call('search', { query: 'star wars' });
    await call('search', { query: 'star wars' });
    expect(tmdb.state.calls).toBe(1);
  });

  it('filters search/multi by year itself, drops people, and says so', async () => {
    const { call, tmdb } = await connect();
    tmdb.state.fixtures.set('GET /3/search/multi', multiWithPerson());
    const result = await call('search', { query: 'star wars', year: 1977 });
    const data = result.structuredContent as Paged;
    expect(tmdb.state.requests[0]).not.toMatch(/year/);
    expect(data.results.map((r) => r.id)).toEqual([11]);
    expect(data.note).toMatch(/type movie or tv/);
  });

  it('passes the year to typed movie and tv searches', async () => {
    const { call, tmdb } = await connect();
    tmdb.state.fixtures.set('GET /3/search/movie', fixture('tmdb/search-movie'));
    tmdb.state.fixtures.set('GET /3/search/tv', fixture('tmdb/search-tv'));
    const movies = await call('search', { query: 'fight club', type: 'movie', year: 1999 });
    const shows = await call('search', { query: 'breaking bad', type: 'tv', year: 2008 });
    expect(tmdb.state.requests).toEqual([
      'GET /3/search/movie?query=fight+club&include_adult=false&language=en-GB&page=1&primary_release_year=1999',
      'GET /3/search/tv?query=breaking+bad&include_adult=false&language=en-GB&page=1&first_air_date_year=2008',
    ]);
    expect((movies.structuredContent as Paged).results[0]).toMatchObject({
      id: 550,
      type: 'movie',
      title: 'Fight Club',
      year: 1999,
    });
    expect((shows.structuredContent as Paged).results).toEqual([
      expect.objectContaining({ id: 1396, type: 'tv', title: 'Breaking Bad', year: 2008 }),
    ]);
  });

  it('searches people', async () => {
    const { call, tmdb } = await connect();
    tmdb.state.fixtures.set('GET /3/search/person', fixture('tmdb/search-person'));
    const result = await call('search', { query: 'tom hanks', type: 'person', page: 2 });
    expect(tmdb.state.requests).toEqual([
      'GET /3/search/person?query=tom+hanks&include_adult=false&language=en-GB&page=2',
    ]);
    expect((result.structuredContent as Paged).results[0]).toMatchObject({
      id: 31,
      type: 'person',
      name: 'Tom Hanks',
    });
  });

  it('rejects an empty query before calling TMDb', async () => {
    const { call, tmdb } = await connect();
    const result = await call('search', { query: '' });
    expect(result.isError).toBe(true);
    expect(tmdb.state.calls).toBe(0);
  });

  it('reports TMDb failures in its own words', async () => {
    const { call, tmdb, lines } = await connect();
    tmdb.state.fixtures.set(
      'GET /3/search/multi',
      () => new Response('{"status_message":"secret upstream text"}', { status: 500 }),
    );
    const result = await call('search', { query: 'star wars' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/Could not reach TMDb/);
    expect(textOf(result)).not.toMatch(/secret upstream text/);
    expect(lines.join('\n')).not.toMatch(/star/);
  });

  it('keeps a full page of 20 long-blurbed titles under 10 KB by shortening the blurbs', async () => {
    const { call, tmdb } = await connect();
    const overview =
      'Eight-year-old Kevin McCallister makes the most of the situation after his family ' +
      'unwittingly leaves him behind when they go on Christmas vacation. When thieves try to ' +
      'break into his home, he puts up a fight like no other.';
    tmdb.state.fixtures.set('GET /3/search/multi', {
      page: 1,
      total_pages: 4,
      total_results: 80,
      results: Array.from({ length: 20 }, (_, i) => ({
        id: 1_000_000 + i,
        media_type: 'movie',
        title: `A Fairly Long Film Title, Part ${i}`,
        release_date: '2026-06-01',
        overview,
        vote_average: 7.456,
        vote_count: 13444,
        poster_path: '/onTSipZ8R3bliBdKfPtsDuHTdlL.jpg',
        backdrop_path: '/ih2xVgeMS8R5WUetYE8Mr9hVTlB.jpg',
      })),
    });
    const result = await call('search', { query: 'a fairly long film title' });
    const data = result.structuredContent as { results: Record<string, string>[] };
    expect(JSON.stringify(data).length).toBeLessThanOrEqual(10_000);
    expect(data.results).toHaveLength(20);
    for (const row of data.results) {
      expect(row.overview?.length).toBeGreaterThan(80);
      expect(row.overview?.length).toBeLessThan(200);
      expect(row.posterUrl).toBe('https://image.tmdb.org/t/p/w342/onTSipZ8R3bliBdKfPtsDuHTdlL.jpg');
      expect(row.backdropPath).toBe('/ih2xVgeMS8R5WUetYE8Mr9hVTlB.jpg');
    }
  });
});
