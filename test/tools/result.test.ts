import { describe, expect, it } from 'vitest';
import { fitToBudget, jsonResult, PAGE_BUDGET } from '../../src/tools/result.js';

const BLURB =
  'Eight-year-old Kevin McCallister makes the most of the situation after his family unwittingly ' +
  'leaves him behind when they go on Christmas vacation. When thieves try to break into his home…';

/** A title row as search, trending and browse_provider return it, with every field filled. */
const row = (i: number) => ({
  id: 1_000_000 + i,
  type: 'movie',
  title: `A Fairly Long Film Title, Part ${i}`,
  year: 2026,
  overview: BLURB,
  rating: 7.5,
  votes: 13444,
  posterPath: '/onTSipZ8R3bliBdKfPtsDuHTdlL.jpg',
  backdropPath: '/ih2xVgeMS8R5WUetYE8Mr9hVTlB.jpg',
  posterUrl: 'https://image.tmdb.org/t/p/w342/onTSipZ8R3bliBdKfPtsDuHTdlL.jpg',
  tmdbUrl: `https://www.themoviedb.org/movie/${1_000_000 + i}`,
  on: ['Netflix', 'Disney+'],
});
const page = (rows: number) => ({
  type: 'all',
  results: Array.from({ length: rows }, (_, i) => row(i)),
  page: 1,
  totalPages: 3,
});
const size = (data: unknown) => JSON.stringify(data).length;

describe('fitToBudget', () => {
  it('leaves a result that fits exactly as it is', () => {
    const data = page(10);
    expect(fitToBudget(data)).toBe(data);
  });

  it('shortens the blurbs of a full page of titles until it fits, and nothing else', () => {
    const data = page(20);
    expect(size(data)).toBeGreaterThan(PAGE_BUDGET);
    const fitted = fitToBudget(data) as ReturnType<typeof page>;
    expect(size(fitted)).toBeLessThanOrEqual(PAGE_BUDGET);
    expect(fitted.results).toHaveLength(20);
    for (const [i, result] of fitted.results.entries()) {
      const { overview, ...rest } = result;
      expect({ ...rest, overview: BLURB }).toEqual(row(i));
      expect(overview.endsWith('…')).toBe(true);
      expect(BLURB.startsWith(overview.slice(0, -1))).toBe(true);
      // As long as the budget allows, not the shortest every time.
      expect(overview.length).toBeGreaterThan(80);
    }
    // The caller's data is untouched.
    expect(data.results[0]?.overview).toBe(BLURB);
  });

  it('shortens descriptions and a bio too, wherever they sit', () => {
    const data = {
      bio: BLURB.repeat(3),
      airings: Array.from({ length: 24 }, (_, i) => ({ ...row(i), description: BLURB })),
    };
    const fitted = fitToBudget(data) as typeof data;
    expect(fitted.bio.length).toBeLessThanOrEqual(60);
    expect(fitted.airings[0]?.description.length).toBeLessThanOrEqual(60);
    expect(fitted.airings[0]?.title).toBe(row(0).title);
  });
});

describe('page sizes of the live TV tools', () => {
  /** An airing with every field, as whats_on and channel_schedule list it. */
  const airing = (i: number) => ({
    channel: 'BBC One EMidHD',
    channelNumber: '101',
    start: '2026-12-24T18:00:00+00:00',
    end: '2026-12-24T19:30:00+00:00',
    title: `A Fairly Long Programme Title ${i}`,
    season: 12,
    episode: 24,
    tmdb: { id: 1_000_000 + i, type: 'movie' },
    genres: ['Animation', 'Comedy', 'Action', 'Science Fiction', 'Family'],
    certification: '12A',
    rating: 7.5,
    next: { title: 'Another Fairly Long Programme Title', start: '2026-12-24T19:30:00+00:00' },
    posterPath: '/onTSipZ8R3bliBdKfPtsDuHTdlL.jpg',
    backdropPath: '/ih2xVgeMS8R5WUetYE8Mr9hVTlB.jpg',
    posterUrl: 'https://image.tmdb.org/t/p/w342/onTSipZ8R3bliBdKfPtsDuHTdlL.jpg',
  });
  const grid = (rows: number, description?: string) => ({
    at: '2026-12-24T18:00:00+00:00',
    region: 'East Midlands HD',
    airings: Array.from({ length: rows }, (_, i) => ({
      ...airing(i),
      ...(description === undefined ? {} : { description }),
    })),
    page: 1,
    totalPages: 10,
    total: 249,
    images: {
      base: 'https://image.tmdb.org/t/p/',
      posterSizes: ['w92', 'w154', 'w185', 'w342', 'w500', 'w780', 'original'],
      backdropSizes: ['w300', 'w780', 'w1280', 'original'],
      profileSizes: ['w45', 'w185', 'h632', 'original'],
    },
    asOf: '2026-12-24T11:55:03Z',
  });

  it('fits a default grid page (15) when every airing is matched and pictured', () => {
    expect(size(grid(15))).toBeLessThanOrEqual(PAGE_BUDGET);
    // The old default of 25 did not.
    expect(size(grid(25))).toBeGreaterThan(PAGE_BUDGET);
  });

  it('fits a default find_on_tv page (12) with its descriptions', () => {
    const fitted = fitToBudget(grid(12, BLURB));
    expect(size(fitted)).toBeLessThanOrEqual(PAGE_BUDGET);
  });
});

describe('jsonResult', () => {
  it('sends compact JSON text matching the structured content', () => {
    const result = jsonResult(page(20));
    const [content] = result.content;
    const text = content?.type === 'text' ? content.text : '';
    expect(text).not.toContain('\n');
    expect(JSON.parse(text)).toEqual(result.structuredContent);
    expect(text.length).toBeLessThanOrEqual(PAGE_BUDGET);
  });
});
