import { z } from 'zod';
import { isEpgError, type AiringsResult } from '../epg/types.js';
import { id, parse } from '../tmdb/api.js';
import { JUSTWATCH_ATTRIBUTION } from '../tmdb/urls.js';
import type { ToolContext } from '../mcp/context.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import {
  asOf,
  cached,
  languageInput,
  type MediaType,
  mediaTypeInput,
  regionInput,
  titleAndYear,
  titleSummary,
  tmdbCalls,
  tmdbIdInput,
  trimText,
  tvRegionInput,
} from './shared.js';
import {
  imagePath,
  imagesBlock,
  imageSizes,
  imageUrl,
  PROFILE_URL_SIZE,
  IMAGES_NOTE,
} from './images.js';
import type { ToolModule } from './types.js';

/** Live TV listings (the Sky guide) only cover the UK. */
const LIVE_TV_REGION = 'GB';
const TOP_CAST = 8;
const NEXT_AIRINGS = 3;
const MAX_AIRINGS = 10;

const Provider = z.object({
  provider_id: z.number().int(),
  provider_name: z.string().max(200),
  display_priority: z.number().optional(),
});
const RegionProviders = z.object({
  link: z.string().max(500).nullish(),
  flatrate: z.array(Provider).max(200).optional(),
  free: z.array(Provider).max(200).optional(),
  ads: z.array(Provider).max(200).optional(),
  rent: z.array(Provider).max(200).optional(),
  buy: z.array(Provider).max(200).optional(),
});
type RegionProviders = z.infer<typeof RegionProviders>;

const Person = z.object({ id: z.number().int(), name: z.string().max(200) });

/**
 * One details call per title serves both tools: details plus credits, certifications and watch
 * providers for every country, via append_to_response.
 */
const Details = z.object({
  id: z.number().int(),
  title: z.string().optional(),
  name: z.string().optional(),
  release_date: z.string().nullish(),
  first_air_date: z.string().nullish(),
  overview: z.string().nullish(),
  tagline: z.string().nullish(),
  vote_average: z.number().optional(),
  vote_count: z.number().optional(),
  poster_path: z.string().nullish(),
  backdrop_path: z.string().nullish(),
  genres: z.array(z.object({ id: z.number().int(), name: z.string().max(100) })).max(50),
  runtime: z.number().nullish(),
  status: z.string().max(64).nullish(),
  number_of_seasons: z.number().int().nullish(),
  number_of_episodes: z.number().int().nullish(),
  episode_run_time: z.array(z.number()).max(20).optional(),
  created_by: z.array(Person).max(20).optional(),
  networks: z
    .array(z.object({ name: z.string().max(200) }))
    .max(30)
    .optional(),
  credits: z
    .object({
      cast: z
        .array(
          Person.extend({
            character: z.string().max(300).nullish(),
            profile_path: z.string().nullish(),
          }),
        )
        .max(2000)
        .default([]),
      crew: z
        .array(Person.extend({ job: z.string().max(100).nullish() }))
        .max(5000)
        .default([]),
    })
    .optional(),
  release_dates: z
    .object({
      results: z
        .array(
          z.object({
            iso_3166_1: z.string().max(4),
            release_dates: z
              .array(z.object({ certification: z.string().max(20).nullish() }))
              .max(50),
          }),
        )
        .max(300),
    })
    .optional(),
  content_ratings: z
    .object({
      results: z
        .array(z.object({ iso_3166_1: z.string().max(4), rating: z.string().max(20).nullish() }))
        .max(300),
    })
    .optional(),
  'watch/providers': z.object({ results: z.record(z.string().max(4), RegionProviders) }).optional(),
});
type Details = z.infer<typeof Details>;

function loadDetails(context: ToolContext, type: MediaType, tmdbId: number, language: string) {
  const append =
    type === 'movie'
      ? 'credits,release_dates,watch/providers'
      : 'credits,content_ratings,watch/providers';
  return cached(context, 'details', `title:${type}:${tmdbId}:${language}`, async () =>
    parse(
      Details,
      await context.tmdb.get(`3/${type}/${id(tmdbId)}`, {
        language,
        append_to_response: append,
      }),
    ),
  );
}

/** Provider names, best known first, without duplicates. */
function names(providers: z.infer<typeof Provider>[] | undefined): string[] {
  const sorted = [...(providers ?? [])].sort(
    (a, b) => (a.display_priority ?? 999) - (b.display_priority ?? 999),
  );
  return [...new Set(sorted.map((provider) => provider.provider_name))];
}

/** Everything a title streams on without paying per title: subscription, free, then with ads. */
function streaming(region: RegionProviders | undefined): string[] {
  return [...new Set([...names(region?.flatrate), ...names(region?.free), ...names(region?.ads)])];
}

function groupProviders(region: RegionProviders | undefined) {
  return {
    stream: names(region?.flatrate),
    free: names(region?.free),
    ads: names(region?.ads),
    rent: names(region?.rent),
    buy: names(region?.buy),
  };
}

function certification(details: Details, type: MediaType, region: string): string | undefined {
  if (type === 'movie') {
    const dates = details.release_dates?.results.find((r) => r.iso_3166_1 === region);
    const cert = dates?.release_dates.map((d) => d.certification?.trim()).find((c) => c);
    return cert === '' ? undefined : cert;
  }
  const rating = details.content_ratings?.results.find((r) => r.iso_3166_1 === region)?.rating;
  return rating?.trim() || undefined;
}

/** Upcoming live TV airings, or a note saying why there are none. Never fails the tool. */
async function liveTv(
  context: ToolContext,
  tmdb: { id: number; type: MediaType },
  region: string,
  tvRegion: string | undefined,
  limit: number,
): Promise<{ airings: AiringsResult['airings']; liveTvNote?: string; liveTvAsOf?: string }> {
  if (region !== LIVE_TV_REGION) {
    return { airings: [], liveTvNote: 'Live TV listings cover the UK (GB) only.' };
  }
  try {
    const result = await context.epg.airingsFor(tmdb, {
      tvRegion: tvRegion ?? context.defaults.tvRegion,
      days: 7,
      limit,
    });
    return {
      airings: result.airings,
      ...(result.airings.length === 0 ? { liveTvNote: 'Not on Sky in the next 7 days.' } : {}),
      liveTvAsOf: result.asOf,
    };
  } catch (error) {
    if (isEpgError(error, 'unavailable')) {
      return { airings: [], liveTvNote: 'Live TV data is unavailable right now.' };
    }
    // The configured default region missing from the guide is ours to fix, not the caller's:
    // streaming still answers. A tv_region the caller gave that is unknown stays an error.
    if (tvRegion === undefined && isEpgError(error)) {
      context.logger.warn('default tv region unusable', { kind: error.kind });
      return { airings: [], liveTvNote: 'Live TV data is unavailable right now.' };
    }
    throw error;
  }
}

/** A title's details and where to watch it: one cached TMDb call each, plus the EPG. */
export const titleTools: ToolModule = {
  name: 'titles',
  register(server, context) {
    server.registerTool(
      'title_details',
      {
        title: 'Title details',
        description:
          'Full details of one movie or TV series by TMDb id: genres, runtime (movies) or ' +
          'seasons and episodes (TV), certification, top-billed cast, director or creators, ' +
          'which services stream it in the country, and its next airings on UK live TV. Use ' +
          'after search, e.g. "tell me about Severance", "who directed Dune?", "how many ' +
          'seasons of The Bear are there?". For every way to watch (rent, buy, free), use ' +
          'where_to_watch.' +
          IMAGES_NOTE,
        inputSchema: z.object({
          id: tmdbIdInput,
          type: mediaTypeInput,
          region: regionInput,
          language: languageInput,
          tv_region: tvRegionInput,
        }),
        annotations: READ_ONLY,
      },
      ({ id: tmdbId, type, region, language, tv_region }) =>
        runTool(context, 'title_details', async () => {
          const country = region ?? context.defaults.region;
          const result = await loadDetails(
            context,
            type,
            tmdbId,
            language ?? context.defaults.language,
          );
          const d = result.value;
          const images = await imageSizes(context);
          const summary = titleSummary(d, type);
          const tagline = trimText(d.tagline, 150);
          const cert = certification(d, type, country);
          const cast = (d.credits?.cast ?? []).slice(0, TOP_CAST).map((member) => ({
            id: member.id,
            name: member.name,
            ...(member.character ? { character: trimText(member.character, 80) } : {}),
            profilePath: imagePath(member.profile_path),
            profileUrl: imageUrl(member.profile_path, PROFILE_URL_SIZE),
          }));
          const people =
            type === 'movie'
              ? {
                  directors: [
                    ...new Set(
                      (d.credits?.crew ?? [])
                        .filter((c) => c.job === 'Director')
                        .map((c) => c.name),
                    ),
                  ],
                }
              : { creators: (d.created_by ?? []).map((c) => c.name) };
          const shape =
            type === 'movie'
              ? { ...(d.runtime ? { runtimeMinutes: d.runtime } : {}) }
              : {
                  ...(d.number_of_seasons ? { seasons: d.number_of_seasons } : {}),
                  ...(d.number_of_episodes ? { episodes: d.number_of_episodes } : {}),
                  ...(d.episode_run_time?.[0] ? { episodeMinutes: d.episode_run_time[0] } : {}),
                  ...(d.networks?.length ? { networks: d.networks.map((n) => n.name) } : {}),
                };
          const tv = await liveTv(context, { id: tmdbId, type }, country, tv_region, NEXT_AIRINGS);
          return jsonResult(
            {
              ...summary,
              ...(tagline === undefined ? {} : { tagline }),
              genres: d.genres.map((genre) => genre.name),
              ...shape,
              ...(d.status ? { status: d.status } : {}),
              ...(cert === undefined ? {} : { certification: cert }),
              cast,
              ...people,
              region: country,
              streamingOn: streaming(d['watch/providers']?.results[country]),
              nextAirings: tv.airings,
              ...(tv.liveTvNote === undefined ? {} : { liveTvNote: tv.liveTvNote }),
              images: imagesBlock(images.sizes),
              attribution: JUSTWATCH_ATTRIBUTION,
              asOf: asOf(result),
            },
            { tmdbCalls: tmdbCalls(result) + images.tmdbCalls, airings: tv.airings.length },
          );
        }),
    );

    server.registerTool(
      'where_to_watch',
      {
        title: 'Where to watch',
        description:
          'Where one specific movie or TV series can be watched: streaming services ' +
          '(subscription), free, with ads, to rent and to buy in a country (default GB), plus ' +
          'upcoming airings on UK live TV in the next 7 days. Use for "where can I watch ' +
          'Severance?", "is Dune on Netflix?", "can I rent Oppenheimer?". Get the id from ' +
          'search first. Set all_regions to see which countries stream it. For what a service ' +
          'has in general ("what\'s good on Prime?"), use browse_provider instead.',
        inputSchema: z.object({
          id: tmdbIdInput,
          type: mediaTypeInput,
          region: regionInput,
          all_regions: z
            .boolean()
            .default(false)
            .describe(
              'List the streaming services (subscription, free or with ads) in every country instead ' +
                'of one.',
            ),
          tv_region: tvRegionInput,
        }),
        annotations: READ_ONLY,
      },
      ({ id: tmdbId, type, region, all_regions, tv_region }) =>
        runTool(context, 'where_to_watch', async () => {
          const country = region ?? context.defaults.region;
          const result = await loadDetails(context, type, tmdbId, context.defaults.language);
          const d = result.value;
          const { title, year } = titleAndYear(d, type);
          const header = { id: tmdbId, type, title, ...(year === undefined ? {} : { year }) };
          const all = d['watch/providers']?.results ?? {};

          if (all_regions) {
            const byRegion = Object.fromEntries(
              Object.keys(all)
                .sort()
                .map((code) => [code, streaming(all[code])] as const)
                .filter(([, services]) => services.length > 0),
            );
            return jsonResult(
              {
                title: header,
                byRegion,
                regions: Object.keys(byRegion).length,
                attribution: JUSTWATCH_ATTRIBUTION,
                asOf: asOf(result),
              },
              { tmdbCalls: tmdbCalls(result), regions: Object.keys(byRegion).length },
            );
          }

          const providers = groupProviders(all[country]);
          const watchPageUrl = all[country]?.link ?? undefined;
          const tv = await liveTv(context, { id: tmdbId, type }, country, tv_region, MAX_AIRINGS);
          const anywhere = Object.values(providers).some((list) => list.length > 0);
          return jsonResult(
            {
              title: header,
              region: country,
              ...providers,
              ...(watchPageUrl ? { watchPageUrl } : {}),
              ...(anywhere
                ? {}
                : { streamingNote: `No streaming, rental or purchase in ${country}.` }),
              airings: tv.airings,
              ...(tv.liveTvNote === undefined ? {} : { liveTvNote: tv.liveTvNote }),
              attribution: JUSTWATCH_ATTRIBUTION,
              asOf: asOf(result),
            },
            { tmdbCalls: tmdbCalls(result), airings: tv.airings.length },
          );
        }),
    );
  },
};
