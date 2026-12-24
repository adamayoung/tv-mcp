import { describe, expect, it } from 'vitest';
import { isTmdbError } from '../../src/tmdb/errors.js';
import { resolveGenres, resolveProviders } from '../../src/tools/resolve.js';
import { fixture } from '../fixtures/index.js';
import { connect } from './harness.js';

async function setup() {
  const harness = await connect();
  const { tmdb } = harness;
  tmdb.state.fixtures.set('GET /3/watch/providers/movie', fixture('tmdb/watch-providers-movie-gb'));
  tmdb.state.fixtures.set('GET /3/watch/providers/tv', fixture('tmdb/watch-providers-tv-gb'));
  tmdb.state.fixtures.set('GET /3/genre/movie/list', fixture('tmdb/genre-movie-list'));
  tmdb.state.fixtures.set('GET /3/genre/tv/list', fixture('tmdb/genre-tv-list'));
  return harness;
}

async function invalidMessage(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (isTmdbError(error, 'invalid')) return error.message;
    throw error;
  }
  throw new Error('expected an invalid error');
}

describe('resolveProviders', () => {
  it('resolves exact names, everyday names and ids', async () => {
    const { context } = await setup();
    const result = await resolveProviders(
      context,
      ['netflix', 'Disney+', 'Prime', 'iPlayer', 'now', 'apple tv+', 337],
      'movie',
      'GB',
    );
    expect(result.providers).toEqual([
      { id: 8, name: 'Netflix' },
      { id: 337, name: 'Disney Plus' },
      { id: 9, name: 'Amazon Prime Video' },
      { id: 38, name: 'BBC iPlayer' },
      { id: 39, name: 'Now TV' },
      { id: 350, name: 'Apple TV Plus' },
    ]);
    expect(result.tmdbCalls).toBe(1);
  });

  it('fetches the region list once and caches it', async () => {
    const { context, tmdb } = await setup();
    await resolveProviders(context, ['Netflix'], 'tv', 'GB');
    const again = await resolveProviders(context, ['ITVX'], 'tv', 'GB');
    expect(again.tmdbCalls).toBe(0);
    expect(tmdb.state.requests).toEqual(['GET /3/watch/providers/tv?watch_region=GB']);
  });

  it('accepts an id TMDb does not list, as a number string too', async () => {
    const { context } = await setup();
    const result = await resolveProviders(context, ['99999'], 'movie', 'GB');
    expect(result.providers).toEqual([{ id: 99999, name: '99999' }]);
  });

  it('prefers an exact name over an alias, so renamed services still resolve', async () => {
    const { context, tmdb } = await connect();
    tmdb.state.fixtures.set('GET /3/watch/providers/tv', {
      results: [
        { provider_id: 2343, provider_name: 'Channel 4 Plus', display_priority: 4 },
        { provider_id: 103, provider_name: 'Channel 4', display_priority: 5 },
        { provider_id: 333, provider_name: '5', display_priority: 7 },
      ],
    });
    const result = await resolveProviders(
      context,
      ['Channel 4', 'channel4', 'All 4', 'Channel 5', 'My5'],
      'tv',
      'GB',
    );
    expect(result.providers).toEqual([
      { id: 103, name: 'Channel 4' },
      { id: 333, name: '5' },
    ]);
    // "5" is Channel 5's name, not provider id 5; a number is still an id.
    const five = await resolveProviders(context, ['5'], 'tv', 'GB');
    expect(five.providers).toEqual([{ id: 333, name: '5' }]);
    const byNumber = await resolveProviders(context, [5], 'tv', 'GB');
    expect(byNumber.providers).toEqual([{ id: 5, name: '5' }]);
  });

  it('still maps everyday names onto older TMDb names', async () => {
    const { context } = await setup();
    const result = await resolveProviders(context, ['Channel 4', 'Channel 5'], 'tv', 'GB');
    expect(result.providers.map((p) => p.name)).toEqual(['All 4', 'My5']);
  });

  describe("with today's GB names", () => {
    async function live() {
      const harness = await connect();
      const { providers } = fixture('tmdb/gb-providers-2026-12') as {
        providers: { id: number; name: string }[];
      };
      harness.tmdb.state.fixtures.set('GET /3/watch/providers/tv', {
        results: providers.map((p, i) => ({
          provider_id: p.id,
          provider_name: p.name,
          display_priority: i,
        })),
      });
      return harness.context;
    }

    it.each([
      ['Apple TV+', 350],
      ['Apple TV Plus', 350],
      ['U', 137],
      ['HBO', 1899],
      ['Discovery', 524],
      ['ITV', 41],
      ['BritBox', 197],
      ['Sky Cinema', 591],
      ['NOW Cinema', 591],
    ])('resolves %s to %i', async (name, id) => {
      const { providers } = await resolveProviders(await live(), [name], 'tv', 'GB');
      expect(providers.map((p) => p.id)).toEqual([id]);
    });

    it('does not guess from a single letter', async () => {
      expect(await invalidMessage(resolveProviders(await live(), ['a'], 'tv', 'GB'))).toMatch(
        /No streaming service called "a"/,
      );
    });
  });

  it('looks in both lists for type all, and says which services were named', async () => {
    const { context, tmdb } = await connect();
    const entry = (id: number, name: string) => ({ provider_id: id, provider_name: name });
    tmdb.state.fixtures.set('GET /3/watch/providers/movie', { results: [entry(8, 'Netflix')] });
    tmdb.state.fixtures.set('GET /3/watch/providers/tv', {
      results: [entry(8, 'Netflix'), entry(593, 'STV Player')],
    });
    const result = await resolveProviders(context, ['STV Player', 8], 'all', 'GB');
    expect(result.providers).toEqual([
      { id: 593, name: 'STV Player' },
      { id: 8, name: 'Netflix' },
    ]);
    expect([...result.byName]).toEqual([593]);
    expect(result.tmdbCalls).toBe(2);
  });

  it('rejects an unknown name with the closest matches', async () => {
    const { context } = await setup();
    const message = await invalidMessage(resolveProviders(context, ['Netflicks'], 'movie', 'GB'));
    expect(message).toMatch(/No streaming service called "Netflicks" in GB/);
    expect(message).toMatch(/Netflix/);
    expect(message).toMatch(/list_providers/);
  });
});

describe('resolveGenres', () => {
  it('resolves names case-insensitively and accepts ids', async () => {
    const { context } = await setup();
    const result = await resolveGenres(context, ['comedy', 'Science Fiction', 27], 'movie');
    expect(result.genres).toEqual([
      { id: 35, name: 'Comedy' },
      { id: 878, name: 'Science Fiction' },
      { id: 27, name: 'Horror' },
    ]);
  });

  it('maps movie genre names onto TV genres', async () => {
    const { context } = await setup();
    const result = await resolveGenres(context, ['Science Fiction', 'action', 'sci-fi'], 'tv');
    expect(result.genres).toEqual([
      { id: 10765, name: 'Sci-Fi & Fantasy' },
      { id: 10759, name: 'Action & Adventure' },
    ]);
  });

  it('rejects an unknown genre or a genre id of the other type', async () => {
    const { context } = await setup();
    expect(await invalidMessage(resolveGenres(context, ['Comdy'], 'movie'))).toMatch(
      /No movie genre called "Comdy".*Comedy/,
    );
    expect(await invalidMessage(resolveGenres(context, [10765], 'movie'))).toMatch(
      /No movie genre with id 10765/,
    );
  });
});
