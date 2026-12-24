import { describe, expect, it } from 'vitest';
import { JUSTWATCH_ATTRIBUTION } from '../../src/tmdb/urls.js';
import { fixture } from '../fixtures/index.js';
import { audits, connect, expectNoSecrets, textOf } from './harness.js';

interface Credit {
  id: number;
  type: string;
  title: string;
  year?: number;
  role?: string;
  votes?: number;
  posterPath?: string | null;
  backdropPath?: string | null;
  posterUrl?: string | null;
}
interface PersonResult {
  id: number;
  name: string;
  knownForDepartment?: string;
  born?: string;
  died?: string;
  placeOfBirth?: string;
  bio?: string;
  profilePath: string | null;
  profileUrl: string | null;
  knownFor: { id: number; title: string }[];
  filmography: Credit[];
  tmdbUrl: string;
}

/** Every distinct film and series Tom Hanks is credited on in the fixture. */
const TITLES = (() => {
  const { combined_credits: credits } = fixture('tmdb/person-31') as {
    combined_credits: Record<'cast' | 'crew', { id: number; media_type: string }[]>;
  };
  const seen = new Map<string, { type: string; id: number }>();
  for (const credit of [...credits.cast, ...credits.crew]) {
    seen.set(`${credit.media_type}:${credit.id}`, { type: credit.media_type, id: credit.id });
  }
  return [...seen.values()];
})();
/** Their work: every title but the one talk-show guest spot. */
const WORKS = TITLES.length - 1;

describe('person', () => {
  it('returns a short bio, what they are known for and a trimmed filmography', async () => {
    const { call, tmdb, lines } = await connect();
    tmdb.state.fixtures.set('GET /3/person/31', fixture('tmdb/person-31'));
    const result = await call('person', { id: 31 });
    expect(result.isError).toBeFalsy();
    expect(tmdb.state.requests).toEqual([
      'GET /3/person/31?append_to_response=combined_credits&language=en-GB',
    ]);
    const data = result.structuredContent as PersonResult;
    expect(data).toMatchObject({
      id: 31,
      name: 'Tom Hanks',
      knownForDepartment: 'Acting',
      born: '1956-07-09',
      placeOfBirth: 'Concord, California, USA',
      profilePath: '/xndWFsBlClOJFRdhSt4NBwiPq2o.jpg',
      profileUrl: 'https://image.tmdb.org/t/p/w185/xndWFsBlClOJFRdhSt4NBwiPq2o.jpg',
      images: { base: 'https://image.tmdb.org/t/p/' },
      tmdbUrl: 'https://www.themoviedb.org/person/31',
    });
    expect(data.died).toBeUndefined();
    expect(data.bio?.length).toBeLessThanOrEqual(600);
    expect(data.bio).toMatch(/^Thomas Jeffrey Hanks/);
    expect(data.knownFor.map((t) => t.title)).toEqual([
      'Forrest Gump',
      'Toy Story',
      'The Green Mile',
      'Saving Private Ryan',
      'Catch Me If You Can',
    ]);
    expect(data.knownFor[0]).toMatchObject({ id: 13, type: 'movie', year: 1994 });
    expect(data.filmography).toHaveLength(20);
    expect(data.filmography[0]).toMatchObject({
      id: 13,
      type: 'movie',
      title: 'Forrest Gump',
      year: 1994,
      role: 'Forrest Gump',
      posterPath: '/arw2vcBveWOVZr6pxd9XTd1TdQa.jpg',
      backdropPath: '/3h1JZGDhZ8nzxdgvkxha0qBqi05.jpg',
      posterUrl: 'https://image.tmdb.org/t/p/w342/arw2vcBveWOVZr6pxd9XTd1TdQa.jpg',
    });
    expect(data.filmography[0]).toMatchObject({
      posterPath: '/arw2vcBveWOVZr6pxd9XTd1TdQa.jpg',
      backdropPath: '/3h1JZGDhZ8nzxdgvkxha0qBqi05.jpg',
      posterUrl: 'https://image.tmdb.org/t/p/w342/arw2vcBveWOVZr6pxd9XTd1TdQa.jpg',
    });
    // Cast and crew credits on one title merge into one line.
    expect(data.filmography.find((c) => c.title === 'Cast Away')?.role).toBe(
      'Chuck Noland; Producer',
    );
    const votes = data.filmography.map((c) => c.id);
    expect(new Set(votes).size).toBe(votes.length);
    expect(JSON.stringify(data).length).toBeLessThan(10_000);
    expect(audits(lines)[0]?.details).toEqual({ count: 20, tmdbCalls: 1 });
    expectNoSecrets([...lines, JSON.stringify(result)]);
  });

  it('keeps only the work on my services, saying where, for "what can I watch with them in"', async () => {
    const { call, tmdb, lines } = await connect();
    tmdb.state.fixtures.set('GET /3/person/31', fixture('tmdb/person-31'));
    // Forrest Gump (13) on Netflix, Toy Story (862) on Disney+, the rest rent-only or abroad.
    const gb: Record<number, unknown> = {
      13: { flatrate: [{ provider_id: 8 }] },
      862: { flatrate: [{ provider_id: 337 }], rent: [{ provider_id: 2 }] },
      497: { rent: [{ provider_id: 2 }] },
    };
    for (const { type, id } of TITLES) {
      tmdb.state.fixtures.set(`GET /3/${type}/${id}/watch/providers`, { results: {} });
    }
    for (const [id, country] of Object.entries(gb)) {
      tmdb.state.fixtures.set(`GET /3/movie/${id}/watch/providers`, {
        results: { GB: country, US: { flatrate: [{ provider_id: 8 }] } },
      });
    }

    const result = await call('person', { id: 31, my_services: true });
    expect(result.isError).toBeFalsy();
    const data = result.structuredContent as PersonResult & Record<string, unknown>;
    expect(data.filmography.map((c) => [c.title, (c as { on?: string[] }).on])).toEqual([
      ['Forrest Gump', ['Netflix']],
      ['Toy Story', ['Disney+']],
    ]);
    expect(data.filmography[0]).toMatchObject({ role: 'Forrest Gump', year: 1994 });
    expect(data).toMatchObject({
      myServices: true,
      scanned: WORKS,
      attribution: JUSTWATCH_ATTRIBUTION,
    });
    // Known for is who they are, whatever is streaming.
    expect(data.knownFor).toHaveLength(5);
    expect(tmdb.state.requests.filter((r) => r.includes('/watch/providers'))).toHaveLength(WORKS);
    expect(audits(lines)[0]?.details).toMatchObject({ count: 2 });
    expect(JSON.stringify(audits(lines))).not.toContain('Netflix');

    // A repeat is served from cache.
    const before = tmdb.state.requests.length;
    await call('person', { id: 31, my_services: true });
    expect(tmdb.state.requests).toHaveLength(before);
    expectNoSecrets([...lines, JSON.stringify(result)]);
  });

  it('filters to named services, and says so when nothing is on them', async () => {
    const { call, tmdb } = await connect();
    tmdb.state.fixtures.set('GET /3/person/31', fixture('tmdb/person-31'));
    const { providers } = fixture('tmdb/gb-providers-2026-12') as {
      providers: { id: number; name: string }[];
    };
    const list = {
      results: providers.map((p, i) => ({
        provider_id: p.id,
        provider_name: p.name,
        display_priority: i,
      })),
    };
    tmdb.state.fixtures.set('GET /3/watch/providers/movie', list);
    tmdb.state.fixtures.set('GET /3/watch/providers/tv', list);
    for (const { type, id } of TITLES) {
      tmdb.state.fixtures.set(`GET /3/${type}/${id}/watch/providers`, {
        results: { GB: { flatrate: [{ provider_id: 8 }] } },
      });
    }
    const netflix = await call('person', { id: 31, services: ['Netflix'] });
    const onNetflix = netflix.structuredContent as PersonResult & Record<string, unknown>;
    expect(onNetflix.services).toEqual(['Netflix']);
    expect(onNetflix.filmography).toHaveLength(20);

    const iplayer = await call('person', { id: 31, services: ['iPlayer'] });
    const onIplayer = iplayer.structuredContent as PersonResult & Record<string, unknown>;
    expect(onIplayer.filmography).toEqual([]);
    expect(onIplayer.note).toMatch(
      new RegExp(`None of their ${WORKS} best-known titles is on BBC iPlayer`),
    );

    const bad = await call('person', { id: 31, services: ['Netflicks Plus Ultra'] });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/No streaming service called/);
  });

  it('serves a repeat from cache and caches per language', async () => {
    const { call, tmdb } = await connect();
    tmdb.state.fixtures.set('GET /3/person/31', fixture('tmdb/person-31'));
    await call('person', { id: 31 });
    await call('person', { id: 31 });
    await call('person', { id: 31, language: 'fr-FR' });
    expect(tmdb.state.calls).toBe(2);
  });

  it('leaves talk shows and news out of known-for and filmography', async () => {
    const { call, tmdb } = await connect();
    const person = fixture('tmdb/person-31') as {
      combined_credits: { cast: Record<string, unknown>[] };
    };
    for (const credit of person.combined_credits.cast) {
      if (credit.name === 'Last Week Tonight with John Oliver') credit.vote_count = 99_999;
    }
    tmdb.state.fixtures.set('GET /3/person/31', person);
    const data = (await call('person', { id: 31 })).structuredContent as PersonResult;
    expect(data.knownFor.map((t) => t.title)).not.toContain('Last Week Tonight with John Oliver');
    expect(data.filmography.map((t) => t.title)).not.toContain(
      'Last Week Tonight with John Oliver',
    );
  });

  it("keeps a presenter's own talk show, but not guest spots", async () => {
    const { call, tmdb } = await connect();
    const talk = (id: number, name: string, character: string, episodes?: number) => ({
      id,
      name,
      character,
      media_type: 'tv',
      genre_ids: [10767],
      vote_count: 100,
      ...(episodes === undefined ? {} : { episode_count: episodes }),
    });
    tmdb.state.fixtures.set('GET /3/person/78577', {
      id: 78577,
      name: 'A Presenter',
      known_for_department: 'Acting',
      combined_credits: {
        cast: [
          talk(1, 'Own Show', 'Self - Host', 480),
          talk(2, 'Short Series', 'Self - Presenter', 6),
          talk(3, 'Daily News', 'Self', 300),
          talk(4, 'Sketches', 'Various Characters', 1),
          talk(5, 'Rival Show', 'Self - Guest', 25),
          talk(6, 'Breakfast', 'Self', 2),
          talk(7, 'Panel', 'Self - Guest Host', 1),
          talk(8, 'Unknown', '', 1),
          talk(9, 'No Count', 'Self'),
          talk(10, 'One Night', 'Self - Host', 1),
        ],
        crew: [{ ...talk(11, 'Produced', '', 12), job: 'Producer', department: 'Production' }],
      },
    });
    const data = (await call('person', { id: 78577 })).structuredContent as PersonResult;
    expect(data.filmography.map((t) => t.id)).toEqual([1, 2, 3, 4, 11]);
    expect(data.knownFor.map((t) => t.id)).toEqual([1, 2, 3, 4]);
  });

  it('says when TMDb has no such person', async () => {
    const { call } = await connect();
    const result = await call('person', { id: 424242 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/no title or person with that id/);
  });
});
