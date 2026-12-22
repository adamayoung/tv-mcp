import { describe, expect, it } from 'vitest';
import { FREE_TO_AIR_CHANNELS, isFreeToAir } from '../../src/epg/freeToAir.js';
import { EpgError, type EpgSource } from '../../src/epg/types.js';
import { JUSTWATCH_ATTRIBUTION } from '../../src/tmdb/urls.js';
import { MAX_SCAN_PAGES, MY_SERVICES } from '../../src/tools/myServices.js';
import { fixture } from '../fixtures/index.js';
import { audits, connect, expectNoSecrets, textOf } from './harness.js';

type Json = Record<string, unknown>;
type Row = { id: number; type: string; on: string[]; onTv?: { channel: string; start: string } };

/** watch/providers answers: Netflix for one film, iPlayer free for a series, the rest abroad. */
function providers(url: URL) {
  const id = Number(/\/(\d+)\/watch\/providers$/.exec(url.pathname)?.[1]);
  const gb: Record<number, Json> = {
    934433: { flatrate: [{ provider_id: 1796 }] },
    103768: { free: [{ provider_id: 38 }] },
    868759: { rent: [{ provider_id: 2 }] },
  };
  return {
    id,
    results: {
      ...(gb[id] === undefined ? {} : { GB: gb[id] }),
      US: { flatrate: [{ provider_id: 8 }] },
    },
  };
}

async function setup(epg?: EpgSource) {
  const harness = await connect(epg === undefined ? {} : { epg });
  const { tmdb } = harness;
  tmdb.state.fixtures.set('GET /3/trending/all/day', fixture('tmdb/trending-all-day'));
  for (const path of ['movie', 'tv']) {
    tmdb.state.fixtures.set(`GET /3/watch/providers/${path}`, { results: [] });
    for (const id of [934433, 868759, 502356, 103768, 640146, 124800]) {
      tmdb.state.fixtures.set(`GET /3/${path}/${id}/watch/providers`, providers);
    }
  }
  return harness;
}

describe('my services', () => {
  it('maps every service to ids TMDb lists in GB', () => {
    const live = (fixture('tmdb/gb-providers-2026-12') as { providers: { id: number }[] })
      .providers;
    const known = new Set(live.map((p) => p.id));
    for (const service of MY_SERVICES) {
      for (const id of service.ids) expect(known, `${service.name} ${id}`).toContain(id);
    }
  });

  it('keeps only trending titles on the services, saying where, with attribution', async () => {
    const { call, tmdb, lines } = await setup();
    const result = await call('trending', { my_services: true });
    expect(result.isError).toBeFalsy();
    const data = result.structuredContent as Json;
    const rows = data.results as Row[];
    expect(rows.map((r) => [r.id, r.on])).toEqual([
      [934433, ['Netflix']],
      [103768, ['BBC iPlayer']],
    ]);
    expect(data).toMatchObject({ myServices: true, attribution: JUSTWATCH_ATTRIBUTION, page: 1 });
    // Too few on page 1, so it read on, up to the cap; paging continues after what it read.
    expect(data.nextPage).toBe(1 + MAX_SCAN_PAGES);
    expect(data.note).toMatch(/Live TV data is unavailable/);
    expect(tmdb.state.requests.filter((r) => r.startsWith('GET /3/trending'))).toHaveLength(
      MAX_SCAN_PAGES,
    );
    // Same titles on every page of the fixture: each is checked once.
    expect(tmdb.state.requests.filter((r) => r.includes('watch/providers'))).toHaveLength(6);
    expect(JSON.stringify(audits(lines))).not.toContain('Netflix');
    expectNoSecrets([...lines, JSON.stringify(result)]);
  });

  it('counts a title airing on free-to-air TV', async () => {
    const asked: unknown[] = [];
    // Like the store: the pay airing comes first, and `freeToAir` filters before the limit.
    const epg: EpgSource = {
      airingsFor: (tmdb, options) => {
        asked.push(options);
        return Promise.resolve({
          asOf: '2026-12-09T09:46:07Z',
          airings: (tmdb.id === 640146
            ? [
                {
                  channel: 'SkyCinPremHD',
                  channelNumber: '301',
                  start: '2026-12-09T20:00:00+00:00',
                  end: '2026-12-09T22:00:00+00:00',
                  title: 'Paid',
                },
                {
                  channel: 'Film4 HD',
                  channelNumber: '313',
                  start: '2026-12-10T21:00:00+00:00',
                  end: '2026-12-10T23:00:00+00:00',
                  title: 'Free',
                },
              ]
            : []
          )
            .filter((a) => options?.freeToAir !== true || isFreeToAir(a.channel))
            .slice(0, options?.limit),
        });
      },
    };
    const { call } = await setup(epg);
    const rows = (await call('trending', { my_services: true })).structuredContent as Json;
    expect((rows.results as Row[]).find((r) => r.id === 640146)).toMatchObject({
      on: [],
      onTv: { channel: 'Film4 HD', start: '2026-12-10T21:00:00+00:00' },
    });
    expect(rows.note).toBeUndefined();
    expect(asked[0]).toMatchObject({ freeToAir: true });
  });

  it('only loses the TV half when the default TV region is missing from the guide', async () => {
    const epg: EpgSource = {
      airingsFor: () => Promise.reject(new EpgError('invalid', 'Unknown TV region')),
    };
    const { call } = await setup(epg);
    const result = await call('trending', { my_services: true });
    expect(result.isError).toBeFalsy();
    const data = result.structuredContent as Json;
    expect((data.results as Row[]).map((r) => r.id)).toEqual([934433, 103768]);
    expect(data.note).toMatch(/Live TV data is unavailable/);
  });

  it("stops at TMDb's last page, whatever total_pages says", async () => {
    const { call, tmdb } = await setup();
    const trending = fixture('tmdb/trending-all-day') as Json;
    tmdb.state.fixtures.set('GET /3/trending/all/day', (url: URL) => ({
      ...trending,
      page: Number(url.searchParams.get('page') ?? '1'),
      total_pages: 1000,
    }));
    const result = await call('trending', { my_services: true, page: 499 });
    expect(result.isError).toBeFalsy();
    const pages = tmdb.state.requests
      .filter((r) => r.startsWith('GET /3/trending'))
      .map((r) => new URL(r.slice(4), 'https://x').searchParams.get('page'));
    expect(pages).toEqual(['499', '500']);
    expect((result.structuredContent as Json).nextPage).toBeUndefined();
  });

  it('filters on named services instead', async () => {
    const { call, tmdb } = await setup();
    tmdb.state.fixtures.set('GET /3/watch/providers/movie', {
      results: [{ provider_id: 38, provider_name: 'BBC iPlayer', display_priority: 1 }],
    });
    const result = await call('trending', { services: ['iPlayer'] });
    const data = result.structuredContent as Json;
    expect(data).toMatchObject({ services: ['BBC iPlayer'] });
    expect((data.results as Row[]).map((r) => r.id)).toEqual([103768]);
  });

  it('says so when nothing is on the services', async () => {
    const { call, tmdb } = await setup();
    tmdb.state.fixtures.set('GET /3/watch/providers/movie', {
      results: [{ provider_id: 337, provider_name: 'Disney Plus', display_priority: 1 }],
    });
    const result = await call('trending', { services: ['Disney+'] });
    expect(textOf(result)).toMatch(/Nothing on Disney Plus/);
  });

  it('finds a service that only carries TV when looking at all types', async () => {
    const { call, tmdb } = await setup();
    tmdb.state.fixtures.set('GET /3/watch/providers/tv', {
      results: [{ provider_id: 38, provider_name: 'BBC iPlayer', display_priority: 1 }],
    });
    tmdb.state.fixtures.set('GET /3/search/multi', fixture('tmdb/trending-all-day'));
    for (const result of [
      await call('trending', { services: ['iPlayer'] }),
      await call('search', { query: 'anything', services: ['iPlayer'] }),
    ]) {
      expect(result.isError).toBeFalsy();
      expect(((result.structuredContent as Json).results as Row[]).map((r) => r.id)).toEqual([
        103768,
      ]);
    }
  });

  it("counts a named service's ad tier as the service, but keeps an id exact", async () => {
    const { call, tmdb } = await setup();
    tmdb.state.fixtures.set('GET /3/watch/providers/movie', {
      results: [{ provider_id: 8, provider_name: 'Netflix', display_priority: 1 }],
    });
    const named = (await call('trending', { services: ['Netflix'] })).structuredContent as Json;
    expect(named.services).toEqual(['Netflix']);
    // On Netflix with ads (1796) only.
    expect((named.results as Row[]).map((r) => [r.id, r.on])).toEqual([[934433, ['Netflix']]]);
    const exact = (await call('trending', { services: [8] })).structuredContent as Json;
    expect(exact.results).toEqual([]);
  });

  describe('when a provider lookup fails', () => {
    const answer = (status: number) => () => new Response('{}', { status });

    it('takes a 404 to mean no services', async () => {
      const { call, tmdb } = await setup();
      tmdb.state.fixtures.delete('GET /3/movie/868759/watch/providers');
      const result = await call('trending', { my_services: true });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as Json;
      expect((data.results as Row[]).map((r) => r.id)).toEqual([934433, 103768]);
      expect(data.note).not.toMatch(/could not be checked/);
    });

    it('leaves out a title it could not check, and says so', async () => {
      const { call, tmdb, lines } = await setup();
      tmdb.state.fixtures.set('GET /3/movie/934433/watch/providers', answer(500));
      const result = await call('trending', { my_services: true });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as Json;
      expect((data.results as Row[]).map((r) => r.id)).toEqual([103768]);
      expect(data.note).toMatch(/could not be checked for 1 of the titles/);
      expectNoSecrets([...lines, JSON.stringify(result)]);
    });

    it('fails when TMDb refuses the token or answers for no title', async () => {
      for (const status of [401, 500]) {
        const { call, tmdb } = await setup();
        for (const key of tmdb.state.fixtures.keys()) {
          if (/\d\/watch\/providers$/.test(key)) tmdb.state.fixtures.set(key, answer(status));
        }
        const result = await call('trending', { my_services: true });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(status === 401 ? /access token/ : /Could not reach TMDb/);
      }
      const { call, tmdb } = await setup();
      tmdb.state.fixtures.set('GET /3/movie/934433/watch/providers', answer(401));
      expect((await call('trending', { my_services: true })).isError).toBe(true);
    });

    it('keeps the pages it has when a later one cannot be checked', async () => {
      const { call, tmdb } = await setup();
      const trending = fixture('tmdb/trending-all-day') as Json;
      tmdb.state.fixtures.set('GET /3/trending/all/day', (url: URL) =>
        url.searchParams.get('page') === '1'
          ? trending
          : { ...trending, page: 2, results: [{ id: 77, media_type: 'movie', title: 'Next' }] },
      );
      tmdb.state.fixtures.set('GET /3/movie/77/watch/providers', answer(500));
      const data = (await call('trending', { my_services: true })).structuredContent as Json;
      expect((data.results as Row[]).map((r) => r.id)).toEqual([934433, 103768]);
      // Page 2 is offered again rather than skipped.
      expect(data.nextPage).toBe(2);
    });
  });

  it('filters search and recommendations the same way', async () => {
    const { call, tmdb } = await setup();
    tmdb.state.fixtures.set('GET /3/search/multi', fixture('tmdb/trending-all-day'));
    const search = await call('search', { query: 'anything', my_services: true });
    expect(((search.structuredContent as Json).results as Row[]).map((r) => r.id)).toEqual([
      934433, 103768,
    ]);
    tmdb.state.fixtures.set('GET /3/movie/11', fixture('tmdb/movie-11'));
    tmdb.state.fixtures.set('GET /3/movie/11/recommendations', {
      page: 1,
      total_pages: 1,
      results: [
        { id: 934433, title: 'On Netflix', vote_count: 500, vote_average: 7 },
        { id: 502356, title: 'Nowhere', vote_count: 500, vote_average: 9 },
      ],
    });
    tmdb.state.fixtures.set('GET /3/movie/11/similar', { page: 1, total_pages: 1, results: [] });
    const recs = await call('recommendations', { id: 11, type: 'movie', my_services: true });
    const data = recs.structuredContent as Json;
    expect((data.results as Row[]).map((r) => r.id)).toEqual([934433]);
    expect(data.basedOn).toMatchObject({ id: 11 });
    expect(data.nextPage).toBeUndefined();
  });
});

describe('free-to-air channels', () => {
  it.each([
    ['BBC One EMidHD', true],
    ['BBC One Lon HD', true],
    ['ITV1 HD', true],
    ['Channel 4 HD', true],
    ['5 HD', true],
    ['5USA', true],
    ['Film4 HD', true],
    ['U&Dave HD', true],
    ['U&Drama', true],
    ['Sky News HD', true],
    ['BBC Parl HD', true],
    ['Together', true],
    ['Sky Mix HD', true],
    ['TLC HD', true],
    ['G! Mystery+1', true],
    ['Food Netwrk+1', true],
    ['SkySp Mix HD', false],
    ['SkySpMainEvHD', false],
    ['Sky Atlantic HD', false],
    ['SkyCinPremHD', false],
    ['U&Gold HD', false],
    ['Comedy Central HD', false],
    ['Eurosport 1 HD', false],
  ])('%s: %s', (name, expected) => {
    expect(isFreeToAir(name)).toBe(expected);
  });

  it('has no empty names', () => {
    expect(FREE_TO_AIR_CHANNELS.every((name) => name.trim() !== '')).toBe(true);
  });
});
